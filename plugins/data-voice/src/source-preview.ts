import type { SourceConfig, SourceKind } from './types.js';
import { getAdapter } from './adapters/contract.js';
import { KIND_LABEL, sanitizePreviewRows, colNamesOf, sanitizeParamsForSnapshot } from './sql-util.js';

// 表样本预览内存缓存：探查 schema 时顺手填入 5 行样本，snapshot 写入 index.json 直接读取，不重复打源。
const previewCache = new Map<string, Array<Record<string, unknown>>>();
const MAX_PREVIEW_KEYS = 600;

export function setPreview(sourceId: string, tableId: string, rows: Array<Record<string, unknown>>): void {
  const key = sourceId + '\u0000' + tableId;
  if (previewCache.size >= MAX_PREVIEW_KEYS && !previewCache.has(key)) {
    const first = previewCache.keys().next();
    if (!first.done) previewCache.delete(first.value);
  }
  previewCache.set(key, rows);
}

export function getPreview(sourceId: string, tableId: string): Array<Record<string, unknown>> | undefined {
  return previewCache.get(sourceId + '\u0000' + tableId);
}

export { sanitizePreviewRows };

export interface CandidatePreviewTable {
  tableId: string;
  displayName: string;
  columns: string[];
  sampleRows: Array<Record<string, unknown>>;
  error?: string;
}

export interface CandidatePreview {
  key: string;
  ok: boolean;
  kind: SourceKind;
  typeLabel: string;
  totalTables: number;
  /** 首屏默认带样本的表（最多前 6 张）+ 用户点选后按需补进来的样本 */
  tables: CandidatePreviewTable[];
  /** 源内全部表名轻量清单（最多 1000 张），供前端完整搜索、滚动与勾选 */
  allTables?: Array<{ tableId: string; displayName: string }>;
  allTablesTruncated?: boolean;
  /** 最近一次按需单表拉取的结果（含 error 时前端展示重试提示） */
  lastLoadedTable?: CandidatePreviewTable;
  truncated?: boolean;
  error?: string;
  code?: string;
  updatedAt: string;
}

export function candidatePreviewKey(kind: string, params: Record<string, unknown>): string {
  // 指纹只做候选匹配用，绝不包含 password/secret/token 等敏感值（该 key 会写入 index.json 与前端缓存）
  const cleanParams = sanitizeParamsForSnapshot(params || {});
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(cleanParams).sort()) sorted[k] = cleanParams[k];
  return JSON.stringify({ kind, params: sorted });
}

async function sampleOneForPreview(adapter: ReturnType<typeof getAdapter>, cfg: SourceConfig, tableId: string, displayName: string, keepError: boolean): Promise<CandidatePreviewTable> {
  let sampleErr = '';
  let rows: Array<Record<string, unknown>> = [];
  try { rows = await adapter.sampleRows(cfg, tableId, 5); } catch (e) { sampleErr = String((e as Error)?.message || e).slice(0, 200); }
  const cleanRows = sanitizePreviewRows(rows, 5);
  const schema = cleanRows.length ? null : await adapter.describeSchema(cfg, tableId).catch(() => null);
  const columns = cleanRows.length ? colNamesOf(cleanRows) : (schema ? schema.columns.map((c) => c.name).slice(0, 60) : []);
  return {
    tableId,
    displayName: displayName || tableId,
    columns,
    sampleRows: cleanRows,
    ...(keepError && sampleErr && cleanRows.length === 0 ? { error: sampleErr } : {}),
  };
}

export async function buildCandidatePreview(kind: SourceKind, params: Record<string, string>): Promise<CandidatePreview> {
  const key = candidatePreviewKey(kind, params);
  const typeLabel = KIND_LABEL[kind] || String(kind);
  const now = new Date().toISOString();
  const cfg: SourceConfig = { id: 'preview-cand', kind, name: typeLabel, visibility: 'personal', owner: 'preview', params, createdAt: now };
  try {
    const adapter = getAdapter(kind);
    const refs = await adapter.listTables(cfg);
    // 1) 全量表名轻量清单：让左侧列表能列出并搜索/勾选全部表（而不是只能看到前 6 张）
    const allTables = refs.slice(0, 1000).map((r) => ({ tableId: r.tableId, displayName: r.displayName || r.tableId }));
    // 2) 首屏样本仍只拉前 6 张（3 并发限流），其它表由用户点击时按需单表拉取，避免大库打爆云端限流
    const slice = refs.slice(0, 6);
    const tables: CandidatePreviewTable[] = new Array(slice.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < slice.length) {
        const idx = cursor++;
        const ref = slice[idx];
        tables[idx] = await sampleOneForPreview(adapter, cfg, ref.tableId, ref.displayName || ref.tableId, false);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return {
      key, ok: true, kind, typeLabel, totalTables: refs.length, tables, allTables,
      ...(refs.length > 1000 ? { allTablesTruncated: true } : {}),
      ...(refs.length > 6 ? { truncated: true } : {}), updatedAt: now,
    };
  } catch (e) {
    const ex = e as { code?: string; message?: string };
    return { key, ok: false, kind, typeLabel, totalTables: 0, tables: [], error: String(ex?.message || e).slice(0, 260), ...(ex?.code ? { code: ex.code } : {}), updatedAt: now };
  }
}

/** 按需单表样本预览：只拉用户点选的那 1 张表的 5 行样本与列结构，返回相同 key 供前端精确匹配当前预览对象 */
export async function buildCandidateTableSample(kind: SourceKind, params: Record<string, string>, tableId: string): Promise<CandidatePreviewTable> {
  const tId = String(tableId || '').trim();
  const cleanId = tId.slice(0, 300);
  if (!tId || tId.length > 300 || /[;\u0000\r\n]/.test(tId)) {
    return { tableId: cleanId, displayName: cleanId, columns: [], sampleRows: [], error: '无效的表名格式' };
  }
  const typeLabel = KIND_LABEL[kind] || String(kind);
  const now = new Date().toISOString();
  const cfg: SourceConfig = { id: 'preview-cand', kind, name: typeLabel, visibility: 'personal', owner: 'preview', params, createdAt: now };
  try {
    const adapter = getAdapter(kind);
    const out = await sampleOneForPreview(adapter, cfg, tId, tId, true);
    return { ...out, tableId: tId, displayName: tId === out.tableId ? out.displayName : out.displayName || tId };
  } catch (e) {
    return { tableId: tId, displayName: tId, columns: [], sampleRows: [], error: String((e as Error)?.message || e).slice(0, 200) };
  }
}
