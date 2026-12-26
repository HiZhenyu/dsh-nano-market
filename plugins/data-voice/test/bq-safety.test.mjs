import { test } from "node:test";
import assert from "node:assert/strict";
import { getAdapter, DataVoiceError } from "../lib/index.mjs";

test("bq 适配器：拒绝非 dataset.table 与任何 SQL 注入标识符（安全只读红线）", async () => {
  const ad = getAdapter("bq");
  const cfg = { id: "b1", kind: "bq", name: "b1", visibility: "personal", owner: "u", createdAt: "", params: { projectId: "proj-x" } };
  for (const bad of ["onlyonepart", "a.b.c", "ds.t; DROP TABLE x", "ds.t\x60 UNION SELECT 1", "ds.t--comment", "ds.*"]) {
    await assert.rejects(ad.describeSchema(cfg, bad), (e) => e instanceof DataVoiceError && e.code === "bad-table");
    await assert.rejects(ad.sampleRows(cfg, bad, 3), (e) => e instanceof DataVoiceError && e.code === "bad-table");
  }
  await assert.rejects(ad.listTables({ ...cfg, params: { projectId: "proj-x", dataset: "ds; DROP" } }), (e) => e instanceof DataVoiceError && (e.code === "bad-table" || e.code === "bad-params"));
});
