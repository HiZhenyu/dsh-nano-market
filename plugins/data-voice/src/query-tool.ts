// datavoice_query：面向模型的统一只读查询工具。
// 设计目标：AI 拿到 @数据源/@表 后 1~2 次调用就能拿到真实数据，不需要知道底层是 CSV/Excel/SQLite/PG/MySQL/飞书/BQ，
// 也不需要接触密码或摸索 lark-cli/bq 等命令行参数。
// 安全：SQL 模式强制只读白名单（仅 SELECT/WITH 单语句）+ 内存 SQLite 隔离（模型 SQL 只在内存运行，绝不打到底层源）+ 行数上限。
import { DatabaseSync } from "node:sqlite";
import { DataVoiceError } from "./types.js";
import type { SourceConfig } from "./types.js";
import type { DataVoiceStore } from "./store.js";
import { getAdapter } from "./adapters/contract.js";

export interface QueryDeps { store: DataVoiceStore; tenant?: string }

const FORBIDDEN_SQL = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM|MERGE|GRANT|REVOKE|COPY)\b/i;

/** 严格只读 SQL 校验：仅允许单条 SELECT/WITH，剥离字符串字面量后拒绝多语句分号逃逸与写/管理关键字。 */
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

export function qIdent(name: string): string {
  return '"' + String(name).split('"').join('""') + '"';
}

function toSqlValue(v: unknown): string | number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return v ? 1 : 0;
  const s = String(v);
  if (/^-?\d+(\.\d+)?$/.test(s) && s.length < 18) { const n = Number(s); if (Number.isFinite(n)) return n; }
  return s;
}

async function resolveSource(store: DataVoiceStore, sourceId: string): Promise<SourceConfig> {
  const all = await store.listSources();
  const found = all.find((s) => s.id === sourceId) || all.find((s) => s.name === sourceId);
  if (!found) throw new DataVoiceError("not-found", "未找到数据源 '" + sourceId + "'，可先调 datavoice_list_sources 查看当前可用源");
  return found;
}

export interface QueryResult {
  mode: "sample" | "sql";
  sourceId: string;
  sourceName: string;
  kind: string;
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  rowCount?: number;
  truncated?: boolean;
  tablesLoaded?: Array<{ table: string; sqlNames: string[]; loadedRows: number; columns: string[] }>;
  groupedSamples?: Array<{ table: string; columns: string[]; rows: Array<Record<string, unknown>> }>;
  batchResults?: Array<{ name: string; columns: string[]; rows: Array<Record<string, unknown>>; rowCount: number; error?: string }>;
  error?: string;
}

export async function querySourceData(deps: QueryDeps, args: Record<string, unknown>): Promise<QueryResult> {
  const sourceId = String(args?.sourceId || "").trim();
  if (!sourceId) throw new DataVoiceError("bad-params", "sourceId 必填（取自 @ 引用标签中的 sourceId 属性）");
  const cfg = await resolveSource(deps.store, sourceId);
  const adapter = getAdapter(cfg.kind);
  const limit = Math.max(1, Math.min(500, Math.trunc(Number(args?.limit) || 50)));

  let targetIds: string[] = [];
  if (Array.isArray(args?.tables) && args.tables.length) targetIds = args.tables.map(String).map((s) => s.trim()).filter(Boolean);
  else if (args?.tableId && String(args.tableId).trim()) targetIds = [String(args.tableId).trim()];

  const hasBatch = Array.isArray(args?.queries) && args.queries.length > 0;
  const hasSql = hasBatch || !!(args?.sql && String(args.sql).trim());
  if (!targetIds.length) {
    const refs = await adapter.listTables(cfg);
    targetIds = refs.slice(0, hasSql ? 10 : 6).map((r) => r.tableId);
  }

  // 模式 B：无 SQL，一次工具调用返回各表真实样本行
  if (!hasSql) {
    const perLimit = Math.min(limit, 150);
    const groupedSamples: Array<{ table: string; columns: string[]; rows: Array<Record<string, unknown>> }> = [];
    const tablesLoaded: Array<{ table: string; sqlNames: string[]; loadedRows: number; columns: string[] }> = [];
    for (const tid of targetIds.slice(0, 8)) {
      try {
        const rs = await adapter.sampleRows(cfg, tid, perLimit);
        const cols = Array.from(new Set(rs.flatMap((r) => Object.keys(r || {})))).slice(0, 30);
        const clean = rs.slice(0, perLimit).map((r) => { const o: Record<string, unknown> = {}; for (const c of cols) o[c] = r[c]; return o; });
        groupedSamples.push({ table: tid, columns: cols, rows: clean });
        tablesLoaded.push({ table: tid, sqlNames: [tid], loadedRows: clean.length, columns: cols });
      } catch (e) {
        groupedSamples.push({ table: tid, columns: ["error"], rows: [{ error: String((e as Error)?.message || e).slice(0, 200) }] });
        tablesLoaded.push({ table: tid, sqlNames: [tid], loadedRows: 0, columns: [] });
      }
    }
    if (groupedSamples.length === 1) {
      return { mode: "sample", sourceId: cfg.id, sourceName: cfg.name, kind: cfg.kind, tablesLoaded, columns: groupedSamples[0].columns, rows: groupedSamples[0].rows, rowCount: groupedSamples[0].rows.length };
    }
    return { mode: "sample", sourceId: cfg.id, sourceName: cfg.name, kind: cfg.kind, tablesLoaded, rows: [], groupedSamples };
  }

  // 模式 A：只读 SQL 在隔离内存 SQLite 执行（物理源只通过适配器读样本，模型 SQL 永不直达底层源，支持跨表 JOIN）
  const sql = hasBatch ? "SELECT 1" : assertReadOnlySql(args.sql);
  const db = new DatabaseSync(":memory:");
  try {
    const usedNames = new Set<string>();
    const tablesLoaded: Array<{ table: string; sqlNames: string[]; loadedRows: number; columns: string[] }> = [];
    const maxScan = Math.max(200, Math.min(5000, Math.trunc(Number(args?.maxRows) || 2000)));
    for (const tid of targetIds.slice(0, 12)) {
      const rows = await adapter.sampleRows(cfg, tid, maxScan);
      const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r || {})))).slice(0, 40);
      if (!cols.length) {
        try { db.exec("CREATE TABLE " + qIdent(tid) + " (__empty TEXT)"); usedNames.add(tid); tablesLoaded.push({ table: tid, sqlNames: [tid], loadedRows: 0, columns: [] }); } catch { }
        continue;
      }
      const shortPart = tid.includes(".") ? tid.split(".").pop()! : tid;
      const primaryName = !usedNames.has(shortPart) ? shortPart : (!usedNames.has(tid) ? tid : "t_" + usedNames.size);
      db.exec("CREATE TABLE " + qIdent(primaryName) + " (" + cols.map((c) => qIdent(c)).join(", ") + ")");
      usedNames.add(primaryName);
      const stmt = db.prepare("INSERT INTO " + qIdent(primaryName) + " VALUES (" + cols.map(() => "?").join(",") + ")");
      for (const r of rows) stmt.run(...cols.map((c) => toSqlValue(r[c])));

      const names = [primaryName];
      if (tid !== primaryName && !usedNames.has(tid)) {
        try { db.exec("CREATE VIEW " + qIdent(tid) + " AS SELECT * FROM " + qIdent(primaryName)); usedNames.add(tid); names.push(tid); } catch { }
      }
      tablesLoaded.push({ table: tid, sqlNames: names, loadedRows: rows.length, columns: cols });
    }
    if (hasBatch) {
      const batchResults: Array<{ name: string; columns: string[]; rows: Array<Record<string, unknown>>; rowCount: number; error?: string }> = [];
      const list = (args.queries as Array<Record<string, unknown>>).slice(0, 20);
      for (let i = 0; i < list.length; i++) {
        const item = list[i] || {};
        const label = String(item.name || item.title || ("查询" + (i + 1)));
        try {
          const q = assertReadOnlySql(item.sql);
          const rawRows = db.prepare("SELECT * FROM (" + q + ") LIMIT " + limit).all() as any[];
          const cols = rawRows.length ? Object.keys(rawRows[0]) : [];
          const cleanRows = rawRows.map((r) => { const o: Record<string, unknown> = {}; for (const k of cols) { const v = r[k]; o[k] = typeof v === "bigint" ? Number(v) : v; } return o; });
          batchResults.push({ name: label, columns: cols, rows: cleanRows, rowCount: cleanRows.length });
        } catch (e) {
          batchResults.push({ name: label, columns: [], rows: [], rowCount: 0, error: String((e as Error)?.message || e).slice(0, 180) });
        }
      }
      return { mode: "sql", sourceId: cfg.id, sourceName: cfg.name, kind: cfg.kind, tablesLoaded, rows: [], batchResults };
    }
    const wrapped = "SELECT * FROM (" + sql + ") LIMIT " + limit;
    let outRows: any[] = [];
    try {
      outRows = db.prepare(wrapped).all();
    } catch (e) {
      return { mode: "sql", sourceId: cfg.id, sourceName: cfg.name, kind: cfg.kind, tablesLoaded, error: "SQL 执行报错: " + String((e as Error).message).slice(0, 200) + "（请对照上方 tablesLoaded 的 sqlNames 与 columns 调整表名/列名后重试）" };
    }
    const cols = outRows.length ? Object.keys(outRows[0]) : [];
    const cleanRows = outRows.map((r) => { const o: Record<string, unknown> = {}; for (const k of cols) { const v = r[k]; o[k] = typeof v === "bigint" ? Number(v) : v; } return o; });
    return { mode: "sql", sourceId: cfg.id, sourceName: cfg.name, kind: cfg.kind, tablesLoaded, columns: cols, rows: cleanRows, rowCount: cleanRows.length, truncated: cleanRows.length >= limit };
  } finally {
    try { db.close(); } catch { }
  }
}

function mdEscape(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.split("|").join("\\|").split("\n").join(" ").slice(0, 120);
}

function renderTable(rows: Array<Record<string, unknown>>, colsHint?: string[]): string {
  const cols = colsHint && colsHint.length ? colsHint : Array.from(new Set(rows.flatMap((r) => Object.keys(r || {})))).slice(0, 12);
  if (!cols.length || !rows.length) return "（无数据行）";
  const head = "| " + cols.join(" | ") + " |";
  const sep = "| " + cols.map(() => "---").join(" | ") + " |";
  const body = rows.map((r) => "| " + cols.map((c) => mdEscape(r[c])).join(" | ") + " |");
  return [head, sep, ...body].join("\n");
}

export function makeQueryTool(deps: { store: DataVoiceStore; tenant: string }) {
  return {
    name: "datavoice_query",
    description: "直接读取 data-voice 数据源的真实数据行或执行只读 SQL 分析（首选取数工具）。当用户 @ 了数据源/表或询问某源数据时首选它，无需先调 list_tables/read_profile，不要用 bash 搜文件或猜命令行。不传 sql/queries 返回各表真实样本行（一次已含全部表样本，无需再按 tableId 重复拉）；做多个维度统计时优先用 queries 数组一次提交多条只读 SELECT（一次工具调用返回全部统计结果，避免拆成十几次查询刷屏）；也可用单条 sql（支持跨表 JOIN/GROUP BY）。密码凭据由插件自动处理。",
    parameters: {
      type: "object",
      properties: {
        sourceId: { type: "string", description: "数据源 id（取自 @ 引用标签的 sourceId 属性，如 demo、desktop-samples）" },
        tableId: { type: "string", description: "可选：指定单张表的 tableId" },
        tables: { type: "array", items: { type: "string" }, description: "可选：指定多张表的 tableId 列表" },
        sql: { type: "string", description: "可选：单条只读 SELECT/WITH SQL（支持跨表 JOIN、GROUP BY 聚合；含点号或特殊字符的表名/列名用双引号包裹，参考返回中的 sqlNames 与 columns）" },
        queries: { type: "array", items: { type: "object", properties: { name: { type: "string", description: "统计项名称，如 大区成交额" }, sql: { type: "string", description: "只读 SELECT/WITH SQL" } }, required: ["sql"], additionalProperties: false }, description: "可选（多维统计首选）：一次提交多条只读 SELECT（最多 20 条），在同一份全量载入内存表上执行并一次返回所有结果表，避免发起十几次单独工具调用" },
        limit: { type: "number", description: "可选：返回行数上限，默认 50，最大 500" },
        maxRows: { type: "number", description: "可选：SQL 模式下每张表载入内存参与计算的行数上限，默认 2000，最大 5000" },
      },
      required: ["sourceId"],
      additionalProperties: false,
    },
    output: {
      schema: { type: "object", properties: {}, additionalProperties: true },
      render: (_args: unknown, value: unknown) => {
        const v = value as QueryResult;
        const lines: string[] = ["数据源: " + v.sourceName + "（id=" + v.sourceId + "，类型=" + v.kind + "）"];
        if (v.mode === "sql") {
          if (v.tablesLoaded && v.tablesLoaded.length) {
            lines.push("已载入可查询表（SQL 中用 sqlNames 引用）：");
            for (const t of v.tablesLoaded) lines.push("- 原表 " + t.table + " → sqlNames=" + JSON.stringify(t.sqlNames) + "，已载入 " + t.loadedRows + " 行，列=" + t.columns.slice(0, 16).join(", "));
          }
          if (v.batchResults) {
            for (const b of v.batchResults) {
              lines.push("");
              lines.push("### 统计项: " + b.name + (b.error ? "（执行失败: " + b.error + "）" : "（" + b.rowCount + " 行）"));
              if (!b.error) lines.push(renderTable(b.rows, b.columns));
            }
          } else if (v.error) {
            lines.push("");
            lines.push("执行未成功：" + v.error);
          } else {
            lines.push("");
            lines.push("查询结果：返回 " + (v.rowCount ?? 0) + " 行" + (v.truncated ? "（已达返回上限，可加 LIMIT 或过滤条件缩小）" : "") + "：");
            lines.push(renderTable(v.rows || [], v.columns));
          }
        } else {
          const gs = v.groupedSamples;
          if (gs && gs.length > 1) {
            for (const g of gs) {
              lines.push("");
              lines.push("### 表: " + g.table + "（" + g.rows.length + " 行样本，列: " + g.columns.join(", ") + "）");
              lines.push(renderTable(g.rows, g.columns));
            }
          } else {
            const t0 = (v.tablesLoaded || [])[0];
            lines.push("表 " + (t0?.table || "") + " 的真实样本（列：" + (t0?.columns || []).slice(0, 20).join(", ") + "），共 " + (v.rows?.length || 0) + " 行：");
            lines.push(renderTable(v.rows || [], v.columns));
          }
        }
        return [{ type: "text" as const, text: lines.join("\n") }];
      },
    },
    async execute(args: any) {
      return querySourceData({ store: deps.store, tenant: deps.tenant }, args || {});
    },
  };
}
