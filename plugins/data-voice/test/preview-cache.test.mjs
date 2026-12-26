import test from "node:test";
import assert from "node:assert/strict";
import { setPreview, getPreview, sanitizePreviewRows } from "../lib/index.mjs";

test("preview-cache: 样本行截断为最多 5 行、长值截断 80 字符且非原语转字符串", () => {
  const longStr = "x".repeat(200);
  const rows = Array.from({ length: 8 }, (_, i) => ({ id: i, text: longStr, obj: { a: 1 }, nil: null }));
  const clean = sanitizePreviewRows(rows);
  assert.equal(clean.length, 5);
  assert.equal(clean[0].id, 0);
  assert.equal(clean[0].text.length, 80);
  assert.equal(clean[0].nil, null);
  setPreview("src-t", "tbl-1", clean);
  assert.deepEqual(getPreview("src-t", "tbl-1"), clean);
  assert.equal(getPreview("src-t", "tbl-2"), undefined);
});
