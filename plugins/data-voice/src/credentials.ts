// 凭据发现与解析核心（安全约束：secret 原文只留在宿主内存或 0700/0600 隐藏目录文件里，绝不下发快照）：
// 读取链路优先级：① 插件隐藏目录 dataDir/credentials（手动保存/导入/插件内 OAuth 授权）
//                ② 用户显式指定引用的外部凭据文件（JSON 或 .env，支持键路径提取）
//                ③ 工具自身配置（lark-cli profile list / ~/.lark-cli/config.json / ~/.config/gws/*.json）
//                ④ 进程环境变量与 shell rc 文件（~/.zshrc ~/.bashrc ~/.zshenv ~/.profile 纯文本解析 export）
import { readFile, writeFile, mkdir, readdir, chmod } from "node:fs/promises";
import { readFileSync, existsSync, accessSync, constants } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DataVoiceError } from "./types.js";
import { curlJson } from "./http-curl.js";

export const GOOGLE_SCOPE_SHEETS = "https://www.googleapis.com/auth/spreadsheets.readonly";
export const GOOGLE_SCOPE_BQ = "https://www.googleapis.com/auth/bigquery.readonly";

/** 按用途返回最小只读 OAuth scope：BigQuery 用 bigquery.readonly，其它默认 Sheets 只读 */
export function googleScopeForPurpose(purpose?: string): string {
  return purpose === "bigquery" ? GOOGLE_SCOPE_BQ : GOOGLE_SCOPE_SHEETS;
}

/** 服务账号 JWT 构造与 RS256 签名（纯函数，供单测离线验证签名与 scope） */
export function buildServiceAccountJwt(clientEmail: string, privateKey: string, scope: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claim = Buffer.from(JSON.stringify({ iss: clientEmail, scope, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })).toString("base64url");
  const sig = crypto.sign("RSA-SHA256", Buffer.from(header + "." + claim), String(privateKey).replace(/\\n/g, "\n")).toString("base64url");
  return header + "." + claim + "." + sig;
}

/** 查找 gcloud CLI（覆盖 PATH 以及官方 Linux/macOS 常见安装目录，避免服务进程 PATH 不含 google-cloud-sdk/bin） */
export function findGcloudBin(): string | null {
  const cands: string[] = [];
  if (process.env.DATAVOICE_GCLOUD_BIN) cands.push(process.env.DATAVOICE_GCLOUD_BIN);
  for (const d of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) cands.push(path.join(d, "gcloud"));
  const home = homedir();
  cands.push(
    path.join(home, "google-cloud-sdk", "bin", "gcloud"),
    "/usr/local/google-cloud-sdk/bin/gcloud",
    "/opt/google-cloud-sdk/bin/gcloud",
    "/usr/lib/google-cloud-sdk/bin/gcloud",
    path.join(home, ".local", "share", "google-cloud-sdk", "bin", "gcloud"),
    "/snap/bin/gcloud",
  );
  for (const c of cands) {
    try { accessSync(c, constants.X_OK); return c; } catch { /* 继续找 */ }
  }
  return null;
}

/** 读取本机 gcloud 已登录账号的凭据（legacy_credentials/adc.json → credentials.db），不执行外部命令 */
export async function readLocalGcloudCredential(preferredEmail?: string): Promise<
  { kind: "service_account"; clientEmail: string; privateKey: string; source: string } |
  { kind: "oauth"; clientId: string; clientSecret: string; refreshToken: string; source: string } | null
> {
  const gDir = path.join(homedir(), ".config", "gcloud");
  const toExtracted = (obj: Record<string, unknown>, src: string) => {
    try {
      const ex = extractGoogleFromObj(obj);
      if (ex.kind === "service_account" && ex.client_email && ex.private_key) {
        return { kind: "service_account", clientEmail: ex.client_email, privateKey: ex.private_key, source: src } as const;
      }
      if (ex.kind === "oauth" && ex.client_id && ex.client_secret && ex.refresh_token) {
        return { kind: "oauth", clientId: ex.client_id, clientSecret: ex.client_secret, refreshToken: ex.refresh_token, source: src } as const;
      }
    } catch { /* 非有效凭据记录则跳过 */ }
    return null;
  };
  // 1) legacy_credentials/<account>/adc.json（明文 JSON 文件，跨平台直接可读）
  try {
    const lcRoot = path.join(gDir, "legacy_credentials");
    const subs = (await readdir(lcRoot)).sort();
    if (preferredEmail && subs.includes(preferredEmail)) subs.splice(subs.indexOf(preferredEmail), 1), subs.unshift(preferredEmail);
    for (const s of subs) {
      const f = path.join(lcRoot, s, "adc.json");
      if (!existsSync(f)) continue;
      try {
        const r = toExtracted(JSON.parse(await readFile(f, "utf8")), "gcloud legacy_credentials");
        if (r) return r;
      } catch { }
    }
  } catch { }
  // 2) ~/.config/gcloud/credentials.db（只读 node:sqlite；加密条目 parse 失败自动跳过交给 CLI 兜底）
  try {
    const dbFile = path.join(gDir, "credentials.db");
    if (existsSync(dbFile)) {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const rows = preferredEmail
          ? db.prepare("SELECT value FROM credentials WHERE account_id = ?").all(preferredEmail).concat(db.prepare("SELECT value FROM credentials").all() as any[])
          : db.prepare("SELECT value FROM credentials").all();
        const seenRow = new Set<string>();
        for (const row of rows) {
          const rawV = (row as { value?: unknown }).value;
          if (typeof rawV === "string" && seenRow.has(rawV)) continue;
          if (typeof rawV === "string") seenRow.add(rawV);
          const txt = typeof rawV === "string" ? rawV : (rawV instanceof Uint8Array ? Buffer.from(rawV).toString("utf8") : "");
          if (!txt || txt.trim()[0] !== "{") continue;
          try {
            const r = toExtracted(JSON.parse(txt), "gcloud credentials.db");
            if (r) return r;
          } catch { }
        }
      } finally { db.close(); }
    }
  } catch { }
  return null;
}

/** 解析用户粘贴的回调地址或授权码：兼容完整 URL、query 串、前后多余空白换行或纯 code */
export function parseOAuthCallbackInput(input: string): { code?: string; state?: string; error?: string } {
  const raw = String(input || "").trim();
  if (!raw) throw new DataVoiceError("bad-params", "请粘贴浏览器跳转后的完整网址（含 code=...），或直接粘贴授权码 code");
  const fromParams = (sp: URLSearchParams) => {
    const code = (sp.get("code") || "").trim();
    const state = (sp.get("state") || "").trim();
    const error = (sp.get("error") || "").trim();
    return { ...(code ? { code } : {}), ...(state ? { state } : {}), ...(error ? { error } : {}) };
  };
  if (/^https?:\/\//i.test(raw)) {
    try { return fromParams(new URL(raw).searchParams); } catch { /* 尝试正则兜底 */ }
  }
  if (/[?&]code=|\bcode=/.test(raw)) {
    const q = raw.includes("?") ? raw.slice(raw.indexOf("?") + 1) : raw.replace(/^.*?code=/, "code=");
    const cleanQ = q.split("#")[0];
    try { return fromParams(new URLSearchParams(cleanQ)); } catch { /* 正则兜底 */ }
    const mCode = /(?:^|[?&])code=([^&\s#]+)/.exec(raw);
    const mState = /(?:^|[?&])state=([^&\s#]+)/.exec(raw);
    const mErr = /(?:^|[?&])error=([^&\s#]+)/.exec(raw);
    const dec = (s?: string) => { if (!s) return undefined; try { return decodeURIComponent(s); } catch { return s; } };
    return { ...(mCode ? { code: dec(mCode[1])! } : {}), ...(mState ? { state: dec(mState[1]) } : {}), ...(mErr ? { error: dec(mErr[1]) } : {}) };
  }
  // 纯 code（去掉末尾可能附带的换行/空格）
  return { code: raw };
}

export function tokenScopeText(v: unknown): string { return typeof v === "string" ? v : (Array.isArray(v) ? v.join(" ") : ""); }
function scopeHasSheets(sc: string): boolean { return sc.includes("spreadsheets") || sc.includes("auth/drive"); }
export function scopeHasBq(sc: string): boolean { return sc.includes("bigquery") || sc.includes("cloud-platform"); }

const execFileP = promisify(execFile);

let configuredDataDir = "";
export function configureCredentials(dataDir: string): void { configuredDataDir = dataDir; }
export function getCredentialsDataDir(): string { return configuredDataDir || path.join(homedir(), ".datavoice"); }

export function getHiddenCredDir(dataDir?: string): string {
  return path.join(dataDir || getCredentialsDataDir(), "credentials");
}

async function ensureHiddenDir(dataDir?: string): Promise<string> {
  const dir = getHiddenCredDir(dataDir);
  await mkdir(path.join(dir, "feishu"), { recursive: true, mode: 0o700 });
  await mkdir(path.join(dir, "google"), { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  return dir;
}

export async function writeSecretJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await writeFile(filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
  await chmod(filePath, 0o600).catch(() => {});
}

export const MAIN_GOOGLE_ID = "google-account";

/** 统一收敛到隐藏目录下唯一的 Google OAuth 主凭据文件 google-account.json（原地更新、不再每次新建 goauth-* 文件） */
export async function mergeAndSaveMainGoogle(dataDir: string | undefined, patch: Record<string, unknown>, setActive: boolean): Promise<Record<string, unknown>> {
  const hiddenDir = await ensureHiddenDir(dataDir);
  const gdir = path.join(hiddenDir, "google");
  const mainFile = path.join(gdir, MAIN_GOOGLE_ID + ".json");
  let old: Record<string, unknown> = {};
  try { old = JSON.parse(await readFile(mainFile, "utf8")); } catch { }
  const oldScopes = Array.isArray(old.scopes) ? old.scopes.map(String) : String(old.scopes || "").split(/\s+/).filter(Boolean);
  const addScopes = Array.isArray(patch.scopes) ? patch.scopes.map(String) : String(patch.scopes || "").split(/\s+/).filter(Boolean);
  const mergedScopes = Array.from(new Set([...oldScopes, ...addScopes]));
  const rec = {
    ...old, ...patch,
    id: MAIN_GOOGLE_ID, kind: "oauth",
    client_id: String(patch.client_id || old.client_id || ""),
    client_secret: String(patch.client_secret || old.client_secret || ""),
    refresh_token: String(patch.refresh_token || old.refresh_token || ""),
    scopes: mergedScopes,
    label: "Google 授权（" + ([mergedScopes.some((s) => s.includes("spreadsheets")) ? "表格" : "", mergedScopes.some((s) => scopeHasBq(s)) ? "BigQuery" : ""].filter(Boolean).join(" + ") || "云端服务") + "）",
    updatedAt: new Date().toISOString(),
  };
  await writeSecretJson(mainFile, rec);
  if (setActive) await saveAuthSettings(dataDir, { googleOptionId: MAIN_GOOGLE_ID });
  // 清理插件以前每次授权新建的旧 goauth-*.json，保证隐藏目录里只有一个主 OAuth 凭据文件
  try {
    for (const f of await readdir(gdir)) {
      if (/^goauth-.*\.json$/.test(f)) await (await import("node:fs/promises")).unlink(path.join(gdir, f)).catch(() => {});
    }
  } catch { }
  return rec;
}

export async function migrateToSingleGoogleFile(dataDir?: string): Promise<void> {
  const hiddenDir = await ensureHiddenDir(dataDir);
  const gdir = path.join(hiddenDir, "google");
  try {
    const settings = await loadAuthSettings(dataDir);
    const files = (await readdir(gdir)).filter((f) => /^goauth-.*\.json$/.test(f));
    if (!files.length) return;
    // 选 settings 指向的那个或最新修改的一个做种子，把其余 scope 一并并入后删除
    let seedFile = files.find((f) => "google/" + f && settings.googleOptionId && f === settings.googleOptionId + ".json") || files[0];
    const mergeAll: Record<string, unknown> = {};
    const allScopes: string[] = [];
    for (const f of files) {
      try {
        const rec = JSON.parse(await readFile(path.join(gdir, f), "utf8"));
        if (f === seedFile) Object.assign(mergeAll, rec);
        const sc = Array.isArray(rec.scopes) ? rec.scopes.map(String) : String(rec.scopes || "").split(/\s+/).filter(Boolean);
        for (const s of sc) if (!allScopes.includes(s)) allScopes.push(s);
      } catch { }
    }
    const activeWasLegacy = settings.googleOptionId ? files.some((f) => f === settings.googleOptionId + ".json") : false;
    if (!activeWasLegacy) {
      // 若当前选中不是 goauth-*（例如用户自己选的别的 token），只迁移清理旧 goauth 文件，不覆盖用户当前选择
      await writeSecretJson(path.join(gdir, MAIN_GOOGLE_ID + ".json"), { ...mergeAll, id: MAIN_GOOGLE_ID, kind: "oauth", scopes: allScopes });
    } else {
      await mergeAndSaveMainGoogle(dataDir, { ...mergeAll, scopes: allScopes }, true);
      return;
    }
    for (const f of files) await (await import("node:fs/promises")).unlink(path.join(gdir, f)).catch(() => {});
  } catch { }
}


/** 为 BigQuery 等场景按 Google 邮箱保存/更新 OAuth 凭据：同一邮箱原地更新已有文件；新邮箱才新建 gacc-<hex>.json（互不覆盖） */
export async function upsertGoogleCredentialByEmail(
  dataDir: string | undefined,
  email: string,
  patch: Record<string, unknown>,
): Promise<{ id: string; createdNew: boolean }> {
  const hiddenDir = await ensureHiddenDir(dataDir);
  const gdir = path.join(hiddenDir, "google");
  const em = String(email || "").trim().toLowerCase();
  let foundId = "";
  try {
    const files = (await readdir(gdir)).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      try {
        const rec = JSON.parse(await readFile(path.join(gdir, f), "utf8"));
        const recEmail = String(rec.email || "").trim().toLowerCase();
        if (em && recEmail === em) { foundId = String(rec.id || f.replace(".json", "")); break; }
      } catch { }
    }
  } catch { }
  if (foundId === MAIN_GOOGLE_ID) {
    // 命中主文件则原地合并更新（不改变 Sheets 的 active 指针，仅更新凭据内容）
    await mergeAndSaveMainGoogle(dataDir, { ...patch, email: email || undefined, label: email ? ("Google 账号 · " + email) : patch.label }, false);
    return { id: MAIN_GOOGLE_ID, createdNew: false };
  }
  const id = foundId || ("gacc-" + Math.random().toString(16).slice(2, 8));
  const file = path.join(gdir, id + ".json");
  let old: Record<string, unknown> = {};
  try { old = JSON.parse(await readFile(file, "utf8")); } catch { }
  const oldScopes = Array.isArray(old.scopes) ? old.scopes.map(String) : String(old.scopes || "").split(" ").filter(Boolean);
  const newScopes = Array.isArray(patch.scopes) ? patch.scopes.map(String) : [];
  const scopes = Array.from(new Set([...oldScopes, ...newScopes]));
  const rec = {
    ...old, ...patch,
    id, kind: "oauth",
    email: email || old.email || "",
    label: "Google 账号 · " + (email || old.email || id),
    client_id: String(patch.client_id || old.client_id || ""),
    client_secret: String(patch.client_secret || old.client_secret || ""),
    refresh_token: String(patch.refresh_token || old.refresh_token || ""),
    scopes,
    updatedAt: new Date().toISOString(),
  };
  await writeSecretJson(file, rec);
  return { id, createdNew: !foundId };
}

export function maskSecret(v: string | undefined | null): string {
  const s = String(v || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "****";
  return s.slice(0, 6) + "…" + s.slice(-4);
}

// ---------- 外部文件与键路径提取（JSON 或 .env 纯文本） ----------
export function parseDotenvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("\x27") && val.endsWith("\x27"))) {
      val = val.slice(1, -1);
    } else {
      const hash = val.indexOf(" #");
      if (hash >= 0) val = val.slice(0, hash).trim();
    }
    out[m[1]] = val;
  }
  return out;
}

export function readCredentialFileSync(filePath: string): Record<string, unknown> {
  const p = String(filePath || "").trim();
  if (!p || !existsSync(p)) throw new DataVoiceError("cred-file-missing", "凭据文件不存在：" + (p || "(空路径)"));
  const text = readFileSync(p, "utf8");
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return JSON.parse(trimmed) as Record<string, unknown>; } catch { throw new DataVoiceError("cred-file-parse", "凭据文件不是合法 JSON：" + p); }
  }
  return parseDotenvText(text);
}

/** 按点路径取嵌套值（如 installed.client_id 或 FEISHU_APP_SECRET）；找不到时大小写不敏感兜底 */
export function extractByKeyPath(obj: unknown, pathExpr: string): unknown {
  const expr = String(pathExpr || "").trim();
  if (!expr) return obj;
  const parts = expr.split(".").map((s) => s.trim()).filter(Boolean);
  let cur: unknown = obj;
  for (const key of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    const rec = cur as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(rec, key)) { cur = rec[key]; continue; }
    const lower = key.toLowerCase();
    const alt = Object.keys(rec).find((k) => k.toLowerCase() === lower);
    cur = alt !== undefined ? rec[alt] : undefined;
  }
  return cur;
}

function firstStr(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return "";
}

export interface KeyMap {
  appId?: string; appSecret?: string; clientId?: string; clientSecret?: string;
  refreshToken?: string; accessToken?: string; apiKey?: string; privateKey?: string; clientEmail?: string;
}

export function extractFeishuFromObj(obj: Record<string, unknown>, km?: KeyMap): { appId: string; appSecret: string; brand: string } {
  const appId = firstStr(km?.appId ? extractByKeyPath(obj, km.appId) : "", extractByKeyPath(obj, "app_id"), extractByKeyPath(obj, "appId"), obj.FEISHU_APP_ID, obj.LARK_APP_ID);
  const appSecret = firstStr(km?.appSecret ? extractByKeyPath(obj, km.appSecret) : "", extractByKeyPath(obj, "app_secret"), extractByKeyPath(obj, "appSecret"), obj.FEISHU_APP_SECRET, obj.LARK_APP_SECRET);
  const brand = String(obj.brand || "feishu");
  if (!appId || !appSecret) throw new DataVoiceError("cred-field-missing", "未能从该文件解析出 AppID 与 App Secret（可用「键名提取」手动指定路径）");
  return { appId, appSecret, brand };
}

export function extractGoogleFromObj(obj: Record<string, unknown>, km?: KeyMap): { kind: string; client_id?: string; client_secret?: string; refresh_token?: string; access_token?: string; apiKey?: string; private_key?: string; client_email?: string; type?: string; scopes?: string } {
  // 支持 Google 官方 client_secret.json（installed/web 包装）与 service account JSON
  const nested = (obj.installed || obj.web || obj) as Record<string, unknown>;
  if (obj.type === "service_account" || (obj.private_key && obj.client_email) || km?.privateKey) {
    const private_key = firstStr(km?.privateKey ? extractByKeyPath(obj, km.privateKey) : "", obj.private_key, obj.privateKey);
    const client_email = firstStr(km?.clientEmail ? extractByKeyPath(obj, km.clientEmail) : "", obj.client_email);
    if (!private_key || !client_email) throw new DataVoiceError("cred-field-missing", "服务账号文件缺 private_key 或 client_email");
    return { kind: "service_account", type: "service_account", private_key, client_email };
  }
  const client_id = firstStr(km?.clientId ? extractByKeyPath(obj, km.clientId) : "", nested.client_id, obj.client_id, obj.GOOGLE_OAUTH_CLIENT_ID);
  const client_secret = firstStr(km?.clientSecret ? extractByKeyPath(obj, km.clientSecret) : "", nested.client_secret, obj.client_secret, obj.GOOGLE_OAUTH_CLIENT_SECRET);
  const refresh_token = firstStr(km?.refreshToken ? extractByKeyPath(obj, km.refreshToken) : "", obj.refresh_token, obj.refreshToken);
  const access_token = firstStr(km?.accessToken ? extractByKeyPath(obj, km.accessToken) : "", obj.access_token, obj.token, obj.accessToken);
  const apiKey = firstStr(km?.apiKey ? extractByKeyPath(obj, km.apiKey) : "", obj.apiKey, obj.api_key, obj.GOOGLE_API_KEY);
  if (refresh_token && client_id && client_secret) return { kind: "oauth", client_id, client_secret, refresh_token };
  if (access_token) return { kind: "access-token", access_token };
  if (apiKey) return { kind: "api-key", apiKey };
  if (client_id && client_secret) return { kind: "oauth-client", client_id, client_secret };
  throw new DataVoiceError("cred-field-missing", "未能从该文件解析出 Google token / refresh_token / API Key（可用「键名提取」指定字段路径）");
}

// ---------- Shell rc 环境变量纯文本读取（绝不执行 shell 脚本） ----------
const RC_FILES = [".zshenv", ".zshrc", ".zprofile", ".bashrc", ".bash_profile", ".profile"];

export function readShellEnv(): { vars: Record<string, string>; sources: Record<string, string> } {
  const vars: Record<string, string> = {};
  const sources: Record<string, string> = {};
  const home = homedir();
  for (const name of RC_FILES) {
    const file = path.join(home, name);
    if (!existsSync(file)) continue;
    try {
      const envLike = { ...vars };
      const parsed = parseDotenvText(readFileSync(file, "utf8"));
      for (const [k, rawV] of Object.entries(parsed)) {
        const v = rawV.replace(/\$\{([A-Z0-9_]+)\}|\$([A-Z0-9_]+)/g, (_m, a, b) => String(envLike[a || b] ?? process.env[a || b] ?? ""));
        vars[k] = v;
        sources[k] = "~/" + name;
      }
    } catch { /* 读不了的 rc 文件跳过 */ }
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && !vars[k]) { vars[k] = v; sources[k] = "进程环境变量"; }
  }
  return { vars, sources };
}

// ---------- 类型 ----------
export interface FeishuSafeOption {
  id: string; label: string; category: string; categoryLabel: string;
  maskedAppId: string; sourceDetail: string; profileName?: string;
}
export interface GoogleSafeOption {
  id: string; label: string; category: string; categoryLabel: string;
  sourceDetail: string; filePath?: string; scopes?: string; hasSheetsScope?: boolean; clientEmail?: string;
}
interface ExternalRef {
  id: string; platform: "feishu" | "google"; label: string; filePath: string; mode: "reference" | "import"; keyMap?: KeyMap; createdAt: string;
}

async function readExternalRefs(dir: string): Promise<ExternalRef[]> {
  try { const j = JSON.parse(await readFile(path.join(dir, "external-refs.json"), "utf8")); return Array.isArray(j.refs) ? j.refs : []; } catch { return []; }
}
export async function saveExternalRef(dataDir: string | undefined, ref: ExternalRef): Promise<void> {
  const dir = await ensureHiddenDir(dataDir);
  const list = await readExternalRefs(dir);
  const next = list.filter((x) => x.id !== ref.id).concat([ref]);
  await writeSecretJson(path.join(dir, "external-refs.json"), { refs: next });
}

export interface AuthSettings { feishuOptionId?: string; googleOptionId?: string; bqGoogleOptionId?: string; updatedAt?: string }
export async function loadAuthSettings(dataDir?: string): Promise<AuthSettings> {
  try { return JSON.parse(await readFile(path.join(getHiddenCredDir(dataDir), "settings.json"), "utf8")); } catch { return {}; }
}
export async function saveAuthSettings(dataDir: string | undefined, patch: Partial<AuthSettings>): Promise<AuthSettings> {
  const cur = await loadAuthSettings(dataDir);
  const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
  await writeSecretJson(path.join(getHiddenCredDir(dataDir), "settings.json"), next);
  return next;
}

// ---------- 内存缓存与发现 ----------
let cachedProfiles: { at: number; list: Array<Record<string, unknown>> } | null = null;
async function listLarkProfiles(force = false): Promise<Array<Record<string, unknown>>> {
  if (!force && cachedProfiles && Date.now() - cachedProfiles.at < 20000) return cachedProfiles.list;
  try {
    const { stdout } = await execFileP("lark-cli", ["profile", "list"], { timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
    const arr = JSON.parse(stdout);
    const list = Array.isArray(arr) ? arr : (Array.isArray(arr?.profiles) ? arr.profiles : []);
    cachedProfiles = { at: Date.now(), list };
    return list;
  } catch { return cachedProfiles ? cachedProfiles.list : []; }
}

export interface DiscoveredCredentials {
  feishu: FeishuSafeOption[];
  google: GoogleSafeOption[];
  activeFeishuId: string;
  activeGoogleId: string;
  hiddenDir: string;
  googleOAuthClient: { clientIdMasked: string; source: string } | null;
  hasGwsCli: boolean;
  hasLarkCli: boolean;
}

function hasCli(bin: string): boolean {
  const dirs = String(process.env.PATH || "").split(path.delimiter);
  for (const d of dirs) { if (d && existsSync(path.join(d, bin))) return true; }
  const extra = ["/usr/local/bin", "/opt/homebrew/bin", path.join(homedir(), ".npm-global/bin")];
  for (const d of extra) { if (existsSync(path.join(d, bin))) return true; }
  return false;
}

export async function discoverCredentials(dataDir?: string, force = false): Promise<DiscoveredCredentials> {
  const hiddenDir = await ensureHiddenDir(dataDir);
  const settings = await loadAuthSettings(dataDir);
  const env = readShellEnv();
  const feishu: FeishuSafeOption[] = [];
  const google: GoogleSafeOption[] = [];

  // ① 插件隐藏目录手动/导入/OAuth 凭据（优先列出）
  try {
    for (const f of (await readdir(path.join(hiddenDir, "feishu"))).filter((x) => x.endsWith(".json")).sort()) {
      try {
        const rec = JSON.parse(await readFile(path.join(hiddenDir, "feishu", f), "utf8"));
        if (rec && rec.appId && rec.appSecret) {
          feishu.push({ id: String(rec.id || f.replace(".json", "")), label: String(rec.label || ("自建凭据 " + maskSecret(rec.appId))), category: "hidden-app", categoryLabel: "插件凭据库", maskedAppId: maskSecret(rec.appId), sourceDetail: "插件隐藏目录 · 权限 0600" });
        }
      } catch { }
    }
    for (const f of (await readdir(path.join(hiddenDir, "google"))).filter((x) => x.endsWith(".json")).sort()) {
      try {
        const rec = JSON.parse(await readFile(path.join(hiddenDir, "google", f), "utf8"));
        const id = String(rec.id || f.replace(".json", ""));
        if (rec.kind === "oauth" || (rec.refresh_token && rec.client_id)) {
          const sc = rec.scopes ? (Array.isArray(rec.scopes) ? rec.scopes.join(" ") : String(rec.scopes)) : "";
          google.push({ id, label: id === MAIN_GOOGLE_ID ? ("我的 Google 账号授权" + (sc.includes("spreadsheets") || scopeHasBq(sc) ? " · " + (sc.includes("spreadsheets") ? "表格" : "") + (scopeHasBq(sc) ? (sc.includes("spreadsheets") ? " + " : "") + "BigQuery" : "") : "")) : String(rec.label || "插件内 Google OAuth"), category: "hidden-oauth", categoryLabel: "插件凭据库 · 统一 Google 凭据", sourceDetail: "插件隐藏目录 · 原地更新单文件 · 自动刷新 token", scopes: sc || undefined, hasSheetsScope: sc ? scopeHasSheets(sc) : undefined });
        } else if (rec.kind === "oauth-client" || (rec.client_id && rec.client_secret && !rec.refresh_token)) {
          google.push({ id, label: String(rec.label || "OAuth 客户端配置"), category: "oauth-client", categoryLabel: "OAuth 客户端（待授权）", sourceDetail: "插件隐藏目录 · 需一键授权获取 token" });
        } else if (rec.kind === "service_account" || rec.client_email) {
          google.push({ id, label: String(rec.label || "服务账号 " + rec.client_email), category: "service-account", categoryLabel: "插件凭据库 · 服务账号", sourceDetail: "服务账号 JSON（需将表格分享给该邮箱）", clientEmail: String(rec.client_email || "") });
        } else if (rec.kind === "api-key" || rec.apiKey) {
          google.push({ id, label: String(rec.label || "API Key " + maskSecret(rec.apiKey)), category: "api-key", categoryLabel: "插件凭据库 · API Key", sourceDetail: "API Key（适合公开表格或已启用 Sheets API 的项目）" });
        } else if (rec.access_token) {
          google.push({ id, label: String(rec.label || "Access Token " + maskSecret(rec.access_token)), category: "access-token", categoryLabel: "插件凭据库 · Token", sourceDetail: "直接保存的 Access Token" });
        }
      } catch { }
    }
  } catch { }

  // ② 用户显式指定引用的外部文件
  const refs = await readExternalRefs(hiddenDir);
  for (const r of refs) {
    const exists = existsSync(r.filePath);
    if (r.platform === "feishu") {
      feishu.push({ id: r.id, label: r.label || ("外部文件 " + path.basename(r.filePath)), category: "external-app", categoryLabel: r.mode === "reference" ? "引用外部文件" : "已导入外部文件", maskedAppId: exists ? "读取文件内 AppID" : "文件不存在", sourceDetail: r.filePath });
    } else {
      google.push({ id: r.id, label: r.label || ("外部文件 " + path.basename(r.filePath)), category: "external-file", categoryLabel: r.mode === "reference" ? "引用外部文件" : "已导入外部文件", sourceDetail: r.filePath + (exists ? "" : "（文件不存在）"), filePath: r.filePath });
    }
  }

  // ③ lark-cli profiles 与 Google gws 已配置凭据
  const profiles = await listLarkProfiles(force);
  for (const p of profiles) {
    const name = String(p.name || p.appId || "");
    const appId = String(p.appId || name);
    const userStr = p.user ? ("用户：" + p.user) : "";
    const tokStr = p.tokenStatus ? ("token: " + p.tokenStatus) : "";
    feishu.push({ id: "lark-profile:" + name, label: String(p.label || name) + (p.active ? "（当前 lark-cli 默认）" : ""), category: "lark-profile", categoryLabel: "lark-cli profile", maskedAppId: maskSecret(appId), sourceDetail: [userStr, tokStr].filter(Boolean).join(" · ") || "lark-cli profile", profileName: name });
  }
  // 补充 ~/.lark-cli/config.json 里有、但 profile list 未列出的 AppID
  try {
    const cfg = JSON.parse(await readFile(path.join(homedir(), ".lark-cli", "config.json"), "utf8"));
    for (const app of (Array.isArray(cfg.apps) ? cfg.apps : [])) {
      const appId = String(app.appId || app.app_id || "");
      const pname = String(app.name || appId);
      if (appId && !feishu.some((x) => x.id === "lark-profile:" + pname)) {
        feishu.push({ id: "lark-profile:" + pname, label: pname, category: "lark-profile", categoryLabel: "lark-cli 应用配置", maskedAppId: maskSecret(appId), sourceDetail: "~/.lark-cli/config.json", profileName: pname });
      }
    }
  } catch { }

  const gwsDir = path.join(homedir(), ".config", "gws");
  const gwsCandidates = [path.join(gwsDir, "token.json"), path.join(gwsDir, "credentials.json")];
  const seenRefresh = new Set<string>();
  for (const gf of gwsCandidates) {
    if (!existsSync(gf)) continue;
    try {
      const j = JSON.parse(await readFile(gf, "utf8"));
      const rt = String(j.refresh_token || "");
      const fpKey = rt || gf;
      if (seenRefresh.has(fpKey)) continue;
      seenRefresh.add(fpKey);
      const sc = String(j.scope || j.scopes || "");
      google.push({ id: "gws-file:" + path.basename(gf, ".json"), label: "gws 本地授权（" + path.basename(gf) + "）", category: "gws-file", categoryLabel: "gws 已有授权", sourceDetail: gf, scopes: sc || undefined, hasSheetsScope: sc ? sc.includes("spreadsheets") : false });
    } catch { }
  }
  if (existsSync(path.join(gwsDir, "client_secret.json"))) {
    // client_secret 作为 OAuth client 来源，也可注册为待授权选项（通过一键授权完成）
  }

  // ④ 环境变量与 rc 文件
  const feiIdKey = env.vars.FEISHU_APP_ID ? "FEISHU_APP_ID" : (env.vars.LARK_APP_ID ? "LARK_APP_ID" : "");
  if (feiIdKey) {
    const secKey = env.vars.FEISHU_APP_SECRET ? "FEISHU_APP_SECRET" : (env.vars.LARK_APP_SECRET ? "LARK_APP_SECRET" : "");
    if (secKey) {
      const appId = env.vars[feiIdKey];
      const src = env.sources[feiIdKey] || "环境变量";
      feishu.push({ id: "env-app:" + feiIdKey, label: "环境变量 AppID（" + maskSecret(appId) + "）", category: "env-app", categoryLabel: src + " 环境变量", maskedAppId: maskSecret(appId), sourceDetail: src + " 中的 " + feiIdKey + " / " + secKey });
    }
  }
  const gcloudAdc = path.join(homedir(), ".config", "gcloud", "application_default_credentials.json");
  if (existsSync(gcloudAdc)) {
    google.push({ id: "gcloud-adc:default", label: "gcloud 默认应用凭证（ADC）", category: "gcloud-file", categoryLabel: "gcloud ADC 文件", sourceDetail: gcloudAdc + "（其默认 scope 不含 Sheets，选中可读性以测试为准）", filePath: gcloudAdc, hasSheetsScope: false });
  }
  if (!existsSync(gcloudAdc) && !google.some((g) => g.id === "gcloud-adc:default")) {
    const lg = await readLocalGcloudCredential().catch(() => null);
    if (lg) {
      google.push({
        id: "gcloud-adc:default",
        label: lg.kind === "service_account" ? (lg.clientEmail + "（本机 gcloud 服务账号）") : "gcloud 登录态（本机 gcloud）",
        category: "gcloud-file", categoryLabel: lg.kind === "service_account" ? "gcloud 服务账号密钥" : "gcloud 登录凭据",
        sourceDetail: lg.source + " · 自动识别免浏览器授权",
        ...(lg.kind === "service_account" ? { clientEmail: lg.clientEmail } : {}),
      });
    }
  }
  const googleCredsPath = env.vars.GOOGLE_APPLICATION_CREDENTIALS;
  if (googleCredsPath && existsSync(googleCredsPath)) {
    google.push({ id: "env-file:GAPC", label: "环境变量指定的 Google 凭据文件", category: "env-file", categoryLabel: "GOOGLE_APPLICATION_CREDENTIALS", sourceDetail: googleCredsPath, filePath: googleCredsPath });
  }
  for (const key of ["GSHEETS_API_KEY", "GOOGLE_SHEETS_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"]) {
    if (env.vars[key] && !google.some((g) => g.id === "env-apikey:" + key)) {
      google.push({ id: "env-apikey:" + key, label: "环境变量 API Key（" + maskSecret(env.vars[key]) + "）", category: "env-apikey", categoryLabel: "环境变量 API Key", sourceDetail: (env.sources[key] || "环境变量") + " · " + key });
    }
  }

  // 计算默认选中项
  const hasLark = hasCli("lark-cli");
  const hasGws = hasCli("gws");
  let activeFeishuId = settings.feishuOptionId && feishu.some((f) => f.id === settings.feishuOptionId) ? settings.feishuOptionId : "";
  if (!activeFeishuId) activeFeishuId = feishu.find((f) => f.category === "lark-profile" && f.label.includes("当前 lark-cli 默认"))?.id || (feishu.find((f) => f.category === "lark-profile")?.id || "");

  let activeGoogleId = settings.googleOptionId && google.some((g) => g.id === settings.googleOptionId) ? settings.googleOptionId : "";
  if (!activeGoogleId) {
    const mainG = google.find((g) => g.id === MAIN_GOOGLE_ID);
    const hiddenSheets = mainG || google.find((g) => g.hasSheetsScope === true && g.category.startsWith("hidden"));
    activeGoogleId = hiddenSheets ? hiddenSheets.id : (google.find((g) => g.category === "gws-file")?.id || "");
  }

  // OAuth client_id/client_secret 来源（用于「一键授权 Google Sheets」回环流程）
  let googleOAuthClient: { clientIdMasked: string; source: string } | null = null;
  if (env.vars.GOOGLE_OAUTH_CLIENT_ID && env.vars.GOOGLE_OAUTH_CLIENT_SECRET) {
    googleOAuthClient = { clientIdMasked: maskSecret(env.vars.GOOGLE_OAUTH_CLIENT_ID), source: env.sources.GOOGLE_OAUTH_CLIENT_ID || "环境变量" };
  } else if (existsSync(path.join(gwsDir, "client_secret.json"))) {
    try {
      const cs = JSON.parse(await readFile(path.join(gwsDir, "client_secret.json"), "utf8"));
      const cid = (cs.installed || cs.web || cs).client_id;
      if (cid) googleOAuthClient = { clientIdMasked: maskSecret(String(cid)), source: "~/.config/gws/client_secret.json" };
    } catch { }
  } else if (existsSync(gcloudAdc)) {
    try {
      const ad = JSON.parse(await readFile(gcloudAdc, "utf8"));
      if (ad.client_id && ad.client_secret) googleOAuthClient = { clientIdMasked: maskSecret(String(ad.client_id)), source: "gcloud ADC 客户端" };
    } catch { }
  }

  return { feishu, google, activeFeishuId, activeGoogleId, hiddenDir, googleOAuthClient, hasGwsCli: hasGws, hasLarkCli: hasLark };
}

// ---------- 内部 secret 解析（只在宿主侧使用） ----------
export async function resolveFeishuAuth(dataDir: string | undefined, optionId?: string): Promise<{ mode: "default-cli" } | { mode: "profile"; profileName: string } | { mode: "app"; appId: string; appSecret: string; brand: string }> {
  const settings = await loadAuthSettings(dataDir);
  const id = optionId !== undefined ? optionId : settings.feishuOptionId;
  if (!id) return { mode: "default-cli" };
  const hiddenDir = getHiddenCredDir(dataDir);
  if (id.startsWith("lark-profile:")) return { mode: "profile", profileName: id.slice("lark-profile:".length) };
  if (id.startsWith("env-app:")) {
    const env = readShellEnv();
    const idKey = env.vars[ id.slice("env-app:".length) ] ? id.slice("env-app:".length) : "FEISHU_APP_ID";
    const appId = env.vars[idKey];
    const appSecret = env.vars.FEISHU_APP_SECRET || env.vars.LARK_APP_SECRET;
    if (appId && appSecret) return { mode: "app", appId, appSecret, brand: "feishu" };
  }
  // hidden 或 external 记录
  const f = path.join(hiddenDir, "feishu", id.replace(/[^A-Za-z0-9_-]/g, "") + ".json");
  if (existsSync(f)) {
    const rec = JSON.parse(await readFile(f, "utf8"));
    if (rec.appId && rec.appSecret) return { mode: "app", appId: rec.appId, appSecret: rec.appSecret, brand: rec.brand || "feishu" };
  }
  const refs = await readExternalRefs(hiddenDir);
  const ref = refs.find((r) => r.id === id);
  if (ref) {
    const obj = readCredentialFileSync(ref.filePath);
    const fe = extractFeishuFromObj(obj, ref.keyMap);
    return { mode: "app", appId: fe.appId, appSecret: fe.appSecret, brand: fe.brand };
  }
  return { mode: "default-cli" };
}

export async function resolveGoogleAuth(dataDir: string | undefined, optionId?: string): Promise<{ mode: "default" } | { mode: "api-key"; apiKey: string } | { mode: "access-token"; accessToken: string } | { mode: "oauth"; clientId: string; clientSecret: string; refreshToken: string; optionId: string; hiddenFile?: string } | { mode: "service_account"; clientEmail: string; privateKey: string } | { mode: "oauth-client-only"; clientId: string; clientSecret: string }> {
  const settings = await loadAuthSettings(dataDir);
  const id = optionId !== undefined ? optionId : settings.googleOptionId;
  const hiddenDir = getHiddenCredDir(dataDir);
  const env = readShellEnv();

  const buildFromExtracted = (ex: ReturnType<typeof extractGoogleFromObj>, suffix: string): Awaited<ReturnType<typeof resolveGoogleAuth>> => {
    if (ex.kind === "api-key" && ex.apiKey) return { mode: "api-key", apiKey: ex.apiKey };
    if (ex.kind === "access-token" && ex.access_token) return { mode: "access-token", accessToken: ex.access_token };
    if (ex.kind === "oauth" && ex.client_id && ex.client_secret && ex.refresh_token) return { mode: "oauth", clientId: ex.client_id, clientSecret: ex.client_secret, refreshToken: ex.refresh_token, optionId: suffix };
    if (ex.kind === "service_account" && ex.client_email && ex.private_key) return { mode: "service_account", clientEmail: ex.client_email, privateKey: ex.private_key };
    if (ex.client_id && ex.client_secret) return { mode: "oauth-client-only", clientId: ex.client_id, clientSecret: ex.client_secret };
    return { mode: "default" };
  };

  if (id) {
    const f = path.join(hiddenDir, "google", id.replace(/[^A-Za-z0-9_-]/g, "") + ".json");
    if (existsSync(f) && !id.startsWith("gws-file:")) {
      const rec = JSON.parse(await readFile(f, "utf8"));
      if (rec.kind === "oauth" && rec.refresh_token) return { mode: "oauth", clientId: rec.client_id, clientSecret: rec.client_secret, refreshToken: rec.refresh_token, optionId: id, hiddenFile: f };
      return buildFromExtracted({ kind: rec.kind, access_token: rec.access_token, apiKey: rec.apiKey, private_key: rec.private_key, client_email: rec.client_email, client_id: rec.client_id, client_secret: rec.client_secret, refresh_token: rec.refresh_token }, id);
    }
    if (id.startsWith("gws-file:")) {
      const name = id.slice("gws-file:".length);
      const gf = path.join(homedir(), ".config", "gws", name + ".json");
      if (existsSync(gf)) {
        const j = JSON.parse(await readFile(gf, "utf8"));
        const csPath = path.join(homedir(), ".config", "gws", "client_secret.json");
        const cs = existsSync(csPath) ? JSON.parse(await readFile(csPath, "utf8")) : {};
        const nested = cs.installed || cs.web || {};
        return buildFromExtracted({ kind: "oauth", client_id: j.client_id || nested.client_id, client_secret: j.client_secret || nested.client_secret, refresh_token: j.refresh_token }, id);
      }
    }
    if (id.startsWith("env-apikey:")) {
      const k = id.slice("env-apikey:".length);
      if (env.vars[k]) return { mode: "api-key", apiKey: env.vars[k] };
    }
    if (id === "gcloud-adc:default") {
      const p = path.join(homedir(), ".config", "gcloud", "application_default_credentials.json");
      if (existsSync(p)) {
        try {
          const fromAdc = buildFromExtracted(extractGoogleFromObj(readCredentialFileSync(p)), id);
          if (fromAdc.mode !== "default") return fromAdc;
        } catch { /* ADC 文件损坏或空内容时继续回退到本地服务账号与 gcloud CLI */ }
      }
      let prefEmail = "";
      try {
        const gb = findGcloudBin();
        if (gb) { const { stdout } = await execFileP(gb, ["config", "get-value", "account"], { timeout: 3000 }); const v = String(stdout || "").trim(); if (v && v !== "(unset)") prefEmail = v; }
      } catch { }
      const localG = await readLocalGcloudCredential(prefEmail || undefined);
      if (localG) {
        if (localG.kind === "service_account") return { mode: "service_account", clientEmail: localG.clientEmail, privateKey: localG.privateKey };
        return { mode: "oauth", clientId: localG.clientId, clientSecret: localG.clientSecret, refreshToken: localG.refreshToken, optionId: id };
      }
    }
    if (id === "env-file:GAPC" && env.vars.GOOGLE_APPLICATION_CREDENTIALS) {
      const obj = readCredentialFileSync(env.vars.GOOGLE_APPLICATION_CREDENTIALS);
      return buildFromExtracted(extractGoogleFromObj(obj), id);
    }
    const refs = await readExternalRefs(hiddenDir);
    const ref = refs.find((r) => r.id === id);
    if (ref) {
      const obj = readCredentialFileSync(ref.filePath);
      return buildFromExtracted(extractGoogleFromObj(obj, ref.keyMap), id);
    }
  }
  // 未显式设置时：若有隐藏目录里带 sheets scope 的 OAuth 自动用；否则回落默认（gws/public）
  if (!id) {
    try {
      for (const fn of (await readdir(path.join(hiddenDir, "google"))).filter((x) => x.endsWith(".json"))) {
        const rec = JSON.parse(await readFile(path.join(hiddenDir, "google", fn), "utf8"));
        const sc = Array.isArray(rec.scopes) ? rec.scopes.join(" ") : String(rec.scopes || "");
        if (rec.refresh_token && sc.includes("spreadsheets")) return { mode: "oauth", clientId: rec.client_id, clientSecret: rec.client_secret, refreshToken: rec.refresh_token, optionId: rec.id, hiddenFile: path.join(hiddenDir, "google", fn) };
      }
    } catch { }
  }
  return { mode: "default" };
}

// ---------- Token 获取（OAuth refresh / Service Account JWT / API Key） ----------
const tokenCache = new Map<string, { accessToken: string; expiresAt: number; scope: string }>();
const feishuTokenCache = new Map<string, { token: string; expiresAt: number }>();

export function clearTokenCaches(): void { tokenCache.clear(); feishuTokenCache.clear(); }

/** 复用本机 gcloud CLI 当前登录态获取令牌：优先 application-default print-access-token（若有 ADC），再 auth print-access-token */
async function tryGcloudCliAccessToken(): Promise<{ accessToken: string; scope: string; modeLabel: string } | null> {
  const cacheKey = "g:cli";
  const cachedCli = tokenCache.get(cacheKey);
  if (cachedCli && cachedCli.expiresAt > Date.now() + 30000) return { accessToken: cachedCli.accessToken, scope: cachedCli.scope, modeLabel: "gcloud CLI 登录态" };
  const bin = findGcloudBin();
  if (!bin) return null;
  const adcExists = existsSync(path.join(homedir(), ".config", "gcloud", "application_default_credentials.json"));
  const argSets: string[][] = [];
  if (adcExists) argSets.push(["auth", "application-default", "print-access-token"]);
  argSets.push(["auth", "print-access-token"]);
  for (const args of argSets) {
    try {
      const { stdout } = await execFileP(bin, args, { timeout: 10000 });
      const tok = String(stdout || "").trim();
      if (tok.length > 20 && !/\s/.test(tok)) {
        const scope = "https://www.googleapis.com/auth/cloud-platform";
        tokenCache.set(cacheKey, { accessToken: tok, expiresAt: Date.now() + 4 * 60 * 1000, scope });
        return { accessToken: tok, scope, modeLabel: "gcloud CLI 登录态" };
      }
    } catch { /* 尝试下一组参数 */ }
  }
  return null;
}

export async function getGoogleAccessToken(dataDir: string | undefined, optionId?: string, opts?: { purpose?: string }): Promise<{ accessToken?: string; apiKey?: string; scope?: string; modeLabel: string }> {
  const auth = await resolveGoogleAuth(dataDir, optionId);
  if (auth.mode === "api-key") return { apiKey: auth.apiKey, modeLabel: "API Key" };
  if (auth.mode === "access-token") return { accessToken: auth.accessToken, modeLabel: "Access Token" };
  if (auth.mode === "oauth") {
    const cached = tokenCache.get("g:" + auth.optionId);
    if (cached && cached.expiresAt > Date.now() + 30000) return { accessToken: cached.accessToken, scope: cached.scope, modeLabel: "OAuth" };
    const bodyForm = new URLSearchParams({ grant_type: "refresh_token", client_id: auth.clientId, client_secret: auth.clientSecret, refresh_token: auth.refreshToken }).toString();
    const cr = await curlJson("POST", "https://oauth2.googleapis.com/token", { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: bodyForm, timeoutSec: 20 });
    const j: any = cr.data || {};
    if (cr.status < 200 || cr.status >= 300 || !j.access_token) {
      if (optionId === "gcloud-adc:default" || auth.optionId === "gcloud-adc:default") {
        const cliTk = await tryGcloudCliAccessToken();
        if (cliTk) return cliTk;
      }
      const errMsg = typeof j.error === "object" && j.error ? (j.error.message || JSON.stringify(j.error)) : (j.error_description || j.error || "");
      throw new DataVoiceError("gws-auth", "Google refresh_token 换取 access_token 失败（HTTP " + cr.status + "）：" + String(errMsg).slice(0, 140) + "。请重新授权 Google 凭据。");
    }
    const expiresAt = Date.now() + Number(j.expires_in || 3600) * 1000;
    tokenCache.set("g:" + auth.optionId, { accessToken: j.access_token, expiresAt, scope: String(j.scope || "") });
    if (auth.hiddenFile) {
      try { const rec = JSON.parse(await readFile(auth.hiddenFile, "utf8")); rec.access_token = j.access_token; rec.expiry_date = expiresAt; if (j.scope) rec.scopes = j.scope.split(" "); await writeSecretJson(auth.hiddenFile, rec); } catch { }
    }
    return { accessToken: j.access_token, scope: String(j.scope || ""), modeLabel: "OAuth" };
  }
  if (auth.mode === "service_account") {
    const scope = googleScopeForPurpose(opts && opts.purpose);
    const cacheKey = "g:sa:" + auth.clientEmail + ":" + scope;
    const cachedSa = tokenCache.get(cacheKey);
    if (cachedSa && cachedSa.expiresAt > Date.now() + 30000) return { accessToken: cachedSa.accessToken, scope, modeLabel: "服务账号" };
    const assertion = buildServiceAccountJwt(auth.clientEmail, auth.privateKey, scope);
    const cr = await curlJson("POST", "https://oauth2.googleapis.com/token", { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(), timeoutSec: 20 });
    const j: any = cr.data || {};
    if (cr.status < 200 || cr.status >= 300 || !j.access_token) throw new DataVoiceError("gws-auth", "服务账号换取 token 失败：" + String(j.error_description || j.error || "").slice(0, 140));
    tokenCache.set(cacheKey, { accessToken: j.access_token, expiresAt: Date.now() + 3500 * 1000, scope });
    return { accessToken: j.access_token, scope, modeLabel: "服务账号" };
  }
  // 兜底：本机无插件 OAuth 且无 ADC 文件时，直接复用 gcloud CLI 当前登录态令牌（适配凭据存钥匙串 / CLI 已登录场景）
  if (optionId === "gcloud-adc:default" || !optionId) {
    const cliTk = await tryGcloudCliAccessToken();
    if (cliTk) return cliTk;
  }
  return { modeLabel: "未配置" };
}

export async function exchangeGoogleCode(clientId: string, clientSecret: string, code: string, redirectUri: string): Promise<any> {
  const cr = await curlJson("POST", "https://oauth2.googleapis.com/token", {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }).toString(),
    timeoutSec: 20,
  });
  if (cr.status < 200 || cr.status >= 300 || !(cr.data && cr.data.access_token)) {
    throw new DataVoiceError("gws-auth", "换取 Google token 失败：" + String((cr.data && (cr.data.error_description || cr.data.error)) || ("HTTP " + cr.status)).slice(0, 140));
  }
  return cr.data;
}
export async function getFeishuTenantToken(appId: string, appSecret: string, brand = "feishu"): Promise<string> {
  const ck = appId + ":" + brand;
  const hit = feishuTokenCache.get(ck);
  if (hit && hit.expiresAt > Date.now() + 30000) return hit.token;
  const base = brand === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
  const resp = await fetch(base + "/open-apis/auth/v3/tenant_access_token/internal", {
    method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(12000),
  });
  const j: any = await resp.json().catch(() => ({}));
  if (!resp.ok || j.code !== 0 || !j.tenant_access_token) throw new DataVoiceError("lark-auth", "该 AppID/Secret 获取飞书 tenant_access_token 失败（code=" + (j.code ?? resp.status) + "：" + String(j.msg || "请核对 AppID 与 Secret").slice(0, 80) + "）");
  feishuTokenCache.set(ck, { token: j.tenant_access_token, expiresAt: Date.now() + Number(j.expire || 7200) * 1000 });
  return j.tenant_access_token;
}

export async function feishuDirectApi(appId: string, appSecret: string, brand: string, method: string, apiPath: string, params?: Record<string, unknown>, body?: Record<string, unknown>): Promise<any> {
  const base = brand === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
  let url = base + apiPath;
  if (params && Object.keys(params).length) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.append(k, typeof v === "string" ? v : JSON.stringify(v));
    url += "?" + q.toString();
  }
  const token = await getFeishuTenantToken(appId, appSecret, brand);
  const resp = await fetch(url, {
    method: method.toUpperCase(),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json; charset=utf-8" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(25000),
  });
  const j: any = await resp.json().catch(() => ({}));
  if (j.code !== 0) {
    const msg = String(j.msg || "飞书接口失败");
    if ([131005, 91403, 99991672, 1254036, 99991661].includes(Number(j.code)) || msg.toLowerCase().includes("permission") || msg.toLowerCase().includes("scope") || msg.toLowerCase().includes("forbidden")) {
      throw new DataVoiceError("lark-permission", "当前选中的飞书 AppID（" + maskSecret(appId) + "）没有该文档或接口权限：" + msg.slice(0, 90) + "。可在「凭据设置」切换其他 AppID。");
    }
    throw new DataVoiceError("lark-api", "飞书接口错误(code=" + j.code + "): " + msg.slice(0, 150));
  }
  return j.data !== undefined ? j.data : j;
}
