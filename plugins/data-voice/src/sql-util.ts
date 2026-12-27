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
export function assertIdentPart(name: unknown, label = '标识符'): string {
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
export function quoteBacktick(name: string): string {
  return BT + assertIdentPart(name, '标识符').split(BT).join(BT + BT) + BT;
}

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

/** 屏蔽 SQL 中的字符串字面量、双引号/反引号标识符、行注释 -- 与块注释（供只读关键字检测，避免字符串内容误报与注释隐藏绕过）。 */
export function maskSqlNonCode(sql: string): string {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === BT) {
      const quote = ch;
      i++;
      while (i < n) {
        if (sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      out += ch === "'" ? ' "" ' : ' ' + quote + quote + ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const FORBIDDEN_SQL = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM|MERGE|GRANT|REVOKE|COPY|INTO|OUTFILE|DUMPFILE|EXEC|EXECUTE|CALL|LOAD_EXTENSION|LOAD_FILE)\b/i;

/** 严格只读 SQL 校验：仅允许单条 SELECT/WITH，屏蔽注释与字符串后检测多语句分号与写/文件/执行类关键字。 */
export function assertReadOnlySql(input: unknown): string {
  const s = String(input || '').trim().replace(/;+\s*$/, '').trim();
  if (!s) throw new DataVoiceError('bad-sql', 'SQL 不能为空');
  const code = maskSqlNonCode(s);
  if (!/^\s*(SELECT\b|WITH\b)/i.test(code)) {
    throw new DataVoiceError('bad-sql', '仅支持只读 SELECT 或 WITH 查询，禁止写操作');
  }
  if (code.includes(';')) throw new DataVoiceError('bad-sql', '禁止包含多条 SQL 语句（分号逃逸）');
  if (FORBIDDEN_SQL.test(code)) {
    throw new DataVoiceError('bad-sql', 'SQL 含非只读关键字（仅允许 SELECT/WITH 只读查询，禁止 INTO/写表/文件函数）');
  }
  return s;
}
