// 数据源引用的宿主端上下文自动展开（完全对齐 DSH 原生 @session 的 agent/pre-step 机制）。
// 用户在输入框 @ 数据源后，codec.serialize 只产生简洁的 <data_source .../> 标记；
// 本模块在 agent/pre-step 阶段由插件后端直接读好该源的表结构与真实数据样本，
// 紧跟用户消息注入一条只读上下文消息（role=user, source.kind=plugin:data-voice），
// 因此模型收到消息时数据已在眼前——常规「这是啥数据、分析一下」无需任何工具调用！
import type { SourceConfig } from "./types.js";
import type { DataVoiceStore } from "./store.js";
import { getAdapter } from "./adapters/contract.js";
import { toLossless } from "./query-tool.js";

export interface ParsedRef { sourceId: string; tableId?: string; label: string }

function attrOf(head: string, key: string): string {
  const m = head.match(new RegExp(key + '="([^"]*)"'));
  return m ? m[1].split("&quot;").join('"').split("&amp;").join("&").split("&lt;").join("<").split("&gt;").join(">") : "";
}

/** 提取文本中的 <data_source .../> 引用；cleanText 把标签替换为普通可读的 @名称（后续 step 不再重复展开，跟官方 session-reference 同理）。 */
export function extractDataSourceRefs(text: string): { cleanText: string; refs: ParsedRef[] } {
  const s = String(text || "");
  if (!s.includes("<data_source")) return { cleanText: s, refs: [] };
  const refs: ParsedRef[] = [];
  let out = "";
  let pos = 0;
  while (pos < s.length) {
    const idx = s.indexOf("<data_source ", pos);
    if (idx < 0) { out += s.slice(pos); break; }
    out += s.slice(pos, idx);
    const gt = s.indexOf(">", idx);
    if (gt < 0) { out += s.slice(idx); break; }
    let end = gt + 1;
    if (s[gt - 1] !== "/") {
      const ci = s.indexOf("</data_source>", gt);
      end = ci >= 0 ? ci + "</data_source>".length : gt + 1;
    }
    const head = s.slice(idx, gt + 1);
    const sid = attrOf(head, "sourceId") || (attrOf(head, "ref").replace(/^src:/, ""));
    const tid = attrOf(head, "tableId");
    const label = attrOf(head, "label") || sid;
    if (sid) {
      refs.push({ sourceId: sid, ...(tid ? { tableId: tid } : {}), label });
      out += "@" + label;
    } else {
      out += s.slice(idx, end);
    }
    pos = end;
  }
  return { cleanText: out, refs };
}

function mdCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = typeof v === "object" ? JSON.stringify(toLossless(v)) : String(v);
  return s.split("|").join("\\|").split("\n").join(" ").replace(/\s+/g, " ").slice(0, 80);
}

function formatRowsTable(rows: Array<Record<string, unknown>>): string {
  if (!rows.length) return "（该表暂无数据行）";
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r)))).slice(0, 20);
  return [
    "| " + cols.map(mdCell).join(" | ") + " |",
    "| " + cols.map(() => "---").join(" | ") + " |",
    ...rows.map((r) => "| " + cols.map((c) => mdCell(r[c])).join(" | ") + " |"),
  ].join("\n");
}

function targetSummary(cfg: SourceConfig): string {
  const p = (cfg.params || {}) as Record<string, string>;
  if (cfg.kind === "local") return "本地路径: " + String(p.rootPath || "");
  if (cfg.kind === "sqlite") return "SQLite 文件: " + String(p.dbPath || "");
  if (cfg.kind === "pg" || cfg.kind === "mysql" || cfg.kind === "clickhouse") return "服务器: " + String(p.host || "127.0.0.1") + ":" + String(p.port || "") + (p.database ? "/" + p.database : "");
  if (cfg.kind === "bq") return "GCP 项目: " + String(p.projectId || "") + (p.dataset ? "，数据集: " + p.dataset : "");
  if (p.url) return "在线链接: " + String(p.url);
  return "";
}

const KIND_CN: Record<string, string> = {
  demo: "内置示例数据（CSV）", local: "本地文件/文件夹（CSV/Excel/TSV/JSON）", sqlite: "SQLite 数据库", pg: "PostgreSQL 数据库",
  mysql: "MySQL/MariaDB 数据库", clickhouse: "ClickHouse 数据库", bq: "BigQuery 云数仓", "lark-sheet": "飞书在线电子表格",
  "lark-base": "飞书多维表格", "gws-sheet": "Google 在线表格",
};

/** 由插件后端预读引用源的真实数据样本，生成紧跟用户消息之后的上下文文本（不含任何密码字段）。 */
export async function buildDataSourceContextText(store: DataVoiceStore, refs: ParsedRef[]): Promise<string> {
  const all = await store.listSources();
  // 去重（同源同表只展开一次）
  const uniq: ParsedRef[] = [];
  const seen = new Set<string>();
  for (const r of refs) {
    const k = r.sourceId + "::" + (r.tableId || "");
    if (seen.has(k) || uniq.length >= 3) continue;
    seen.add(k); uniq.push(r);
  }
  const blocks: string[] = [];
  for (const r of uniq) {
    const cfg = all.find((s) => s.id === r.sourceId) || all.find((s) => s.name === r.sourceId);
    if (!cfg) { blocks.push("## 数据源 " + r.sourceId + "：未在注册表中找到"); continue; }
    const adapter = getAdapter(cfg.kind);
    const lines: string[] = [];
    lines.push("## 数据源：" + cfg.name + "（sourceId=" + cfg.id + "）");
    lines.push("类型: " + (KIND_CN[cfg.kind] || cfg.kind) + "（kind=" + cfg.kind + "）" + (targetSummary(cfg) ? "；" + targetSummary(cfg) : ""));
    try {
      if (r.tableId) {
        const rows = await adapter.sampleRows(cfg, r.tableId, 80);
        const cols = Array.from(new Set(rows.flatMap((x) => Object.keys(x || {}))));
        lines.push("目标表: " + r.tableId + "（列: " + cols.join(", ") + "）");
        lines.push("以下是插件预读取的真实数据（最多 80 行，返回 " + rows.length + " 行）：");
        lines.push(formatRowsTable(rows.slice(0, 80)));
      } else {
        const refsList = await adapter.listTables(cfg);
        lines.push("共 " + refsList.length + " 张表。");
        const show = refsList.slice(0, 8);
        for (const t of show) {
          try {
            const rows = await adapter.sampleRows(cfg, t.tableId, 15);
            const cols = Array.from(new Set(rows.flatMap((x) => Object.keys(x || {}))));
            lines.push("");
            lines.push("### 表 " + t.tableId + "（列: " + cols.join(", ") + "；以下为真实样本 " + rows.length + " 行）");
            lines.push(formatRowsTable(rows.slice(0, 15)));
          } catch (e) {
            lines.push("表 " + t.tableId + " 读取样本失败: " + String((e as Error).message).slice(0, 120));
          }
        }
        if (refsList.length > 8) {
          lines.push("");
          lines.push("其余表名: " + refsList.slice(8, 30).map((t) => t.tableId).join(", ") + (refsList.length > 30 ? " 等" : ""));
        }
      }
    } catch (e) {
      lines.push("预读数据时遇到错误（可尝试后续用 datavoice_query 查询）: " + String((e as Error).message).slice(0, 200));
    }
    lines.push("");
    lines.push("提示: 以上真实样本与字段信息已由数说插件直接读取附在上下文中，你可以直接基于这些数据进行分析汇报，无需再调用工具重复拉取样本。仅当需要全量精确统计（样本行数少于全表行数时）或跨表 JOIN 明细计算时，才调用一次只读工具 datavoice_query({ sourceId: \"" + cfg.id + "\", sql 或 queries })（返回结构固定为 results 数组）。");
    blocks.push(lines.join("\n"));
  }
  if (!blocks.length) return "";
  return [
    "## 用户引用的数据源内容快照（数说插件预读取，只读）",
    "",
    "以下是用户通过 @ 引用的数据源实际数据快照，可信来源为数说插件只读适配器：",
    "",
    "<referenced-data-sources>",
    "",
    ...blocks,
    "",
    "</referenced-data-sources>",
  ].join("\n");
}

/** 官方 session-reference 同构的 pre-step 消息展开：替换原消息中的标签为 @名称，并紧跟附加上下文 user 消息（只处理 source.kind==='user'，不重复注入）。 */
export async function expandDataSourceInMessages(messages: any[], store: DataVoiceStore): Promise<any[]> {
  if (!Array.isArray(messages) || !messages.length) return messages;
  const out: any[] = [];
  for (const m of messages) {
    if (!m || !m.source || m.source.kind !== "user" || !Array.isArray(m.content)) {
      out.push(m);
      continue;
    }
    let anyRef = false;
    const pendingRefs: ParsedRef[] = [];
    const newContent = m.content.map((blk: any) => {
      if (!blk || blk.type !== "text" || typeof blk.text !== "string" || !blk.text.includes("<data_source")) return blk;
      const parsed = extractDataSourceRefs(blk.text);
      if (parsed.refs.length) {
        anyRef = true;
        for (const r of parsed.refs) pendingRefs.push(r);
        return { ...blk, text: parsed.cleanText };
      }
      return blk;
    });
    if (!anyRef) { out.push(m); continue; }
    out.push({ ...m, content: newContent });
    try {
      const ctxText = await buildDataSourceContextText(store, pendingRefs);
      if (ctxText) {
        out.push({
          id: (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function" ? globalThis.crypto.randomUUID() : "dv-" + Date.now() + "-" + Math.random().toString(16).slice(2)),
          role: "user",
          source: { kind: "plugin:data-voice", form: "recall" },
          content: [{ type: "text", text: ctxText }],
        });
      }
    } catch { }
  }
  return out;
}
