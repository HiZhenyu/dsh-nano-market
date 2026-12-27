import type { SourceConfig, SourceKind } from './types.js';
import { getAdapter } from './adapters/contract.js';
import { KIND_LABEL, sanitizePreviewRows, colNamesOf } from './sql-util.js';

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
}

export interface CandidatePreview {
  key: string;
  ok: boolean;
  kind: SourceKind;
  typeLabel: string;
  totalTables: number;
  tables: CandidatePreviewTable[];
  truncated?: boolean;
  error?: string;
  code?: string;
  updatedAt: string;
}

export function candidatePreviewKey(kind: string, params: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(params || {}).sort()) sorted[k] = params[k];
  return JSON.stringify({ kind, params: sorted });
}

export async function buildCandidatePreview(kind: SourceKind, params: Record<string, string>): Promise<CandidatePreview> {
  const key = candidatePreviewKey(kind, params);
  const typeLabel = KIND_LABEL[kind] || String(kind);
  const now = new Date().toISOString();
  const cfg: SourceConfig = { id: 'preview-cand', kind, name: typeLabel, visibility: 'personal', owner: 'preview', params, createdAt: now };
  try {
    const adapter = getAdapter(kind);
    const refs = await adapter.listTables(cfg);
    const slice = refs.slice(0, 6);
    // 3 并发限流拉样本，避免触发云端 API 限流
    const tables: CandidatePreviewTable[] = new Array(slice.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < slice.length) {
        const idx = cursor++;
        const ref = slice[idx];
        const rows = await adapter.sampleRows(cfg, ref.tableId, 5).catch(() => []);
        const cleanRows = sanitizePreviewRows(rows, 5);
        const schema = cleanRows.length ? null : await adapter.describeSchema(cfg, ref.tableId).catch(() => null);
        const columns = cleanRows.length ? colNamesOf(cleanRows) : (schema ? schema.columns.map((c) => c.name).slice(0, 24) : []);
        tables[idx] = { tableId: ref.tableId, displayName: ref.displayName || ref.tableId, columns, sampleRows: cleanRows };
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return { key, ok: true, kind, typeLabel, totalTables: refs.length, tables, ...(refs.length > 6 ? { truncated: true } : {}), updatedAt: now };
  } catch (e) {
    const ex = e as { code?: string; message?: string };
    return { key, ok: false, kind, typeLabel, totalTables: 0, tables: [], error: String(ex?.message || e).slice(0, 260), ...(ex?.code ? { code: ex.code } : {}), updatedAt: now };
  }
}
