import test from "node:test";
import assert from "node:assert/strict";
import { isNativeSqlKind, resolveCanonicalTableIds, qualifyBareTablesInSql, cleanToolOutput } from "../lib/internal.mjs";

test("cleanToolOutput 递归剔除 undefined 属性，确保 PTC lossless JSON 桥接 100% 通过", () => {
  const raw = { scope: "table", tableId: undefined, profile: { overview: { summary: "x", keywords: undefined }, rules: [{ sql: undefined, name: "r" }] }, items: [undefined, 1, NaN] };
  const cleaned = JSON.parse(JSON.stringify(cleanToolOutput(raw)));
  assert.deepEqual(cleaned, { scope: "table", profile: { overview: { summary: "x" }, rules: [{ name: "r" }] }, items: [null, 1, null] });
  const hasUndefinedKey = (o) => o !== null && typeof o === "object" && Object.values(o).some((v) => v === undefined || hasUndefinedKey(v));
  assert.equal(hasUndefinedKey(cleanToolOutput(raw)), false);
});

test("qualifyBareTablesInSql 自动给 BQ 裸表名补全 dataset 前缀，已带前缀不动", () => {
  const BT = String.fromCharCode(96);
  const cfg = { id: "s", kind: "bq", name: "s", visibility: "personal", owner: "u", params: { dataset: "signal_hunter_dw", projectId: "sjsj-385106" }, createdAt: "" };
  const sql1 = "SELECT subreddit_type, COUNT(*) FROM all_subreddit_type GROUP BY subreddit_type";
  assert.equal(qualifyBareTablesInSql(sql1, cfg, {}), "SELECT subreddit_type, COUNT(*) FROM " + BT + "signal_hunter_dw.all_subreddit_type" + BT + " GROUP BY subreddit_type");
  const sql2 = "SELECT * FROM signal_hunter_dw.all_subreddit_type a JOIN " + BT + "sjsj-385106.signal_hunter_dw.posts" + BT + " b ON a.id = b.id";
  assert.equal(qualifyBareTablesInSql(sql2, cfg, {}), sql2);
  const cfg2 = { ...cfg, params: {} };
  assert.ok(qualifyBareTablesInSql("SELECT * FROM all_subreddit_type", cfg2, { tableId: "signal_hunter_dw.all_subreddit_type" }).includes("signal_hunter_dw.all_subreddit_type"));
});

test("原生 SQL 全量下推类型包含 sqlite/pg/mysql/bq/clickhouse，非 SQL 源不在其中", () => {
  for (const k of ["sqlite", "pg", "mysql", "bq", "clickhouse"]) assert.equal(isNativeSqlKind(k), true, k + " 应支持原生下推");
  for (const k of ["local", "demo", "lark-sheet", "gws-sheet"]) assert.equal(isNativeSqlKind(k), false, k + " 不应走原生下推");
});

test("tableId 解析：裸短表名自动补全 dataset 前缀、带反引号 project.dataset.table 也能匹配、歧义/不存在给明确错误清单", async () => {
  const refs = [
    { tableId: "signal_hunter_dw.all_subreddit_type" },
    { tableId: "billing_export.all_subreddit_type" },
    { tableId: "signal_hunter_dw.ai_subreddit_posts" },
  ];
  const adapter = { listTables: async () => refs };
  const cfg = { id: "s", kind: "bq", name: "s", visibility: "personal", owner: "u", params: {}, createdAt: "" };
  // 唯一短名精确匹配
  const r1 = await resolveCanonicalTableIds(adapter, cfg, ["ai_subreddit_posts"]);
  assert.deepEqual(r1.canonical, ["signal_hunter_dw.ai_subreddit_posts"]);
  // 带反引号 project.dataset.table 后缀匹配到 dataset.table
  const r2 = await resolveCanonicalTableIds(adapter, cfg, ["`sjsj-385106.signal_hunter_dw.all_subreddit_type`"]);
  assert.equal(r2.canonical.length, 1);
  assert.equal(r2.canonical[0], "signal_hunter_dw.all_subreddit_type", "匹配应精确指向 dataset.table");
  // 歧义短名（两个 dataset 下都有 all_subreddit_type）→ 报错列出候选而不猜
  const r3 = await resolveCanonicalTableIds(adapter, cfg, ["all_subreddit_type"]);
  assert.equal(r3.canonical.length, 0);
  assert.ok(r3.errors.get("all_subreddit_type").includes("不唯一") || r3.errors.get("all_subreddit_type").includes("多张表"));
  // 不存在的表 → 报错里列出可用 tableId 清单，绝不空表静默 no such table
  const r4 = await resolveCanonicalTableIds(adapter, cfg, ["nonexistent_xyz"]);
  assert.equal(r4.canonical.length, 0);
  const msg = r4.errors.get("nonexistent_xyz");
  assert.ok(msg.includes("signal_hunter_dw.all_subreddit_type"), "错误提示应列出可用完整 tableId");
});
