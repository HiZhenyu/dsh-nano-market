// 共享底层工具：SQL 只读安全校验、标识符白名单与转义、统一列类型映射、无损 JSON 清洗、预览行清洗与表格渲染。
// 只在此定义一次，供适配器、查询工具、预览构建、引用上下文注入共同复用（消除多套重复实现）。
import { DataVoiceError, type SourceKind } from "./types.js";

export const SOURCE_KINDS: readonly SourceKind[] = [
  'demo', 'local', 'sqlite', 'pg', 'mysql', 'clickhouse', 'bq', 'lark-base', 'lark-sheet', 'gws-sheet',
];

export const KIND_LABEL: Record<string, string> = {
  demo: '示例数据', local: '本地文件 / 文件夹', sqlite: 'SQLite 数据库', pg: 'PostgreSQL 数据库',
  mysql: 'MySQL / MariaDB 数据库', clickhouse: 'ClickHouse 数据库', bq: 'BigQuery 数据仓库',
  'lark-sheet': '飞书电子表格', 'lark-base': '飞书多维表格', 'gws-sheet': 'Google 表格',
};

export function clampLimit(n: unknown, fallback = 50, max = 2000): number {
  if (n === undefined || n === null || n === '') return fallback;
  const v = Math.trunc(Number(n));
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.min(max, v);
}

/** 数据库标识符安全校验（库名/表名单段）：拒绝空值、控制字符、分号及 '..' 逃逸段。 */
function assertIdentPart(name: unknown, label = '标识符'): string {
  const s = String(name ?? '');
  const hasCtrl = Array.from(s).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
  if (!s || s.length > 128 || s === '.' || s === '..' || s.includes('..') || s.includes(';') || hasCtrl) {
    throw new DataVoiceError('bad-table', label + ' 不合法: ' + JSON.stringify(s).slice(0, 80));
  }
  return s;
}

export function quoteIdent(name: string): string {
  return '"' + assertIdentPart(name, '标识符').split('"').join('""') + '"';
}

const BT = String.fromCharCode(96);

/** 将数据库列类型归一化为通用逻辑类型（int/float/bool/date/string）。 */
export function mapColumnType(rawType: string, columnType = ''): string {
  const t = String(rawType || '').replace(/^Nullable\(/i, '').replace(/\)$/, '').toUpperCase().trim();
  const full = String(columnType || '').toLowerCase();
  if (t === 'TINYINT' && full.startsWith('tinyint(1)')) return 'bool';
  if (['BOOL', 'BOOLEAN'].includes(t)) return 'bool';
  if (/^(INT|INTEGER|BIGINT|SMALLINT|TINYINT|MEDIUMINT|INT64|INTEGER64|UINT\d+|INT8|INT16|INT32|YEAR)\b/.test(t)) return 'int';
  if (/^(FLOAT|DOUBLE|REAL|FLOAT64|NUMERIC|DECIMAL|BIGNUMERIC)\b/.test(t)) return 'float';
  if (/^(DATE|DATETIME|TIMESTAMP|TIME)\b/.test(t)) return 'date';
  return 'string';
}

/** 深度清洗为 lossless JSON：undefined/NaN/Infinity→null、bigint→number、Date→ISO 串、循环引用→"[Circular]"。 */
export function toLossless(v: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v !== 'object') return String(v);
  if (seen.has(v as object)) return '[Circular]';
  seen.add(v as object);
  if (Array.isArray(v)) {
    const arr = depth < 10 ? v.map((x) => toLossless(x, depth + 1, seen)) : [];
    seen.delete(v as object);
    return arr;
  }
  const o: Record<string, unknown> = {};
  if (depth < 10) {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) o[k] = toLossless(val, depth + 1, seen);
  }
  seen.delete(v as object);
  return o;
}

/** 预览行清洗：限制行数、转为纯 JSON 安全值、单元格字符串截断 80 字符。 */
export function sanitizePreviewRows(rows: Array<Record<string, unknown>>, maxRows = 5): Array<Record<string, unknown>> {
  if (!Array.isArray(rows)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const r of rows.slice(0, maxRows)) {
    if (!r || typeof r !== 'object') continue;
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(r)) {
      const v = toLossless(val);
      o[k] = (typeof v === 'string') ? v.slice(0, 80) : v;
    }
    out.push(o);
  }
  return out;
}

export function colNamesOf(rows: Array<Record<string, unknown>>, maxCols = 24): string[] {
  return Array.from(new Set(rows.flatMap((r) => (r && typeof r === 'object' ? Object.keys(r) : [])))).slice(0, maxCols);
}

function mdCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(toLossless(v)) : String(v);
  return s.split('|').join('\\|').split('\n').join(' ').replace(/\s+/g, ' ').slice(0, 100);
}

export function renderMarkdownTable(rows: Array<Record<string, unknown>>, colsHint?: string[]): string {
  const cols = colsHint && colsHint.length ? colsHint : colNamesOf(rows, 12);
  if (!cols.length || !rows.length) return '（无数据行）';
  return [
    '| ' + cols.map(mdCell).join(' | ') + ' |',
    '| ' + cols.map(() => '---').join(' | ') + ' |',
    ...rows.map((r) => '| ' + cols.map((c) => mdCell(r[c])).join(' | ') + ' |'),
  ].join('\n');
}

/** 连接参数脱敏：剔除密码/密钥/token 等敏感键，用于快照、预览指纹与工具返回（唯一事实源） */
/** 连接参数脱敏：只剔除真正的密码/密钥类字段（不误伤飞书 spreadsheetToken/appToken 等非敏感文档标识） */
export function sanitizeParamsForSnapshot(params: Record<string, unknown> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (/password|passwd|pwd|secret|access_token|refresh_token|auth_token|private_key|api_key|apikey|credential|^token$/i.test(k)) continue;
    out[k] = String(v);
  }
  return out;
}

interface LexOpts { dialect?: string; keepLength?: boolean; doubleQuoteIsString?: boolean }

/**
 * 统一 SQL 词法扫描器（按方言区分注释与运算符）：
 * - # 仅在 MySQL（dialect === "mysql"）下视为行注释；PG 中 # 是合法的 JSON 路径/位运算运算符，绝不可当注释吞行！
 * - -- 注释：MySQL 要求 -- 后必须跟空白/控制符（--1 是减号减负一）；PG/SQLite/CH/BQ 标准 SQL 中 -- 无需空格。
 * - 未闭合字符串、美元引用或块注释、嵌套块注释直接抛 bad-sql（杜绝未闭合或方言差异吞掉后续写操作）。
 */
function lexSql(sql: string, opts: LexOpts = {}): string {
  const dialect = opts.dialect || "";
  const isMySQL = dialect === "mysql";
  const keepLength = !!opts.keepLength;
  const doubleQuoteIsString = !!opts.doubleQuoteIsString;
  let out = "";
  let i = 0;
  const n = sql.length;
  const pushBlank = (ch: string) => { out += keepLength ? ch : " "; };
  while (i < n) {
    const ch = sql[i], next = sql[i + 1];
    const isDashComment = ch === "-" && next === "-" && (!isMySQL || i + 2 >= n || /[\s\x00-\x1f]/.test(sql[i + 2]));
    const isHashComment = ch === "#" && (isMySQL || dialect === "bq");
    if (isDashComment || isHashComment) {
      while (i < n && sql[i] !== String.fromCharCode(10)) { pushBlank(" "); i++; }
      continue;
    }
    if (ch === "/" && next === "*") {
      // 禁止嵌套块注释：保证 PG 与 MySQL/SQLite 注释闭合边界 100% 一致
      i += 2;
      pushBlank(" "); pushBlank(" ");
      let closed = false;
      while (i < n) {
        if (sql[i] === "/" && sql[i + 1] === "*") throw new DataVoiceError("bad-sql", "SQL 不允许嵌套块注释");
        if (sql[i] === "*" && sql[i + 1] === "/") { pushBlank(" "); pushBlank(" "); i += 2; closed = true; break; }
        pushBlank(sql[i] === "\n" ? "\n" : " "); i++;
      }
      if (!closed) throw new DataVoiceError("bad-sql", "SQL 含未闭合块注释");
      continue;
    }
    if (ch === "\x27") {
      out += keepLength ? "\x27" : "''";
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === "\x27") {
          if (sql[i + 1] === "\x27") { out += keepLength ? "  " : ""; i += 2; continue; }
          out += keepLength ? "\x27" : ""; i++; closed = true; break;
        }
        out += keepLength ? (sql[i] === "\n" ? "\n" : " ") : ""; i++;
      }
      if (!closed) throw new DataVoiceError("bad-sql", "SQL 含未闭合的单引号字符串");
      continue;
    }
    if (ch === "\x22" || ch === BT) {
      const keepContent = keepLength && !(ch === "\x22" && doubleQuoteIsString);
      out += keepLength ? ch : "id";
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) { out += keepContent ? ch + ch : (keepLength ? "  " : ""); i += 2; continue; }
          out += keepLength ? ch : ""; i++; closed = true; break;
        }
        out += keepContent ? sql[i] : (keepLength ? (sql[i] === "\n" ? "\n" : " ") : ""); i++;
      }
      if (!closed) throw new DataVoiceError("bad-sql", "SQL 含未闭合的引号标识符");
      continue;
    }
    if (ch === "$") {
      const m = new RegExp(String.fromCharCode(92) + "$" + "(?:[A-Za-z_][A-Za-z0-9_]*)?" + String.fromCharCode(92) + "$").exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx < 0) throw new DataVoiceError("bad-sql", "SQL 含未闭合的美元引用字符串");
        const seg = sql.slice(i, endIdx + tag.length);
        out += keepLength ? seg.split("").map((c) => (c === "\n" ? "\n" : " ")).join("") : "''";
        i = endIdx + tag.length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

const FORBIDDEN_SQL = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM|MERGE|GRANT|REVOKE|COPY|INTO|OUTFILE|DUMPFILE|EXEC|EXECUTE|CALL|LOAD_EXTENSION|LOAD_FILE|SET|COMMIT|ROLLBACK)\b/i;

/**
 * 严格只读 SQL 校验：按源方言（dialect）准确识别注释（MySQL 的 # 与 -- 空白规则 vs PG 的 # 运算符），
 * 跨方言统一拒绝反斜杠、可执行注释 /*!、嵌套块注释和未闭合字符串，只允许单条 SELECT/WITH。
 */
export function assertReadOnlySql(input: unknown, dialect?: string): string {
  const s = String(input || "").trim().replace(/;+\s*$/, "").trim();
  if (!s) throw new DataVoiceError("bad-sql", "SQL 不能为空");
  if (s.includes(String.fromCharCode(92))) throw new DataVoiceError("bad-sql", "SQL 不允许包含反斜杠转义字符");
  if (s.includes("/*!")) throw new DataVoiceError("bad-sql", "SQL 不允许包含可执行注释（/*!...*/）");
  const code = lexSql(s, { dialect });
  if (!/^\s*(SELECT\b|WITH\b)/i.test(code)) {
    throw new DataVoiceError("bad-sql", "仅支持只读 SELECT 或 WITH 查询，禁止写操作");
  }
  if (code.includes(";")) throw new DataVoiceError("bad-sql", "禁止包含多条 SQL 语句（分号逃逸）");
  if (FORBIDDEN_SQL.test(code)) {
    throw new DataVoiceError("bad-sql", "SQL 含非只读关键字（仅允许 SELECT/WITH 只读查询，禁止 INTO/SET/写表/文件函数）");
  }
  return s;
}

/** 等长遮蔽 SQL 非代码区（保留引号首尾边界，索引与原文一致），供表名定位使用 */
export function maskLiteralsKeepLen(sql: string, opts?: { dialect?: string; doubleQuoteIsString?: boolean }): string {
  return lexSql(sql, { keepLength: true, dialect: opts?.dialect, doubleQuoteIsString: opts?.doubleQuoteIsString });
}

/**
 * 为只读 SQL 追加/收紧返回行数限制：
 * - 双引号内容在扫描中视为非代码（不会把 "LIMIT 5" 字符串或引号内括号误当子句/深度）；
 * - 识别括号深度 0 的顶层 LIMIT n、MySQL 逗号分页 LIMIT offset,count（保留 offset 只收紧 count）以及 LIMIT ALL/FETCH 变体；
 * - 对无法安全改写的 LIMIT/FETCH 变体直接返回原 SQL（调用方统一有 .slice(0, limit) 截断），绝不拼出双 LIMIT 语法错；
 * - CTE 不外包派生表（兼容 MySQL），尾注释移到新 LIMIT 之后避免吞掉 LIMIT 或右括号。
 */
export function wrapSqlWithLimit(cleanSql: string, limit: number, dialect?: string): string {
  const n = Math.max(1, Math.min(2000, Math.trunc(limit) || 50));
  const clean = cleanSql.trim().replace(/;+\s*$/, "").trim();
  const masked = maskLiteralsKeepLen(clean, { dialect, doubleQuoteIsString: true });
  const depths: number[] = new Array(masked.length);
  let depth = 0;
  for (let i = 0; i < masked.length; i++) { depths[i] = depth; if (masked[i] === "(") depth++; else if (masked[i] === ")") depth = Math.max(0, depth - 1); }
  const kwRe = /\b(LIMIT|FETCH)\b/gi;
  let km: RegExpExecArray | null = null;
  while ((km = kwRe.exec(masked)) !== null) {
    if (depths[km.index] !== 0) continue;
    if (km[1].toUpperCase() === "FETCH") return clean; // FETCH FIRST ... 交由调用方 slice 截断
    const rest = masked.slice(km.index);
    const commaLim = /^LIMIT\s+(\d+)\s*,\s*(\d+)/i.exec(rest);
    if (commaLim) {
      // MySQL LIMIT offset, count：保留 offset，只收紧 count
      const cnt = Number(commaLim[2]);
      if (cnt <= n) return clean;
      const countStart = km.index + commaLim[0].lastIndexOf(commaLim[2]);
      return clean.slice(0, countStart) + String(n) + clean.slice(countStart + commaLim[2].length);
    }
    const numLim = /^LIMIT\s+(\d+)/i.exec(rest);
    if (numLim) {
      const num = Number(numLim[1]);
      if (num <= n) return clean;
      const numStart = km.index + numLim[0].length - numLim[1].length;
      return clean.slice(0, numStart) + String(n) + clean.slice(numStart + numLim[1].length);
    }
    return clean; // LIMIT ALL 或其它表达式：原样返回由调用方 slice 截断
  }
  let lastCode = masked.length - 1;
  while (lastCode >= 0 && /\s/.test(masked[lastCode])) lastCode--;
  const body = clean.slice(0, lastCode + 1);
  const tail = clean.slice(lastCode + 1);
  const hasTail = tail.trim().length > 0;
  const isCte = /^\s*WITH\b/i.test(masked);
  if (isCte) return body + (hasTail ? "\nLIMIT " + n + "\n" + tail : " LIMIT " + n);
  return "SELECT * FROM (" + body + ") AS _dv_sub LIMIT " + n + (hasTail ? "\n" + tail : "");
}
