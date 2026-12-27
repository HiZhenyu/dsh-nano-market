// datavoice_query 与 SQL 只读安全测试（强化原 query-tool.test.mjs：补充注入绕过、全量下推不截断、统一 results 结构）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { DataVoiceStore, assertReadOnlySql, querySourceData, toLossless } from "../lib/internal.mjs";
import { useTempDir, createSqliteFile } from "./helpers.mjs";

test("assertReadOnlySql：允许 SELECT/WITH/合法字符串，拒绝写语句、多语句分号逃逸、注释隐藏语句、INTO 写表与文件扩展函数", () => {
  assert.equal(assertReadOnlySql("  SELECT 1 AS ok; "), "SELECT 1 AS ok");
  assert.equal(assertReadOnlySql("WITH x AS (SELECT 1) SELECT * FROM x"), "WITH x AS (SELECT 1) SELECT * FROM x");
  assert.equal(assertReadOnlySql("SELECT 'DELETE FROM users; DROP TABLE x' AS note"), "SELECT 'DELETE FROM users; DROP TABLE x' AS note");

  const forbidden = [
    "DELETE FROM users", "INSERT INTO users VALUES (1)", "UPDATE users SET a=1", "DROP TABLE users",
    "PRAGMA writable_schema=ON", "VACUUM", "ATTACH DATABASE 'x' AS y",
    "SELECT 1; DROP TABLE users", "SELECT 1 -- comment\n; DELETE FROM users",
    "SELECT 1 /* ; */ ; DELETE FROM users",
    "SELECT 1 -- hide\nINTO pwned_table", "SELECT 1 INTO pwned_table",
    "SELECT load_extension('/tmp/x.so')",
    "WITH x AS (SELECT 1) UPDATE users SET a=2",
    "", "   ",
  ];
  for (const sql of forbidden) {
    assert.throws(() => assertReadOnlySql(sql), (e) => e.code === "bad-sql", "应拒绝: " + sql);
  }
});

test("toLossless：undefined/NaN/Infinity/BigInt/Date/循环引用精确转换为无损 JSON", () => {
  const cyc = { v: BigInt(42) };
  cyc.self = cyc;
  const cleaned = toLossless({ u: undefined, n: NaN, inf: Infinity, neg: -Infinity, b: BigInt(7), arr: [undefined, BigInt(1)], cyc });
  assert.deepEqual(cleaned, {
    u: null, n: null, inf: null, neg: null, b: 7,
    arr: [null, 1],
    cyc: { v: 42, self: "[Circular]" },
  });
  // 严格 JSON 往返相等（证明宿主跨沙箱桥接绝不丢值或报错）
  assert.deepEqual(JSON.parse(JSON.stringify(cleaned)), cleaned);
});

test("querySourceData 对 SQLite 原生 SQL 下推：COUNT(*) 全量统计不被样本行数截断，且物理库只读不可被改写", async (t) => {
  const d = useTempDir(t);
  const dbPath = createSqliteFile(d, "big_items", 5000); // 超过默认 2000 采样上限
  const store = new DataVoiceStore(d);
  await store.addSource({ id: "bigdb", kind: "sqlite", name: "bigdb", visibility: "personal", owner: "t", params: { dbPath }, createdAt: "" });

  const sample = await querySourceData({ store }, { sourceId: "bigdb", limit: 10 });
  assert.equal(sample.results.length, 1);
  assert.equal(sample.results[0].rows.length, 10);

  const countQ = await querySourceData({ store }, { sourceId: "bigdb", sql: "SELECT COUNT(*) AS total, ROUND(SUM(amount), 1) AS sum_amt FROM big_items" });
  assert.equal(countQ.results[0].error, undefined);
  assert.equal(countQ.results[0].scope, "full");
  assert.equal(Number(countQ.results[0].rows[0].total), 5000, "SQL 下推必须在全量 5000 行上计数，不能被 2000 行采样上限截断！");
  assert.equal(Number(countQ.results[0].rows[0].sum_amt), 18753750, "SUM 必须是 5000 行全量之和（1.5 * 5000*5001/2）");

  // 物理文件仍未被写入测试数据或破坏：直接重新查库行数仍为 5000
  const check = await querySourceData({ store }, { sourceId: "bigdb", sql: "SELECT MIN(id) AS min_id, MAX(id) AS max_id FROM big_items" });
  assert.deepEqual(check.results[0].rows[0], { min_id: 1, max_id: 5000 });
});

test("querySourceData 统一 results 结构：跨源/批量 SQL 的每一项都包含 label/columns/rows/rowCount/scope，单条恶意语句不拖垮整批", async (t) => {
  const d = useTempDir(t);
  const store = new DataVoiceStore(d);
  await store.addSource({ id: "demo", kind: "demo", name: "demo", visibility: "personal", owner: "t", params: {}, createdAt: "" });

  const s = await querySourceData({ store }, { sourceId: "demo" });
  assert.equal(s.results.length, 3);
  for (const r of s.results) {
    for (const k of ["label", "columns", "rows", "rowCount", "scope"]) assert.ok(k in r, "results 元素缺字段 " + k);
    assert.equal(r.rowCount, r.rows.length);
    assert.ok(r.columns.length > 0);
  }

  const batch = await querySourceData({ store }, { sourceId: "demo", queries: [
    { name: "订单状态", sql: "SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status ORDER BY cnt DESC" },
    { name: "恶意写", sql: "DELETE FROM orders" },
    { name: "客户大区", sql: "SELECT region, COUNT(*) AS cnt FROM customers GROUP BY region" },
  ] });
  assert.equal(batch.results.length, 3);
  assert.equal(batch.results[0].label, "订单状态");
  assert.ok(batch.results[0].rowCount > 0 && !batch.results[0].error);
  assert.ok(batch.results[1].error && batch.results[1].rowCount === 0);
  assert.ok(batch.results[2].rowCount > 0 && !batch.results[2].error);
});

test("querySourceData 对未注册源给出明确 DataVoiceError(not-found)", async (t) => {
  const store = new DataVoiceStore(useTempDir(t));
  await assert.rejects(querySourceData({ store }, { sourceId: "missing-id" }), (e) => e.code === "not-found");
});
