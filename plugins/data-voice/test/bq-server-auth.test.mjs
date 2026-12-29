import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  googleScopeForPurpose, buildServiceAccountJwt, readLocalGcloudCredential, findGcloudBin,
  parseOAuthCallbackInput, resolveGoogleAuth, getGoogleAccessToken, clearTokenCaches,
  createCredentialController,
} from '../lib/internal.mjs';

function withTempHome(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-gauth-home-'));
  const prevHome = process.env.HOME;
  process.env.HOME = tmp;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return tmp;
}

test('googleScopeForPurpose 按用途返回最小只读 scope（BQ vs Sheets）', () => {
  assert.equal(googleScopeForPurpose('bigquery'), 'https://www.googleapis.com/auth/bigquery.readonly');
  assert.equal(googleScopeForPurpose('sheets'), 'https://www.googleapis.com/auth/spreadsheets.readonly');
  assert.equal(googleScopeForPurpose(undefined), 'https://www.googleapis.com/auth/spreadsheets.readonly');
});

test('buildServiceAccountJwt 签出可验证的 RS256 JWT（scope 正确，兼容转义 \\n 私钥）', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const escapedPem = pem.replace(/\n/g, '\\n');
  const jwt = buildServiceAccountJwt('sa-1@test-proj.iam.gserviceaccount.com', escapedPem, googleScopeForPurpose('bigquery'));
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claim = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.equal(header.alg, 'RS256');
  assert.equal(claim.iss, 'sa-1@test-proj.iam.gserviceaccount.com');
  assert.equal(claim.scope, 'https://www.googleapis.com/auth/bigquery.readonly');
  assert.equal(claim.aud, 'https://oauth2.googleapis.com/token');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), publicKey, Buffer.from(parts[2], 'base64url')), 'RSA 签名必须可验证通过');
});

test('parseOAuthCallbackInput 兼容完整 URL、query 串、带空白网址、纯 code 与 error 参数', () => {
  assert.deepEqual(parseOAuthCallbackInput('  http://127.0.0.1:19876/oauth2callback?state=abc123&code=4%2Fxyz%3D%3D \n'), { code: '4/xyz==', state: 'abc123' });
  assert.deepEqual(parseOAuthCallbackInput('http://127.0.0.1:19876/oauth2callback?code=c2#frag'), { code: 'c2' });
  assert.deepEqual(parseOAuthCallbackInput('plain-code-xyz'), { code: 'plain-code-xyz' });
  const err = parseOAuthCallbackInput('http://127.0.0.1:19876/oauth2callback?error=access_denied');
  assert.equal(err.error, 'access_denied');
  assert.throws(() => parseOAuthCallbackInput('   '), /请粘贴浏览器跳转后的完整网址/);
});

test('本地 gcloud 凭据识别：legacy_credentials 与 credentials.db 均可识别，且 gcloud-adc:default 回退为服务账号', async (t) => {
  const home = withTempHome(t);
  const saObj = { type: 'service_account', project_id: 'p1', client_email: 'bot@p1.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n' };
  // 1) legacy_credentials
  const lcDir = path.join(home, '.config', 'gcloud', 'legacy_credentials', saObj.client_email);
  fs.mkdirSync(lcDir, { recursive: true });
  fs.writeFileSync(path.join(lcDir, 'adc.json'), JSON.stringify(saObj));
  const lg1 = await readLocalGcloudCredential();
  assert.ok(lg1 && lg1.kind === 'service_account' && lg1.clientEmail === saObj.client_email);
  const auth = await resolveGoogleAuth(path.join(home, '.datavoice-test'), 'gcloud-adc:default');
  assert.equal(auth.mode, 'service_account');
  assert.equal(auth.clientEmail, saObj.client_email);
  // 2) credentials.db（移除 legacy 后）
  fs.rmSync(lcDir, { recursive: true, force: true });
  const { DatabaseSync } = await import('node:sqlite');
  const dbFile = path.join(home, '.config', 'gcloud', 'credentials.db');
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE credentials (account_id TEXT PRIMARY KEY, value BLOB)');
  db.prepare('INSERT INTO credentials (account_id, value) VALUES (?, ?)').run(saObj.client_email, JSON.stringify(saObj));
  db.close();
  const lg2 = await readLocalGcloudCredential();
  assert.ok(lg2 && lg2.kind === 'service_account' && lg2.clientEmail === saObj.client_email, 'credentials.db 里的服务账号必须能识别');
  const auth2 = await resolveGoogleAuth(path.join(home, '.datavoice-test2'), 'gcloud-adc:default');
  assert.equal(auth2.mode, 'service_account');
});

test('gcloud-adc:default 无任何 ADC 文件且非本地服务账号时，可用 DATAVOICE_GCLOUD_BIN 走 CLI print-access-token 兜底（纯离线）', async (t) => {
  const home = withTempHome(t);
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeBin = path.join(binDir, 'gcloud');
  fs.writeFileSync(fakeBin, '#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "print-access-token" ]; then echo "ya29.fake-cli-token-abcdefghij1234567890"; exit 0; fi\nexit 1\n', { mode: 0o755 });
  fs.chmodSync(fakeBin, 0o755);
  const prevBin = process.env.DATAVOICE_GCLOUD_BIN;
  process.env.DATAVOICE_GCLOUD_BIN = fakeBin;
  clearTokenCaches();
  t.after(() => {
    if (prevBin === undefined) delete process.env.DATAVOICE_GCLOUD_BIN; else process.env.DATAVOICE_GCLOUD_BIN = prevBin;
    clearTokenCaches();
  });
  assert.equal(findGcloudBin(), fakeBin);
  const tk = await getGoogleAccessToken(path.join(home, 'dv-data'), 'gcloud-adc:default', { purpose: 'bigquery' });
  assert.equal(tk.accessToken, 'ya29.fake-cli-token-abcdefghij1234567890');
  assert.equal(tk.modeLabel, 'gcloud CLI 登录态');
});

test('OAuth 会话非阻塞核心修复：start-google-oauth 不占用队列锁 5 分钟，期间可立即取消/发起新授权/报错实时可见', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-ctrl-oauth-'));
  t.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const snaps = [];
  const ctrl = createCredentialController({
    dataDir: tmp,
    publish: async (s) => { snaps.push(s); },
    onCredentialChanged: async () => {},
  });
  t.after(() => ctrl.dispose());
  const t0 = Date.now();
  await ctrl.handle(JSON.stringify({ action: 'start-google-oauth', purpose: 'bigquery', keepExistingScopes: false, clientId: '123-test.apps.googleusercontent.com', clientSecret: 'GOCSPX-testsecret123', scopes: ['https://www.googleapis.com/auth/bigquery.readonly'] }));
  const startMs = Date.now() - t0;
  assert.ok(startMs < 8000, 'start-google-oauth 应立即返回（<8s），实际 ' + startMs + 'ms');
  assert.equal(snaps[snaps.length - 1].oauthFlow.status, 'authorizing');
  assert.equal(snaps[snaps.length - 1].oauthFlow.purpose, 'bigquery');
  const authUrl = snaps[snaps.length - 1].oauthFlow.verificationUrl;
  assert.ok(authUrl && authUrl.includes('client_id=123-test.apps.googleusercontent.com') && authUrl.includes('bigquery'), '授权链接应包含 BQ scope');
  const stateInUrl = new URL(authUrl).searchParams.get('state');

  // 队列不阻塞验证：在等待回调期间发送带错 state 的 complete-google-oauth，应立即执行并给出 state 不匹配提示（而不是卡在队列里）
  const t1 = Date.now();
  await ctrl.handle(JSON.stringify({ action: 'complete-google-oauth', callbackUrl: 'http://127.0.0.1:19876/oauth2callback?state=wrongstate&code=abc' }));
  assert.ok(Date.now() - t1 < 3000, 'complete-google-oauth 在授权等待期间必须立即执行，不能卡 5 分钟队列');
  assert.equal(snaps[snaps.length - 1].oauthFlow.status, 'error');
  assert.ok(snaps[snaps.length - 1].oauthFlow.message.includes('state'));

  // 立即清除状态恢复 idle
  await ctrl.handle(JSON.stringify({ action: 'clear-oauth-state' }));
  assert.ok(!snaps[snaps.length - 1].oauthFlow || snaps[snaps.length - 1].oauthFlow.status === 'idle', 'clear-oauth-state 后快照不再携带非 idle 的 oauthFlow');
  // 无活跃会话时提交回调给出友好错误，不抛未捕获异常
  await ctrl.handle(JSON.stringify({ action: 'complete-google-oauth', callbackUrl: 'http://127.0.0.1:19876/oauth2callback?state=' + stateInUrl + '&code=abc' }));
  assert.equal(snaps[snaps.length - 1].oauthFlow.status, 'error');
  assert.ok(snaps[snaps.length - 1].oauthFlow.message.includes('没有正在等待中的 Google 授权会话'));
  await ctrl.handle(JSON.stringify({ action: 'clear-oauth-state' }));
});

test('save-google-service-account 格式错误在本地即报清晰错误（零网络请求、错误进入 oauthFlow 可见）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-ctrl-sa-'));
  t.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  let lastSnap = null;
  const ctrl = createCredentialController({ dataDir: tmp, publish: async (s) => { lastSnap = s; }, onCredentialChanged: async () => {} });
  t.after(() => ctrl.dispose());
  await ctrl.handle(JSON.stringify({ action: 'save-google-service-account', json: '{bad json' }));
  assert.equal(lastSnap.oauthFlow.status, 'error');
  assert.ok(lastSnap.oauthFlow.message.includes('JSON 格式解析失败'));
  await ctrl.handle(JSON.stringify({ action: 'save-google-service-account', json: JSON.stringify({ type: 'authorized_user', client_id: 'x', client_secret: 'y' }) }));
  assert.equal(lastSnap.oauthFlow.status, 'error');
  assert.ok(lastSnap.oauthFlow.message.includes('不是服务账号密钥'));
});

test('ADC 文件损坏/空对象时不抛异常，自动继续回退到 CLI 兜底', async (t) => {
  const home = withTempHome(t);
  const gdir = path.join(home, '.config', 'gcloud');
  fs.mkdirSync(gdir, { recursive: true });
  fs.writeFileSync(path.join(gdir, 'application_default_credentials.json'), '{}');
  const fakeBin = path.join(home, 'fake-gcloud');
  fs.writeFileSync(fakeBin, '#!/bin/sh\necho "ya29.adc-fallback-token-1234567890abcdefghij";\n', { mode: 0o755 });
  fs.chmodSync(fakeBin, 0o755);
  const prevBin = process.env.DATAVOICE_GCLOUD_BIN;
  process.env.DATAVOICE_GCLOUD_BIN = fakeBin;
  clearTokenCaches();
  t.after(() => {
    if (prevBin === undefined) delete process.env.DATAVOICE_GCLOUD_BIN; else process.env.DATAVOICE_GCLOUD_BIN = prevBin;
    clearTokenCaches();
  });
  const tk = await getGoogleAccessToken(path.join(home, 'dv-data'), 'gcloud-adc:default', { purpose: 'bigquery' });
  assert.equal(tk.accessToken, 'ya29.adc-fallback-token-1234567890abcdefghij');
});

test('缺少 OAuth Client 时 start-google-oauth 错误必须带正确的 purpose（防跨卡片串扰）', async (t) => {
  const tmp = withTempHome(t);
  const pEnv = { id: process.env.GOOGLE_OAUTH_CLIENT_ID, sec: process.env.GOOGLE_OAUTH_CLIENT_SECRET };
  delete process.env.GOOGLE_OAUTH_CLIENT_ID; delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  t.after(() => {
    if (pEnv.id !== undefined) process.env.GOOGLE_OAUTH_CLIENT_ID = pEnv.id;
    if (pEnv.sec !== undefined) process.env.GOOGLE_OAUTH_CLIENT_SECRET = pEnv.sec;
  });
  let lastSnap = null;
  const ctrl = createCredentialController({ dataDir: tmp, publish: async (s) => { lastSnap = s; }, onCredentialChanged: async () => {} });
  t.after(() => ctrl.dispose());
  await ctrl.handle(JSON.stringify({ action: 'start-google-oauth', purpose: 'bigquery' }));
  assert.equal(lastSnap.oauthFlow.status, 'error');
  assert.equal(lastSnap.oauthFlow.purpose, 'bigquery');
  await ctrl.handle(JSON.stringify({ action: 'start-google-oauth', purpose: 'sheets' }));
  assert.equal(lastSnap.oauthFlow.status, 'error');
  assert.equal(lastSnap.oauthFlow.purpose, 'sheets');
});
