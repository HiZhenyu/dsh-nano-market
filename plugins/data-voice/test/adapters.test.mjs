// 适配器契约与本地/数据库源集成测试（合并原 local、local-xlsx、sqlite、server-db 测试并消除弱断言）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { getAdapter, DataVoiceError } from "../lib/internal.mjs";
import { srcConfig, useTempDir, createSqliteFile } from "./helpers.mjs";

const require = createRequire(import.meta.url);
const XLSX = require("xlsx");
const BT = String.fromCharCode(96);

// 离线预生成的微型 Parquet fixture（列：name:string / qty:int / price:float，snappy 压缩，测试零 Python 依赖）
const PARQUET_B64 = readFileSync(new URL("./fixtures/mini-parquet.b64", import.meta.url), "utf8").trim();

test("getAdapter 注册表：10 种已声明类型全部注册，未知类型抛 not-supported", () => {
  const expected = ["demo", "local", "sqlite", "pg", "mysql", "clickhouse", "bq", "lark-base", "lark-sheet", "gws-sheet"];
  for (const kind of expected) {
    const a = getAdapter(kind);
    assert.equal(a.kind, kind);
    assert.equal(typeof a.listTables, "function");
    assert.equal(typeof a.describeSchema, "function");
    assert.equal(typeof a.sampleRows, "function");
    assert.ok(Array.isArray(a.prerequisites));
  }
  assert.throws(() => getAdapter("unknown-kind"), (e) => e instanceof DataVoiceError && e.code === "not-supported");
});

test("local 全格式识别与 schema 推断：csv/tsv/json/jsonl/xlsx/parquet 入表，txt/md 非结构化排除", async (t) => {
  const d = useTempDir(t);
  writeFileSync(d + "/orders.csv", "id,amount,active,created_at,label\n1,2.5,true,2026-01-01,甲\n2,3.5,false,2026-01-02,乙\n");
  writeFileSync(d + "/tags.tsv", "k\tv\n1\ttrue\n2\tfalse\n");
  writeFileSync(d + "/users.json", '[{"u":1,"n":"A"},{"u":2,"n":"B"}]');
  writeFileSync(d + "/events.jsonl", '{"e":1}\n{"e":2,"ok":true}\n');
  writeFileSync(d + "/bom.csv", "﻿城市,金额\n上海,10\n", "utf8");
  writeFileSync(d + "/notes.txt", "纯文本不建表");
  writeFileSync(d + "/readme.md", "# 说明文件不建表");
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["水果", "数量"], ["苹果", 10]]), "Sheet1");
  XLSX.writeFile(wb, d + "/fruits.xlsx");
  writeFileSync(d + "/mini.parquet", Buffer.from(PARQUET_B64, "base64"));

  const ad = getAdapter("local");
  const cfg = srcConfig("local", { rootPath: d });
  const refs = await ad.listTables(cfg);
  assert.deepEqual(refs.map((r) => r.tableId).sort(), ["bom", "events", "fruits", "mini", "orders", "tags", "users"]);
  for (const r of refs) assert.equal(r.sourceId, cfg.id);

  const sc = await ad.describeSchema(cfg, "orders");
  assert.deepEqual(sc.columns.map((c) => [c.name, c.type, c.nullable]), [
    ["id", "int", false], ["amount", "float", false], ["active", "bool", false], ["created_at", "date", false], ["label", "string", false],
  ]);
  assert.deepEqual(await ad.sampleRows(cfg, "bom", 5), [{ "城市": "上海", "金额": "10" }]);
  assert.deepEqual(await ad.sampleRows(cfg, "tags", 2), [{ k: "1", v: "true" }, { k: "2", v: "false" }]);
  assert.deepEqual(await ad.sampleRows(cfg, "fruits", 5), [{ "水果": "苹果", "数量": 10 }]);
  assert.deepEqual(await ad.sampleRows(cfg, "mini", 2), [
    { name: "苹果", qty: 10, price: 3.5 }, { name: "香蕉", qty: 20, price: 2.8 },
  ]);
  assert.deepEqual((await ad.listTables(srcConfig("local", { rootPath: d + "/orders.csv" }))).map((r) => r.tableId), ["orders"]);
  await assert.rejects(ad.listTables(srcConfig("local", { rootPath: d + "/missing.csv" })), (e) => e.code === "bad-path");
});

test("local 类型边界：空值 nullable、采样行数上限与 n<=0 返回空", async (t) => {
  const d = useTempDir(t);
  writeFileSync(d + "/nullable.csv", "a,b\n1,\n2,hello\n");
  writeFileSync(d + "/nums.csv", "x\n" + Array.from({ length: 15 }, (_, i) => i).join("\n"));
  const ad = getAdapter("local");
  const cfg = srcConfig("local", { rootPath: d });
  const s = await ad.describeSchema(cfg, "nullable");
  assert.equal(s.columns[0].nullable, false);
  assert.equal(s.columns[1].nullable, true);
  assert.equal((await ad.sampleRows(cfg, "nums", 4)).length, 4);
  assert.equal((await ad.sampleRows(cfg, "nums", 0)).length, 0);
});

test("demo 内置示例源开箱即用：三表 schema 与样本行精确可读", async () => {
  const ad = getAdapter("demo");
  const cfg = srcConfig("demo", {});
  const refs = await ad.listTables(cfg);
  assert.deepEqual(refs.map((r) => r.tableId).sort(), ["customers", "orders", "refunds"]);
  const sc = await ad.describeSchema(cfg, "orders");
  assert.deepEqual(sc.columns.slice(0, 3).map((c) => c.name), ["id", "region", "brand"]);
  const rows = await ad.sampleRows(cfg, "orders", 3);
  assert.equal(rows.length, 3);
  assert.ok("amount" in rows[0]);
});

test("SQLite 适配器：只读打开原库、过滤内部表、PRAGMA schema、注入表名拒绝", async (t) => {
  const d = useTempDir(t);
  const dbPath = createSqliteFile(d, "users", 5);
  const raw = new DatabaseSync(dbPath);
  raw.exec("CREATE TABLE auto_seq (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)");
  raw.close();

  const ad = getAdapter("sqlite");
  const cfg = srcConfig("sqlite", { dbPath });
  assert.deepEqual((await ad.listTables(cfg)).map((r) => r.tableId).sort(), ["auto_seq", "users"]);
  const sc = await ad.describeSchema(cfg, "users");
  assert.deepEqual(sc.columns.map((c) => c.name), ["id", "name", "amount"]);
  assert.equal(sc.columns[1].nullable, false);
  assert.equal((await ad.sampleRows(cfg, "users", 2)).length, 2);
  assert.deepEqual(await ad.sampleRows(cfg, "users", 0), []);

  for (const bad of ['users" ; DROP TABLE users --', "..", "a b", ""]) {
    await assert.rejects(ad.describeSchema(cfg, bad), (e) => e.code === "bad-table");
    await assert.rejects(ad.sampleRows(cfg, bad, 3), (e) => e.code === "bad-table");
  }
  await assert.rejects(ad.listTables(srcConfig("sqlite", {})), (e) => e.code === "missing-param");
  await assert.rejects(ad.listTables(srcConfig("sqlite", { dbPath: d + "/nope.sqlite" })), (e) => e.code === "bad-path");
});

test("服务器/云数据库适配器：SQL 注入与非法标识符在发起网络连接前即被拒绝", async () => {
  const cases = [
    { kind: "mysql", params: { host: "127.0.0.1", database: "shop" }, bad: ["", "a.b.c", "t; DROP TABLE x", "..", "ds." + String.fromCharCode(0) + "x"] },
    { kind: "clickhouse", params: { host: "127.0.0.1", database: "shop" }, bad: ["", "a.b.c", "t; DROP TABLE x", "db." + BT + "evil"] },
    { kind: "bq", params: { projectId: "proj-x" }, bad: ["onlyone", "a.b.c", "ds.t; DROP TABLE x", "ds.*"] },
  ];
  for (const c of cases) {
    const ad = getAdapter(c.kind);
    const cfg = srcConfig(c.kind, c.params);
    for (const bad of c.bad) {
      await assert.rejects(ad.sampleRows(cfg, bad, 3), (e) => e instanceof DataVoiceError && e.code === "bad-table");
      await assert.rejects(ad.describeSchema(cfg, bad), (e) => e instanceof DataVoiceError && e.code === "bad-table");
    }
  }
});
