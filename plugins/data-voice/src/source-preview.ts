import type { SourceConfig, SourceKind } from "./types.js";
import { getAdapter } from "./adapters/contract.js";
import { sanitizePreviewRows } from "./preview-cache.js";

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
  const keys = Object.keys(params || {}).sort();
  const sorted: Record<string, unknown> = {};
  for (const k of keys) sorted[k] = params[k];
  return JSON.stringify({ kind, params: sorted });
}

const TYPE_LABEL: Record<string, string> = {
  local: "本地文件 / 文件夹", sqlite: "SQLite 数据库", pg: "PostgreSQL 数据库",
  "lark-sheet": "飞书电子表格", "lark-base": "飞书多维表格", "gws-sheet": "Google 表格", demo: "示例数据",
};

export async function buildCandidatePreview(kind: SourceKind, params: Record<string, string>): Promise<CandidatePreview> {
  const key = candidatePreviewKey(kind, params);
  const typeLabel = TYPE_LABEL[kind] || String(kind);
  const now = new Date().toISOString();
  const cfg: SourceConfig = { id: "preview-cand", kind, name: typeLabel, visibility: "personal", owner: "preview", params, createdAt: now };
  try {
    const adapter = getAdapter(kind);
    const refs = await adapter.listTables(cfg);
    const slice = refs.slice(0, 12);
    const tables: CandidatePreviewTable[] = await Promise.all(slice.map(async (ref) => {
      const schema = await adapter.describeSchema(cfg, ref.tableId).catch(() => null);
      const rows = await adapter.sampleRows(cfg, ref.tableId, 3).catch(() => []);
      return {
        tableId: ref.tableId,
        displayName: ref.displayName || ref.tableId,
        columns: schema ? schema.columns.map((c) => c.name).slice(0, 24) : [],
        sampleRows: sanitizePreviewRows(rows, 3),
      };
    }));
    return { key, ok: true, kind, typeLabel, totalTables: refs.length, tables, ...(refs.length > 12 ? { truncated: true } : {}), updatedAt: now };
  } catch (e) {
    const ex = e as { code?: string; message?: string };
    return { key, ok: false, kind, typeLabel, totalTables: 0, tables: [], error: String(ex?.message || e).slice(0, 260), ...(ex?.code ? { code: ex.code } : {}), updatedAt: now };
  }
}
