// 探针、工具注册门禁、链接解析、本机库发现与 apply 装配测试（合并原 tools、links、pg-and-discovery 测试并清除弱断言）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  DataVoiceStore, probeSource, runSourceProbeCheck, checkPrerequisites,
  createDataVoiceTools, registerDataVoiceTools, parseDataLink, normalizeLarkValue, matrixToSchema, matrixToRows,
  discoverLocalDatabases, parsePgCsv,
} from "../lib/internal.mjs";
import * as mod from "../lib/index.mjs";
import { useTempDir, srcConfig } from "./helpers.mjs";
import { DatabaseSync } from "node:sqlite";

test("probeSource 与 runSourceProbeCheck：本地分支精确返回 ok 与原因，prereqs 结构完备", async (t) => {
  const d = useTempDir(t);
  assert.equal((await probeSource(srcConfig("demo"))).ok, true);
  assert.equal((await probeSource(srcConfig("local", { rootPath: d }))).ok, true);
  const missing = await probeSource(srcConfig("local", { rootPath: d + "/missing" }));
  assert.equal(missing.ok, false);
  assert.ok(missing.detail.includes("不存在"));

  const dbPath = path.join(d, "ok.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE t(a INT)");
  db.close();
  assert.equal((await probeSource(srcConfig("sqlite", { dbPath }))).ok, true);
  assert.equal((await probeSource(srcConfig("sqlite", { dbPath: d + "/none.sqlite" }))).ok, false);

  const chk = await runSourceProbeCheck(srcConfig("lark-sheet", { url: "https://example.com" }));
  assert.equal(typeof chk.ok, "boolean");
  assert.equal(typeof chk.checkedAt, "string");
  assert.ok(Array.isArray(chk.prereqs) && chk.prereqs.length >= 1);
  assert.equal(chk.prereqs[0].name, "lark-cli");
  assert.ok(Array.isArray(await checkPrerequisites("demo")));
  assert.equal((await checkPrerequisites("demo")).length, 0, "零依赖 demo 源不需要任何外部 prereq");
});

test("10 个 agent 工具注册契约：名称、output.schema 与 required 声明完整且 additionalProperties=false", (t) => {
  const defs = createDataVoiceTools({ store: new DataVoiceStore(useTempDir(t)), tenant: "default" });
  assert.deepEqual(defs.map((d) => d.name), [
    "datavoice_query", "datavoice_list_sources", "datavoice_list_tables",
    "datavoice_profile_overviews", "datavoice_read_profile", "datavoice_rule_propose", "datavoice_rule_review",
    "datavoice_refresh_schema", "datavoice_add_source", "datavoice_remove_source",
  ]);
  for (const d of defs) {
    assert.ok(d.description.length > 10);
    assert.equal(d.parameters.type, "object");
    assert.equal(d.parameters.additionalProperties, false, d.name + " 必须禁止未声明参数");
    if (d.parameters.required !== undefined) assert.ok(Array.isArray(d.parameters.required));
    assert.ok(d.output && d.output.schema && typeof d.output.render === "function");
  }
});

test("datavoice_add_source 门禁：测试连接失败的源绝不写入注册表；通过的源登记并记录 lastProbe/probeOk", async (t) => {
  const d = useTempDir(t);
  const store = new DataVoiceStore(d);
  const byName = Object.fromEntries(createDataVoiceTools({ store, tenant: "default" }).map((t) => [t.name, t]));

  // 不可达端口（127.0.0.1:1 连接立即拒绝）的 MySQL 源：必须报错且不保存
  await assert.rejects(
    byName.datavoice_add_source.execute({ id: "bad-mysql", kind: "mysql", name: "不可达", visibility: "personal", params: { host: "127.0.0.1", port: "1", database: "x" } }, {}),
    (e) => e.code === "probe-failed",
  );
  assert.equal((await store.listSources()).length, 0, "连接失败的源绝不能被保存进注册表");

  // 真实可读的本地 CSV 源：保存成功且 lastProbe / probeOk 已写回
  const csvDir = path.join(d, "csv");
  const fs = await import("node:fs/promises");
  await fs.mkdir(csvDir);
  await fs.writeFile(path.join(csvDir, "orders.csv"), "id,amount\n1,10.5\n2,20.0\n");
  const added = await byName.datavoice_add_source.execute({ id: "local-ok", kind: "local", name: "本地订单", visibility: "personal", params: { rootPath: csvDir } }, {});
  assert.equal(added.probeOk, true);
  const listed = await store.listSources();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].probeOk, true);
  assert.equal(typeof listed[0].lastProbe, "string");
});

test("工具全链路：list_tables 懒建档 → read_profile 含 schema 与标签 → refresh_schema 更新时间", async (t) => {
  const d = useTempDir(t);
  const store = new DataVoiceStore(d);
  await store.addSource(srcConfig("demo", {}, { id: "demo" }));
  const registered = [];
  const disposer = registerDataVoiceTools({ tools: { register(def) { registered.push(def); return () => {}; } }, logger: { warn() {} } }, { store, tenant: "default" });
  assert.equal(registered.length, 10);
  disposer();
  assert.equal(typeof disposer, "function");

  const byName = Object.fromEntries(registered.map((r) => [r.name, r]));
  const tables = await byName.datavoice_list_tables.execute({ sourceId: "demo" }, {});
  assert.deepEqual(tables.map((x) => x.tableId).sort(), ["customers", "orders", "refunds"]);
  assert.ok(existsSync(path.join(d, "workspaces", "default", "sources", "demo", "tables", "orders", "profile.json")));

  const prof = await byName.datavoice_read_profile.execute({ sourceId: "demo", tableId: "orders" }, {});
  assert.equal(prof.scope, "table");
  assert.equal(prof.profile.schemaSnapshot.columns.length, 7);
  assert.ok(prof.profile.overview && typeof prof.profile.overview.summary === "string");
  const fresh = await byName.datavoice_refresh_schema.execute({ sourceId: "demo", tableId: "orders" }, {});
  assert.equal(fresh.columnCount, 7);
  const profAfter = await byName.datavoice_read_profile.execute({ sourceId: "demo", tableId: "orders" }, {});
  assert.equal(profAfter.profile.freshness, fresh.freshness);

  await assert.rejects(byName.datavoice_list_tables.execute({ sourceId: "nope" }, {}), (e) => e.code === "not-found");
  await assert.rejects(byName.datavoice_add_source.execute({ id: "demo", kind: "demo", name: "重复", visibility: "personal", params: {} }, {}), (e) => e.code === "dup-id" || e.code === "probe-failed");
});

test("链接解析与二维表矩阵归一：识别飞书/Google，剔除全空占位假列", () => {
  assert.equal(parseDataLink("https://my.feishu.cn/wiki/Nb2twZhNdiqXjykS9jfcMsTynDh?from=1").urlType, "wiki");
  assert.equal(parseDataLink("https://xxx.feishu.cn/base/bascnABC123").token, "bascnABC123");
  assert.equal(parseDataLink("https://docs.google.com/spreadsheets/d/1AbCdEf/edit").platform, "gws");
  assert.throws(() => parseDataLink("https://example.com/random"), (e) => e.code === "unsupported-url");

  assert.equal(normalizeLarkValue([{ text: "标签A" }, { text: "标签B" }]), "标签A标签B");
  assert.equal(normalizeLarkValue({ name: "张三" }), "张三");

  const pad = (r) => r.concat(Array(Math.max(0, 20 - r.length)).fill(""));
  const m = [pad(["城市", "金额"]), pad(["上海", "120"]), pad(["北京", "80"])];
  assert.deepEqual(matrixToSchema(m).columns.map((c) => [c.name, c.type]), [["城市", "string"], ["金额", "int"]]);
  assert.deepEqual(matrixToRows(m, 10), [{ 城市: "上海", 金额: "120" }, { 城市: "北京", 金额: "80" }]);
});

test("PG CSV 解析与本地数据库发现：只把 .db/.sqlite 入库候选，忽略 txt/csv", async (t) => {
  assert.deepEqual(parsePgCsv('name,desc\r\n"a,b","say ""hi"""\r\n'), [{ name: "a,b", desc: 'say "hi"' }]);
  const d = useTempDir(t);
  const sub = path.join(d, "local-db");
  const fs = await import("node:fs/promises");
  await fs.mkdir(sub);
  await fs.writeFile(path.join(sub, "sales.db"), "not-a-real-sqlite-but-discovery-only-stats");
  await fs.writeFile(path.join(sub, "notes.txt"), "skip");
  const cands = await discoverLocalDatabases(d, [d], false);
  const sqliteCands = cands.filter((c) => c.kind === "sqlite" && String(c.params.dbPath || "").startsWith(d));
  assert.deepEqual(sqliteCands.map((c) => c.name), ["sales"], "临时目录下的 .db 应被发现，而 .txt 不得入候选");
});

test("标准 DSH apply 装配与 disposer 清理：导出契约干净，启用挂服务注册工具，清理彻底卸载", (t) => {
  assert.deepEqual(Object.keys(mod).sort(), ["Config", "DataVoiceError", "DataVoiceStore", "apply", "inject"]);
  // 核心依赖仅需 tools/workspaceRegistry/configEditor；llm/agentDefaultModel 按需 ctx.get，缺失时不影响插件加载
  assert.deepEqual(mod.inject, ["tools", "workspaceRegistry", "configEditor"]);

  const d = useTempDir(t);
  const registered = [];
  const ctx = { tools: { register(def) { registered.push(def.name); return () => {}; } }, logger: { warn() {}, info() {} } };
  const disposer = mod.apply(ctx, { enabled: true, dataDir: d, activeTenant: "default", sources: [] });
  t.after(() => { Promise.resolve(disposer()).catch(() => {}); });
  assert.equal(typeof disposer, "function");
  assert.ok(ctx.dataVoice && ctx.dataVoice.store instanceof mod.DataVoiceStore, "ctx.dataVoice.store 必须是真实的 DataVoiceStore 实例");
  assert.equal(ctx.dataVoice.store.dataDir, d);
  assert.equal(registered.length, 10);

  // 禁用分支不装配、不注册工具
  const offRegistered = [];
  const ctxOff = { tools: { register(def) { offRegistered.push(def.name); return () => {}; } }, logger: { warn() {} } };
  const noop = mod.apply(ctxOff, { enabled: false, dataDir: d });
  noop();
  assert.equal(offRegistered.length, 0);
  assert.equal(ctxOff.dataVoice, undefined);
});

test("无 configEditor 环境下 apply 仍以 config.sources 为初始事实源（npm bundle 直装不误读旧 sources.json）", async (t) => {
  const d = useTempDir(t);
  // 预先放一个脏的 legacy sources.json（包含已删掉的旧源），验证新装配绝不回读它！
  const fs = await import("node:fs/promises");
  await fs.writeFile(path.join(d, "sources.json"), JSON.stringify({ sources: [{ id: "stale-old", kind: "demo", name: "旧源", visibility: "shared", owner: "x", params: {}, createdAt: "" }] }));
  const tools = new Map();
  const ctx = { tools: { register(def) { tools.set(def.name, def); return () => {}; } }, logger: { warn() {} } };
  const dispose = await mod.apply(ctx, {
    enabled: true, dataDir: d, activeTenant: "default",
    sources: [{ id: "demo", kind: "demo", name: "内置示例", visibility: "shared", owner: "current-user", params: {}, tags: [], createdAt: "" }],
  });
  t.after(() => { Promise.resolve(dispose()).catch(() => {}); });
  const tables = await tools.get("datavoice_list_tables").execute({ sourceId: "demo" }, {});
  assert.deepEqual(tables.map((x) => x.tableId).sort(), ["customers", "orders", "refunds"]);
  await assert.rejects(tools.get("datavoice_list_tables").execute({ sourceId: "stale-old" }, {}), (e) => e.code === "not-found", "绝不得读取 legacy sources.json 里的陈旧源");
});

test("真实 DSH ConfigEditor 契约：传入 Entry 对象实例并经 configEditor.edit 持久化 sources（不传字符串 id）", async (t) => {
  const d = useTempDir(t);
  const entryObj = { options: { id: "data-voice" }, name: "@oh-summy/data-voice" };
  const allEntries = [entryObj, { options: { id: "other" }, name: "@oh-summy/other" }];
  let stored = { enabled: true, dataDir: d, sources: [] };
  const ctx = {
    tools: { register() { return () => {}; } },
    logger: { warn() {} },
    configEditor: {
      entries: () => allEntries,
      edit: async (entry, change) => {
        // 复刻 @deepseek-ai/dsh-config-editor/src/index.ts:270 的真实校验：
        if (!allEntries.includes(entry)) throw new Error("Configuration entry is no longer available");
        const nextCfg = change({ ...stored }, {});
        Object.assign(stored, nextCfg);
        if (liveConfig) liveConfig.sources = nextCfg.sources; // 模拟 cordis volatile 热更新原地生效
      },
    },
  };
  const liveConfig = { ...stored };
  const dispose = await mod.apply(ctx, liveConfig);
  t.after(() => { Promise.resolve(dispose()).catch(() => {}); });
  await ctx.dataVoice.store.addSource(srcConfig("local", { rootPath: d }, { id: "persisted-src" }));
  assert.equal(stored.sources.length, 1, "addSource 必须通过 ConfigEditor.edit 写回持久化配置");
  assert.equal(stored.sources[0].id, "persisted-src");
  assert.deepEqual((await ctx.dataVoice.store.listSources()).map((s) => s.id), ["persisted-src"]);
});

test("HMR AsyncLocalStorage 隔离：在模拟 hmr.executing ALS 上下文中触发源写入不抛 HMR transactions cannot be nested", async (t) => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const d = useTempDir(t);
  const executing = new AsyncLocalStorage();
  const entryObj = { options: { id: "data-voice" }, name: "@oh-summy/data-voice" };
  const allEntries = [entryObj];
  let stored = { enabled: true, dataDir: d, sources: [] };
  const ctx = {
    tools: { register() { return () => {}; } },
    logger: { warn() {} },
    get: (k) => (k === "hmr" ? { executing } : undefined),
    configEditor: {
      entries: () => allEntries,
      edit: async (entry, change) => {
        await new Promise((r) => setTimeout(r, 10)); // 跨一个异步 tick，确保 ALS 上下文贯穿
        if (executing.getStore()) throw new Error("HMR transactions cannot be nested");
        if (!allEntries.includes(entry)) throw new Error("Configuration entry is no longer available");
        const nextCfg = change({ ...stored }, {});
        stored = { ...stored, ...nextCfg };
        liveConfig.sources = nextCfg.sources;
      },
    },
  };
  const liveConfig = { ...stored };
  const dispose = await mod.apply(ctx, liveConfig);
  t.after(() => { Promise.resolve(dispose()).catch(() => {}); });

  await executing.run(true, async () => {
    await ctx.dataVoice.store.addSource(srcConfig("local", { rootPath: d }, { id: "inside-hmr-src" }));
  });
  assert.deepEqual(stored.sources.map((s) => s.id), ["inside-hmr-src"]);
});
