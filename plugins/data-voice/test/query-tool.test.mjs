import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DataVoiceStore, assertReadOnlySql, querySourceData, expandDataSourceInMessages, toLossless } from "../lib/index.mjs";

const mk = (kind, id, params) => ({ id, kind, name: id, visibility: "personal", owner: "u", createdAt: "", params });

test("datavoice_query: 严格只读 SQL 白名单拒绝一切写操作与多语句逃逸", () => {
  for (const bad of ["DELETE FROM orders", "INSERT INTO orders VALUES (1)", "SELECT * FROM a; DROP TABLE a", "WITH x AS (SELECT 1) UPDATE orders SET a=1", "PRAGMA writable_schema=ON"]) {
    assert.throws(() => assertReadOnlySql(bad), (e) => e.code === "bad-sql");
  }
  assert.equal(assertReadOnlySql("SELECT 'DROP TABLE x' AS note FROM orders;"), "SELECT 'DROP TABLE x' AS note FROM orders");
});

test("toLossless: undefined/NaN/BigInt/Date/循环引用 全部转为无损 JSON 可序列化值", () => {
  const obj = { a: undefined, b: NaN, c: Infinity, d: BigInt(42), e: new Date("2026-01-01T00:00:00Z") };
  obj.self = obj;
  const cleaned = toLossless(obj);
  const s = JSON.stringify(cleaned);
  assert.ok(typeof s === "string" && s.includes("42") && s.includes("null"));
});

test("datavoice_query: 统一 results 结构，样本模式与 SQL 模式一致返回", async () => {
  const d = mkdtempSync(path.join(tmpdir(), "dv-q-"));
  try {
    const store = new DataVoiceStore(d);
    await store.addSource(mk("demo", "demo", {}));
    const s = await querySourceData({ store }, { sourceId: "demo", limit: 5 });
    assert.ok(Array.isArray(s.results) && s.results.length === 3);
    assert.ok(s.results[0].rows.length > 0);

    const q1 = await querySourceData({ store }, { sourceId: "demo", sql: "SELECT region, COUNT(*) AS cnt FROM customers GROUP BY region ORDER BY cnt DESC" });
    assert.ok(Array.isArray(q1.results) && q1.results.length === 1 && !q1.results[0].error);
    assert.ok(q1.results[0].rows.length >= 2);

    const qb = await querySourceData({ store }, { sourceId: "demo", queries: [
      { name: "订单状态", sql: "SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status" },
      { name: "恶意删除", sql: "DELETE FROM orders" },
    ] });
    assert.ok(Array.isArray(qb.results) && qb.results.length === 2);
    assert.ok(!qb.results[0].error && qb.results[0].rowCount > 0);
    assert.ok(qb.results[1].error && qb.results[1].rowCount === 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("agent/pre-step 上下文展开：直接预读真实数据注入上下文，且同一条消息不会二次展开", async () => {
  const d = mkdtempSync(path.join(tmpdir(), "dv-pre-"));
  try {
    const store = new DataVoiceStore(d);
    await store.addSource(mk("demo", "demo", {}));
    const userMsg = {
      id: "m1", role: "user", source: { kind: "user" },
      content: [{ type: "text", text: '<data_source ref="src:demo" label="内置示例" sourceId="demo"/> 这是什么数据？' }],
    };
    const step1 = await expandDataSourceInMessages([userMsg], store);
    assert.equal(step1.length, 2);
    assert.ok(step1[0].content[0].text.includes("@内置示例"));
    assert.ok(!step1[0].content[0].text.includes("<data_source"));
    assert.equal(step1[1].role, "user");
    assert.equal(step1[1].source.kind, "plugin:data-voice");
    assert.ok(step1[1].content[0].text.includes("张伟"));
    assert.ok(step1[1].content[0].text.includes("<referenced-data-sources>"));

    // 第二轮 pre-step 再跑一遍：不再产生额外上下文（因为标签已被替换为 @名称，附加消息 source.kind 也不是 user）
    const step2 = await expandDataSourceInMessages(step1, store);
    assert.equal(step2.length, 2);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
