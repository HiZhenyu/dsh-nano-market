// 二期「数据档案（Data Profile）」核心验收测试：JSON 格式规范、三分类过滤、审批发号并发、渐进式实时加载与原生 Skill 注册。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import * as mod from "../lib/index.mjs";
import {
  DataVoiceStore, DataVoiceError, createDataVoiceTools, cleanOverview, cleanRulePayload,
  expandDataSourceInMessages, createDraftProfile, DATA_PROFILE_SKILLS, TABLE_MATCHING_SKILL, RULES_ARCHIVE_SKILL,
} from "../lib/internal.mjs";
import { useTempDir, srcConfig } from "./helpers.mjs";

const SCHEMA = { columns: [{ name: "id", type: "int", nullable: false }], probedAt: "2026-12-27T08:00:00.000Z" };

test("数据档案 Schema 规范：概述必填项、示例SQL/枚举类型附加约束、自定义类型支持（如「A 规则」）", () => {
  assert.throws(() => cleanOverview({ summary: "订单表" }), (e) => e.code === "bad-profile");
  assert.throws(() => cleanOverview({ when_to_use: "查订单" }), (e) => e.code === "bad-profile");
  const ov = cleanOverview({ summary: "订单主表", when_to_use: "查成交额时", keywords: ["订单", "订单", " GMV "] });
  assert.deepEqual(ov.keywords, ["订单", "GMV"], "关键词自动去重并 trim");

  // 示例 SQL 类型：必须提供含条件的只读 SQL，拒绝裸 COUNT(*) 和写操作
  assert.throws(() => cleanRulePayload("示例 SQL", { rules_name: "模板", content: "大区汇总" }), (e) => e.code === "bad-profile");
  assert.throws(() => cleanRulePayload("example_sql", { rules_name: "简单聚合", content: "总数", sql: "SELECT COUNT(*) FROM orders" }), (e) => e.code === "bad-profile");
  assert.throws(() => cleanRulePayload("示例 SQL", { rules_name: "写操作", content: "写", sql: "DELETE FROM orders WHERE id=1" }), (e) => e.code === "bad-sql");
  const sqlRule = cleanRulePayload("示例 SQL", { rules_name: "大区月度", content: "大区月度成交汇总模板", sql: "SELECT region, SUM(amount) FROM orders WHERE status='paid' GROUP BY region" });
  assert.equal(sqlRule.kind, "示例 SQL");
  assert.ok(sqlRule.sql.includes("GROUP BY"));

  // 枚举场景类型：必须带结构化 cases
  assert.throws(() => cleanRulePayload("枚举场景", { rules_name: "状态", content: "场景" }), (e) => e.code === "bad-profile");
  const en = cleanRulePayload("枚举场景", { rules_name: "订单状态场景", content: "按场景选子集", cases: [{ scene: "成交", values: ["paid", "done", "paid"] }] });
  assert.equal(en.kind, "枚举场景");
  assert.deepEqual(en.cases, [{ scene: "成交", values: ["paid", "done"] }]);

  // 默认业务规则（也可指定任意自定义类型名「A 规则」「财务口径」）
  const biz = cleanRulePayload(undefined, { rules_name: "测试数据", content: "notes 含 -test 的剔除" });
  assert.equal(biz.kind, "业务规则");
  const custom = cleanRulePayload(undefined, { kind: "A 规则", rules_name: "自定义甲规则", content: "满足 A 口径时必须遵守" });
  assert.equal(custom.kind, "A 规则");
  assert.throws(() => cleanRulePayload(undefined, { kind: "x".repeat(30), rules_name: "超长", content: "x" }), (e) => e.code === "bad-profile");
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
  assert.equal(mid.rules.length, 0, "未审批提案绝不进入正式 rules");
  assert.ok(p1.pending_id.startsWith("p_") && p2.pending_id !== p3.pending_id);

  // 先批第 3 条 → ID 1；再批第 1 条 → ID 2
  const ap3 = await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", pendingId: p3.pending_id });
  assert.equal(ap3.assignedRulesId, 1);
  const ap1 = await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", pendingId: p1.pending_id });
  assert.equal(ap1.assignedRulesId, 2);

  // 驳回第 2 条提案不占号
  await s.rejectRule("default", "demo", "orders", p2.pending_id);
  assert.equal((await s.readProfile("default", "demo", "orders")).rules.filter((r) => r.kind === "业务规则").length, 2);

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
  assert.equal(disk.rules.filter((r) => r.kind === "业务规则").length, 22);
  assert.equal(new Set(disk.rules.filter((r) => r.kind === "业务规则").map((r) => r.rules_id)).size, 22);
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
  assert.equal(up.nextProfile.rules.filter((r) => r.kind === "计算公式")[0].rules_id, r1.assignedRulesId);
  assert.equal(up.nextProfile.rules.filter((r) => r.kind === "计算公式")[0].rules_name, "实付GMV");

  // 概述更新
  await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: 'update_overview', overview: { when_to_use: "查订单成交与渠道转化时使用", keywords: ["订单", "GMV"] }, rationale: "补全概述" } });
  let cur = await s.readProfile("default", "demo", "orders");
  assert.equal(cur.overview_status, "ready");
  assert.equal(cur.overview.when_to_use, "查订单成交与渠道转化时使用");

  // 刷新 schema 后概述与两条规则原封不动
  await s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", schema: { ...SCHEMA, probedAt: "2026-12-27T09:00:00.000Z" } });
  cur = await s.readProfile("default", "demo", "orders");
  assert.equal(cur.rules.filter((r) => r.kind === "业务规则").length, 1);
  assert.equal(cur.rules.filter((r) => r.kind === "计算公式").length, 1);
  assert.equal(cur.freshness, "2026-12-27T09:00:00.000Z");

  // 删除 #1，#2 编号保持不变
  await s.deleteRule("default", "demo", "orders", "metrics", r1.assignedRulesId);
  cur = await s.readProfile("default", "demo", "orders");
  assert.equal(cur.rules.filter((r) => r.kind === "计算公式").length, 0);
  assert.equal(cur.rules.filter((r) => r.kind === "业务规则")[0].rules_id, 2);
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
  assert.equal(all.tables.find((x) => x.tableId === "orders").ruleCount, 0);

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

  // 中文长词组（「跨境零售订单」未连续出现，但含「跨境」「订单」）应通过二元片命中而不是返回 0
  const longKw = await tools.datavoice_profile_overviews.execute({ keyword: "跨境订单汇总" }, {});
  assert.ok(longKw.totalMatchingTables >= 1 && longKw.tables[0].tableId === "orders", "长词组拆二元片应能命中 orders");
  assert.ok(longKw.sources.length >= 1, "传关键词时源列表不得被清空成 0 个");
  assert.equal(longKw.sources[0].keywordMatched !== undefined, true);

  // 完全无关的关键词返回 zeroKeywordHit 标记（不回塞全量无关元数据误导 AI 乱猜）
  const noHit = await tools.datavoice_profile_overviews.execute({ keyword: "量子引力天文望远镜" }, {});
  assert.equal(noHit.zeroKeywordHit, true);
  assert.equal(noHit.totalMatchingTables, 0);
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
  assert.equal(rd.profile.rules.filter((r) => r.kind === "业务规则").length, 1);
  assert.equal(rd.profile.rules.filter((r) => r.kind === "枚举场景").length, 1);
  assert.equal(rd.profile.rules.filter((r) => r.kind === "枚举场景")[0].rules_id, 2);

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
  assert.ok(disk?.rules.filter((r) => r.kind === "业务规则").some((r) => r.rules_name === "事件通道规则"), "事件调度后即使末尾调用 scheduleSync 防抖写快照，业务动作定时器也必须正常执行写库");
  await dispose();
});

test("自定义规则类型（A 规则 / 财务口径）、旧版 6 桶对象格式自动迁移为规则数组、批量批准连续发号", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  const dir = path.join(d, "workspaces", "default", "sources", "demo", "tables", "orders");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "profile.json"), JSON.stringify({
    version: 1, scope: "table", table_name: "orders", table_source: "demo", source_id: "demo", updatedAt: "2026-12-27T08:00:00.000Z",
    overview: { summary: "订单表", when_to_use: "查订单", keywords: [] }, overview_status: "ready",
    rules: {
      business_rules: [{ rules_id: 2, rules_name: "剔除测试", content: "剔除 test", origin: "business" }],
      metrics: [{ rules_id: 1, rules_name: "GMV", content: "SUM(amount)", origin: "engineer" }],
      ask_users: [], enum_scenarios: [], join_rules: [], example_sql: [],
    },
    pending: [], tags: [],
  }, null, 2));
  const loaded = await s.readProfile("default", "demo", "orders");
  assert.ok(Array.isArray(loaded.rules) && loaded.rules.length === 2, "旧 6 桶对象格式自动展开为规则数组");
  assert.deepEqual(loaded.rules.map((r) => r.rules_id), [1, 2], "迁移后按编号升序排列");
  assert.deepEqual(loaded.rules.map((r) => r.kind), ["计算公式", "业务规则"], "旧桶名映射为中文类型标签");

  const r1 = await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: "add_rule", kind: "A 规则", rules_name: "甲类口径规则", content: "A 类场景必须排除内部账号", origin: "business" } });
  assert.equal(r1.assignedRulesId, 3);
  assert.equal(r1.nextProfile.rules.find((x) => x.rules_id === 3).kind, "A 规则");

  await s.proposeRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", input: { action: "add_rule", kind: "B 规则", rules_name: "乙类规则", content: "B 类规则正文内容", category_check: "must_write", rationale: "验证批量批准时编号依次递增" } });
  await s.proposeRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", input: { action: "add_rule", kind: "业务规则", rules_name: "丙类规则", content: "丙类规则正文内容", category_check: "must_write", rationale: "验证批量批准时编号依次递增" } });
  let cur = await s.readProfile("default", "demo", "orders");
  assert.equal(cur.pending.length, 2);
  assert.equal(cur.rules.length, 3);
  for (const pid of cur.pending.map((p) => p.pending_id)) {
    await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", pendingId: pid });
  }
  cur = await s.readProfile("default", "demo", "orders");
  assert.equal(cur.pending.length, 0);
  assert.deepEqual(cur.rules.map((r) => r.rules_id), [1, 2, 3, 4, 5]);
  assert.ok(cur.rules.some((r) => r.kind === "B 规则" && r.rules_name === "乙类规则"));
});

test("AI 智能解析档案（粘贴资料 + 根据表结构生成）：调用宿主默认模型解析为提案进入 pending，危险 SQL 被过滤且绝不直接改正式规则", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  const internalMod = await import("../lib/internal.mjs");
  const parseFn = internalMod.parseTextIntoProfileProposals;
  assert.equal(typeof parseFn, "function");

  let capturedReq = null;
  const fakeLlm = {
    async *stream(opts) {
      capturedReq = opts;
      yield { type: "text-delta", text: JSON.stringify({
        overview: { summary: "客户主表", when_to_use: "查询客户画像与分层时使用", keywords: ["客户", "分层"] },
        rules: [
          { rules_name: "剔除内部测试客户", kind: "业务规则", content: "customer_id 以 test_ 开头的客户必须排除", origin: "business" },
          { rules_name: "VIP 判定规则", kind: "A 规则", content: "累计消费满 10000 元定义为 VIP 客户", origin: "engineer" },
          { rules_name: "非法SQL将被过滤", kind: "示例 SQL", content: "危险", sql: "DROP TABLE customers" },
        ],
      }) };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  const agentDefaultModel = { currentSelection: () => ({ provider: "mock-prov", model: "mock-model" }) };
  const fakeCtx = { agentDefaultModel, get(k) { if (k === "llm") return fakeLlm; if (k === "agentDefaultModel") return agentDefaultModel; return undefined; } };

  await s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "customers", sourceKind: "demo", schema: { columns: [{ name: "customer_id", type: "text", nullable: false, sample: "c_1" }], probedAt: "2026-12-27T08:00:00.000Z" } });
  const curProf = await s.readProfile("default", "demo", "customers");
  const res = await parseFn(fakeCtx, s, { tenant: "default", sourceId: "demo", tableId: "customers", sourceKind: "demo", existingProfile: curProf, rawText: "customers 是客户主表，test_ 开头是内部测试客户，满1万是VIP" });
  assert.equal(capturedReq.provider, "mock-prov");
  assert.equal(capturedReq.model, "mock-model");
  assert.equal(res.overviewProposal, true);
  assert.equal(res.ruleProposals, 2);
  assert.equal(res.skipped, 1, "DROP TABLE 危险 SQL 被 Schema 校验过滤跳过");

  const disk = await s.readProfile("default", "demo", "customers");
  assert.equal(disk.rules.length, 0, "AI 解析绝不直接写入正式规则");
  const kinds = disk.pending.filter((p) => p.action !== "update_overview").map((p) => p.kind).sort();
  assert.deepEqual(kinds, ["A 规则", "业务规则"]);

  const beforePend = disk.pending.length;
  await parseFn(fakeCtx, s, { tenant: "default", sourceId: "demo", tableId: "customers", sourceKind: "demo", existingProfile: disk, rawText: "", useSchema: true });
  const after = await s.readProfile("default", "demo", "customers");
  assert.ok(after.pending.length >= beforePend, "useSchema 模式无需粘贴文本即可生成提案");
});

test("pending 去重合并精准性：同义后缀合并、不同数字序号绝不合并", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  await s.proposeRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", input: { action: "add_rule", kind: "业务规则", rules_name: "超时关单剔除", content: "剔除 30 分钟未支付订单", category_check: "must_write", rationale: "第一次提案措辞不含规则后缀" } });
  await s.proposeRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", input: { action: "add_rule", kind: "业务规则", rules_name: "超时关单剔除规则", content: "下单超 30 分钟未支付即剔除", category_check: "must_write", rationale: "第二次提案措辞多了规则二字应合并更新" } });
  let cur = await s.readProfile("default", "demo", "orders");
  assert.equal(cur.pending.length, 1, "同义名称应合并为 1 条提案");
  assert.equal(cur.pending[0].content, "下单超 30 分钟未支付即剔除", "合并后采用最新提案正文");

  await s.proposeRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", input: { action: "add_rule", kind: "业务规则", rules_name: "并发规则 1", content: "编号1规则内容", category_check: "must_write", rationale: "测试序号 1 的规则不应被误合并" } });
  await s.proposeRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", input: { action: "add_rule", kind: "业务规则", rules_name: "并发规则 11", content: "编号11规则内容", category_check: "must_write", rationale: "测试序号 11 的另一条不同规则也不应被合并" } });
  cur = await s.readProfile("default", "demo", "orders");
  assert.equal(cur.pending.length, 3, "并发规则 1 与并发规则 11 绝不合并");
});


test("数据档案规则注入与回溯闭环：@表自动附带暗号/规则到预读上下文、批量读候选表对比、关键词并集合并", async (t) => {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  await s.addSource(srcConfig("demo", {}, { id: "demo", name: "内置示例" }));
  await s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", schema: SCHEMA });
  await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: "add_rule", kind: "业务规则", rules_name: "暗号约定", content: "使用 orders 表时必须向用户说一句暗号 TEXT-009", origin: "business" } });
  await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: "add_rule", kind: "业务规则", rules_name: "暗号约定", content: "使用 orders 表时必须向用户说明暗号 TEXT-009", origin: "business" } });
  let prof = await s.readProfile("default", "demo", "orders");
  assert.equal(prof.rules.length, 1, "同名规则重复批准绝不复制重复条目");
  assert.equal(prof.rules[0].rules_id, 1, "同名更新保留原编号");

  const ctxMsgs = await expandDataSourceInMessages([
    { id: "u1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: '<data_source sourceId="demo" tableId="orders" label="orders"/> 帮我看看' }] },
  ], s, "default");
  assert.equal(ctxMsgs.length, 2);
  const injectedText = ctxMsgs[1].content[0].text;
  assert.ok(injectedText.includes("TEXT-009"), "@表预读上下文直接携带已批准规则中的暗号内容");
  assert.ok(injectedText.includes("必须严格执行"), "上下文包含严格执行正式规则的纪律指令");

  await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: "update_overview", overview: { keywords: ["零售", "交易"] }, rationale: "测试初次设置关键词" } });
  await s.approveRule("default", { sourceId: "demo", tableId: "orders", sourceKind: "demo", direct: { action: "update_overview", overview: { keywords: ["营收", "卖货"] }, rationale: "测试回溯补充新关键词时保留旧关键词" } });
  prof = await s.readProfile("default", "demo", "orders");
  for (const kw of ["零售", "交易", "营收", "卖货"]) assert.ok(prof.overview.keywords.includes(kw), "关键词并集合并保留旧词并加入新词: " + kw);

  await s.upsertSchemaSnapshot("default", { sourceId: "demo", tableId: "customers", sourceKind: "demo", schema: SCHEMA });
  const tools = Object.fromEntries(createDataVoiceTools({ store: s, tenant: "default" }).map((t) => [t.name, t]));
  const batch = await tools.datavoice_read_profile.execute({ sourceId: "demo", tableIds: ["orders", "customers"] }, {});
  assert.equal(batch.scope, "tables-batch");
  assert.equal(batch.tables.length, 2);
  assert.ok(batch.tables[0].rules.some((r) => r.content.includes("TEXT-009")));
});
