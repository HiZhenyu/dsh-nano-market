// 发版与市场索引工作流结构守卫（离线静态断言，纳入根 npm test = PR 必过的 build 门禁）。
// 存在原因（2026-12-27 实证）：GitHub Actions 在 PR 事件中永远跳过 deploy，且 workflow_dispatch 部署与自愈分支
// 在 PR 通道无法真实执行——导致「deploy 条件漏 workflow_dispatch（假绿 skipped）」「release-plugin tag 白名单漏新插件」
// 「发版脚本往 CI 塞自动开 PR 分支」这类问题多次带着全绿 PR 进 main。本测试把可静态判定的发布契约变成 PR 必过的机器门禁。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readWf = (name) => readFileSync(path.join(root, ".github", "workflows", name), "utf8");

function extractDeployCondition(yml) {
  const deployIdx = yml.indexOf("\n  deploy:\n");
  assert.ok(deployIdx > 0, "publish.yml 必须有 deploy job");
  const m = yml.slice(deployIdx).match(/^\s+if:\s*(.+)$/m);
  assert.ok(m, "deploy job 必须有显式 if 条件");
  return m[1].trim();
}

function evalDeployCondition(expr, ev, ref) {
  const js = expr
    .replace(/github\.event_name/g, JSON.stringify(ev))
    .replace(/github\.ref/g, JSON.stringify(ref));
  return Function("return (" + js + ");")();
}

test("publish.yml：声明定时与 workflow_dispatch，且 deploy 条件覆盖三者但绝不含 pull_request", () => {
  const yml = readWf("publish.yml");
  assert.ok(/^  workflow_dispatch:/m.test(yml), "publish.yml 必须声明 workflow_dispatch 触发器（发版后即时刷新依赖它）");
  assert.ok(/^  schedule:/m.test(yml), "publish.yml 必须保留 schedule 定时兜底");

  const cond = extractDeployCondition(yml);
  assert.ok(cond.includes("github.event_name == 'workflow_dispatch'"), "deploy 必须放行 workflow_dispatch，否则发版后 gh workflow run publish.yml 只会假绿 skipped");
  assert.ok(cond.includes("github.event_name == 'schedule'"), "deploy 必须放行 schedule 定时兜底");
  assert.ok(cond.includes("github.ref == 'refs/heads/main'"), "push 部署必须限制在 main 分支");

  // 用各真实事件名代入 if 表达式求值，验证运行时行为而非仅看字符串
  assert.equal(evalDeployCondition(cond, "pull_request", "refs/pull/79/merge"), false, "PR 事件严禁部署生产 Pages");
  assert.equal(evalDeployCondition(cond, "push", "refs/heads/main"), true, "main push 必须部署");
  assert.equal(evalDeployCondition(cond, "push", "refs/heads/some-feature"), false, "非 main 分支 push 不得部署");
  assert.equal(evalDeployCondition(cond, "schedule", "refs/heads/main"), true, "定时 schedule 必须部署");
  assert.equal(evalDeployCondition(cond, "workflow_dispatch", "refs/heads/main"), true, "发版后即时触发 workflow_dispatch 必须真实部署（不能 skipped）");
});

test("publish.yml：非 PR 索引重建只做构建与部署，绝不自动切分支、推提交或创建 PR", () => {
  const yml = readWf("publish.yml");
  assert.ok(!yml.includes("gh pr create"), "publish.yml 不得调用 gh pr create（仓库 Actions 未开创建 PR 权限，会造成孤儿分支与静默失败）");
  assert.ok(!/git push\b/.test(yml), "publish.yml 不得执行 git push（main 受保护且会产生自动同步分支噪音）");
  assert.ok(!yml.includes("git checkout -b"), "publish.yml 不得在 CI 内切临时分支");
});

test("release-plugin.yml：push.tags 覆盖每一个声明了 dsh.bundle 的 in-repo 插件目录", () => {
  const yml = readWf("release-plugin.yml");
  const tagLine = yml.match(/^\s+tags:\s*\[([^\]]+)\]/m);
  assert.ok(tagLine, "release-plugin.yml 必须显式声明 push.tags 列表");
  const tags = tagLine[1].split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, ""));
  const pluginsDir = path.join(root, "plugins");
  for (const name of readdirSync(pluginsDir)) {
    const pj = path.join(pluginsDir, name, "package.json");
    if (!existsSync(pj)) continue;
    const pkg = JSON.parse(readFileSync(pj, "utf8"));
    if (!pkg.dsh || !pkg.dsh.bundle || !pkg.dsh.bundle.patch) continue;
    assert.ok(tags.includes(name + "@v*"), "release-plugin.yml 的 push.tags 缺少 '" + name + "@v*'——漏掉后推 tag 不会触发自动发布！");
  }
});

test("release-plugin.yml：先校验版本一致性与测试全绿再 npm publish，发布后核对 registry 版本", () => {
  const yml = readWf("release-plugin.yml");
  const posManifest = yml.indexOf("check-release-manifest.mjs");
  const posBuild = yml.indexOf('npm --prefix "$pkg" run build');
  const posTest = yml.indexOf('npm --prefix "$pkg" run test');
  const posPublish = yml.indexOf("npm publish --access public");
  assert.ok(posManifest > 0 && posBuild > posManifest && posTest > posBuild && posPublish > posTest,
    "发布顺序必须是：manifest↔tag 一致性校验 → build → test → npm publish（未全绿绝不发布）");
  assert.ok(yml.includes("Verify npm serves the released version"), "发布后必须有 npm registry 版本核对步骤");
});

test("插件打包清单：每个插件 files 必须覆盖 main 入口、bundle.patch 与 client 入口", () => {
  const covered = (files, rel) => {
    const clean = rel.replace(/^\.\//, "");
    return (files || []).some((f) => {
      const ff = f.replace(/^\.\//, "").replace(/\/$/, "");
      return ff === clean || clean.startsWith(ff + "/") || (ff === "lib" && clean.startsWith("lib/"));
    });
  };
  for (const name of readdirSync(path.join(root, "plugins"))) {
    const pj = path.join(root, "plugins", name, "package.json");
    if (!existsSync(pj)) continue;
    const pkg = JSON.parse(readFileSync(pj, "utf8"));
    if (!pkg.dsh || !pkg.dsh.bundle) continue;
    assert.ok(pkg.engines && pkg.engines.dsh, name + " 必须声明 engines.dsh（否则 npm 源条目会被市场索引省略）");
    if (Array.isArray(pkg.files)) {
      assert.ok(covered(pkg.files, pkg.main || "lib/index.mjs"), name + " files 未包含 main 入口 " + pkg.main);
      assert.ok(covered(pkg.files, pkg.dsh.bundle.patch), name + " files 未包含 cordis patch " + pkg.dsh.bundle.patch);
      if (pkg.dsh.client) assert.ok(covered(pkg.files, "lib/client.js"), name + " 声明了 dsh.client 但 files 未打包 client.js");
    }
  }
});

<<<<<<< HEAD
test("release-plugin.yml：npm 回读预算充足且确认上架后才触发索引刷新（杜绝包已发出却假红且不刷索引）", () => {
  const yml = readWf("release-plugin.yml");
  const verifyIdx = yml.indexOf("- name: Verify npm serves the released version");
  const refreshIdx = yml.indexOf("- name: Refresh the market index immediately");
  assert.ok(verifyIdx > 0 && refreshIdx > verifyIdx, "必须包含 Verify npm serves 与 Refresh 两个步骤且顺序在后");
  const verifySeg = yml.slice(verifyIdx, refreshIdx);
  assert.ok(verifySeg.includes("seq 1 40"), "npm 回读重试预算必须 ≥ 40 次（~10 分钟，覆盖 npm 1-5 分钟处理延迟）");
  assert.ok(!/registry did not serve[^\n]*exit 1/.test(verifySeg), "npm CDN 传播未超时完成时不应把已 publish 成功的流水线判失败");
  assert.ok(verifySeg.includes("served=true") && verifySeg.includes("served=false"), "回读步骤必须输出 served 状态供后续步骤判断");
  const refreshSeg = yml.slice(refreshIdx);
  assert.ok(refreshSeg.includes("steps.verify.outputs.served"), "索引刷新必须显式检查 verify 的 served 输出");
  assert.ok(refreshSeg.includes("gh workflow run publish.yml --ref main --repo"), "触发 publish.yml 必须带 --repo 防止 remote 解析失败");
=======
test("nano-market 默认 build 脚本绝不在 CI 重生成离线快照（防外部 npm 发版把无关 PR 判脏打红）", () => {
  const pkg = JSON.parse(readFileSync(path.join(root, "plugins", "nano-market", "package.json"), "utf8"));
  assert.ok(!pkg.scripts.build.includes("gen-snapshot.mjs"), "nano-market scripts.build 不得调用 gen-snapshot.mjs（它会拉取实时 npm 数据改写源码快照导致 git status 变脏）");
  assert.ok(pkg.scripts["gen-snapshot"] && pkg.scripts["gen-snapshot"].includes("gen-snapshot.mjs"), "必须保留显式 scripts[\"gen-snapshot\"] 供发版前手动刷新离线快照");
>>>>>>> origin/fix/nano-market-deterministic-build
});
