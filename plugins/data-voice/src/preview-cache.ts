// 表样本预览内存缓存：只在探查 schema（ensureProfile / refreshTableProfile）时顺手取 5 行填入，
// snapshot 写入 index.json 时直接读缓存，绝不在每次 sync 时重新查库或调 CLI。
const cache = new Map<string, Array<Record<string, unknown>>>();
const MAX_KEYS = 600;

export function sanitizePreviewRows(rows: Array<Record<string, unknown>>, maxRows = 5): Array<Record<string, unknown>> {
  if (!Array.isArray(rows)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const r of rows.slice(0, maxRows)) {
    if (!r || typeof r !== "object") continue;
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (v === null || v === undefined) o[k] = null;
      else if (typeof v === "number" || typeof v === "boolean") o[k] = v;
      else o[k] = String(typeof v === "object" ? JSON.stringify(v) : v).slice(0, 80);
    }
    out.push(o);
  }
  return out;
}

export function setPreview(sourceId: string, tableId: string, rows: Array<Record<string, unknown>>): void {
  const key = sourceId + "\u0000" + tableId;
  if (cache.size >= MAX_KEYS && !cache.has(key)) {
    const first = cache.keys().next();
    if (!first.done) cache.delete(first.value);
  }
  cache.set(key, rows);
}

export function getPreview(sourceId: string, tableId: string): Array<Record<string, unknown>> | undefined {
  return cache.get(sourceId + "\u0000" + tableId);
}
