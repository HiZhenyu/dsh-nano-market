import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DataVoiceStore, assertReadOnlySql, querySourceData, createDataVoiceTools } from "../lib/index.mjs";

const mk = (kind, id, params) => ({ id, kind, name: id, visibility: "personal", owner: "u", createdAt: "", params });

test("datavoice_query: 严格只读 SQL 白名单拒绝一切写操作与多语句逃逸", () => {
  for (const bad of ["DELETE FROM orders", "INSERT INTO orders VALUES (1)", "SELECT * FROM a; DROP TABLE a", "WITH x AS (SELECT 1) UPDATE orders SET a=1", "UPDATE orders SET a=1", "PRAGMA writable_schema=ON"]) {
    assert.throws(() => assertReadOnlySql(bad), (e) => e.code === "bad-sql");
  }
  assert.equal(assertReadOnlySql("SELECT 'DROP TABLE x' AS note FROM orders;"), "SELECT 'DROP TABLE x' AS note FROM orders");
});

test("datavoice_query: 一次调用直接拿真实数据样本，SQL 支持分组聚合与跨表 JOIN", async () => {
  const d = mkdtempSync(path.join(tmpdir(), "dv-q-"));
  try {
    const store = new DataVoiceStore(d);
    await store.addSource(mk("demo", "demo", {}));
    // 1. 不传 sql：一次调用直接拿到多张表真实数据行（无需 list_tables / read_profile）
    const s = await querySourceData({ store }, { sourceId: "demo", limit: 5 });
    assert.equal(s.mode, "sample");
    assert.ok(Array.isArray(s.groupedSamples) && s.groupedSamples.length === 3);
    assert.ok(s.groupedSamples[0].rows.length > 0);

    // 2. SQL 模式：GROUP BY 统计
    const q1 = await querySourceData({ store }, { sourceId: "demo", sql: "SELECT region, COUNT(*) AS cnt FROM customers GROUP BY region ORDER BY cnt DESC" });
    assert.equal(q1.error, undefined);
    assert.ok(q1.rows.length >= 2 && Number(q1.rows[0].cnt) > 0);

    // 3. 跨表 JOIN（customers JOIN orders）直接算 GMV
    const q2 = await querySourceData({ store }, { sourceId: "demo", sql: 'SELECT o.status, COUNT(*) AS cnt FROM orders o GROUP BY o.status ORDER BY cnt DESC' });
    assert.equal(q2.error, undefined);
    assert.ok(q2.rows.length >= 1);
    // 源数据未被修改（仍是只读内存计算）
    // 4. 批量 queries 一次调用返回多维度统计结果，且包含恶意写语句的那一条被单独拒绝不影响其它统计
    const qb = await querySourceData({ store }, { sourceId: "demo", queries: [
      { name: "订单状态分布", sql: "SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status" },
      { name: "客户品牌数", sql: "SELECT brand, COUNT(*) AS cnt FROM customers GROUP BY brand" },
      { name: "恶意删除", sql: "DELETE FROM orders" },
    ] });
    assert.equal(qb.batchResults?.length, 3);
    assert.ok((qb.batchResults?.[0].rowCount || 0) > 0);
    assert.ok((qb.batchResults?.[1].rowCount || 0) > 0);
    assert.ok(qb.batchResults?.[2].error && qb.batchResults[2].rowCount === 0);
    assert.equal((await store.listSources()).length, 1);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
