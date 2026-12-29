// 凭据动作控制器：处理设置页的 选择/测试/保存/导入文件/一键 Google OAuth，并把脱敏状态写入快照
import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import {
  discoverCredentials, loadAuthSettings, saveAuthSettings, saveExternalRef, writeSecretJson,
  getHiddenCredDir, getCredentialsDataDir, clearTokenCaches,
  readCredentialFileSync, extractFeishuFromObj, extractGoogleFromObj, getFeishuTenantToken,
  getGoogleAccessToken, resolveFeishuAuth, resolveGoogleAuth, maskSecret, readShellEnv,
  mergeAndSaveMainGoogle, upsertGoogleCredentialByEmail, migrateToSingleGoogleFile, exchangeGoogleCode, GOOGLE_SCOPE_SHEETS, GOOGLE_SCOPE_BQ, MAIN_GOOGLE_ID,
  buildServiceAccountJwt, parseOAuthCallbackInput, findGcloudBin,
  type KeyMap,
} from "./credentials.js";
import { inspectBqAccess, clearBqCache, listBqDatasets } from "./adapters/bq.js";
import { curlJson } from "./http-curl.js";
import type { FeishuSafeOption, GoogleSafeOption } from "./credentials.js";

const execFileP = promisify(execFile);

export interface CredOptionTest { ok: boolean; message: string; checkedAt: string }
export interface OAuthFlowState { status: "idle" | "authorizing" | "success" | "error"; message: string; verificationUrl?: string; qrDataUrl?: string; purpose?: string }

export interface CredentialSnapshot {
  hiddenDir: string;
  updatedAt: string;
  feishu: { activeOptionId: string; options: Array<FeishuSafeOption & { test?: CredOptionTest }> };
  google: { activeOptionId: string; hasClientForOAuth: boolean; oauthClientInfo: string; options: Array<GoogleSafeOption & { test?: CredOptionTest }> };
  cliStatus: { hasLarkCli: boolean; hasGwsCli: boolean };
  oauthFlow?: OAuthFlowState;
  bq?: any;
  bqDatasets?: { projectId: string; datasets: string[]; updatedAt: string };
}

interface Deps {
  dataDir: string;
  publish: (s: CredentialSnapshot) => Promise<void>;
  onCredentialChanged: (platform: "feishu" | "google") => Promise<void>;
  resolveLink?: (url: string) => Promise<unknown>;
  onResolvedLink?: (res: unknown) => Promise<void>;
}

export function createCredentialController(deps: Deps) {
  const testResults: Record<string, CredOptionTest> = {};
  let oauthFlow: OAuthFlowState = { status: "idle", message: "" };
  let currentServer: http.Server | null = null;
  interface OAuthSession {
    stateParam: string;
    redirectUri: string;
    purpose: string;
    timer: ReturnType<typeof setTimeout>;
    inflight: Promise<void> | null;
    completed: boolean;
    cancelled: boolean;
    complete: (code: string, errParam?: string) => Promise<void>;
  }
  let activeOAuthSession: OAuthSession | null = null;
  const stopActiveOAuthSession = (closeServer = true) => {
    if (activeOAuthSession) {
      activeOAuthSession.cancelled = true;
      clearTimeout(activeOAuthSession.timer);
      activeOAuthSession = null;
    }
    if (closeServer && currentServer) {
      try { currentServer.close(); } catch { }
      currentServer = null;
    }
  };
  let pendingResolveUrl = '';
  let running = false;
  let disposedCc = false;
  const pendingTimersCc = new Set<ReturnType<typeof setTimeout>>();
  const pendingQueue: string[] = [];

  let gcloudLoginInflight = false;
  let migratedOnce = false;
  let lastBqInfo: any = undefined;
  let lastBqDatasets: { projectId: string; datasets: string[]; updatedAt: string } | undefined;
  let lastDiscovery: Awaited<ReturnType<typeof discoverCredentials>> | null = null;
  let bqProbeInflight = false;

  const emitSnapshot = async () => {
    if (!lastDiscovery) return;
    const d = lastDiscovery;
    const snap: CredentialSnapshot = {
      hiddenDir: d.hiddenDir,
      updatedAt: new Date().toISOString(),
      feishu: { activeOptionId: d.activeFeishuId, options: d.feishu.map((o) => ({ ...o, ...(testResults[o.id] ? { test: testResults[o.id] } : {}) })) },
      google: {
        activeOptionId: d.activeGoogleId,
        hasClientForOAuth: !!d.googleOAuthClient,
        oauthClientInfo: d.googleOAuthClient ? (d.googleOAuthClient.source + "（Client ID " + d.googleOAuthClient.clientIdMasked + "）") : "未自动发现 Google OAuth Client，可手动填 client_id/secret",
        options: d.google.map((o) => ({ ...o, ...(testResults[o.id] ? { test: testResults[o.id] } : {}) })),
      },
      cliStatus: { hasLarkCli: d.hasLarkCli, hasGwsCli: d.hasGwsCli },
      ...(lastBqInfo ? { bq: lastBqInfo } : {}),
      ...(lastBqDatasets ? { bqDatasets: lastBqDatasets } : {}),
      ...(oauthFlow.status !== "idle" ? { oauthFlow } : {}),
    };
    await deps.publish(snap);
  };

  const refreshBqInfoBg = async () => {
    if (bqProbeInflight) return;
    bqProbeInflight = true;
    try {
      const info = await inspectBqAccess().catch(() => null);
      if (info) { lastBqInfo = info; await emitSnapshot(); }
    } finally { bqProbeInflight = false; }
  };

  const buildAndPublish = async () => {
    if (!migratedOnce) { migratedOnce = true; await migrateToSingleGoogleFile(deps.dataDir).catch(() => {}); }
    lastDiscovery = await discoverCredentials(deps.dataDir, false);
    await emitSnapshot();
    // 后台异步检测 BQ 可用态（不阻塞当前快照，测完自动补发）
    void refreshBqInfoBg();
  };
  const testFeishuOption = async (optionId: string): Promise<CredOptionTest> => {
    try {
      const auth = await resolveFeishuAuth(deps.dataDir, optionId);
      if (auth.mode === "app") {
        await getFeishuTenantToken(auth.appId, auth.appSecret, auth.brand);
        return { ok: true, message: "✓ AppID/Secret 有效，已验证可获取应用访问凭证", checkedAt: new Date().toISOString() };
      }
      const profileName = auth.mode === "profile" ? auth.profileName : undefined;
      const args = [...(profileName ? ["--profile", profileName] : []), "auth", "status"];
      const { stdout } = await execFileP("lark-cli", args, { timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
      const st = JSON.parse(stdout);
      const userOk = !!(st?.identities?.user?.available);
      const botOk = !!(st?.identities?.bot?.available);
      return { ok: userOk || botOk, message: userOk ? ("✓ lark-cli profile 可用，用户身份已登录") : (botOk ? "✓ 机器人身份可用（用户身份未登录）" : "profile 已配置但身份未登录"), checkedAt: new Date().toISOString() };
    } catch (e) {
      return { ok: false, message: String((e as Error)?.message || e).slice(0, 160), checkedAt: new Date().toISOString() };
    }
  };

  const testGoogleOption = async (optionId: string): Promise<CredOptionTest> => {
    try {
      const auth = await resolveGoogleAuth(deps.dataDir, optionId);
      if (auth.mode === "oauth-client-only") return { ok: true, message: "已读取 OAuth 客户端配置（client_id/secret），点「一键授权 Google Sheets」获取表格 token", checkedAt: new Date().toISOString() };
      if (auth.mode === "default") return { ok: false, message: "当前使用默认通道（gws/公开链接），未绑定独立凭据", checkedAt: new Date().toISOString() };
      const tk = await getGoogleAccessToken(deps.dataDir, optionId);
      if (tk.apiKey) return { ok: true, message: "API Key 已读取（具体表格是否可读取决于该 Key 所在项目是否开通 Sheets API）", checkedAt: new Date().toISOString() };
      if (tk.accessToken) {
        const r = await fetch("https://oauth2.googleapis.com/tokeninfo?access_token=" + encodeURIComponent(tk.accessToken), { signal: AbortSignal.timeout(10000) });
        const info: any = await r.json().catch(() => ({}));
        if (!r.ok) return { ok: false, message: "Access Token 无效或已过期：" + String(info.error_description || info.error || "").slice(0, 80), checkedAt: new Date().toISOString() };
        const sc = String(info.scope || tk.scope || "");
        const hasSheets = sc.includes("spreadsheets") || sc.includes("auth/drive");
        return { ok: hasSheets, message: hasSheets ? ("✓ Token 有效且含表格读取权限（有效期约 " + Math.round(Number(info.expires_in || 0) / 60) + " 分钟，自动刷新）") : ("✗ Token 有效但缺 Sheets 权限（当前仅：" + sc.split(" ").map((x) => x.split("/").pop()).slice(0, 3).join(", ") + "）——建议点「一键授权 Google Sheets」"), checkedAt: new Date().toISOString() };
      }
      return { ok: false, message: "未能获取访问凭证", checkedAt: new Date().toISOString() };
    } catch (e) {
      return { ok: false, message: String((e as Error)?.message || e).slice(0, 180), checkedAt: new Date().toISOString() };
    }
  };

  const testAndPublish = async (platform: "feishu" | "google", optionId: string) => {
    if (!optionId) return;
    const r = platform === "feishu" ? await testFeishuOption(optionId) : await testGoogleOption(optionId);
    testResults[optionId] = r;
    await buildAndPublish();
  };

  const makeId = (prefix: string) => prefix + "-" + Date.now().toString(36) + crypto.randomBytes(2).toString("hex");

  const handleOne = async (raw: string): Promise<void> => {
    let cmd: Record<string, any> = {};
    try { cmd = JSON.parse(raw); } catch { return; }
    const action = String(cmd.action || "");
    const dir = deps.dataDir || getCredentialsDataDir();

    if (action === "refresh" || action === "test-all") {
      await buildAndPublish();
      const d = await discoverCredentials(dir, true);
      if (action === "test-all") {
        // 测当前选中的两个凭据（不一次性打所有外部服务）
        await testAndPublish("feishu", d.activeFeishuId);
        await testAndPublish("google", d.activeGoogleId);
      }
      return;
    }
    if (action === "test") {
      await testAndPublish(cmd.platform === "feishu" ? "feishu" : "google", String(cmd.optionId || ""));
      return;
    }
    if (action === "select") {
      const platform = cmd.platform === "feishu" ? "feishu" : "google";
      const optionId = String(cmd.optionId || "");
      await saveAuthSettings(dir, platform === "feishu" ? { feishuOptionId: optionId } : { googleOptionId: optionId });
      clearTokenCaches(); clearBqCache();
      await buildAndPublish();
      void testAndPublish(platform, optionId).catch(() => {});
      await deps.onCredentialChanged(platform).catch(() => {});
      return;
    }
    if (action === "save-feishu-app") {
      const appId = String(cmd.appId || "").trim();
      const appSecret = String(cmd.appSecret || "").trim();
      if (!appId || !appSecret) throw new Error("请填写 AppID 与 App Secret");
      const id = makeId("fei");
      await writeSecretJson(path.join(getHiddenCredDir(dir), "feishu", id + ".json"), { id, label: String(cmd.label || "").trim() || ("飞书应用 " + maskSecret(appId)), appId, appSecret, brand: String(cmd.brand || "feishu"), createdAt: new Date().toISOString() });
      await saveAuthSettings(dir, { feishuOptionId: id });
      clearTokenCaches(); clearBqCache();
      await buildAndPublish();
      void testAndPublish("feishu", id).catch(() => {});
      await deps.onCredentialChanged("feishu");
      return;
    }
    if (action === "save-google-token") {
      const kind = String(cmd.kind || "access-token");
      const id = makeId("goo");
      let rec: Record<string, unknown>;
      if (kind === "api-key") {
        if (!cmd.apiKey) throw new Error("请填写 API Key");
        rec = { id, kind: "api-key", label: String(cmd.label || "API Key " + maskSecret(cmd.apiKey)), apiKey: String(cmd.apiKey).trim(), createdAt: new Date().toISOString() };
      } else if (kind === "oauth") {
        if (!cmd.refreshToken || !cmd.clientId || !cmd.clientSecret) throw new Error("OAuth 凭据需要 client_id、client_secret 与 refresh_token");
        rec = { id, kind: "oauth", label: String(cmd.label || "Google OAuth token"), client_id: String(cmd.clientId).trim(), client_secret: String(cmd.clientSecret).trim(), refresh_token: String(cmd.refreshToken).trim(), scopes: [], createdAt: new Date().toISOString() };
      } else {
        if (!cmd.accessToken) throw new Error("请填写 Access Token");
        rec = { id, kind: "access-token", label: String(cmd.label || "Access Token"), access_token: String(cmd.accessToken).trim(), createdAt: new Date().toISOString() };
      }
      await writeSecretJson(path.join(getHiddenCredDir(dir), "google", id + ".json"), rec);
      await saveAuthSettings(dir, { googleOptionId: id });
      clearTokenCaches(); clearBqCache();
      await buildAndPublish();
      void testAndPublish("google", id).catch(() => {});
      await deps.onCredentialChanged("google");
      return;
    }
    if (action === "import-file") {
      const pendingUrlResolve = String(cmd.urlToResolve || "").trim();
      const platform = cmd.platform === "feishu" ? "feishu" : "google";
      const filePath = String(cmd.filePath || "").trim().replace(/^~\//, process.env.HOME + "/");
      const mode = cmd.mode === "reference" ? "reference" : "import";
      const km: KeyMap | undefined = cmd.keyMap && typeof cmd.keyMap === "object" ? cmd.keyMap : undefined;
      const label = String(cmd.label || "").trim() || (path.basename(filePath));
      if (!existsSync(filePath)) throw new Error("文件不存在：" + filePath);
      const obj = readCredentialFileSync(filePath);
      const id = makeId(platform === "feishu" ? "fei" : "goo");
      if (mode === "reference") {
        // 先验证能按 keyMap 提取，不存 secret 到外部引用文件，只存路径与键名映射
        if (platform === "feishu") extractFeishuFromObj(obj, km); else extractGoogleFromObj(obj, km);
        await saveExternalRef(dir, { id, platform, label, filePath, mode: "reference", ...(km ? { keyMap: km } : {}), createdAt: new Date().toISOString() });
        await saveAuthSettings(dir, platform === "feishu" ? { feishuOptionId: id } : { googleOptionId: id });
      } else {
        if (platform === "feishu") {
          const fe = extractFeishuFromObj(obj, km);
          await writeSecretJson(path.join(getHiddenCredDir(dir), "feishu", id + ".json"), { id, label, appId: fe.appId, appSecret: fe.appSecret, brand: fe.brand, createdAt: new Date().toISOString() });
          await saveAuthSettings(dir, { feishuOptionId: id });
        } else {
          const ex = extractGoogleFromObj(obj, km);
          if (ex.kind === "oauth-client") {
            await writeSecretJson(path.join(getHiddenCredDir(dir), "google", id + ".json"), { id, label, kind: "oauth-client", client_id: ex.client_id, client_secret: ex.client_secret, createdAt: new Date().toISOString() });
            // 保存 OAuth client 但不自动设为当前读取凭据，提示用户点一键授权
            await buildAndPublish();
            oauthFlow = { status: "idle", message: "已保存 OAuth 客户端配置到隐藏目录（该文件不含 refresh_token），正在为你发起 Google Sheets 授权…" };
            await buildAndPublish();
            void handleOne(JSON.stringify({ action: "start-google-oauth", clientId: ex.client_id, clientSecret: ex.client_secret, label, ...(pendingUrlResolve ? { urlToResolve: pendingUrlResolve } : {}) })).catch(() => {});
            return;
          }
          await writeSecretJson(path.join(getHiddenCredDir(dir), "google", id + ".json"), { ...ex, id, label, createdAt: new Date().toISOString() });
          await saveAuthSettings(dir, { googleOptionId: id });
        }
      }
      clearTokenCaches(); clearBqCache();
      await buildAndPublish();
      void testAndPublish(platform, id).catch(() => {});
      await deps.onCredentialChanged(platform);
      // 在添加页原地导入凭据的场景：自动把当前待读取链接再解析一次
      if (pendingUrlResolve && deps.resolveLink && deps.onResolvedLink) {
        try { const lr = await deps.resolveLink(pendingUrlResolve); await deps.onResolvedLink(lr); } catch { }
      }
      return;
    }
    if (cmd.action === "bq-select-account") {
      const oid = String(cmd.optionId || "gcloud-adc:default").trim() || "gcloud-adc:default";
      await saveAuthSettings(dir, { bqGoogleOptionId: oid });
      clearTokenCaches(); clearBqCache();
      lastBqDatasets = undefined;
      await buildAndPublish();
      return;
    }
    if (cmd.action === "bq-list-datasets") {
      const pj = String(cmd.projectId || "").trim();
      if (pj) {
        try {
          const ds = await listBqDatasets(pj, cmd.optionId ? String(cmd.optionId) : undefined);
          lastBqDatasets = { projectId: pj, datasets: ds, updatedAt: new Date().toISOString() };
        } catch {
          lastBqDatasets = { projectId: pj, datasets: [], updatedAt: new Date().toISOString() };
        }
        await emitSnapshot();
      }
      return;
    }
    if (action === "gcloud-login") {
      // T4：触发 gcloud 自带浏览器登录，token 落在 gcloud ADC，插件绝不复制 token
      if (gcloudLoginInflight) return;
      gcloudLoginInflight = true;
      oauthFlow = { status: "authorizing", purpose: "gcloud", message: "正在打开浏览器执行 gcloud auth login，请完成 Google 账号登录…" };
      await buildAndPublish();
      try {
        await execFileP(findGcloudBin() || "gcloud", ["auth", "login", "--update-adc"], { timeout: 180000 });
        clearTokenCaches(); clearBqCache();
        oauthFlow = { status: "success", purpose: "gcloud", message: "✓ gcloud 登录成功（ADC 已更新），现在可以直接免授权读取 BigQuery" };
        await buildAndPublish();
      } catch (e) {
        oauthFlow = { status: "error", purpose: "gcloud", message: "gcloud 登录未完成：" + String((e as Error)?.message || e).slice(0, 140) };
        await buildAndPublish();
      } finally {
        gcloudLoginInflight = false;
      }
      return;
    }
    if (action === "clear-oauth-state") {
      stopActiveOAuthSession(true);
      oauthFlow = { status: "idle", message: "" };
      await buildAndPublish();
      return;
    }
    if (action === "complete-google-oauth") {
      let parsed: { code?: string; state?: string; error?: string };
      try {
        parsed = parseOAuthCallbackInput(String(cmd.callbackUrl || ""));
      } catch (e) {
        oauthFlow = { status: "error", purpose: activeOAuthSession ? activeOAuthSession.purpose : "bigquery", message: String((e as Error)?.message || e) };
        await buildAndPublish();
        return;
      }
      if (parsed.error) {
        oauthFlow = { status: "error", purpose: activeOAuthSession ? activeOAuthSession.purpose : "bigquery", message: "Google 授权未完成：" + parsed.error };
        await buildAndPublish();
        return;
      }
      const sess = activeOAuthSession;
      if (!sess || sess.cancelled) {
        // 刚完成授权后重复提交是常见现象，直接视为幂等成功提示而不是报错
        if (oauthFlow.status === "success") return;
        oauthFlow = { status: "error", purpose: "bigquery", message: "当前没有正在等待中的 Google 授权会话（可能已超时或已处理完成）。请重新点击「授权」按钮获取最新链接后再粘贴。" };
        await buildAndPublish();
        return;
      }
      if (parsed.state && parsed.state !== sess.stateParam) {
        oauthFlow = { status: "error", purpose: sess.purpose, message: "粘贴链接的 state 与当前授权会话不一致（可能是旧授权链接）。请重新点击「授权」获取最新链接后重新登录粘贴。" };
        await buildAndPublish();
        return;
      }
      if (!parsed.code) {
        oauthFlow = { status: "error", purpose: sess.purpose, message: "粘贴的内容里未找到 code= 参数，请复制浏览器地址栏中的完整网址后重试（当前授权仍在等待中）。" };
        await buildAndPublish();
        return;
      }
      // 立即把界面切回「正在处理授权」，让用户知道点击已生效
      oauthFlow = { status: "authorizing", purpose: sess.purpose, message: "正在用回调授权码换取 Google 凭据…" };
      await buildAndPublish();
      await sess.complete(parsed.code);
      return;
    }
    if (action === "save-google-service-account") {
      let rawObj: Record<string, unknown>;
      try {
        if (typeof cmd.json === "string") rawObj = JSON.parse(cmd.json);
        else if (cmd.json && typeof cmd.json === "object") rawObj = cmd.json as Record<string, unknown>;
        else rawObj = {};
      } catch {
        oauthFlow = { status: "error", purpose: "bigquery", message: "服务账号 JSON 格式解析失败：请粘贴 Google Cloud 下载的完整 JSON 密钥文件内容（首字符应为 { ）" };
        await buildAndPublish();
        return;
      }
      let ex: ReturnType<typeof extractGoogleFromObj>;
      try { ex = extractGoogleFromObj(rawObj); } catch (e) {
        oauthFlow = { status: "error", purpose: "bigquery", message: String((e as Error)?.message || e) };
        await buildAndPublish();
        return;
      }
      if (ex.kind !== "service_account" || !ex.client_email || !ex.private_key) {
        oauthFlow = { status: "error", purpose: "bigquery", message: "该 JSON 不是服务账号密钥（需包含 type: service_account、client_email 与 private_key）" };
        await buildAndPublish();
        return;
      }
      oauthFlow = { status: "authorizing", purpose: "bigquery", message: "正在验证服务账号 BigQuery 读取权限…" };
      await buildAndPublish();
      try {
        const assertion = buildServiceAccountJwt(ex.client_email, ex.private_key, GOOGLE_SCOPE_BQ);
        const cr = await curlJson("POST", "https://oauth2.googleapis.com/token", { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(), timeoutSec: 20 });
        const tj = cr.data || {};
        if (cr.status < 200 || cr.status >= 300 || !tj.access_token) {
          throw new Error(String(tj.error_description || tj.error || ("HTTP " + cr.status)).slice(0, 160));
        }
        const email = ex.client_email;
        let id = "";
        try {
          const gDir = path.join(getHiddenCredDir(dir), "google");
          for (const fn of await readdir(gDir).catch(() => [] as string[])) {
            if (!fn.endsWith(".json")) continue;
            const prev = JSON.parse(await readFile(path.join(gDir, fn), "utf8").catch(() => "{}"));
            if ((prev.kind === "service_account" || (prev.client_email && prev.private_key)) && prev.client_email === email) { id = String(prev.id || fn.replace(".json", "")); break; }
          }
        } catch { }
        if (!id) id = makeId("goo");
        await writeSecretJson(path.join(getHiddenCredDir(dir), "google", id + ".json"), {
          id, kind: "service_account", label: "服务账号 " + email,
          client_email: email, private_key: ex.private_key, scopes: [GOOGLE_SCOPE_BQ], createdAt: new Date().toISOString(),
        });
        await saveAuthSettings(dir, { bqGoogleOptionId: id });
        clearTokenCaches(); clearBqCache(); lastBqDatasets = undefined;
        // 预热一次缓存 token 并同步拉取 BQ 信息，确保下一份快照立即为可用态
        await getGoogleAccessToken(dir, id, { purpose: "bigquery" }).catch(() => null);
        const info = await inspectBqAccess().catch(() => null);
        if (info) lastBqInfo = info;
        oauthFlow = { status: "success", purpose: "bigquery", message: "✓ 服务账号验证成功并已启用 BigQuery 只读权限（免浏览器授权）：" + email };
        await buildAndPublish();
        await deps.onCredentialChanged("google").catch(() => {});
      } catch (e) {
        oauthFlow = { status: "error", purpose: "bigquery", message: "服务账号 BigQuery 权限验证未通过：" + String((e as Error)?.message || e).slice(0, 200) + "（请确认该服务账号已在对应 GCP 项目被授予 BigQuery User / Viewer 读取角色）" };
        await buildAndPublish();
      }
      return;
    }
    if (action === "start-google-oauth") {
      stopActiveOAuthSession(true);
      // client_id/secret 来源链：显式参数 → 指定 client 文件 → gws client_secret.json → 环境变量 / rc
      let clientId = String(cmd.clientId || "").trim();
      let clientSecret = String(cmd.clientSecret || "").trim();
      // 次选：当前选中的 Google 凭据自身携带的 OAuth client（oauth 或 oauth-client 类型）
      if (!clientId || !clientSecret) {
        try {
          const sel = await resolveGoogleAuth(dir);
          if (sel.mode === "oauth" || sel.mode === "oauth-client-only") {
            clientId = clientId || sel.clientId; clientSecret = clientSecret || sel.clientSecret;
          }
        } catch { }
      }
      const gwsCs = path.join(process.env.HOME || "", ".config", "gws", "client_secret.json");
      if ((!clientId || !clientSecret) && existsSync(gwsCs)) {
        try { const cs = JSON.parse(await readFile(gwsCs, "utf8")); const n = cs.installed || cs.web || cs; clientId = clientId || n.client_id || ""; clientSecret = clientSecret || n.client_secret || ""; } catch { }
      }
      if (!clientId || !clientSecret) {
        const adcP = path.join(process.env.HOME || "", ".config", "gcloud", "application_default_credentials.json");
        if (existsSync(adcP)) {
          try { const ad = JSON.parse(await readFile(adcP, "utf8")); clientId = clientId || ad.client_id || ""; clientSecret = clientSecret || ad.client_secret || ""; } catch { }
        }
      }
      if (!clientId || !clientSecret) {
        const sh = readShellEnv();
        clientId = clientId || sh.vars.GOOGLE_OAUTH_CLIENT_ID || "";
        clientSecret = clientSecret || sh.vars.GOOGLE_OAUTH_CLIENT_SECRET || "";
      }
      if (!clientId || !clientSecret) {
        oauthFlow = { status: "error", purpose: cmd.purpose === "bigquery" ? "bigquery" : "sheets", message: "未找到可用的 Google OAuth Client ID / Secret（若只想读取 BigQuery 且本机有 gcloud/服务账号，可优先使用上方「使用服务账号 JSON 直连」免浏览器方式；若坚持用 OAuth，请在下方手动填写 client_id 和 client_secret，或导入 client_secret.json 文件）" };
        await buildAndPublish();
        return;
      }
      pendingResolveUrl = String(cmd.urlToResolve || "").trim();
      const purpose = cmd.purpose === "bigquery" ? "bigquery" : "sheets";
      const isNewAcc = cmd.newAccount === true;
      const reqScopes: string[] = Array.isArray(cmd.scopes) && cmd.scopes.length
        ? cmd.scopes.map((x: any) => String(x))
        : (purpose === "bigquery" ? [GOOGLE_SCOPE_BQ] : [GOOGLE_SCOPE_SHEETS]);
      let finalScopes = reqScopes.slice();
      if (!isNewAcc && cmd.keepExistingScopes !== false) {
        try {
          const st: any = await loadAuthSettings(dir).catch(() => ({}));
          const targetOpt = st.bqGoogleOptionId && st.bqGoogleOptionId !== "gcloud-adc:default" ? st.bqGoogleOptionId : MAIN_GOOGLE_ID;
          const targetFile = path.join(getHiddenCredDir(dir), "google", targetOpt + ".json");
          if (existsSync(targetFile)) {
            const rec = JSON.parse(await readFile(targetFile, "utf8"));
            const ex = Array.isArray(rec.scopes) ? rec.scopes.map(String) : [];
            for (const s2 of ex) if (!finalScopes.includes(s2)) finalScopes.push(s2);
          }
        } catch { }
      }
      const labelAuto = isNewAcc ? "新增 BigQuery 账号授权" : (purpose === "bigquery" ? "Google 授权（BigQuery）" : String(cmd.label || "Google Sheets 账号授权"));
      await runLoopbackOAuth(clientId, clientSecret, labelAuto, dir, finalScopes, purpose, { newAccount: isNewAcc });
      return;
    }
  };

  const runLoopbackOAuth = async (clientId: string, clientSecret: string, _label: string, dir: string, scopeList: string[], purpose: string, opts?: { newAccount?: boolean }): Promise<void> => {
    const scope = scopeList.join(" ");
    const stateParam = crypto.randomBytes(16).toString("hex");
    const server = http.createServer();
    currentServer = server;
    const session: OAuthSession = {
      stateParam, redirectUri: "", purpose,
      timer: setTimeout(() => {}),
      inflight: null, completed: false, cancelled: false,
      complete: async () => {},
    };
    const cleanupSession = (closeSrv: boolean) => {
      clearTimeout(session.timer);
      if (activeOAuthSession === session) activeOAuthSession = null;
      if (closeSrv) { try { server.close(); } catch { } if (currentServer === server) currentServer = null; }
    };
    session.complete = (code: string, errParam?: string): Promise<void> => {
      if (session.cancelled || session.completed || disposedCc) return Promise.resolve();
      if (session.inflight) return session.inflight;
      session.inflight = (async () => {
        if (!code || errParam) {
          session.completed = true;
          oauthFlow = { status: "error", purpose, message: "Google 授权被取消或失败：" + (errParam || "未返回授权码") };
          await buildAndPublish();
          cleanupSession(true);
          return;
        }
        let tk: any;
        try {
          tk = await exchangeGoogleCode(clientId, clientSecret, code, session.redirectUri);
        } catch (e) {
          oauthFlow = { status: "error", purpose, message: "换取 Google token 失败：" + String((e as Error)?.message || e).slice(0, 160) + "（请确认粘贴的是刚完成授权的完整最新网址；若链接已过期请重新点「授权」）" };
          await buildAndPublish();
          return;
        }
        if (session.cancelled || session.completed) return;
        session.completed = true;
        clearTimeout(session.timer);
        if (opts && opts.newAccount) {
          let email = "";
          try {
            const ui = await curlJson("GET", "https://www.googleapis.com/oauth2/v2/userinfo", { headers: { Authorization: "Bearer " + tk.access_token }, timeoutSec: 12 });
            email = String((ui.data && ui.data.email) || "");
          } catch { }
          const saved = await upsertGoogleCredentialByEmail(dir, email || ("bq-acc-" + Date.now()), {
            client_id: clientId, client_secret: clientSecret,
            ...(tk.refresh_token ? { refresh_token: tk.refresh_token } : {}),
            access_token: tk.access_token, expiry_date: Date.now() + Number(tk.expires_in || 3600) * 1000,
            scopes: scopeList,
          });
          await saveAuthSettings(dir, { bqGoogleOptionId: saved.id });
          clearTokenCaches(); clearBqCache();
          testResults[saved.id] = { ok: true, message: "✓ BigQuery 账号已添加" + (email ? "（" + email + "）" : "") + "并切换为当前 BQ 账号", checkedAt: new Date().toISOString() };
        } else if (purpose === "bigquery") {
          let email = "";
          try { const ui = await curlJson("GET", "https://www.googleapis.com/oauth2/v2/userinfo", { headers: { Authorization: "Bearer " + tk.access_token }, timeoutSec: 10 }); email = String((ui.data && ui.data.email) || ""); } catch { }
          const st: any = await loadAuthSettings(dir).catch(() => ({}));
          if (st.bqGoogleOptionId && st.bqGoogleOptionId !== "gcloud-adc:default" && st.bqGoogleOptionId !== MAIN_GOOGLE_ID) {
            const saved = await upsertGoogleCredentialByEmail(dir, email, { client_id: clientId, client_secret: clientSecret, ...(tk.refresh_token ? { refresh_token: tk.refresh_token } : {}), access_token: tk.access_token, expiry_date: Date.now() + Number(tk.expires_in || 3600) * 1000, scopes: scopeList });
            await saveAuthSettings(dir, { bqGoogleOptionId: saved.id });
          } else {
            await mergeAndSaveMainGoogle(dir, { client_id: clientId, client_secret: clientSecret, ...(tk.refresh_token ? { refresh_token: tk.refresh_token } : {}), ...(email ? { email } : {}), access_token: tk.access_token, expiry_date: Date.now() + Number(tk.expires_in || 3600) * 1000, scopes: scopeList }, true);
            await saveAuthSettings(dir, { bqGoogleOptionId: MAIN_GOOGLE_ID });
          }
          clearTokenCaches(); clearBqCache();
          testResults[MAIN_GOOGLE_ID] = { ok: true, message: "✓ BigQuery 读取权限已增量合并到凭据文件", checkedAt: new Date().toISOString() };
        } else {
          await mergeAndSaveMainGoogle(dir, {
            client_id: clientId, client_secret: clientSecret,
            ...(tk.refresh_token ? { refresh_token: tk.refresh_token } : {}),
            access_token: tk.access_token, expiry_date: Date.now() + Number(tk.expires_in || 3600) * 1000,
            scopes: scopeList,
          }, true);
          clearTokenCaches(); clearBqCache();
          testResults[MAIN_GOOGLE_ID] = { ok: true, message: "✓ Google 授权成功（权限合并保存到隐藏目录单一文件，自动续期）", checkedAt: new Date().toISOString() };
        }
        oauthFlow = { status: "success", purpose, message: purpose === "bigquery" ? "✓ BigQuery Google 账号授权成功！凭据已安全保存，正在自动加载项目与表…" : "✓ Google 授权成功！凭据已原地保存到隐藏目录单一文件，正在自动读取…" };
        await buildAndPublish();
        cleanupSession(true);
        if (pendingResolveUrl && deps.resolveLink && deps.onResolvedLink) {
          const targetUrl = pendingResolveUrl;
          try {
            const lr = await deps.resolveLink(targetUrl);
            await deps.onResolvedLink(lr);
          } catch { }
        }
        await deps.onCredentialChanged("google").catch(() => {});
      })().then(() => { session.inflight = null; }, (e) => {
        session.inflight = null;
        oauthFlow = { status: "error", purpose, message: "授权回调处理异常：" + String((e as Error)?.message || e).slice(0, 140) };
        void buildAndPublish().catch(() => {});
      });
      return session.inflight;
    };
    session.timer = setTimeout(() => {
      if (session.cancelled || session.completed || disposedCc) return;
      session.completed = true;
      oauthFlow = { status: "error", purpose, message: "Google 授权等待超时（5 分钟内未完成），请重新点击「授权」获取新链接" };
      void buildAndPublish().catch(() => {});
      cleanupSession(true);
    }, 5 * 60 * 1000);
    try { (session.timer as unknown as { unref?: () => void }).unref?.(); } catch { }
    activeOAuthSession = session;
    server.on("request", (req, res) => {
      void (async () => {
        try {
          const u = new URL(String(req.url || "/"), "http://127.0.0.1");
          if (u.pathname !== "/oauth2callback") { res.writeHead(404); res.end("not found"); return; }
          if (u.searchParams.get("state") !== session.stateParam) { res.writeHead(400); res.end("invalid state"); return; }
          await session.complete(u.searchParams.get("code") || "", u.searchParams.get("error") || undefined);
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          if (oauthFlow.status === "success") {
            res.end("<meta charset=utf-8><h3>授权成功，Google 凭据已保存</h3><p>你可以关闭此页面回到数说面板。</p>");
          } else {
            res.end("<meta charset=utf-8><h3>本次回调未完成，请回数说面板查看原因或重新操作</h3>");
          }
        } catch {
          try { res.writeHead(200); res.end("ok"); } catch { }
        }
      })();
    });
    // 固定回调端口 19876 优先，被占用自动回落随机端口
    const tryListen = (port: number) => new Promise<boolean>((resolve) => {
      const onErr = () => { resolve(false); };
      server.once("error", onErr);
      server.listen(port, "127.0.0.1", () => { server.off("error", onErr); resolve(true); });
    });
    const okFixed = await tryListen(19876);
    if (!okFixed) await tryListen(0);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    session.redirectUri = "http://127.0.0.1:" + port + "/oauth2callback";
    const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=" + encodeURIComponent(clientId)
      + "&redirect_uri=" + encodeURIComponent(session.redirectUri)
      + "&response_type=code&scope=" + encodeURIComponent(scope)
      + "&access_type=offline&prompt=" + encodeURIComponent(opts && opts.newAccount ? "consent select_account" : "consent") + (opts && opts.newAccount ? "" : "&include_granted_scopes=true") + "&state=" + encodeURIComponent(stateParam);
    let qrDataUrl: string | undefined;
    try {
      const qrFile = path.join(dir, "google-oauth-qr.png");
      await execFileP("lark-cli", ["auth", "qrcode", authUrl, "--output", qrFile], { timeout: 10000 });
      const buf = await readFile(qrFile);
      qrDataUrl = "data:image/png;base64," + buf.toString("base64");
    } catch { /* 无 lark-cli 时只展示链接 */ }
    oauthFlow = { status: "authorizing", purpose, verificationUrl: authUrl, ...(qrDataUrl ? { qrDataUrl } : {}), message: "请在浏览器打开授权链接完成 Google 登录。若你在远程服务器访问数说、授权后页面打不开 127.0.0.1，请复制浏览器地址栏的完整网址粘贴到下方即可。" };
    await buildAndPublish();
    try {
      if (process.platform === "darwin") {
        const child = execFile("open", [authUrl], { timeout: 8000 }, () => {});
        child.unref?.();
      }
    } catch { }
    // 关键：不在这里 await 5 分钟的 finished，立即返回释放 handle() 的 running 队列锁，回调与手动粘贴均可实时处理
  };

  const handle = async (raw: string): Promise<void> => {
    if (disposedCc) return;
    if (running) { if (pendingQueue.length < 50) pendingQueue.push(raw); return; }
    running = true;
    try {
      await handleOne(raw);
    } catch (e) {
      const p = activeOAuthSession ? activeOAuthSession.purpose : (oauthFlow.purpose || (/bigquery/i.test(raw) ? "bigquery" : "sheets"));
      oauthFlow = { status: "error", purpose: p, message: "操作未完成：" + String((e as Error)?.message || e).slice(0, 160) };
      await buildAndPublish().catch(() => {});
    } finally {
      running = false;
      const next = pendingQueue.shift();
      if (next && !disposedCc) { const t = setTimeout(() => { pendingTimersCc.delete(t); if (!disposedCc) void handle(next).catch(() => {}); }, 100); pendingTimersCc.add(t); try { (t as unknown as { unref?: () => void }).unref?.(); } catch { } }
    }
  };

  const dispose = () => { disposedCc = true; pendingQueue.length = 0; for (const t of pendingTimersCc) clearTimeout(t); pendingTimersCc.clear(); stopActiveOAuthSession(true); };
  return { handle, buildAndPublish, dispose };
}
