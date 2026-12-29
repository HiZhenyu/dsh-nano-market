import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DataVoiceStore, cleanTags } from "../lib/internal.mjs";
import { Config } from "../lib/index.mjs";

test("cleanTags：去空白、去重、单标签截断 20 字、总数上限保护", () => {
  assert.deepEqual(cleanTags([" 订单 ", "订单", "", null, "客户", "  "]), ["订单", "客户"]);
  const long = "a".repeat(35);
  assert.equal(cleanTags([long])[0].length, 20);
  assert.equal(cleanTags(Array.from({ length: 30 }, (_, i) => "t" + i)).length, 20);
  assert.deepEqual(cleanTags("not-array"), []);
});

test("安全源配置通道：store.updateSources 改标签与 addSource/removeSource 全程保留已有源的 password 等敏感字段", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-tag-sec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let persisted = [
    { id: "pg1", kind: "pg", name: "PG库", visibility: "personal", owner: "u", params: { host: "127.0.0.1", port: "5432", user: "u1", password: "TOP_SECRET_PWD_123", database: "db1" }, tags: ["旧标签"], createdAt: "2026-01-01T00:00:00Z" },
    { id: "my1", kind: "mysql", name: "MySQL库", visibility: "personal", owner: "u", params: { host: "127.0.0.1", port: "3306", user: "r", password: "MYSQL_PWD_456", database: "db2" }, tags: ["财务"], createdAt: "2026-01-02T00:00:00Z" },
  ];
  const store = new DataVoiceStore(dir, {
    getSources: () => persisted.map((s) => ({ ...s, params: { ...s.params }, tags: (s.tags || []).slice() })),
    onPersist: async (next) => { persisted = next.map((s) => ({ ...s, params: { ...s.params } })); },
  });
  // 1) 模拟设置页改 pg1 的标签
  await store.updateSources((cur) => cur.map((s) => (s.id === "pg1" ? { ...s, tags: cleanTags(["新标签A", "新标签A", "订单"]) } : s)));
  assert.deepEqual(persisted[0].tags, ["新标签A", "订单"]);
  assert.equal(persisted[0].params.password, "TOP_SECRET_PWD_123", "改标签后密码必须原样保留");
  assert.equal(persisted[1].params.password, "MYSQL_PWD_456", "其它源密码也必须原样保留");
  // 2) 模拟新增源（add_source）与删除源（removeSource）也不能丢密码
  await store.addSource({ id: "new1", kind: "demo", name: "新源", visibility: "personal", owner: "u", params: {}, tags: ["演示"] });
  await store.removeSource("new1");
  assert.equal(persisted.length, 2);
  assert.equal(persisted[0].params.password, "TOP_SECRET_PWD_123");
  assert.equal(persisted[1].params.password, "MYSQL_PWD_456");
});

test("Config 新字段：tagPresets / sourceConfigAction / sourceConfigNonce 默认安全值", () => {
  assert.equal(typeof Config, "function");
  const parsed = Config({});
  const un = (v) => (v && typeof v.get === "function" ? v.get() : v);
  assert.equal(un(parsed.tagPresets), "");
  assert.equal(un(parsed.sourceConfigAction), "");
  assert.equal(un(parsed.sourceConfigNonce), 0);
});
