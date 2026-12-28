import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCandidatePreview, buildCandidateTableSample, candidatePreviewKey } from "../lib/internal.mjs";

test("多表预览解耦：10 表源返回全部 10 个表名 + 首屏 6 张样本，第 9 张表可按需单独拉取样本", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-pv-tables-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (let i = 1; i <= 10; i++) {
    const tid = "biz_tbl_" + String(i).padStart(2, "0");
    fs.writeFileSync(path.join(dir, tid + ".csv"), "id,tag,amount\n1,group_" + i + "," + (i * 100) + "\n2,group_" + i + "," + (i * 200) + "\n");
  }
  const full = await buildCandidatePreview("local", { rootPath: dir });
  assert.equal(full.ok, true);
  assert.equal(full.totalTables, 10);
  assert.ok(Array.isArray(full.allTables) && full.allTables.length === 10, "allTables 必须包含全部 10 个表名，不能只给前 6 个");
  assert.equal(full.tables.length, 6, "首屏默认样本仍保持 6 张以保证速度");
  assert.equal(full.truncated, true);
  // 第 9 张表不在首屏样本 tables 里，但必须在 allTables 里，并且能单独拉到它的样本
  const ninthId = full.allTables[8].tableId;
  assert.ok(!full.tables.some((x) => x.tableId === ninthId), "第 9 张表不在首屏 6 张样本里");
  const one = await buildCandidateTableSample("local", { rootPath: dir }, ninthId);
  assert.equal(one.tableId, ninthId);
  assert.equal(one.error, undefined);
  assert.deepEqual(one.columns, ["id", "tag", "amount"]);
  assert.equal(one.sampleRows.length, 2);
  assert.ok(one.sampleRows.some((r) => String(r.tag) === "group_9"), "返回的样本必须来自第 9 张表本身");
  // 按需拉取结果的指纹 key 与全量预览 key 保持一致，前端才能精确合并
  assert.equal(candidatePreviewKey("local", { rootPath: dir }), full.key);
});

test("按需单表预览：非法或空表名返回错误对象而不抛异常", async () => {
  for (const bad of ["", "   ", "a;b", "a\nb"]) {
    const r = await buildCandidateTableSample("demo", {}, bad);
    assert.ok(r.error && r.error.length > 0, "非法表名应返回 error");
    assert.deepEqual(r.sampleRows, []);
  }
});
