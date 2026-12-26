import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseDotenvText, extractByKeyPath, maskSecret, getHiddenCredDir } from "../lib/index.mjs";
import { createCredentialController } from "../lib/index.mjs";

test("parseDotenvText 解析 export KEY=值（支持引号/空格/注释），不执行代码", () => {
  const txt = "# comment\nexport FEISHU_APP_ID = cli_abc123456\nFEISHU_APP_SECRET=\"sec ret 123\"\nLARK_APP_ID=cli_plain # tail comment\nexport NUM=42\n";
  const env = parseDotenvText(txt);
  assert.equal(env.FEISHU_APP_ID, "cli_abc123456");
  assert.equal(env.FEISHU_APP_SECRET, "sec ret 123");
  assert.equal(env.LARK_APP_ID, "cli_plain");
  assert.equal(env.NUM, "42");
});

test("extractByKeyPath 支持点路径与大小写不敏感兜底", () => {
  const obj = { installed: { client_id: "cid-1", nested: { v: 7 } }, "FEISHU_APP_ID": "env-id" };
  assert.equal(extractByKeyPath(obj, "installed.client_id"), "cid-1");
  assert.equal(extractByKeyPath(obj, "installed.NESTED.v"), 7);
  assert.equal(extractByKeyPath(obj, "feishu_app_id"), "env-id");
  assert.equal(extractByKeyPath(obj, "installed.missing"), undefined);
});

test("凭据导入到隐藏目录 0600，快照绝不包含 AppSecret 原文", async () => {
  const d = mkdtempSync(path.join(tmpdir(), "dv-cred-"));
  const secret = "super-secret-value-should-never-leak-987";
  try {
    const srcFile = path.join(d, "my-feishu.json");
    writeFileSync(srcFile, JSON.stringify({ app_id: "cli_testapp123", app_secret: secret, brand: "feishu" }));
    let lastSnap = null;
    const ctrl = createCredentialController({ dataDir: d, publish: async (s) => { lastSnap = s; }, onCredentialChanged: async () => {} });
    await ctrl.handle(JSON.stringify({ action: "import-file", platform: "feishu", filePath: srcFile, mode: "import", label: "导入的飞书应用" }));
    assert.ok(lastSnap, "发布后应拿到快照");
    const raw = JSON.stringify(lastSnap);
    assert.ok(!raw.includes(secret), "快照里不得出现 AppSecret 原文");
    const saved = JSON.parse(readFileSync(path.join(d, "credentials", "feishu", lastSnap.feishu.activeOptionId + ".json"), "utf8"));
    assert.equal(saved.appSecret, secret, "隐藏目录文件里保留真实 secret 供调用");
    const mode = statSync(path.join(d, "credentials", "feishu", lastSnap.feishu.activeOptionId + ".json")).mode & 0o777;
    assert.equal(mode, 0o600, "隐藏目录 secret 文件权限必须是 0600");
    assert.equal(getHiddenCredDir(d), path.join(d, "credentials"));
    assert.ok(maskSecret(secret).includes("…"));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
