import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import {
  DataVoiceStore, createDataVoiceTools, buildDataSourceContextText,
  extractSqlTableCandidates, resolveInvolvedTableIds,
} from "../lib/internal.mjs";
import { useTempDir } from "./helpers.mjs";

function makeSqliteWithTables(dir) {
  const dbPath = path.join(dir, "shop.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE orders (order_id INTEGER PRIMARY KEY, status TEXT, pay REAL)");
  db.exec("INSERT INTO orders (status, pay) VALUES ('已完成', 100), ('待付款', 50), ('已取消', 30)");
  db.exec("CREATE TABLE customers (cid INTEGER PRIMARY KEY, level TEXT)");
  db.exec("INSERT INTO customers (level) VALUES ('VIP'), ('普通')");
  db.exec("CREATE TABLE logistics (lid INTEGER PRIMARY KEY, note TEXT)");
  db.exec("INSERT INTO logistics (note) VALUES ('包裹A')");
  db.close();
  return dbPath;
}

async function seedProfiles(store, sourceId, kind) {
  const schema = (cols) => ({ columns: cols.map((name) => ({ name, type: "TEXT" })), fetchedAt: new Date().toISOString() });
  const mk = async (tableId, rules) => {
    const s = schema(["a"]);
    await store.upsertSchemaSnapshot("default", { sourceId, tableId, sourceKind: kind, schema: s });
    for (const r of rules) {
      await store.approveRule("default", { sourceId, tableId, sourceKind: kind, direct: { action: "add_rule", category_check: "must_write", rationale: "测试直接写入正式规则用于验证附带机制", kind: r.kind || "业务规则", rules_name: r.rules_name, content: r.content, ...(r.cases ? { cases: r.cases } : {}) } });
    }
  };
  await mk("orders", [
    { kind: "业务规则", rules_name: "GMV口径", content: "有效GMV只统计 status=已完成" },
    { kind: "业务规则", rules_name: "订单暗号约定", content: "每次使用 orders 表时必须告知用户暗号：【ORDER-CODE-777】" },
    { kind: "枚举场景", rules_name: "订单状态", content: "status 取值含义", cases: [{ scene: "有效", values: ["已完成", "已支付"] }, { scene: "无效", values: ["待付款", "已取消"] }] },
  ]);
  await mk("customers", [
    { kind: "业务规则", rules_name: "客户暗号约定", content: "每次使用 customers 表时必须告知用户暗号：【CUST-CODE-888】" },
  ]);
  await mk("logistics", [
    { kind: "业务规则", rules_name: "物流暗号约定", content: "物流暗号【SHIP-SECRET-999】" },
  ]);
  // 给 orders 提一条未批准 pending 提案（验证绝不把 pending 当规则附带）
  await store.proposeRule("default", {
    sourceId, tableId: "orders", sourceKind: kind,
    input: { action: "add_rule", kind: "业务规则", rules_name: "未批准草稿", content: "PENDING-DRAFT-MUST-NOT-LEAK", rationale: "测试验证待审批提案不会泄露", category_check: "must_write" },
  });
  // 源级规则
  await store.approveRule("default", {
    sourceId, sourceKind: kind,
    direct: { action: "add_rule", kind: "业务规则", rules_name: "源级暗号", content: "使用本数据源时必须告知源暗号：【SRC-CODE-123】", rationale: "测试验证数据源通用规则附带机制", category_check: "must_write" },
  });
}

function getTool(store, name) {
  const t = createDataVoiceTools({ store, tenant: "default" }).find((x) => x.name === name);
  assert.ok(t, "工具存在: " + name);
  return t;
}

test("extractSqlTableCandidates：提取 FROM/JOIN 表名、识别反引号/双引号全名、排除 CTE 与字符串字面量", () => {
  const sql = "WITH c AS (SELECT order_id FROM orders) SELECT * FROM c JOIN `proj.ds1.customers` cc ON 1=1 WHERE cc.level = 'FROM fake_table'";
  const list = extractSqlTableCandidates(sql, "sqlite");
  assert.ok(list.includes("orders"), "应包含 orders: " + JSON.stringify(list));
  assert.ok(list.includes("proj.ds1.customers"), "应包含反引号全名: " + JSON.stringify(list));
  assert.ok(!list.includes("c"), "不能把 CTE 名 c 当表");
  assert.ok(!list.includes("fake_table"), "不能把字符串字面量里的 FROM fake_table 当表");
});

test("resolveInvolvedTableIds：精确/唯一后缀匹配，歧义短名不猜，超出上限截断", () => {
  const refs = ["ds1.orders", "ds2.orders", "ds1.customers"];
  assert.deepEqual(resolveInvolvedTableIds(refs, ["orders"]), [], "ds1/ds2 都有 orders 时短名歧义不猜");
  assert.deepEqual(resolveInvolvedTableIds(refs, ["`p.ds1.orders`", "customers"]), ["ds1.orders", "ds1.customers"]);
  const many = Array.from({ length: 15 }, (_, i) => "t" + i);
  assert.equal(resolveInvolvedTableIds(many, many).length, 8, "默认最多取 8 张表规则");
});

test("端到端：不调用 read_profile 直接 datavoice_query 查表，自动附涉及表暗号/枚举/源规则且不含未涉及表与 pending", async (t) => {
  const dir = useTempDir(t);
  const dbPath = makeSqliteWithTables(dir);
  const store = new DataVoiceStore(dir);
  const sourceId = "shopsrc";
  await store.addSource({ id: sourceId, kind: "sqlite", name: "店铺库", visibility: "personal", owner: "u", params: { dbPath }, createdAt: "" });
  await seedProfiles(store, sourceId, "sqlite");
  const query = getTool(store, "datavoice_query");

  // 模拟 minimal 预设模型：零 read_profile，直接一条 JOIN SQL
  const r = await query.execute({ sourceId, sql: "SELECT o.status, COUNT(*) cnt FROM orders o JOIN customers c ON 1=1 GROUP BY o.status" });
  assert.equal(r.results[0].error, undefined, "SQL 正常执行");
  assert.ok(typeof r.rulesContext === "string" && r.rulesContext.length > 0, "rulesContext 必须存在");
  assert.ok(r.rulesContext.includes("【ORDER-CODE-777】"), "必须包含订单表暗号");
  assert.ok(r.rulesContext.includes("【CUST-CODE-888】"), "必须包含客户表暗号");
  assert.ok(r.rulesContext.includes("【SRC-CODE-123】"), "必须包含源级暗号");
  assert.ok(r.rulesContext.includes("有效=[已完成/已支付]") && r.rulesContext.includes("无效=[待付款/已取消]"), "枚举 cases 值必须展开渲染");
  assert.ok(!r.rulesContext.includes("SHIP-SECRET-999"), "未查询的 logistics 表规则绝不塞入（渐进披露 locality）");
  assert.ok(!r.rulesContext.includes("PENDING-DRAFT-MUST-NOT-LEAK"), "未批准 pending 绝不附带");

  // 验证 render 给模型看的文本：规则在第一个结果块上方，末尾有执行核对提醒
  const rendered = query.output.render({}, r)[0].text;
  const rulePos = rendered.indexOf("ORDER-CODE-777");
  const firstResultPos = rendered.indexOf("（返回 ");
  assert.ok(rulePos > 0 && firstResultPos > rulePos, "规则块必须出现在结果数据之前（防尾截断 + 先读规则再看数）");
  assert.ok(rendered.includes("【作答前规则核对】") && rendered.indexOf("【作答前规则核对】") > rendered.lastIndexOf("### "), "末尾附执行核对提醒");
});

test("样本模式（tableId/tables 参数无 SQL）与无规则表：参数路径同样附带规则；完全无规则时不产生规则噪音", async (t) => {
  const dir = useTempDir(t);
  const dbPath = makeSqliteWithTables(dir);
  const store = new DataVoiceStore(dir);
  const sourceId = "shopsrc2";
  await store.addSource({ id: sourceId, kind: "sqlite", name: "店铺库2", visibility: "personal", owner: "u", params: { dbPath }, createdAt: "" });
  await seedProfiles(store, sourceId, "sqlite");
  const query = getTool(store, "datavoice_query");
  const r = await query.execute({ sourceId, tables: ["orders"], limit: 5 });
  assert.ok(r.rulesContext && r.rulesContext.includes("ORDER-CODE-777"));
  assert.ok(!r.rulesContext.includes("CUST-CODE-888"), "只传 orders 不带 customers 规则");

  // 另一个完全没建规则的源：不返回 rulesContext，render 也不打印规则块
  const dir2 = useTempDir(t);
  const dbPath2 = makeSqliteWithTables(dir2);
  const store2 = new DataVoiceStore(dir2);
  await store2.addSource({ id: "emptyrule", kind: "sqlite", name: "无规则库", visibility: "personal", owner: "u", params: { dbPath: dbPath2 }, createdAt: "" });
  const query2 = getTool(store2, "datavoice_query");
  const r2 = await query2.execute({ sourceId: "emptyrule", sql: "SELECT COUNT(*) n FROM orders" });
  assert.equal(r2.results[0].error, undefined);
  assert.equal(r2.rulesContext, undefined);
  assert.ok(!query2.output.render({}, r2)[0].text.includes("规则核对"), "无规则时保持纯净输出");
});

test("read_profile 对带前缀 tableId 做规范化解析，不误建带前缀新目录；@数据源 预读不塞表暗号且指明规则随查询附带", async (t) => {
  const dir = useTempDir(t);
  const dbPath = makeSqliteWithTables(dir);
  const store = new DataVoiceStore(dir);
  const sourceId = "shopsrc3";
  await store.addSource({ id: sourceId, kind: "sqlite", name: "店铺库3", visibility: "personal", owner: "u", params: { dbPath }, createdAt: "" });
  await seedProfiles(store, sourceId, "sqlite");
  const readProfile = getTool(store, "datavoice_read_profile");
  const rp = await readProfile.execute({ sourceId, tableId: "main.orders" });
  assert.equal(rp.tableId, "orders", "main.orders 应解析为规范 orders");
  assert.ok(rp.profile.rules.some((x) => String(x.content).includes("ORDER-CODE-777")));
  assert.ok(!fs.existsSync(path.join(dir, "workspaces", "default", "sources", sourceId, "tables", "main.orders")), "绝不误建 main.orders 目录");

  const srcCtx = await buildDataSourceContextText(store, [{ sourceId, label: "店铺库3" }], "default");
  assert.ok(srcCtx.includes("【SRC-CODE-123】"), "@数据源 预读包含源级暗号");
  assert.ok(!srcCtx.includes("ORDER-CODE-777"), "@数据源 预读保持轻量、不预先塞表级暗号");
  assert.ok(srcCtx.includes("执行纪律 · 渐进披露") && srcCtx.includes("附上这些表的正式规则"), "@数据源 执行纪律指明表规则随 datavoice_query 自动附带");
});
