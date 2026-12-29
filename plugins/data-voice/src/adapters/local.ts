// local 适配器：文件夹/文件（CSV/TSV/JSON/JSONL/Excel xlsx,xls/Parquet）。Excel 经 SheetJS、Parquet 经 hyparquet（均 MIT 许可）零外部命令读取。
// 行为契约：
//   listTables：遍历 params.rootPath（单文件或一层目录），扩展名白名单 .csv/.tsv/.json/.jsonl；
//     TXT/MD 等非结构化不作为数据源（设计 §15）；tableId = 相对路径去扩展名（/ → __）
//   describeSchema：CSV/TSV 首行表头 + 前 20 行类型推断（int/float/bool/string/date）；
//     JSON 数组取首对象键；JSONL 逐行取并集键
import { readFile, readdir, stat, realpath } from 'node:fs/promises';
import path from 'node:path';

// SheetJS xlsx（Apache-2.0）：读取 .xlsx / .xls 首个工作表
interface SheetWorkbook { SheetNames: string[]; Sheets: Record<string, unknown>; }
interface XlsxMod {
  read(data: Buffer, opts: { type: 'buffer'; cellDates: boolean }): SheetWorkbook;
  utils: { sheet_to_json(ws: unknown, opts: { defval: null; raw: boolean }): Array<Record<string, unknown>> };
}
function xlsxMod(): XlsxMod { return loadOptionalSync('xlsx') as XlsxMod; }

function sheetVal(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return v;
}

async function readSheetRecords(file: string): Promise<Array<Record<string, unknown>>> {
  try {
    const XLSX = xlsxMod();
    const wb = XLSX.read(await readFile(file), { type: 'buffer', cellDates: true });
    if (!wb.SheetNames.length) throw new Error('工作簿无工作表');
    const ws = wb.Sheets[wb.SheetNames[0]];
    const raw = XLSX.utils.sheet_to_json(ws, { defval: null, raw: true });
    return raw.map((r) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) out[k] = sheetVal(v);
      return out;
    });
  } catch (error) {
    if ((error as { code?: string })?.code === 'optional-dep-missing') throw error;
    throw new DataVoiceError('bad-data', 'Excel 文件读取失败（非有效 xlsx/xls 或无数据）: ' + path.basename(file) + '（' + (error as Error).message + '）');
  }
}
import { DataVoiceError, type ColumnSchema, type SourceConfig, type TableRef } from '../types.js';
import { loadOptionalSync, loadOptionalAsync } from '../optional-deps.js';
import type { DataAdapter } from './contract.js';

const TABLE_EXTS: readonly string[] = ['csv', 'tsv', 'json', 'jsonl', 'xlsx', 'xls', 'parquet'];
const MAX_PROBE_ROWS = 20;    // 类型推断只看前 20 行
const MAX_SAMPLE_ROWS = 2000;  // 设计 §15：查询结果上限 2000 行

const RE_INT = /^-?[0-9]+$/;
const RE_FLOAT = /^-?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?$/;
const RE_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}([ T][0-9]{2}:[0-9]{2}(:[0-9]{2})?)?$/;

function rootOf(cfg: SourceConfig): string {
  const root = cfg?.params?.rootPath;
  if (typeof root !== 'string' || root.trim() === '') {
    throw new DataVoiceError('missing-param', 'local 源缺 params.rootPath（文件夹或文件路径）');
  }
  return root;
}

function tableIdOf(relNoExt: string): string {
  return relNoExt.split(path.sep).join('__');
}

// 带引号的最小 CSV/TSV 解析（双引号字段、"" 转义、CRLF）
function parseDelimited(text: string, delim: string): string[][] {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // 去 UTF-8 BOM（Excel 导出的 CSV 常带 BOM）
  const rows: string[][] = [];
  let cur: string[] = [];
  let field = '';
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === delim) { cur.push(field); field = ''; }
    else if (ch === '\n') { cur.push(field); rows.push(cur); cur = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field !== '' || cur.length > 0) { cur.push(field); rows.push(cur); }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
}

/** 列类型推断：前 20 行非空值全 int → int；int/float 混合 → float；全 true/false → bool；
 *  全日期字面量 → date；其余 → string（脏值把列降级为 string）。空值集合 → string。 */
function inferColumnType(values: string[]): string {
  const present = values.map((v) => v.trim()).filter((v) => v !== '');
  if (present.length === 0) return 'string';
  if (present.every((v) => RE_INT.test(v))) return 'int';
  if (present.every((v) => RE_FLOAT.test(v))) return 'float';
  if (present.every((v) => v === 'true' || v === 'false')) return 'bool';
  if (present.every((v) => RE_DATE.test(v))) return 'date';
  return 'string';
}

async function resolveTableFile(root: string, tableId: string): Promise<string> {
  const st = await stat(root).catch(() => null);
  const candidates: string[] = [];
  const rawTid = String(tableId || '').trim();
  if (!rawTid || rawTid.includes('..') || rawTid.startsWith('/') || rawTid.startsWith('\\') || rawTid.includes('\u0000')) {
    throw new DataVoiceError('bad-table', '表名不合法: ' + tableId);
  }
  if (st?.isFile()) {
    // 单文件源：仅允许该文件自身的表标识（防任意表名探测）
    const baseName = path.basename(root);
    const stem = baseName.slice(0, baseName.length - extOf(baseName).length - 1);
    if (rawTid !== baseName && rawTid !== stem) throw new DataVoiceError('bad-table', '单文件源中不存在表: ' + tableId);
    candidates.push(root);
  } else if (st?.isDirectory()) {
    const rootAbs = path.resolve(root);
    const rootPrefix = rootAbs.endsWith(path.sep) ? rootAbs : rootAbs + path.sep;
    const rel = rawTid.split('__').join(path.sep);
    for (const ext of TABLE_EXTS) {
      const full = path.resolve(rootAbs, rel + '.' + ext);
      // 目录包含硬校验：解析后的绝对路径必须严格位于 root 内部，杜绝任何路径穿越读取源目录外文件
      if (!full.startsWith(rootPrefix)) throw new DataVoiceError('bad-table', '表路径超出数据源目录范围，已拒绝: ' + tableId);
      candidates.push(full);
    }
  }
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  const realPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  for (const c of candidates) {
    const s = await stat(c).catch(() => null);
    if (s?.isFile()) {
      // 软链接越界校验：即使路径字符串在 root 内，若经符号链接解析后指向 root 外部也拒绝读取
      const realFile = await realpath(c).catch(() => '');
      if (st?.isDirectory() && (!realFile || !realFile.startsWith(realPrefix))) {
        throw new DataVoiceError('bad-table', '表路径经符号链接指向数据源目录之外，已拒绝: ' + tableId);
      }
      return realFile || c;
    }
  }
  throw new DataVoiceError('bad-table', '表未找到: ' + tableId);
}

/** 流式读取 CSV/TSV 前 limit+1 条逻辑记录（支持引号内逗号与换行），读满即关闭流，避免大文件全量载入内存 */
async function readDelimitedHead(file: string, delim: string, maxRecords: number): Promise<string[][]> {
  const { createReadStream } = await import("node:fs");
  return new Promise<string[][]>((resolve, reject) => {
    const stream = createReadStream(file, { encoding: "utf8", highWaterMark: 64 * 1024 });
    const out: string[][] = [];
    let cur: string[] = [], field = "", inQuotes = false, firstChunk = true, settled = false, carry = false;
    const finish = () => {
      if (settled) return;
      settled = true; stream.destroy();
      resolve(out.filter((r) => !(r.length === 1 && r[0].trim() === "")));
    };
    const pushField = () => { cur.push(field); field = ""; };
    const pushRow = () => { pushField(); if (cur.length > 1 || (cur.length === 1 && cur[0] !== "")) out.push(cur); cur = []; };
    stream.on("data", (chunk: string) => {
      if (settled) return;
      let s = String(chunk);
      if (firstChunk) { firstChunk = false; if (s.charCodeAt(0) === 0xfeff) s = s.slice(1); }
      let startIdx = 0;
      if (carry) {
        carry = false;
        if (s[0] === String.fromCharCode(34)) { field += String.fromCharCode(34); startIdx = 1; } else inQuotes = false;
      }
      for (let i = startIdx; i < s.length; i++) {
        const c = s[i];
        if (inQuotes) {
          if (c === String.fromCharCode(34)) { if (i === s.length - 1) { carry = true; break; } if (s[i + 1] === String.fromCharCode(34)) { field += String.fromCharCode(34); i++; } else inQuotes = false; }
          else field += c;
        } else if (c === String.fromCharCode(34)) inQuotes = true;
        else if (c === delim) pushField();
        else if (c === "\n" || c === "\r") { if (c === "\r" && i + 1 < s.length && s[i + 1] === "\n") i++; pushRow(); if (out.length >= maxRecords) { finish(); return; } }
        else field += c;
      }
    });
    stream.on("end", () => {
      if (settled) return;
      if (field !== "" || cur.length) pushRow();
      settled = true;
      resolve(out.filter((r) => !(r.length === 1 && r[0].trim() === "")));
    });
    stream.on("error", (e) => { if (!settled) { settled = true; reject(e); } });
  });
}

/** shared：root + tableId → 归一化 ColumnSchema（各库 schema 差异在此归一化，设计 §6）。 */
function extOf(file: string): string {
  return path.extname(file).toLowerCase().replace(/^\./, '');
}

function describeRecords(recs: Array<Record<string, unknown>>, label: string): ColumnSchema {
  if (recs.length === 0) throw new DataVoiceError('bad-data', '表为空或无对象记录: ' + label);
  const keys: string[] = [];
  for (const r of recs) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
  const columns = keys.map((name) => {
    const values = recs.map((r) => (r[name] === undefined || r[name] === null ? '' : String(r[name]))).filter((v) => v !== '');
    const nullable = recs.some((r) => r[name] === undefined || r[name] === null || r[name] === '');
    return { name, type: inferColumnType(values), nullable, ...(values.length > 0 ? { sample: values[0] } : {}) };
  });
  return { columns, probedAt: new Date().toISOString() };
}

async function readParquetRecords(file: string, limit = 2000): Promise<Array<Record<string, unknown>>> {
  try {
    const { asyncBufferFromFile, parquetRead, toJson } = await loadOptionalAsync('hyparquet');
    const buf = await asyncBufferFromFile(file);
    const records: Array<Record<string, unknown>> = [];
    await parquetRead({
      file: buf,
      rowStart: 0,
      rowEnd: Math.min(limit, 2000),
      rowFormat: 'object',
      onComplete: (rows: Array<Record<string, unknown>>) => { records.push(...rows); },
    } as never);
    return records.map((r) => {
      const o: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        const val = toJson(v as never);
        o[k] = val instanceof Date ? val.toISOString() : val;
      }
      return o;
    });
  } catch (error) {
    if ((error as { code?: string })?.code === 'optional-dep-missing') throw error;
    throw new DataVoiceError('bad-data', 'Parquet 文件读取失败: ' + path.basename(file) + '（' + (error as Error).message + '）');
  }
}

/** shared：root（目录或文件）→ 表清单。demo 适配器复用。 */
export async function listTablesInRoot(root: string, cfg: SourceConfig): Promise<TableRef[]> {
  let st;
  try { st = await stat(root); } catch {
    throw new DataVoiceError('bad-path', 'rootPath 不存在或不可读: ' + root);
  }
  const files: string[] = [];
  if (st.isFile()) {
    files.push(root);
  } else if (st.isDirectory()) {
    for (const name of (await readdir(root)).sort()) {
      const p = path.join(root, name);
      const s = await stat(p).catch(() => null);
      if (s?.isFile()) files.push(p); // 只看一层目录下的文件
    }
  }
  const refs: TableRef[] = [];
  for (const f of files) {
    const ext = extOf(f);
    if (!TABLE_EXTS.includes(ext)) continue; // TXT/MD 等非结构化不作为数据源（§15）
    const relNoExt = st.isFile()
      ? path.basename(f, path.extname(f))
      : path.relative(root, f).slice(0, path.relative(root, f).length - path.extname(f).length);
    refs.push({
      sourceId: cfg.id,
      tableId: tableIdOf(relNoExt),
      displayName: path.basename(f, path.extname(f)),
      tags: [], // 一期懒建档；标签登记随档案（§16.3 仅登记不判定）
    });
  }
  return refs;
}

export async function describeTableInRoot(root: string, _cfg: SourceConfig, tableId: string): Promise<ColumnSchema> {
  const file = await resolveTableFile(root, tableId);
  const ext = extOf(file);
  const probedAt = new Date().toISOString();
  if (ext === 'csv' || ext === 'tsv') {
    const text = await readFile(file, 'utf8');
    const rows = parseDelimited(text, ext === 'tsv' ? '\t' : ',');
    if (rows.length === 0) throw new DataVoiceError('bad-data', '表为空（无表头）: ' + tableId);
    const header = rows[0].map((h) => h.trim());
    const probe = rows.slice(1, 1 + MAX_PROBE_ROWS);
    const columns = header.map((name, i) => {
      const values = probe.map((r) => (r[i] ?? '').trim());
      const nonEmpty = values.filter((v) => v !== '');
      return {
        name,
        type: inferColumnType(values),
        nullable: values.some((v) => v === ''),
        ...(nonEmpty.length > 0 ? { sample: nonEmpty[0] } : {}),
      };
    });
    return { columns, probedAt };
  }
  if (ext === 'json') {
    let data: unknown;
    try { data = JSON.parse(await readFile(file, 'utf8')); }
    catch { throw new DataVoiceError('bad-data', 'JSON 解析失败: ' + tableId); }
    if (!Array.isArray(data)) throw new DataVoiceError('bad-data', 'JSON 源须为对象数组: ' + tableId);
    return describeRecords(data.slice(0, MAX_PROBE_ROWS).filter((r) => r && typeof r === 'object' && !Array.isArray(r)) as Array<Record<string, unknown>>, tableId);
  }
  if (ext === 'jsonl') {
    const recs: Array<Record<string, unknown>> = [];
    for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      if (recs.length >= MAX_PROBE_ROWS) break;
      try {
        const parsed: unknown = JSON.parse(t);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        recs.push(parsed as Record<string, unknown>);
      } catch {
        throw new DataVoiceError('bad-data', 'JSONL 行非法: ' + t.slice(0, 60));
      }
    }
    return describeRecords(recs, tableId);
  }
  if (ext === 'xlsx' || ext === 'xls') return describeRecords((await readSheetRecords(file)).slice(0, MAX_PROBE_ROWS), tableId);
  if (ext === 'parquet') return describeRecords((await readParquetRecords(file, MAX_PROBE_ROWS)), tableId);
  throw new DataVoiceError('bad-table', '不支持的表扩展名: ' + ext);
}

/** shared：root + tableId → 前 n 行（n 截断；上限 2000；n<=0 空）。CSV/TSV 值保持原样字符串。 */
export async function sampleTableInRoot(root: string, _cfg: SourceConfig, tableId: string, n: number): Promise<Record<string, unknown>[]> {
  if (!Number.isFinite(n) || n <= 0) return [];
  const limit = Math.min(Math.trunc(n), MAX_SAMPLE_ROWS);
  const file = await resolveTableFile(root, tableId);
  const ext = extOf(file);
  if (ext === 'csv' || ext === 'tsv') {
    const rows = await readDelimitedHead(file, ext === 'tsv' ? '\t' : ',', limit + 1);
    if (rows.length === 0) return [];
    const header = rows[0].map((h) => h.trim());
    return rows.slice(1, 1 + limit).map((r) => {
      const out: Record<string, unknown> = {};
      header.forEach((h, i) => { out[h] = r[i] ?? ''; });
      return out;
    });
  }
  if (ext === 'json') {
    const data: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(data)) throw new DataVoiceError('bad-data', 'JSON 源须为对象数组: ' + tableId);
    return (data as Record<string, unknown>[]).filter((r) => r && typeof r === 'object').slice(0, limit);
  }
  if (ext === 'jsonl') {
    const out: Record<string, unknown>[] = [];
    for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      if (out.length >= limit) break;
      out.push(JSON.parse(t) as Record<string, unknown>);
    }
    return out;
  }
  if (ext === 'xlsx' || ext === 'xls') {
    return (await readSheetRecords(file)).slice(0, limit);
  }
  if (ext === 'parquet') {
    return (await readParquetRecords(file, limit)).slice(0, limit);
  }
  throw new DataVoiceError('bad-table', '不支持的表扩展名: ' + ext);
}

export const localAdapter: DataAdapter = {
  kind: 'local',
  auth: 'file-picker', // 文件选择器 → 路径引用（凭据路径之一，设计 §8）
  prerequisites: [],   // 零依赖源
  listTables: (cfg) => listTablesInRoot(rootOf(cfg), cfg),
  describeSchema: (cfg, tableId) => describeTableInRoot(rootOf(cfg), cfg, tableId),
  sampleRows: (cfg, tableId, n) => sampleTableInRoot(rootOf(cfg), cfg, tableId, n),
};
