// 存储层、快照脱敏与候选预览测试（合并原 store、snapshot-secret、preview-cache、source-preview 测试）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { DataVoiceStore, DataVoiceError, buildIndexSnapshot, sanitizeParamsForSnapshot, sanitizePreviewRows, setPreview, getPreview, buildCandidatePreview, candidatePreviewKey } from "../lib/internal.mjs";
import { useTempDir, srcConfig } from "./helpers.mjs";

test("store 注册表：CRUD、持久化 sources.json、dup-id 与路径逃逸拒绝、remove 幂等", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  await s.addSource(srcConfig("demo", {}, { id: "demo", name: "示例" }));
  await s.addSource(srcConfig("local", { rootPath: d }, { id: "loc1" }));
  assert.deepEqual((await s.listSources()).map((x) => x.id), ["demo", "loc1"]);
  const rawFile = JSON.parse(readFileSync(path.join(d, "sources.json"), "utf8"));
  assert.equal(rawFile.sources.length, 2);

  await assert.rejects(s.addSource(srcConfig("demo", {}, { id: "demo" })), (e) => e instanceof DataVoiceError && e.code === "dup-id");
  await assert.rejects(s.addSource(srcConfig("local", {}, { id: "../../escape" })), (e) => e.code === "bad-id");
  await assert.rejects(s.addSource(srcConfig("unknown-kind", {}, { id: "badk" })), (e) => e.code === "bad-kind");

  await s.removeSource("demo");
  await s.removeSource("demo");
  assert.deepEqual((await s.listSources()).map((x) => x.id), ["loc1"]);
});

test("store 原子 updateSources：并发多次修改不互相覆盖（串行链保证）", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  await Promise.all(Array.from({ length: 10 }, (_, i) => s.addSource(srcConfig("local", {}, { id: "s" + i }))));
  assert.equal((await s.listSources()).length, 10, "并发 addSource 不得互相覆盖丢失条目");
});

const TEST_SCHEMA = { columns: [{ name: "id", type: "int", nullable: false, sample: "1" }], probedAt: "2026-12-25T12:00:00.000Z" };

test("store 数据档案（纯 JSON）：落盘 profile.json、displayName/note 保留、schema 刷新不丢规则、中文 tableId 与白名单", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  const first = await s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", schema: TEST_SCHEMA, displayName: "订单主表" });
  assert.equal(first.table_name, "orders");
  assert.equal(first.displayName, "订单主表");
  assert.ok(existsSync(path.join(d, "workspaces", "default", "sources", "demo", "tables", "orders", "profile.json")));
  assert.equal(existsSync(path.join(d, "workspaces", "default", "sources", "demo", "tables", "orders", "profile.md")), false, "新档案不得再写 profile.md");

  // 批准写入一条规则后刷新 schema：规则必须完整保留
  const ap = await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: "add_rule", bucket: "business_rules", rules_name: "含税口径", content: "金额字段为含税价", rationale: "用户确认的基础口径规范" } });
  assert.equal(ap.assignedRulesId, 1);
  const refreshed = await s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", schema: { ...TEST_SCHEMA, probedAt: "2026-12-27T12:00:00.000Z" } });
  assert.equal(refreshed.rules.business_rules.length, 1);
  assert.equal(refreshed.rules.business_rules[0].content, "金额字段为含税价");

  const cn = await s.upsertSchemaSnapshot("default", { sourceId: "desktop", tableId: "销售明细", sourceKind: "local", schema: TEST_SCHEMA });
  assert.equal((await s.readProfile("default", "desktop", "销售明细")).table_name, "销售明细");
  assert.ok(cn.schemaSnapshot);
  await assert.rejects(s.readProfile("default", "桌面", "orders"), (e) => e.code === "bad-id", "sourceId 为目录段必须拒绝中文与非 ASCII");
  await assert.rejects(s.readProfile("default", "desktop", "../escape"), (e) => e.code === "bad-id");
  assert.equal(await s.readProfile("default", "nonexistent", "no_table"), null);
});

test("快照与预览脱敏：密码/secret 不出现在 JSON 快照与预览缓存中", async (t) => {
  const d = useTempDir(t);
  const pw = "TOP_SECRET_MYSQL_PW_987";
  const secret = "FEISHU_SECRET_654";
  const cleaned = sanitizeParamsForSnapshot({ host: "10.0.0.8", port: "3306", password: pw, client_secret: secret, database: "shop" });
  assert.deepEqual(cleaned, { host: "10.0.0.8", port: "3306", database: "shop" });

  const fakeStore = {
    dataDir: d,
    listSources: async () => [
      { ...srcConfig("mysql", { host: "10.0.0.8", password: pw }), id: "m1" },
    ],
    listTableProfiles: async () => [],
    listSourceProfiles: async () => [],
  };
  const snap = await buildIndexSnapshot(fakeStore, "default", [
    { id: "c1", kind: "mysql", name: "候选", sub: "", params: { host: "10.0.0.8", password: pw } },
  ]);
  assert.ok(!JSON.stringify(snap).includes(pw) && !JSON.stringify(snap).includes(secret));

  const longText = "x".repeat(200);
  const previewClean = sanitizePreviewRows(Array.from({ length: 8 }, (_, i) => ({ i, text: longText, nested: { ok: true }, u: undefined })), 5);
  assert.equal(previewClean.length, 5);
  assert.equal(previewClean[0].text.length, 80);
  assert.equal(previewClean[0].u, null, "预览缓存必须将 undefined 转成 null");
  setPreview("psrc", "ptbl", previewClean);
  assert.deepEqual(getPreview("psrc", "ptbl"), previewClean);
  assert.equal(getPreview("psrc", "other"), undefined);
});

test("候选预览：键顺序无关指纹 + demo 源真实预览包含全部 3 张表与列名", async () => {
  assert.equal(candidatePreviewKey("demo", { a: "1", b: "2" }), candidatePreviewKey("demo", { b: "2", a: "1" }));
  const r = await buildCandidatePreview("demo", {});
  assert.equal(r.ok, true);
  assert.equal(r.totalTables, 3);
  assert.equal(r.tables.length, 3);
  assert.ok(r.tables[0].columns.length >= 3);
  assert.ok(r.tables[0].sampleRows.length > 0 && r.tables[0].sampleRows.length <= 5);
});
