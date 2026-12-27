// 凭据发现/导入/多账号 OAuth 单文件管理测试（扩充原 credentials.test.mjs，合并 OAuth 凭据治理验证）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { parseDotenvText, extractByKeyPath, maskSecret, getHiddenCredDir, createCredentialController, upsertGoogleCredentialByEmail } from "../lib/internal.mjs";
import { useTempDir } from "./helpers.mjs";

test("parseDotenvText 与 extractByKeyPath：只解析文本不执行代码，支持点路径与大小写兜底", () => {
  const env = parseDotenvText('# c\nexport FEISHU_APP_ID = cli_abc123\nSECRET="a b 123"\nNUM=42 # tail\n');
  assert.deepEqual(env, { FEISHU_APP_ID: "cli_abc123", SECRET: "a b 123", NUM: "42" });
  const obj = { installed: { client_id: "cid-1", nested: { v: 7 } } };
  assert.equal(extractByKeyPath(obj, "installed.client_id"), "cid-1");
  assert.equal(extractByKeyPath(obj, "installed.NESTED.v"), 7);
  assert.equal(extractByKeyPath(obj, "missing.deep"), undefined);
  assert.equal(maskSecret("clilongappid1234567890ABCDEF"), "clilon…CDEF");
  assert.equal(maskSecret("short"), "****");
});

test("凭据导入：隐藏目录文件权限 0600 保留真实 secret，发布快照零泄露", async (t) => {
  const d = useTempDir(t);
  const secret = "super-secret-value-should-never-leak-987";
  const srcFile = path.join(d, "my-feishu.json");
  writeFileSync(srcFile, JSON.stringify({ app_id: "cli_testapp123", app_secret: secret, brand: "feishu" }));
  let lastSnap = null;
  const ctrl = createCredentialController({ dataDir: d, publish: async (s) => { lastSnap = s; }, onCredentialChanged: async () => {} });
  await ctrl.handle(JSON.stringify({ action: "import-file", platform: "feishu", filePath: srcFile, mode: "import", label: "导入的飞书应用" }));
  assert.ok(lastSnap && lastSnap.feishu && lastSnap.feishu.activeOptionId);
  assert.ok(!JSON.stringify(lastSnap).includes(secret), "凭据快照不得包含 AppSecret 原文");

  const file = path.join(d, "credentials", "feishu", lastSnap.feishu.activeOptionId + ".json");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).appSecret, secret);
  assert.equal(statSync(file).mode & 0o777, 0o600, "secret 文件权限必须是 0600");
  assert.equal(getHiddenCredDir(d), path.join(d, "credentials"));
});

test("多 Google 账号 OAuth 凭据治理：同邮箱原地合并 scope 不新增文件，不同邮箱独立保存互不覆盖", async (t) => {
  const d = useTempDir(t);
  const gdir = path.join(getHiddenCredDir(d), "google");

  const first = await upsertGoogleCredentialByEmail(d, "Alice@Example.com", {
    client_id: "cid-a", client_secret: "cs-a", refresh_token: "rt-a",
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });
  const second = await upsertGoogleCredentialByEmail(d, "alice@example.com", {
    client_id: "cid-a", client_secret: "cs-a", refresh_token: "rt-a2",
    scopes: ["https://www.googleapis.com/auth/bigquery.readonly"],
  });
  assert.equal(first.id, second.id, "同一邮箱（忽略大小写）二次授权必须复用原凭据 id");
  assert.equal(first.createdNew, true);
  assert.equal(second.createdNew, false);
  assert.equal(readdirSync(gdir).filter((f) => f.endsWith(".json")).length, 1, "同一邮箱只保留一个凭据文件");

  const merged = JSON.parse(readFileSync(path.join(gdir, first.id + ".json"), "utf8"));
  assert.deepEqual(merged.scopes.sort(), ["https://www.googleapis.com/auth/bigquery.readonly", "https://www.googleapis.com/auth/spreadsheets.readonly"]);
  assert.equal(merged.refresh_token, "rt-a2", "新 refresh_token 生效");

  const other = await upsertGoogleCredentialByEmail(d, "bob@example.com", {
    client_id: "cid-b", client_secret: "cs-b", refresh_token: "rt-b",
    scopes: ["https://www.googleapis.com/auth/bigquery.readonly"],
  });
  assert.notEqual(other.id, first.id);
  assert.equal(readdirSync(gdir).filter((f) => f.endsWith(".json")).length, 2, "第二个不同邮箱另建独立凭据文件、不覆盖 Alice");
  assert.equal(statSync(path.join(gdir, other.id + ".json")).mode & 0o777, 0o600);
});
