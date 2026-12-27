import { test } from "node:test";
import assert from "node:assert/strict";
import { getAdapter, DataVoiceError } from "../lib/index.mjs";

const mk = (kind, params) => ({ id: "s-" + kind, kind, name: kind, visibility: "personal", owner: "u", createdAt: "", params });

test("server-db: mysql 与 clickhouse 已在注册表可用", () => {
  assert.equal(getAdapter("mysql").kind, "mysql");
  assert.equal(getAdapter("clickhouse").kind, "clickhouse");
});

test("server-db: mysql 标识符校验在连接前拒绝非法库表名（只读防注入）", async () => {
  const ad = getAdapter("mysql");
  for (const bad of ["", "a.b.c", "t; DROP TABLE x", "ds.t\x00", ".."]) {
    await assert.rejects(ad.sampleRows(mk("mysql", { host: "127.0.0.1", database: "shop" }), bad, 5), (e) => e instanceof DataVoiceError && e.code === "bad-table");
    await assert.rejects(ad.describeSchema(mk("mysql", { host: "127.0.0.1", database: "shop" }), bad), (e) => e instanceof DataVoiceError && e.code === "bad-table");
  }
  // 不带 database 且 tableId 无库前缀时，禁止猜测库名
  await assert.rejects(ad.sampleRows(mk("mysql", { host: "127.0.0.1" }), "orders", 5), (e) => e instanceof DataVoiceError && e.code === "bad-table");
});

test("server-db: clickhouse 标识符校验在发请求前拒绝非法库表名", async () => {
  const ad = getAdapter("clickhouse");
  for (const bad of ["", "a.b.c", "t; DROP TABLE x", "db.`evil"]) {
    await assert.rejects(ad.sampleRows(mk("clickhouse", { host: "127.0.0.1", database: "default" }), bad, 5), (e) => e instanceof DataVoiceError && e.code === "bad-table");
  }
});
