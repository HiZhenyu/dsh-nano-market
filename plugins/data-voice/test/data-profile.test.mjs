// 二期「数据档案（Data Profile）」核心验收测试：JSON 格式规范、三分类过滤、审批发号并发、渐进式实时加载与原生 Skill 注册。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import * as mod from "../lib/index.mjs";
import {
  DataVoiceStore, DataVoiceError, createDataVoiceTools, cleanOverview, cleanRulePayload,
  createDraftProfile, DATA_PROFILE_SKILLS, TABLE_MATCHING_SKILL, RULES_ARCHIVE_SKILL,
} from "../lib/internal.mjs";
import { useTempDir, srcConfig } from "./helpers.mjs";

const SCHEMA = { columns: [{ name: "id", type: "int", nullable: false }], probedAt: "2026-12-27T08:00:00.000Z" };

test("数据档案 Schema 规范：概述必填项、6 桶附加字段严格约束、字段白名单裁剪与典型 SQL 非简单聚合校验", () => {
  assert.throws(() => cleanOverview({ summary: "订单表" }), (e) => e.code === "bad-profile");
  assert.throws(() => cleanOverview({ when_to_use: "查订单" }), (e) => e.code === "bad-profile");
  const ov = cleanOverview({ summary: "订单主表", when_to_use: "查成交额时", keywords: ["订单", "订单", " GMV "] });
  assert.deepEqual(ov.keywords, ["订单", "GMV"], "关键词自动去重并 trim");

  // example_sql 桶：必须有只读 SQL 且不能是简单聚合
  assert.throws(() => cleanRulePayload("example_sql", { rules_name: "模板", content: "大区汇总" }), (e) => e.code === "bad-profile");
  assert.throws(() => cleanRulePayload("example_sql", { rules_name: "简单聚合", content: "总数", sql: "SELECT COUNT(*) FROM orders" }), (e) => e.code === "bad-profile");
  assert.throws(() => cleanRulePayload("example_sql", { rules_name: "写操作", content: "写", sql: "DELETE FROM orders WHERE id=1" }), (e) => e.code === "bad-sql");
  const sqlRule = cleanRulePayload("example_sql", { rules_name: "大区月度", content: "大区月度成交汇总模板", sql: "SELECT region, SUM(amount) FROM orders WHERE status='paid' GROUP BY region" });
  assert.ok(sqlRule.sql.includes("GROUP BY"));

  // enum_scenarios 桶：必须有 cases 结构化枚举子集
  assert.throws(() => cleanRulePayload("enum_scenarios", { rules_name: "状态", content: "场景" }), (e) => e.code === "bad-profile");
  const en = cleanRulePayload("enum_scenarios", { rules_name: "订单状态场景", content: "按场景选子集", cases: [{ scene: "成交", values: ["paid", "done", "paid"] }] });
  assert.deepEqual(en.cases, [{ scene: "成交", values: ["paid", "done"] }]);

  // 其他桶不携带 sql / cases（代码写入保证结构统一干净，AI 传多了也被裁剪）
  const biz = cleanRulePayload("business_rules", { rules_name: "测试数据", content: "notes 含 -test 的剔除", sql: "SELECT 1 FROM t WHERE a=1", cases: [{ scene: "x", values: ["y"] }] });
  assert.deepEqual(Object.keys(biz).sort(), ["content", "origin", "rules_name"]);
});

test("三分类写入过滤：not_allowed 直接丢弃、not_now 暂缓均不落盘 pending；must_write 强制 rationale ≥10 字", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  const base = { sourceId: "demo", tableId: "orders", sourceKind: "demo", input: { action: "add_rule", bucket: "business_rules", rules_name: "临时规则", content: "今天先不算华南区" } };

  const r1 = await s.proposeRule("default", { ...base, input: { ...base.input, category_check: "not_allowed", rationale: "一次性临时过滤只查今天" } });
  assert.equal(r1.filtered.action, "discarded");
  assert.equal(r1.nextProfile.pending.length, 0);

  const r2 = await s.proposeRule("default", { ...base, input: { ...base.input, category_check: "not_now", rationale: "单次试用还没验证通用" } });
  assert.equal(r2.filtered.action, "deferred");
  assert.equal(r2.nextProfile.pending.length, 0);
  assert.equal(existsSync(path.join(d, "workspaces", "default", "sources", "demo", "tables", "orders", "profile.json")), false, "被过滤的提案不得生成档案文件");

  await assert.rejects(s.proposeRule("default", { ...base, input: { ...base.input, category_check: "must_write", rationale: "太短" } }), (e) => e.code === "bad-rule");
  await assert.rejects(s.proposeRule("default", { ...base, input: { ...base.input, rationale: "这是必须长期遵守的规则规范" } }), (e) => e.code === "bad-rule");
});

test("审批发号核心规则：提案不占正式号、先批先得号（批第3条得1、批第1条得2）、驳回不占号、并发20条不重号不跳号", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  const mk = (name) => ({ sourceId: "demo", tableId: "orders", sourceKind: "demo", input: { action: "add_rule", bucket: "business_rules", rules_name: name, content: "规则内容-" + name, rationale: "稳定口径需要长期写进数据档案" } });

  const p1 = (await s.proposeRule("default", { ...mk("规则A"), input: { ...mk("规则A").input, category_check: "must_write" } })).proposal;
  const p2 = (await s.proposeRule("default", { ...mk("规则B"), input: { ...mk("规则B").input, category_check: "must_write" } })).proposal;
  const p3 = (await s.proposeRule("default", { ...mk("规则C"), input: { ...mk("规则C").input, category_check: "must_write" } })).proposal;

  const mid = await s.readProfile("default", "demo", "orders");
  assert.equal(mid.pending.length, 3);
  assert.equal(mid.rules.business_rules.length, 0, "未审批提案绝不进入正式 rules");
  assert.ok(p1.pending_id.startsWith("p_") && p2.pending_id !== p3.pending_id);

  // 先批第 3 条 → ID 1；再批第 1 条 → ID 2
  const ap3 = await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", pendingId: p3.pending_id });
  assert.equal(ap3.assignedRulesId, 1);
  const ap1 = await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", pendingId: p1.pending_id });
  assert.equal(ap1.assignedRulesId, 2);

  // 驳回第 2 条提案不占号
  await s.rejectRule("default", "demo", "orders", p2.pending_id);
  assert.equal((await s.readProfile("default", "demo", "orders")).rules.business_rules.length, 2);

  // 重复批准同一 pendingId 报错（防重放/双击并发重复写入）
  await assert.rejects(s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", pendingId: p1.pending_id }), (e) => e.code === "not-found");

  // 20 条并发 propose + 20 条并发 approve：全局写链保证 rules_id 严格连续 3..22 无重号
  const batch = Array.from({ length: 20 }, (_, i) => "并发规则_" + i);
  await Promise.all(batch.map((n) => s.proposeRule("default", { ...mk(n), input: { ...mk(n).input, category_check: "must_write" } })));
  const curPend = (await s.readProfile("default", "demo", "orders")).pending;
  assert.equal(curPend.length, 20);
  const approvals = await Promise.all(curPend.map((item) => s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", pendingId: item.pending_id })));
  const ids = approvals.map((r) => r.assignedRulesId).sort((a, b) => a - b);
  assert.deepEqual(ids, Array.from({ length: 20 }, (_, i) => i + 3), "并发审批发号严格唯一且连续递增");
  const disk = await s.readProfile("default", "demo", "orders");
  assert.equal(disk.pending.length, 0);
  assert.equal(disk.rules.business_rules.length, 22);
  assert.equal(new Set(disk.rules.business_rules.map((r) => r.rules_id)).size, 22);
});

test("规则修改保留原编号、概述更新置 ready、删除不重排编号、schema 刷新绝不覆盖档案内容", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  await s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", schema: SCHEMA });
  const r1 = await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: "add_rule", bucket: "metrics", rules_name: "GMV", content: "sum(paid)", rationale: "核心指标公式" } });
  await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: "add_rule", bucket: "business_rules", rules_name: "测试剔除", content: "剔除 -test", rationale: "通用过滤规范" } });

  // 修改 #1 保留原 rules_id
  const up = await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: "update_rule", bucket: "metrics", target_id: r1.assignedRulesId, rules_name: "实付GMV", content: "sum(pay_amount) 剔除退款", origin: "engineer", rationale: "口径修正并保留原规则编号" } });
  assert.equal(up.assignedRulesId, undefined);
  assert.equal(up.nextProfile.rules.metrics[0].rules_id, r1.assignedRulesId);
  assert.equal(up.nextProfile.rules.metrics[0].rules_name, "实付GMV");

  // 概述更新
  await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: 'update_overview', overview: { when_to_use: "查订单成交与渠道转化时使用", keywords: ["订单", "GMV"] }, rationale: "补全概述" } });
  let cur = await s.readProfile("default", "demo", "orders");
  assert.equal(cur.overview_status, "ready");
  assert.equal(cur.overview.when_to_use, "查订单成交与渠道转化时使用");

  // 刷新 schema 后概述与两条规则原封不动
  await s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", schema: { ...SCHEMA, probedAt: "2026-12-27T09:00:00.000Z" } });
  cur = await s.readProfile("default", "demo", "orders");
  assert.equal(cur.rules.business_rules.length, 1);
  assert.equal(cur.rules.metrics.length, 1);
  assert.equal(cur.freshness, "2026-12-27T09:00:00.000Z");

  // 删除 #1，#2 编号保持不变
  await s.deleteRule("default", "demo", "orders", "metrics", r1.assignedRulesId);
  cur = await s.readProfile("default", "demo", "orders");
  assert.equal(cur.rules.metrics.length, 0);
  assert.equal(cur.rules.business_rules[0].rules_id, 2);
});

test("旧 profile.md 一次性自动迁移为 profile.json：tags、列快照与正文笔记完整保留，后续只读写 JSON", async (t) => {
  const d = useTempDir(t);
  const dir = path.join(d, "workspaces", "default", "sources", "demo", "tables", "orders");
  mkdirSync(dir, { recursive: true });
  const legacyMd = [
    '---', 'source: "demo"', 'table: "orders"', 'displayName: "旧订单表"', 'tags: ["订单", "财务"]',
    'schemaSnapshot:', '  columns:', '    - name: "id"', '      type: "int"', '      nullable: false', '      sample: "9"', '  probedAt: "2026-12-25T00:00:00.000Z"',
    '---', '## 标签', '- 金额为含税价', '- 关联 users 用 user_id',
  ].join("\n");
  writeFileSync(path.join(dir, "profile.md"), legacyMd, "utf8");

  const s = new DataVoiceStore(d);
  const migrated = await s.readProfile("default", "demo", "orders");
  assert.ok(migrated, "旧档案应自动迁移为 JSON 档案");
  assert.equal(migrated.displayName, "旧订单表");
  assert.deepEqual(migrated.tags, ["订单", "财务"]);
  assert.equal(migrated.schemaSnapshot.columns.length, 1);
  assert.ok(migrated.note.includes("金额为含税价"));
  assert.ok(existsSync(path.join(dir, "profile.json")), "迁移后磁盘生成 profile.json");
});

test("渐进式概述清单：无独立聚合索引文件、实时从 overview 现场组装、关键词精准过滤", async (t) => {
  const d = useTempDir(t);
  await writeFileSync(path.join(d, "o.csv"), "id\n1\n");
  await writeFileSync(path.join(d, "a.csv"), "id\n1\n");
  const s = new DataVoiceStore(d);
  await s.addSource(srcConfig("local", { rootPath: d }, { id: "loc", name: "本地数据" }));
  await s.upsertSchemaSnapshot("default", { sourceId: "loc", tableId: "orders", sourceKind: "local", schema: SCHEMA, displayName: "零售订单表" });
  await s.upsertSchemaSnapshot("default", { sourceId: "loc", tableId: "attendance", sourceKind: "local", schema: SCHEMA, displayName: "员工考勤表" });
  await s.approveRule("default", { sourceId: "loc", tableId: "orders", sourceKind: "local", direct: { action: "update_overview", overview: { summary: "线上零售订单主表", when_to_use: "查订单成交额和渠道转化时使用", keywords: ["订单", "营收"] }, rationale: "补全订单表概述" } });
  await s.approveRule("default", { sourceId: "loc", tableId: "attendance", sourceKind: "local", direct: { action: "update_overview", overview: { summary: "员工每日打卡考勤记录", when_to_use: "查迟到与出勤率时使用", keywords: ["考勤", "打卡"] }, rationale: "补全考勤表概述" } });

  const tools = Object.fromEntries(createDataVoiceTools({ store: s, tenant: "default" }).map((t) => [t.name, t]));
  const all = await tools.datavoice_profile_overviews.execute({}, {});
  assert.equal(all.totalMatchingTables, 2);
  assert.ok(all.sources.length >= 1);
  assert.equal(all.tables.find((x) => x.tableId === "orders").overview_status, "ready");
  assert.deepEqual(all.tables.find((x) => x.tableId === "orders").ruleCounts, {});

  const hit = await tools.datavoice_profile_overviews.execute({ keyword: "考勤" }, {});
  assert.equal(hit.totalMatchingTables, 1);
  assert.equal(hit.tables[0].tableId, "attendance");

  // 实时性：修改概述后立刻再查，立即反映（无独立缓存文件）
  await s.approveRule("default", { sourceId: "loc", tableId: "orders", sourceKind: "local", direct: { action: "update_overview", overview: { summary: "跨境B2B批发订单总表" }, rationale: "更新概述" } });
  const after = await tools.datavoice_profile_overviews.execute({ keyword: "跨境" }, {});
  assert.equal(after.totalMatchingTables, 1);
  assert.equal(after.tables[0].summary, "跨境B2B批发订单总表");
  // 确认没有创建任何 INDEX.md 或聚合索引文件
  const allFiles = [];
  const walk = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else allFiles.push(e.name); } };
  walk(d);
  assert.ok(allFiles.every((f) => f.endsWith(".json") || f.endsWith(".csv")), "目录下只允许 JSON 档案/源兜底文件与 CSV 原始文件: " + allFiles.join(","));
  assert.ok(!allFiles.includes("INDEX.md") && !allFiles.includes("index.md"));
});

test("AI 工具与侧边栏指令共用同一存储发号逻辑；apply 原生注册两个 Skill 并随 disposer 清理", async (t) => {
  const d = useTempDir(t);
  const store = new DataVoiceStore(d);
  await store.addSource(srcConfig("demo", {}, { id: "demo" }));
  const byName = Object.fromEntries(createDataVoiceTools({ store, tenant: "default" }).map((t) => [t.name, t]));

  const pr = await byName.datavoice_rule_propose.execute({ sourceId: "demo", tableId: "orders", action: "add_rule", bucket: "enum_scenarios", rules_name: "订单状态场景", content: "按场景选", origin: "engineer", cases: [{ scene: "成交", values: ["paid", "done"] }], category_check: "must_write", rationale: "不同分析场景需要严格区分状态子集" }, {});
  assert.equal(pr.result, "pending");
  assert.ok(pr.target.includes("枚举场景") || pr.target.includes("枚举值使用场景") || pr.target.length > 0);

  const flt = await byName.datavoice_rule_propose.execute({ sourceId: "demo", tableId: "orders", action: "add_rule", bucket: "business_rules", rules_name: "本月金额", content: "本月 GMV 是 987 万", category_check: "not_allowed", rationale: "具体数值结果不能写入" }, {});
  assert.equal(flt.result, "filtered");

  const lst = await byName.datavoice_rule_review.execute({ action: "list" }, {});
  assert.equal(lst.items.length, 1, "跨表 list 只返回未过滤的 1 条 pending");

  // 对话内确认直接入库（approve_direct）
  const direct = await byName.datavoice_rule_review.execute({ action: "approve_direct", sourceId: "demo", tableId: "orders", bucket: "business_rules", rules_name: "对话确认规则", content: "以后按此口径算", origin: "business" }, {});
  assert.equal(direct.result, "approved");
  assert.equal(direct.assignedRulesId, 1, "approve_direct 排在正式第一位所以拿 #1（先前的提案还没批）");

  const ap = await byName.datavoice_rule_review.execute({ action: "approve", sourceId: "demo", tableId: "orders", pendingId: pr.pendingId }, {});
  assert.equal(ap.assignedRulesId, 2, "随后批准提案拿 #2");

  const rd = await byName.datavoice_read_profile.execute({ sourceId: "demo", tableId: "orders" }, {});
  assert.equal(rd.profile.rules.business_rules.length, 1);
  assert.equal(rd.profile.rules.enum_scenarios.length, 1);
  assert.equal(rd.profile.rules.enum_scenarios[0].rules_id, 2);

  // Skill 注册验证：apply 调用 ctx.skills.register 注册两个 Skill，disposer 干净卸载
  const registeredSkills = [];
  const disposedSkills = [];
  const ctx = {
    tools: { register() { return () => {}; } },
    logger: { warn() {} },
    get: (k) => (k === "skills" ? { register(def) { registeredSkills.push(def); return () => { disposedSkills.push(def.name); }; } } : undefined),
  };
  const dispose = await mod.apply(ctx, { enabled: true, dataDir: d, activeTenant: "default", sources: [srcConfig("demo", {}, { id: "demo" })] });
  assert.deepEqual(registeredSkills.map((x) => x.name), ["datavoice-table-matching", "datavoice-rules-archive"]);
  assert.ok(registeredSkills.every((x) => x.description.length > 10 && x.content.includes("datavoice_") && x.source === "runtime"));
  assert.ok(TABLE_MATCHING_SKILL.content.includes("datavoice_profile_overviews") && TABLE_MATCHING_SKILL.content.includes("datavoice_query") && TABLE_MATCHING_SKILL.content.includes("反问"));
  assert.ok(RULES_ARCHIVE_SKILL.content.includes("must_write") && RULES_ARCHIVE_SKILL.content.includes("not_allowed") && RULES_ARCHIVE_SKILL.content.includes("not_now"));
  assert.equal(DATA_PROFILE_SKILLS.length, 2);

  // 侧边栏指令 handleProfileAction 与工具走同一存储方法
  const sideRes = await ctx.dataVoice.handleProfileAction({ action: "add_rule", sourceId: "demo", tableId: "orders", bucket: "join_rules", rules_name: "关联用户", content: "orders.uid = users.id" });
  assert.equal(sideRes.assignedRulesId, 3, "侧边栏直接新增规则接着前两条编号拿 #3");

  await dispose();
  assert.deepEqual(disposedSkills.sort(), ["datavoice-rules-archive", "datavoice-table-matching"], "插件卸载时注册的 Skill 被完整注销");
});


test("index.json 快照携带表级与源级数据档案供侧边栏渲染；损坏 JSON 抛 corrupt-profile 且不被覆盖", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  await s.addSource(srcConfig("demo", {}, { id: "demo", name: "内置示例" }));
  await s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", schema: SCHEMA });
  await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: "update_overview", overview: { summary: "内置订单表", when_to_use: "测试概述注入" }, rationale: "写概述" } });
  await s.proposeRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", input: { action: "add_rule", bucket: "business_rules", rules_name: "待批规则", content: "演示待审批展示", category_check: "must_write", rationale: "用于验证快照待审批列表字段" } });
  await s.approveRule("default", { sourceId: "demo", sourceKind: "demo", displayName: "内置示例", direct: { action: "update_overview", overview: { summary: "内置演示数据源", when_to_use: "开箱体验演示" }, rationale: "写源概述" } });

  const { buildIndexSnapshot } = await import("../lib/internal.mjs");
  const snap = await buildIndexSnapshot(s, "default");
  const row = snap.tables.find((x) => x.tableId === "orders");
  assert.ok(row && row.profile, "快照 tables 元素必须携带 profile 对象");
  assert.equal(row.profile.overview.summary, "内置订单表");
  assert.equal(row.profile.pending.length, 1);
  const sRow = snap.sources.find((x) => x.id === "demo");
  assert.ok(sRow.profile && sRow.profile.overview.summary === "内置演示数据源", "快照 sources 元素携带源级 profile");

  const pf = path.join(d, "workspaces", "default", "sources", "demo", "tables", "orders", "profile.json");
  const { writeFileSync, readFileSync } = await import("node:fs");
  writeFileSync(pf, "{ broken json not valid", "utf8");
  await assert.rejects(s.readProfile("default", "demo", "orders"), (e) => e.code === "corrupt-profile");
  await assert.rejects(s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", schema: SCHEMA }), (e) => e.code === "corrupt-profile");
  assert.equal(readFileSync(pf, "utf8"), "{ broken json not valid", "损坏的原文件必须保留供人工恢复，绝不能被自动覆盖");
});

test("writeIndexSnapshots 写出紧凑单行 JSON（防宿主 workspaceFiles.read 默认 maxLines=5000 截断导致 JSON.parse 失败）", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  await s.addSource(srcConfig("demo", {}, { id: "demo" }));
  await s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", schema: SCHEMA });
  const { writeIndexSnapshots } = await import("../lib/internal.mjs");
  const { readFileSync } = await import("node:fs");
  await writeIndexSnapshots(s, "default", []);
  const txt = readFileSync(path.join(d, "index.json"), "utf8");
  assert.ok(txt.trim().split("\n").length < 10, "index.json 必须为紧凑单行/少行格式，不能是数千行的缩进 JSON");
  const parsed = JSON.parse(txt);
  assert.ok(parsed.tables.length === 1 && parsed.tables[0].profile, "紧凑 JSON 反序列化后结构完整且带 profile");
});

test("volatile 事件通道（profileNonce 触发 settings/document-updated 且末尾调 scheduleSync）不会取消待执行的数据档案操作", async (t) => {
  const d = useTempDir(t);
  const handlers = new Map();
  const configObj = { enabled: true, dataDir: d, activeTenant: "default", sources: [srcConfig("demo", {}, { id: "demo" })], profileNonce: 0, profileAction: "" };
  const ctx = {
    tools: { register() { return () => {}; } },
    logger: { warn() {} },
    fiber: { effectiveConfig: configObj },
    on(ev, fn) { const arr = handlers.get(ev) || []; arr.push(fn); handlers.set(ev, arr); return () => {}; },
  };
  const dispose = await mod.apply(ctx, configObj);
  await storeSeed(d);
  async function storeSeed(dir) { const st = new DataVoiceStore(dir); await st.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", schema: SCHEMA }); }
  // 模拟宿主 settings.update 写入 volatile 字段并广播事件（无配置热重启）
  configObj.profileAction = JSON.stringify({ action: "add_rule", sourceId: "demo", tableId: "orders", bucket: "business_rules", rules_name: "事件通道规则", content: "通过 volatile 事件触发直接入库", origin: "engineer" });
  configObj.profileNonce = Date.now();
  for (const fn of handlers.get("settings/document-updated") || []) fn("data-voice");
  await new Promise((r) => setTimeout(r, 450));
  const disk = await new DataVoiceStore(d).readProfile("default", "demo", "orders");
  assert.ok(disk?.rules.business_rules.some((r) => r.rules_name === "事件通道规则"), "事件调度后即使末尾调用 scheduleSync 防抖写快照，业务动作定时器也必须正常执行写库");
  await dispose();
});
