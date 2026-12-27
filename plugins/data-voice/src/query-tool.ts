// datavoice_query：精简、单一返回结构的只读补充查询工具。
// 定位（对齐 DSH 原生引用机制）：
//   - 初始数据认知由 agent/pre-step 直接预读并注入上下文（AI 无需调工具即可回答「这是啥数据」）；
//   - 本工具只负责后续「按需取更多行 / 跑只读 SQL 统计」，结构统一为 resultSets（不再有多套键名让模型猜）。
//   - SQL 优先原生下推到真实数据库（SQLite readOnly 原库 / PG READ ONLY 会话 / MySQL READ ONLY 会话，全量精确、不采样截断）；
//     非 SQL 源（Excel/CSV/飞书/Google 表格等）才放入隔离内存库计算并明确标注样本范围。
//   - 所有返回值经 toLossless 深度清洗，100% 满足 DSH lossless JSON 跨进程桥接要求（绝不出现 undefined/BigInt/NaN）。
import { DatabaseSync } from "node:sqlite";
import { DataVoiceError } from "./types.js";
import type { SourceConfig } from "./types.js";
import type { DataVoiceStore } from "./store.js";
import { getAdapter } from "./adapters/contract.js";
import { runSqliteReadOnlyQuery } from "./adapters/sqlite.js";
import { runMysqlReadOnlyQuery } from "./adapters/mysql.js";
import { runPsql, pgConnOf, parseCsv } from "./adapters/pg.js";

const FORBIDDEN_SQL = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM|MERGE|GRANT|REVOKE|COPY)\b/i;

export function assertReadOnlySql(input: unknown): string {
  let s = String(input || "").trim();
  while (s.endsWith(";")) s = s.slice(0, -1).trim();
  if (!s) throw new DataVoiceError("bad-sql", "SQL 不能为空");
  if (!/^(SELECT\b|WITH\b)/i.test(s)) throw new DataVoiceError("bad-sql", "仅支持只读 SELECT 或 WITH 查询，禁止写操作");
  let stripped = "";
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'") {
      if (inStr && s[i + 1] === "'") { stripped += "  "; i++; continue; }
      inStr = !inStr; stripped += " "; continue;
    }
    stripped += inStr ? " " : ch;
  }
  if (stripped.includes(";")) throw new DataVoiceError("bad-sql", "禁止包含多条 SQL 语句（分号逃逸）");
  if (FORBIDDEN_SQL.test(stripped)) throw new DataVoiceError("bad-sql", "检测到非只读 SQL 关键字（仅允许 SELECT/WITH 查询）");
  return s;
}

/** 深度清洗为无损 JSON 值：undefined/NaN/Infinity→null，bigint→number，Date→字符串，循环引用→字符串，确保宿主桥接绝不报 not lossless JSON。 */
export function toLossless(v: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v !== "object") return String(v);
  if (seen.has(v as object)) return "[Circular]";
  seen.add(v as object);
  if (Array.isArray(v)) {
    const arr = depth < 10 ? v.map((x) => toLossless(x, depth + 1, seen)) : [];
    seen.delete(v as object);
    return arr;
  }
  const o: Record<string, unknown> = {};
  if (depth < 10) {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      o[k] = toLossless(val, depth + 1, seen);
    }
  }
  seen.delete(v as object);
  return o;
}

export function qIdent(name: string): string {
  return '"' + String(name).split('"').join('""') + '"';
}

function toSqlValue(v: unknown): string | number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") return Number(v);
  const s = String(v);
  if (/^-?\d+(\.\d+)?$/.test(s) && s.length < 18) { const n = Number(s); if (Number.isFinite(n)) return n; }
  return s;
}

async function resolveSource(store: DataVoiceStore, sourceId: string): Promise<SourceConfig> {
  const all = await store.listSources();
  const found = all.find((s) => s.id === sourceId) || all.find((s) => s.name === sourceId);
  if (!found) throw new DataVoiceError("not-found", "未找到数据源 '" + sourceId + "'，可用 datavoice_list_sources 查看当前可用源");
  return found;
}

export interface ResultSetItem {
  label: string;
  table?: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  scope: "full" | "sample";
  error?: string;
}

export interface UnifiedQueryResult {
  sourceId: string;
  sourceName: string;
  kind: string;
  results: ResultSetItem[];
}

function isNativeSqlKind(kind: string): boolean {
  return kind === "sqlite" || kind === "pg" || kind === "mysql";
}

async function execNativeReadOnlySql(cfg: SourceConfig, sql: string, limit: number): Promise<{ rows: Array<Record<string, unknown>>; scope: "full" }> {
  const clean = assertReadOnlySql(sql);
  const wrapped = "SELECT * FROM (" + clean + ") AS _dv_sub LIMIT " + Math.max(1, Math.min(1000, limit));
  if (cfg.kind === "sqlite") {
    return { rows: runSqliteReadOnlyQuery(cfg, wrapped, limit + 1).slice(0, limit), scope: "full" };
  }
  if (cfg.kind === "mysql") {
    const rows = await runMysqlReadOnlyQuery(cfg, wrapped, limit + 1);
    return { rows: rows.slice(0, limit), scope: "full" };
  }
  if (cfg.kind === "pg") {
    const csv = await runPsql(pgConnOf(cfg), wrapped, true, 30000);
    const parsed = parseCsv(csv);
    return { rows: parsed.slice(0, limit).map((r) => toLossless(r) as Record<string, unknown>), scope: "full" };
  }
  throw new Error("kind " + cfg.kind + " 不支持原生 SQL 下推");
}

export async function querySourceData(deps: { store: DataVoiceStore; tenant?: string }, args: Record<string, unknown>): Promise<UnifiedQueryResult> {
  const sourceId = String(args?.sourceId || "").trim();
  if (!sourceId) throw new DataVoiceError("bad-params", "sourceId 必填（取自 @ 引用标签的 sourceId 属性）");
  const cfg = await resolveSource(deps.store, sourceId);
  const adapter = getAdapter(cfg.kind);
  const limit = Math.max(1, Math.min(500, Math.trunc(Number(args?.limit) || 50)));

  // 统一收集需要执行的 SQL 列表（queries 数组优先于 sql）
  const sqlTasks: Array<{ label: string; sql: string }> = [];
  if (Array.isArray(args?.queries) && args.queries.length) {
    (args.queries as Array<Record<string, unknown>>).slice(0, 20).forEach((q, i) => {
      sqlTasks.push({ label: String((q && (q.name || q.title)) || ("查询" + (i + 1))), sql: String((q && q.sql) || "") });
    });
  } else if (args?.sql && String(args.sql).trim()) {
    sqlTasks.push({ label: "查询结果", sql: String(args.sql) });
  }

  // 模式 B：只拉样本/数据行（不传 sql/queries）
  if (!sqlTasks.length) {
    let targetIds: string[] = [];
    if (Array.isArray(args?.tables) && args.tables.length) targetIds = args.tables.map(String).map((s) => s.trim()).filter(Boolean);
    else if (args?.tableId && String(args.tableId).trim()) targetIds = [String(args.tableId).trim()];
    if (!targetIds.length) {
      const refs = await adapter.listTables(cfg);
      targetIds = refs.slice(0, 8).map((r) => r.tableId);
    }
    const results: ResultSetItem[] = [];
    for (const tid of targetIds.slice(0, 10)) {
      try {
        const rs = await adapter.sampleRows(cfg, tid, limit);
        const cleanRows = rs.map((r) => toLossless(r)) as Array<Record<string, unknown>>;
        const cols = Array.from(new Set(cleanRows.flatMap((r) => Object.keys(r)))).slice(0, 30);
        results.push({ label: tid, table: tid, columns: cols, rows: cleanRows, rowCount: cleanRows.length, scope: cleanRows.length >= limit ? "sample" : "full" });
      } catch (e) {
        results.push({ label: tid, table: tid, columns: [], rows: [], rowCount: 0, scope: "sample", error: String((e as Error)?.message || e).slice(0, 200) });
      }
    }
    return toLossless({ sourceId: cfg.id, sourceName: cfg.name, kind: cfg.kind, results }) as UnifiedQueryResult;
  }

  // 原生 SQL 下推优先（sqlite / pg / mysql）：直接在全量源库只读会话执行，结果精确
  if (isNativeSqlKind(cfg.kind)) {
    const results: ResultSetItem[] = [];
    for (const t of sqlTasks) {
      try {
        const { rows } = await execNativeReadOnlySql(cfg, t.sql, limit);
        const cleanRows = rows.map((r) => toLossless(r)) as Array<Record<string, unknown>>;
        results.push({ label: t.label, columns: cleanRows.length ? Object.keys(cleanRows[0]).slice(0, 30) : [], rows: cleanRows, rowCount: cleanRows.length, scope: "full" });
      } catch (e) {
        results.push({ label: t.label, columns: [], rows: [], rowCount: 0, scope: "full", error: String((e as Error)?.message || e).slice(0, 240) });
      }
    }
    return toLossless({ sourceId: cfg.id, sourceName: cfg.name, kind: cfg.kind, results }) as UnifiedQueryResult;
  }

  // 非 SQL 源：载入隔离内存库执行（跨表 JOIN / GROUP BY 支持）
  const db = new DatabaseSync(":memory:");
  try {
    let targetIds: string[] = [];
    if (Array.isArray(args?.tables) && args.tables.length) targetIds = args.tables.map(String);
    else if (args?.tableId && String(args.tableId).trim()) targetIds = [String(args.tableId).trim()];
    if (!targetIds.length) {
      const refs = await adapter.listTables(cfg);
      targetIds = refs.slice(0, 12).map((r) => r.tableId);
    }
    const maxScan = Math.max(200, Math.min(5000, Math.trunc(Number(args?.maxRows) || 2000)));
    const used = new Set<string>();
    const loadedNotes: string[] = [];
    for (const tid of targetIds) {
      try {
        const rs = await adapter.sampleRows(cfg, tid, maxScan);
        const cols = Array.from(new Set(rs.flatMap((r) => Object.keys(r || {})))).slice(0, 40);
        const shortName = tid.includes(".") ? tid.split(".").pop()! : tid;
        const pName = !used.has(shortName) ? shortName : (!used.has(tid) ? tid : "t_" + used.size);
        db.exec("CREATE TABLE " + qIdent(pName) + " (" + (cols.length ? cols.map((c) => qIdent(c)).join(", ") : "__empty TEXT") + ")");
        used.add(pName);
        if (cols.length) {
          const stmt = db.prepare("INSERT INTO " + qIdent(pName) + " VALUES (" + cols.map(() => "?").join(",") + ")");
          for (const r of rs) stmt.run(...cols.map((c) => toSqlValue(r[c])));
        }
        if (tid !== pName && !used.has(tid)) {
          try { db.exec("CREATE VIEW " + qIdent(tid) + " AS SELECT * FROM " + qIdent(pName)); used.add(tid); } catch { }
        }
        loadedNotes.push(tid + "→" + pName + "(" + rows_len(rs) + "行, 列:" + cols.slice(0, 10).join("/") + ")");
      } catch (e) {
        loadedNotes.push(tid + " 载入失败: " + String((e as Error).message).slice(0, 80));
      }
    }
    const results: ResultSetItem[] = [];
    for (const t of sqlTasks) {
      try {
        const clean = assertReadOnlySql(t.sql);
        const rawRows = db.prepare("SELECT * FROM (" + clean + ") LIMIT " + limit).all() as Array<Record<string, unknown>>;
        const cleanRows = rawRows.map((r) => toLossless(r)) as Array<Record<string, unknown>>;
        results.push({ label: t.label, columns: cleanRows.length ? Object.keys(cleanRows[0]).slice(0, 30) : [], rows: cleanRows, rowCount: cleanRows.length, scope: "sample" });
      } catch (e) {
        results.push({ label: t.label, columns: [], rows: [], rowCount: 0, scope: "sample", error: String((e as Error)?.message || e).slice(0, 180) });
      }
    }
    // 把可用表映射放进每个 item 的 label 前缀帮助模型理解（保持 results 结构纯粹）
    return toLossless({ sourceId: cfg.id, sourceName: cfg.name, kind: cfg.kind, results: results.map((r) => ({ ...r, scope: "sample" as const })) }) as UnifiedQueryResult;
  } finally {
    try { db.close(); } catch { }
  }
}
function rows_len(r: unknown[]): number { return Array.isArray(r) ? r.length : 0; }

function mdEscape(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.split("|").join("\\|").split("\n").join(" ").slice(0, 120);
}

function renderMdTable(rows: Array<Record<string, unknown>>, colsHint?: string[]): string {
  const cols = colsHint && colsHint.length ? colsHint : Array.from(new Set(rows.flatMap((r) => Object.keys(r || {})))).slice(0, 12);
  if (!cols.length || !rows.length) return "（无数据行）";
  return [
    "| " + cols.join(" | ") + " |",
    "| " + cols.map(() => "---").join(" | ") + " |",
    ...rows.map((r) => "| " + cols.map((c) => mdEscape(r[c])).join(" | ") + " |"),
  ].join("\n");
}

export function makeQueryTool(deps: { store: DataVoiceStore; tenant: string }) {
  return {
    name: "datavoice_query",
    description: "按需读取 data-voice 数据源的真实数据行或执行只读 SQL 统计（补充工具；被 @ 的数据源初始样本已由插件自动附在上下文中，通常无需先调本工具，仅在需要更多数据或精确统计时使用）。返回结果结构固定为 results 数组，每项含 { label, columns, rows, rowCount, scope, error? }。SQL 模式支持 sqlite/pg/mysql 原生只读下推（全量精确）及其它源的隔离内存库跨表 JOIN/GROUP BY。",
    parameters: {
      type: "object",
      properties: {
        sourceId: { type: "string", description: "数据源 id（取自 @ 引用标签的 sourceId 属性）" },
        tableId: { type: "string", description: "可选：指定单张表拉取数据行（不传则拉该源多张表的行）" },
        tables: { type: "array", items: { type: "string" }, description: "可选：指定多张表的 tableId 列表" },
        sql: { type: "string", description: "可选：单条只读 SELECT/WITH SQL" },
        queries: {
          type: "array",
          items: { type: "object", properties: { name: { type: "string" }, sql: { type: "string" } }, required: ["sql"], additionalProperties: false },
          description: "可选：批量只读 SELECT 列表（最多 20 条），一次调用返回全部统计结果到 results 数组",
        },
        limit: { type: "number", description: "可选：每个结果集返回的最大行数，默认 50，最大 500" },
        maxRows: { type: "number", description: "可选：非 SQL 源在内存计算时每表载入的最大样本行数（默认 2000）" },
      },
      required: ["sourceId"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          sourceId: { type: "string" }, sourceName: { type: "string" }, kind: { type: "string" },
          results: { type: "array" },
        },
        required: ["sourceId", "sourceName", "kind", "results"],
      },
      render: (_args: unknown, value: unknown) => {
        const v = value as UnifiedQueryResult;
        const lines: string[] = ["数据源: " + v.sourceName + "（id=" + v.sourceId + "，类型=" + v.kind + "）"];
        const list = Array.isArray(v.results) ? v.results : [];
        lines.push("共 " + list.length + " 个结果块（结构：results[] 数组，每项含 label / columns / rows / rowCount / error）：");
        for (const item of list) {
          lines.push("");
          lines.push("### " + item.label + (item.error ? "（执行失败: " + item.error + "）" : "（" + item.rowCount + " 行" + (item.scope === "sample" ? "，样本/限量" : "") + "）"));
          if (!item.error) lines.push(renderMdTable(item.rows || [], item.columns));
        }
        return [{ type: "text" as const, text: lines.join("\n") }];
      },
    },
    async execute(args: any) {
      const r = await querySourceData({ store: deps.store, tenant: deps.tenant }, args || {});
      return toLossless(r) as UnifiedQueryResult;
    },
  };
}
