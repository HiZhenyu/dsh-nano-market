import { test } from "node:test";
import assert from "node:assert/strict";
import {
  explainFeishuError, extractFeishuLogId, assertFeishuSendOk,
  resolveNotifyTarget, renderCaddyfile,
} from "../lib/index.mjs";

const KNOWN_CODES = [99992361, 230002, 230013, 230018];

test("explainFeishuError：4 个已知码独立保留 code/msg/log_id 且给出各自准确的建议", () => {
  const expectations = {
    99992361: ["open_id", "notifyAppId"],
    230002: ["机器人", "目标群"],
    230013: ["离职", "停用", "可用范围"],
    230018: ["可能", "禁言"],
  };
  for (const code of KNOWN_CODES) {
    const msg = "原始错误原文-" + code;
    const logId = "LOG-" + code;
    const text = explainFeishuError(code, msg, logId);
    assert.ok(text.includes("code " + code), "必须含 code " + code + ": " + text);
    assert.ok(text.includes(msg), "必须原样含 msg: " + text);
    assert.ok(text.includes(logId), "必须原样含 log_id: " + text);
    for (const kw of expectations[code]) assert.ok(text.includes(kw), code + " 建议应包含关键词 " + kw + ": " + text);
  }
  // 230018 绝不只归因单一原因
  const t18 = explainFeishuError(230018, "restricted", "L1");
  assert.ok(t18.includes("可能") && (t18.includes("禁言") || t18.includes("移出")), "230018 必须体现多种可能原因");
});

test("explainFeishuError：未知错误码不硬翻译猜测，只保留原始 code/msg/log_id；空 log_id 不残留后缀", () => {
  const unknownText = explainFeishuError(777777, "future unknown failure", "UNKNOWN-LOG");
  assert.ok(unknownText.includes("code 777777") && unknownText.includes("future unknown failure") && unknownText.includes("UNKNOWN-LOG"));
  assert.ok(!unknownText.includes("建议"), "未知码不应编造建议文案: " + unknownText);
  const noLog = explainFeishuError(123, "no log id", "");
  assert.ok(noLog.includes("code 123") && noLog.includes("no log id") && !noLog.includes("log_id"));
});

test("log_id 嵌套结构与顶层兜底 + assertFeishuSendOk 行为（含嵌套响应 fixture）", () => {
  assert.equal(extractFeishuLogId({ error: { log_id: "INNER" }, log_id: "OUTER" }), "INNER", "优先 error.log_id");
  assert.equal(extractFeishuLogId({ log_id: "OUTER" }), "OUTER", "顶层 log_id 兜底");
  assert.equal(extractFeishuLogId({}), "");

  // 嵌套 error.log_id 响应 fixture（官方结构）
  assert.throws(
    () => assertFeishuSendOk({ code: 99992361, msg: "cross app open_id", error: { log_id: "NESTED-LOG-001" } }),
    (err) => {
      assert.equal(err.feishuCode, 99992361);
      assert.equal(err.logId, "NESTED-LOG-001");
      assert.equal(err.permanent, true, "跨应用 open_id 属于永久错误不重试");
      assert.ok(err.message.includes("99992361") && err.message.includes("cross app open_id") && err.message.includes("NESTED-LOG-001"));
      return true;
    },
  );
  // 顶层 fallback
  assert.throws(
    () => assertFeishuSendOk({ code: 230013, msg: "user not visible", log_id: "TOP-LOG-002" }),
    (err) => err.logId === "TOP-LOG-002" && err.permanent === true && err.message.includes("TOP-LOG-002"),
  );
  // 瞬时错误仍允许重试（permanent=false）并附带「凭据有效不代表可达」提醒
  assert.throws(
    () => assertFeishuSendOk({ code: 99991400, msg: "temporary gateway glitch" }),
    (err) => err.permanent === false && err.message.includes("凭据有效不代表接收人可达"),
  );
  assert.doesNotThrow(() => assertFeishuSendOk({ code: 0, msg: "success" }));
});

test("resolveNotifyTarget（Issue #38）：group→DM 残留 chatId 绝不发群；DM ou_/on_ 前缀正确", () => {
  const g = resolveNotifyTarget({ channel: "group", notifyChatId: "oc_group_1", notifyOpenId: "ou_user_1" });
  assert.deepEqual(g, { kind: "app", receiveId: "oc_group_1", receiveIdType: "chat_id" });

  // 模拟同一配置从 group 切到 dm（草稿 chatId 保留）
  const dmAfterSwitch = resolveNotifyTarget({ channel: "dm", notifyChatId: "oc_group_1", notifyOpenId: "ou_user_1" });
  assert.deepEqual(dmAfterSwitch, { kind: "app", receiveId: "ou_user_1", receiveIdType: "open_id" });
  assert.ok(!JSON.stringify(dmAfterSwitch).includes("oc_group_1"), "请求目标中绝不能包含旧 chatId");

  const dmUnion = resolveNotifyTarget({ channel: "dm", notifyChatId: "oc_group_1", notifyOpenId: "on_union_9" });
  assert.deepEqual(dmUnion, { kind: "app", receiveId: "on_union_9", receiveIdType: "union_id" });
});

test("resolveNotifyTarget（Issue #38）：缺失本通道接收者时 fail loud，绝不跨通道回退；webhook 仅在未选群时使用", () => {
  // DM 缺 openId 但有残留 chatId → 报错，绝不回退发群
  const noDm = resolveNotifyTarget({ channel: "dm", notifyChatId: "oc_stale", notifyOpenId: "" });
  assert.equal(noDm.kind, "error");
  // group 无 chatId + 有 webhook → webhook（即使配了 openId 也不去发私聊）
  assert.deepEqual(resolveNotifyTarget({ channel: "group", notifyOpenId: "ou_1", hasWebhook: true }), { kind: "webhook" });
  // group 无 chatId 且无 webhook，即使配了 openId → fail loud
  const noGrp = resolveNotifyTarget({ channel: "group", notifyOpenId: "ou_1", hasWebhook: false });
  assert.equal(noGrp.kind, "error");
  assert.equal(resolveNotifyTarget({ channel: "off" }).kind, "error");
});

test("renderCaddyfile（Issue #35）：API/RPC 路径返回 JSON 401/错误码，普通浏览器导航仍 302 去 /rc-login", () => {
  const caddy = renderCaddyfile();
  assert.ok(caddy.includes("application/json; charset=utf-8"), "必须有 JSON Content-Type");
  assert.ok(caddy.includes("unauthorized") && caddy.includes("respond ") && caddy.includes("401"), "401 返回 unauthorized 响应与状态码");
  assert.ok(caddy.includes("@rcRpcNoAuth") && caddy.includes("path /api /api/*"), "覆盖 DSH /api 与 /api/* RPC 路径");
  assert.ok(caddy.includes("@errRpc path /rc-api/* /api /api/*"), "handle_errors 覆盖 /rc-api 与 /api 错误");
  assert.ok(caddy.includes("header Location /rc-login\n\t\trespond 302") || caddy.includes("header Location /rc-login"), "浏览器导航仍保留 302 登录页跳转");
  assert.ok(caddy.includes("handle @login {"), "登录页路由仍正常服务");
});
