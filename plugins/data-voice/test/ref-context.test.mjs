// @数据源 agent/pre-step 自动上下文展开专项测试（强断言：不可变性、防重复注入、消息结构合规、容错不阻断）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { DataVoiceStore, expandDataSourceInMessages, extractDataSourceRefs, buildDataSourceContextText } from "../lib/internal.mjs";
import { useTempDir } from "./helpers.mjs";

test("extractDataSourceRefs：兼容自闭合与成对标签，解码属性转义，剥离标签为可读 @名称", () => {
  const input = '前 <data_source ref="src:demo" label="内置&amp;示例" sourceId="demo"/> 中 <data_source sourceId="pg1" tableId="public.users" label="用户">x</data_source> 尾';
  const { cleanText, refs } = extractDataSourceRefs(input);
  assert.deepEqual(cleanText, "前 @内置&示例 中 @用户 尾");
  assert.deepEqual(refs, [
    { sourceId: "demo", label: "内置&示例" },
    { sourceId: "pg1", tableId: "public.users", label: "用户" },
  ]);
  assert.deepEqual(extractDataSourceRefs("普通 @文件.csv 文本"), { cleanText: "普通 @文件.csv 文本", refs: [] });
});

test("expandDataSourceInMessages：预读真实数据生成上下文消息，严格遵守不可变性与消息结构规范", async (t) => {
  const store = new DataVoiceStore(useTempDir(t));
  await store.addSource({ id: "demo", kind: "demo", name: "内置示例数据", visibility: "personal", owner: "t", params: {}, createdAt: "" });

  const originalContent = Object.freeze([Object.freeze({ type: "text", text: '<data_source sourceId="demo" label="示例数据"/>' + " 这是啥数据？" })]);
  const userMsg = Object.freeze({ id: "u1", role: "user", source: Object.freeze({ kind: "user" }), content: originalContent });
  const pluginMsg = { id: "p1", role: "user", source: { kind: "plugin:data-voice" }, content: [{ type: "text", text: "旧快照" }] };
  const assistantMsg = { id: "a1", role: "assistant", source: { kind: "model" }, content: [{ type: "text", text: "回答" }] };

  const out = await expandDataSourceInMessages([userMsg, pluginMsg, assistantMsg], store);
  // 原冻结对象未被修改（若原地 mutate 在 strict mode 下会直接抛 TypeError）
  assert.equal(userMsg.content[0].text.includes("<data_source"), true);
  assert.equal(out.length, 4, "只在含标签的用户消息后插入 1 条上下文消息，已有插件快照与非 user 消息保持原样");
  assert.equal(out[0].content[0].text, "@示例数据 这是啥数据？");
  assert.notEqual(out[0], userMsg, "修改的消息生成新对象");

  const injected = out[1];
  assert.equal(injected.role, "user");
  assert.equal(injected.source.kind, "plugin:data-voice");
  assert.equal(typeof injected.id, "string");
  assert.ok(injected.id.length >= 10);
  assert.ok(Array.isArray(injected.content) && injected.content[0].type === "text");
  assert.ok(injected.content[0].text.includes("<referenced-data-sources>"));
  assert.ok(injected.content[0].text.includes("张伟"), "注入的真实样本行来自 demo customers 表");
  assert.equal(out[2], pluginMsg, "已有插件消息原对象保持不变");

  // 用展开后的消息再执行一次 pre-step：不会再次注入重复快照
  const out2 = await expandDataSourceInMessages(out, store);
  assert.equal(out2.length, out.length);
});

test("pre-step 容错：未知 sourceId 或坏源不会阻断用户消息本身，只产出降级提示；buildDataSourceContextText 去重", async (t) => {
  const store = new DataVoiceStore(useTempDir(t));
  const userMsg = { id: "u", role: "user", source: { kind: "user" }, content: [{ type: "text", text: '<data_source sourceId="ghost" label="幽灵"/>' + " 看一下" }] };
  const out = await expandDataSourceInMessages([userMsg], store);
  assert.equal(out[0].content[0].text, "@幽灵 看一下");
  assert.equal(out.length, 2, "即便源不存在也正常产出一条降级上下文说明，绝不抛异常导致整轮失败");

  await store.addSource({ id: "demo", kind: "demo", name: "demo", visibility: "personal", owner: "t", params: {}, createdAt: "" });
  const text = await buildDataSourceContextText(store, [
    { sourceId: "demo", label: "a" }, { sourceId: "demo", label: "a" }, { sourceId: "demo", label: "b" },
  ]);
  assert.equal(text.split("## 数据源：demo").length - 1, 1, "同一 sourceId 的重复引用只展开一次");
});
