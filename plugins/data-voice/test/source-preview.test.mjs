import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCandidatePreview, candidatePreviewKey } from "../lib/index.mjs";

test("candidatePreviewKey 对 params 键顺序不敏感", () => {
  assert.equal(candidatePreviewKey("sqlite", { a: "1", b: "2" }), candidatePreviewKey("sqlite", { b: "2", a: "1" }));
});

test("buildCandidatePreview(demo) 真实列出 demo 三张表、字段名与前 3 行样本", async () => {
  const r = await buildCandidatePreview("demo", {});
  assert.equal(r.ok, true);
  assert.equal(r.totalTables, 3);
  assert.equal(r.tables.length, 3);
  assert.ok(r.tables[0].columns.length > 0, "应返回列名");
  assert.ok(r.tables[0].sampleRows.length > 0, "应返回真实样本行");
  assert.ok(r.tables[0].sampleRows.length <= 3);
});
