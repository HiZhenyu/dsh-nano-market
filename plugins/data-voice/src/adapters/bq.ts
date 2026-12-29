import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { ColumnSchema, SourceConfig, SourceKind, TableRef } from "../types.js";
import { mapColumnType, assertReadOnlySql, wrapSqlWithLimit } from "../sql-util.js";
import { DataVoiceError } from "../types.js";
import type { DataAdapter } from "./contract.js";
import { curlJson } from "../http-curl.js";
import { getGoogleAccessToken, getCredentialsDataDir, getHiddenCredDir, loadAuthSettings, readShellEnv, scopeHasBq, tokenScopeText, findGcloudBin, readLocalGcloudCredential } from "../credentials.js";

const execFileP = promisify(execFile);
const BT = String.fromCharCode(96);

// 严格标识符校验：dataset/table 只允许字母数字下划线，杜绝任何 SQL 注入可能
function safeIdent(s: unknown, label: string): string {
  const v = String(s || "").trim();
  if (!/^[A-Za-z0-9_]+$/.test(v)) throw new DataVoiceError("bad-table", label + " 标识符不合法: " + v.slice(0, 60));
  return v;
}
function parseBqTableId(tableId: string): { ds: string; tbl: string } {
  const parts = String(tableId || "").split(".");
  if (parts.length !== 2) throw new DataVoiceError("bad-table", "BigQuery 表 ID 应为 dataset.table 格式: " + String(tableId).slice(0, 80));
  return { ds: safeIdent(parts[0], "dataset"), tbl: safeIdent(parts[1], "table") };
}

async function resolveProjectId(cfg: SourceConfig): Promise<string> {
  const p = String(cfg.params?.projectId || cfg.params?.project || "").trim();
  if (p) return safeIdentProject(p);
  const dp = await defaultProjectId();
  if (dp) return dp;
  throw new DataVoiceError("bad-params", "请填写或选择 BigQuery 项目 ID（projectId）");
}
function safeIdentProject(p: string): string {
  if (!/^[A-Za-z0-9:-]+$/.test(p)) throw new DataVoiceError("bad-params", "项目 ID 格式不正确: " + String(p).slice(0, 60));
  return p;
}
function findBqCli(): string | null {
  const cands: string[] = [];
  if (process.env.DATAVOICE_BQ_CLI) cands.push(process.env.DATAVOICE_BQ_CLI);
  for (const d of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) cands.push(path.join(d, "bq"));
  cands.push("/usr/local/bin/bq", path.join(homedir(), ".local/bin/bq"), "/opt/homebrew/bin/bq", path.join(homedir(), "google-cloud-sdk/bin/bq"));
  for (const c of cands) { try { accessSync(c, constants.X_OK); return c; } catch { } }
  return null;
}

let gcloudProjectCache: { at: number; val: string } | null = null;
async function gcloudDefaultProject(): Promise<string> {
  if (gcloudProjectCache && Date.now() - gcloudProjectCache.at < 60000) return gcloudProjectCache.val;
  try {
    const { stdout } = await execFileP(findGcloudBin() || "gcloud", ["config", "get-value", "project"], { timeout: 8000 });
    const v = String(stdout || "").trim();
    if (v && v !== "(unset)") { gcloudProjectCache = { at: Date.now(), val: v }; return v; }
  } catch { }
  return "";
}

async function defaultProjectId(): Promise<string> {
  const env = readShellEnv();
  const fromEnv = String(env.vars.GOOGLE_CLOUD_PROJECT || env.vars.GCLOUD_PROJECT || "").trim();
  if (fromEnv) return fromEnv;
  return gcloudDefaultProject();
}

// 按优先级提供 BigQuery 候选访问令牌：统一 Google OAuth（含 BQ scope）→ gcloud ADC（cloud-platform，BQ 支持）

interface BqCand { accessToken: string; sourceLabel: string; scope: string }

async function fetchCandByOption(optionId: string, labelHint?: string): Promise<BqCand | null> {
  try {
    const dataDir = getCredentialsDataDir();
    const tk = await getGoogleAccessToken(dataDir, optionId, { purpose: "bigquery" });
    if (!tk || !tk.accessToken) return null;
    const sc = tokenScopeText(tk.scope) || (optionId === "gcloud-adc:default" ? "https://www.googleapis.com/auth/cloud-platform" : "");
    if (sc && !scopeHasBq(sc)) return { accessToken: tk.accessToken, sourceLabel: labelHint || optionId, scope: sc }; // 仍返回（可能实际接口允许），由 HTTP 状态判断
    return { accessToken: tk.accessToken, sourceLabel: labelHint || optionId, scope: sc };
  } catch { return null; }
}

async function getBqTokenCandidates(googleOptionId?: string): Promise<BqCand[]> {
  const out: BqCand[] = [];
  const dataDir = getCredentialsDataDir();
  const specified = String(googleOptionId || "").trim();
  if (specified) {
    const c = await fetchCandByOption(specified, specified === "gcloud-adc:default" ? "gcloud 登录态" : "Google OAuth 凭据");
    return c ? [c] : [];
  }
  // auto 模式：settings.bqGoogleOptionId 排最前，同时附上 gcloud 本地登录态与默认 OAuth 作为 401/403 时的备用候选（去重）
  const pushUniq = (c: BqCand | null) => { if (c && c.accessToken && !out.some((x) => x.accessToken === c.accessToken)) out.push(c); };
  try {
    const st = await loadAuthSettings(dataDir);
    if (st.bqGoogleOptionId) pushUniq(await fetchCandByOption(st.bqGoogleOptionId));
  } catch { }
  const [tk, ad] = await Promise.all([
    getGoogleAccessToken(dataDir, undefined, { purpose: "bigquery" }).catch(() => null),
    getGoogleAccessToken(dataDir, "gcloud-adc:default", { purpose: "bigquery" }).catch(() => null),
  ]);
  const sc2 = tokenScopeText(ad && ad.scope) || "https://www.googleapis.com/auth/cloud-platform";
  if (ad && ad.accessToken && scopeHasBq(sc2)) pushUniq({ accessToken: ad.accessToken, sourceLabel: "gcloud 登录态（免重复认证）", scope: sc2 });
  const sc1 = tokenScopeText(tk && tk.scope);
  if (tk && tk.accessToken && (!sc1 || scopeHasBq(sc1))) pushUniq({ accessToken: tk.accessToken, sourceLabel: "Google 授权凭据", scope: sc1 });
  return out;
}

let lastGoodCandIdx = 0;
async function bqRestRequest(method: string, pathAndQuery: string, body?: unknown, googleOptionId?: string): Promise<any> {
  const specified = String(googleOptionId || "").trim();
  const cands = await getBqTokenCandidates(specified || undefined);
  let lastErr: any = null;
  const order = !specified && cands.length > 1 && lastGoodCandIdx === 1 ? [1, 0] : cands.map((_, i) => i);
  for (const idx of order) {
    const c = cands[idx];
    if (!c) continue;
    try {
      const r = await curlJson(method, "https://bigquery.googleapis.com/bigquery/v2" + pathAndQuery, { headers: { Authorization: "Bearer " + c.accessToken }, ...(body !== undefined ? { body } : {}), timeoutSec: 20 });
      if (r.status >= 200 && r.status < 300) {
        if (!specified) lastGoodCandIdx = idx === 1 ? 1 : 0;
        return r.data;
      }
      const rawMsg = r.data && r.data.error && (r.data.error.message || r.data.error);
      const msg = String(typeof rawMsg === "object" ? JSON.stringify(rawMsg) : rawMsg || "").slice(0, 180);
      lastErr = new DataVoiceError(r.status === 401 || r.status === 403 ? "bq-auth" : "bq-api", "BigQuery 接口返回 HTTP " + r.status + (msg ? ": " + msg : ""));
      if (r.status !== 401 && r.status !== 403) throw lastErr;
    } catch (e) {
      lastErr = e;
      if (!(e instanceof DataVoiceError && e.code === "http-transport")) throw e;
    }
  }
  if (lastErr) {
    if (lastErr instanceof DataVoiceError && lastErr.code === "bq-auth") {
      throw new DataVoiceError("bq-auth", specified ? ("当前所选 BQ 账号暂无该资源权限或缺少 BigQuery scope：" + lastErr.message) : ("当前 Google 凭据暂无 BigQuery 权限（" + lastErr.message + "），可切换账号或点「一键授权 BigQuery」"));
    }
    throw lastErr;
  }
  throw new DataVoiceError("bq-auth", "BigQuery 暂无可用访问令牌（可新增/切换 Google 账号或先执行 gcloud 登录）");
}

export async function listBqDatasets(projectId: string, googleOptionId?: string): Promise<string[]> {
  const p = safeIdentProject(String(projectId || "").trim());
  if (!p) return [];
  const res = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets?maxResults=200", undefined, googleOptionId);
  return (Array.isArray(res.datasets) ? res.datasets : []).map((d: any) => String(d.datasetReference && d.datasetReference.datasetId || "")).filter(Boolean);
}

let bqProjectsCache: { at: number; list: Array<{ projectId: string; name: string }> } = { at: 0, list: [] };
export async function inspectBqAccess(): Promise<any> {
  const dp = await defaultProjectId();
  const dataDir = getCredentialsDataDir();
  const settings: any = await loadAuthSettings(dataDir).catch(() => ({}));
  const activeOptionId = String(settings.bqGoogleOptionId || (settings as any).bqActiveOptionId || "gcloud-adc:default");
  // 获取 gcloud 账号邮箱与本地服务账号信息
  let accountEmail = "";
  try {
    const { stdout } = await execFileP(findGcloudBin() || "gcloud", ["config", "get-value", "account"], { timeout: 6000 });
    const v = String(stdout || "").trim();
    if (v && v !== "(unset)") accountEmail = v;
  } catch { }
  const localG = await readLocalGcloudCredential().catch(() => null);

  // 组装可选身份列表：gcloud 登录态/本地服务账号 + 隐藏目录凭据（含 OAuth 与 service_account）
  const accounts: Array<{ id: string; kind: string; label: string; email: string; bqReady: boolean }> = [];
  const hasLocalGcloud = !!(accountEmail || localG || await getGoogleAccessToken(dataDir, "gcloud-adc:default", { purpose: "bigquery" }).then((t) => !!t.accessToken).catch(() => false));
  if (hasLocalGcloud) {
    const kindLabel = localG && localG.kind === "service_account" ? "服务账号 · 免浏览器直连" : "gcloud 登录态";
    const em = (localG && localG.kind === "service_account" ? localG.clientEmail : "") || accountEmail || "gcloud 登录态";
    accounts.push({ id: "gcloud-adc:default", kind: "gcloud", label: em + "（" + kindLabel + "）", email: em, bqReady: false });
  }
  try {
    const gdir = path.join(getHiddenCredDir(), "google");
    for (const f of (await (await import("node:fs/promises")).readdir(gdir)).filter((x) => x.endsWith(".json"))) {
      try {
        const rec = JSON.parse(await (await import("node:fs/promises")).readFile(path.join(gdir, f), "utf8"));
        const isSa = rec.kind === "service_account" || (rec.client_email && rec.private_key);
        if (!rec.refresh_token && !isSa) continue;
        const id = String(rec.id || f.replace(".json", ""));
        const em = String(rec.email || rec.client_email || "").trim();
        const sc = Array.isArray(rec.scopes) ? rec.scopes.join(" ") : String(rec.scopes || "");
        accounts.push({
          id,
          kind: isSa ? "service_account" : "oauth",
          label: (em || (isSa ? "服务账号" : "Google OAuth 账号")) + (isSa ? "（服务账号密钥）" : "（OAuth 授权）"),
          email: em,
          bqReady: scopeHasBq(sc),
        });
      } catch { }
    }
  } catch { }

  const activeAcc = accounts.find((a) => a.id === activeOptionId) || accounts[0];
  const effectiveOptId = activeAcc ? activeAcc.id : "gcloud-adc:default";
  let readyNow = false;
  let authModeLabel = activeAcc ? (activeAcc.label + " · 待验证") : "需配置 BigQuery 访问凭据";
  // 探测该项目列表（使用有效凭据，真实拿到 token 且 BQ 接口可用才认定 readyNow）
  let projects: Array<{ projectId: string; name: string }> = Date.now() - bqProjectsCache.at < 15000 ? bqProjectsCache.list.slice() : [];
  const cand = await fetchCandByOption(effectiveOptId, activeAcc ? activeAcc.label : "BQ 账号");
  if (cand && cand.accessToken) {
    try {
      const r = await curlJson("GET", "https://bigquery.googleapis.com/bigquery/v2/projects?maxResults=100", { headers: { Authorization: "Bearer " + cand.accessToken }, timeoutSec: 10 });
      if (r.status >= 200 && r.status < 300 && r.data && Array.isArray(r.data.projects)) {
        projects = r.data.projects.map((p: any) => ({ projectId: String((p.projectReference && p.projectReference.projectId) || p.id || ""), name: String(p.friendlyName || p.name || "") })).filter((x: { projectId: string; name: string }) => x.projectId);
        bqProjectsCache = { at: Date.now(), list: projects };
        readyNow = true;
        authModeLabel = (activeAcc ? activeAcc.label : "当前 BQ 账号") + " · 直接可用";
      }
    } catch { }
    if (!readyNow && scopeHasBq(cand.scope || "")) {
      readyNow = true;
      authModeLabel = (activeAcc ? activeAcc.label : "当前 BQ 账号") + " · BigQuery 权限就绪";
    }
  }
  if (dp && !projects.some((x) => x.projectId === dp)) projects.unshift({ projectId: dp, name: "默认项目" });
  const outAccounts = accounts.map((a) => (a.id === effectiveOptId ? { ...a, bqReady: readyNow } : a));
  return { readyNow, authModeLabel: authModeLabel || "需授权 BigQuery", accountEmail, activeOptionId: effectiveOptId, defaultProject: dp, projects, accounts: outAccounts };
}
export function clearBqCache(): void { lastGoodCandIdx = 0; bqProjectsCache = { at: 0, list: [] }; }


function unwrapCell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.f)) return JSON.stringify(o.f.map((x: any) => (x && typeof x === "object" && "v" in x ? unwrapCell(x.v) : x)));
    return JSON.stringify(v);
  }
  return v;
}

const tableMetaCache = new Map<string, { at: number; info: any }>();
const dataSampleCache = new Map<string, { at: number; rows: Record<string, unknown>[]; fields: Array<{ name: string; type: string; mode?: string }> }>();

async function getTableMetaCached(p: string, ds: string, tbl: string, optId?: string): Promise<any> {
  const ck = p + ":" + ds + "." + tbl + ":" + (optId || "auto");
  const hit = tableMetaCache.get(ck);
  if (hit && Date.now() - hit.at < 60000) return hit.info;
  const info = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + ds + "/tables/" + tbl, undefined, optId);
  tableMetaCache.set(ck, { at: Date.now(), info });
  return info;
}

async function restSample(cfg: SourceConfig, ds: string, tbl: string, limit: number): Promise<{ rows: Record<string, unknown>[]; fields: Array<{ name: string; type: string; mode?: string }> }> {
  const p = await resolveProjectId(cfg);
  const optId = cfg.params && (cfg.params.googleOptionId || cfg.params.bqOptionId) ? String(cfg.params.googleOptionId || cfg.params.bqOptionId) : undefined;
  const ck = p + ":" + ds + "." + tbl + ":" + limit + ":" + (optId || "auto");
  const hit = dataSampleCache.get(ck);
  if (hit && Date.now() - hit.at < 10000) return { rows: hit.rows, fields: hit.fields };
  const info = await getTableMetaCached(p, ds, tbl, optId);
  const fields: Array<{ name: string; type: string; mode?: string }> = (info.schema && Array.isArray(info.schema.fields) ? info.schema.fields : []).map((f: any) => ({ name: String(f.name), type: String(f.type || "STRING"), mode: f.mode as string | undefined }));
  const d = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + ds + "/tables/" + tbl + "/data?maxResults=" + limit, undefined, optId);
  const rawRows = Array.isArray(d.rows) ? d.rows : [];
  const rows = rawRows.map((r: any) => {
    const o: Record<string, unknown> = {};
    fields.forEach((f) => { const idx = fields.indexOf(f); o[f.name] = r && Array.isArray(r.f) && r.f[idx] ? unwrapCell(r.f[idx].v) : null; });
    return o;
  });
  dataSampleCache.set(ck, { at: Date.now(), rows, fields });
  return { rows, fields };
}

async function describeOnlySchema(cfg: SourceConfig, ds: string, tbl: string): Promise<Array<{ name: string; type: string; mode?: string }>> {
  const p = await resolveProjectId(cfg);
  const optId = cfg.params && (cfg.params.googleOptionId || cfg.params.bqOptionId) ? String(cfg.params.googleOptionId || cfg.params.bqOptionId) : undefined;
  const info = await getTableMetaCached(p, ds, tbl, optId);
  return (info.schema && Array.isArray(info.schema.fields) ? info.schema.fields : []).map((f: any) => ({ name: String(f.name), type: String(f.type || "STRING"), mode: f.mode as string | undefined }));
}

async function cliSample(cfg: SourceConfig, ds: string, tbl: string, limit: number): Promise<Record<string, unknown>[]> {
  const cli = findBqCli();
  if (!cli) throw new DataVoiceError("bq-missing", "未找到 bq CLI，且当前 Google 凭据无 BigQuery 权限——请点「一键授权 BigQuery」");
  const p = await resolveProjectId(cfg);
  const n = Math.max(1, Math.min(500, limit));
  const sql = "SELECT * FROM " + BT + p + "." + ds + "." + tbl + BT + " LIMIT " + n;
  const r = await execFileP(cli, ["query", "--project_id=" + p, "--nouse_legacy_sql", "--format=json", "--max_rows=" + n, "--maximum_bytes_billed=10737418240", sql], { timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
  const arr = JSON.parse(r.stdout || "[]");
  return Array.isArray(arr) ? arr : [];
}

function coerceBqNumeric(v: unknown, fieldType: string): unknown {
  if (v === null || v === undefined) return null;
  if (fieldType === "BOOLEAN" && typeof v === "string") return v === "true";
  if ((fieldType === "INT64" || fieldType === "INTEGER" || fieldType === "FLOAT64" || fieldType === "FLOAT" || fieldType === "NUMERIC" || fieldType === "BIGNUMERIC") && typeof v === "string") {
    if (fieldType.startsWith("INT") || fieldType.startsWith("NUMERIC")) {
      const n = Number(v);
      if (Number.isFinite(n) && Math.abs(n) < 9e15) return n;
    } else {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return v;
}

/**
 * BigQuery 原生只读 SQL 下推（全量精确执行，绝不只抽 500 行进内存库）：
 * 优先走 BigQuery REST POST /queries（useLegacySql=false + maximumBytesBilled 费用护栏 + 只读校验），
 * 失败时回退 bq CLI 的 execFile 参数数组调用（不经 shell，反引号标识符绝不会被 bash 命令替换吃掉）。
 */
export async function runBqReadOnlyQuery(cfg: SourceConfig, sql: string, limit: number): Promise<Array<Record<string, unknown>>> {
  const clean = assertReadOnlySql(sql, "bq");
  const maxRows = Math.max(1, Math.min(2000, Math.trunc(limit) || 50));
  const wrapped = wrapSqlWithLimit(clean, maxRows, "bq");
  const p = await resolveProjectId(cfg);
  const optId = cfg.params && (cfg.params.googleOptionId || cfg.params.bqOptionId) ? String(cfg.params.googleOptionId || cfg.params.bqOptionId) : undefined;

  // 1) REST jobs.query 同步查询（jobComplete=false 时轮询）
  try {
    let d: any = await bqRestRequest("POST", "/projects/" + encodeURIComponent(p) + "/queries", {
      query: wrapped, useLegacySql: false, maxResults: maxRows, timeoutMs: 20000, maximumBytesBilled: "10737418240",
    }, optId);
    if (d && d.jobComplete === false && d.jobReference && d.jobReference.jobId) {
      const jid = String(d.jobReference.jobId);
      // 已提交的 BigQuery job 只轮询同一 job 的结果，绝不重新提交第二条 SQL 导致重复扫描计费
      for (let i = 0; i < 18 && d && d.jobComplete === false; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        d = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/queries/" + encodeURIComponent(jid) + "?maxResults=" + maxRows, undefined, optId);
      }
      if (d && d.jobComplete === false) throw new DataVoiceError("bq-timeout", "BigQuery 查询超过 40 秒仍未完成（已提交任务不会重复重跑），请缩小过滤范围或改用预聚合表后重试");
    }
    if (d && d.jobComplete !== false) {
      const fields: Array<{ name: string; type: string }> = (d.schema && Array.isArray(d.schema.fields) ? d.schema.fields : []).map((f: any) => ({ name: String(f.name), type: String(f.type || "STRING") }));
      const rawRows = Array.isArray(d.rows) ? d.rows : [];
      return rawRows.slice(0, maxRows).map((r: any) => {
        const o: Record<string, unknown> = {};
        fields.forEach((f, idx) => { o[f.name] = coerceBqNumeric(r && Array.isArray(r.f) && r.f[idx] ? unwrapCell(r.f[idx].v) : null, f.type); });
        return o;
      });
    }
  } catch (restErr) {
    // 只有「网络传输失败（http-transport）」或「本机没有 Google OAuth token（可用 gcloud bq CLI 兜底）」才回退 CLI；
    // 超时（bq-timeout，任务已提交）、SQL 语法/表名错（bq-api 4xx）、认证权限错（bq-auth）一律直接抛真实原因，绝不重跑同一 SQL
    const e = restErr as { code?: string; message?: string } | null;
    const msg = String((e && e.message) || "");
    if (!(e && (e.code === "http-transport" || msg.includes("暂无可用访问令牌")))) throw restErr;
  }

  // 2) bq CLI 兜底（execFile argv 数组直传 SQL，不经 bash 解析反引号）
  const cli = findBqCli();
  if (!cli) throw new DataVoiceError("bq-query", "BigQuery SQL 查询失败：REST 接口不可用且本机未找到 bq CLI");
  try {
    const r = await execFileP(cli, ["query", "--project_id=" + p, "--nouse_legacy_sql", "--format=json", "--max_rows=" + maxRows, "--maximum_bytes_billed=10737418240", wrapped], { timeout: 90000, maxBuffer: 64 * 1024 * 1024 });
    const arr = JSON.parse(String(r.stdout || "[]").trim() || "[]");
    if (!Array.isArray(arr)) return [];
    return arr.slice(0, maxRows).map((row: Record<string, unknown>) => {
      const o: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row || {})) {
        if (typeof v === "string" && /^-?(0|[1-9]\d{0,14})$/.test(v)) o[k] = Number(v);
        else if (typeof v === "string" && /^-?(0|[1-9]\d{0,14})\.\d+$/.test(v)) o[k] = Number(v);
        else o[k] = v === undefined ? null : v;
      }
      return o;
    });
  } catch (e: any) {
    const msg = String((e && (e.stderr || e.message)) || e).replace(/\s+/g, " ").trim().slice(0, 260);
    throw new DataVoiceError("bq-query", "BigQuery SQL 执行失败：" + msg);
  }
}

export const bqAdapter: DataAdapter = {
  kind: "bq" as SourceKind,
  auth: "cli-login",
  prerequisites: [],
  async listTables(cfg: SourceConfig): Promise<TableRef[]> {
    const p = await resolveProjectId(cfg);
    const optId = cfg.params && (cfg.params.googleOptionId || cfg.params.bqOptionId) ? String(cfg.params.googleOptionId || cfg.params.bqOptionId) : undefined;
    const dsFilter = cfg.params && cfg.params.dataset ? safeIdent(cfg.params.dataset, "dataset") : "";
    // 1) 显式勾选表名白名单（tables 支持 JSON 数组字符串或逗号分隔）
    const rawTables = cfg.params && cfg.params.tables ? String(cfg.params.tables).trim() : "";
    if (rawTables) {
      let list: string[] = [];
      try { const j = JSON.parse(rawTables); if (Array.isArray(j)) list = j.map(String); } catch { list = rawTables.split(",").map((s) => s.trim()).filter(Boolean); }
      const out: TableRef[] = [];
      for (const item of list) {
        const s = String(item || "").trim();
        if (!s) continue;
        const tid = s.includes(".") ? safeIdent(s.split(".")[0], "dataset") + "." + safeIdent(s.split(".")[1], "table") : (dsFilter ? dsFilter + "." + safeIdent(s, "table") : safeIdent(s, "table"));
        const dsName = tid.includes(".") ? tid.split(".")[0] : "";
        out.push({ sourceId: cfg.id, tableId: tid, displayName: tid, tags: dsName && !dsFilter ? [dsName] : [] });
      }
      return out;
    }
    // 2) 指定单个 dataset 时直接只拉该数据集的表（1 次请求，2~3 秒），不再全项目遍历
    if (dsFilter) {
      try {
        const tr = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + dsFilter + "/tables?maxResults=1000", undefined, optId);
        const out: TableRef[] = [];
        for (const t of (Array.isArray(tr.tables) ? tr.tables : [])) {
          const type = String(t.type || "TABLE");
          if (type !== "TABLE" && type !== "VIEW" && type !== "MATERIALIZED_VIEW") continue;
          const tid = safeIdent(t.tableReference.tableId, "table");
          out.push({ sourceId: cfg.id, tableId: dsFilter + "." + tid, displayName: dsFilter + "." + tid, tags: [] });
        }
        return out;
      } catch (e) {
        if (optId) throw e; // 指定身份时明确报权限错
      }
    }
    // 3) 未指定 dataset（全项目）：列出项目所有数据集并并发拉表
    try {
      const dsResp = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets?maxResults=200", undefined, optId);
      const dss: string[] = (Array.isArray(dsResp.datasets) ? dsResp.datasets : []).map((d: any) => safeIdent(d.datasetReference.datasetId, "dataset"));
      const targets = dss.slice(0, 40);
      const out: TableRef[] = [];
      let cursor = 0;
      const worker = async () => {
        while (cursor < targets.length && out.length < 300) {
          const ds = targets[cursor++];
          try {
            const tr = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + ds + "/tables?maxResults=1000", undefined, optId);
            for (const t of (Array.isArray(tr.tables) ? tr.tables : [])) {
              const type = String(t.type || "TABLE");
              if (type !== "TABLE" && type !== "VIEW" && type !== "MATERIALIZED_VIEW") continue;
              const tid = safeIdent(t.tableReference.tableId, "table");
              out.push({ sourceId: cfg.id, tableId: ds + "." + tid, displayName: ds + "." + tid, tags: [ds] });
            }
          } catch { }
        }
      };
      await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
      if (out.length || !optId) { if (out.length) return out; }
    } catch (e) {
      if (optId) throw e;
    }
    const cli = findBqCli();
    if (!cli) throw new DataVoiceError("bq-auth", "BigQuery 暂无可用读取权限。请在上方切换/新增 BQ 账号，或点「一键授权 BigQuery」。");
    const dsOut = await execFileP(cli, ["ls", "--project_id=" + p, "--format=json", "--max_results=40"], { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
    const dsList = JSON.parse(dsOut.stdout || "[]");
    const out: TableRef[] = [];
    for (const d of (Array.isArray(dsList) ? dsList.slice(0, 20) : [])) {
      const ds = safeIdent(d.datasetReference && d.datasetReference.datasetId, "dataset");
      try {
        const tOut = await execFileP(cli, ["ls", "--project_id=" + p, "--format=json", "--max_results=200", ds], { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
        const tList = JSON.parse(tOut.stdout || "[]");
        for (const t of (Array.isArray(tList) ? tList : [])) {
          const tid = safeIdent(t.tableReference && t.tableReference.tableId, "table");
          out.push({ sourceId: cfg.id, tableId: ds + "." + tid, displayName: ds + "." + tid, tags: [ds] });
        }
      } catch { }
      if (out.length >= 300) break;
    }
    return out;
  },
  async describeSchema(cfg: SourceConfig, tableId: string): Promise<ColumnSchema> {
    const { ds, tbl } = parseBqTableId(tableId);
    const probedAt = new Date().toISOString();
    try {
      const fields = await describeOnlySchema(cfg, ds, tbl);
      const rows: Record<string, unknown>[] = [];
      return {
        columns: fields.map((f) => {
          const vals = rows.map((r) => r[f.name]).filter((v) => v !== null && v !== undefined && v !== "");
          return { name: f.name, type: mapColumnType(f.type), nullable: f.mode !== "REQUIRED" || vals.length < rows.length, ...(vals.length ? { sample: String(vals[0]).slice(0, 80) } : {}) };
        }),
        probedAt,
      };
    } catch { }
    const cli = findBqCli();
    if (!cli) return { columns: [], probedAt };
    const p = await resolveProjectId(cfg);
    const { stdout } = await execFileP(cli, ["show", "--format=json", p + ":" + ds + "." + tbl], { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
    const info = JSON.parse(stdout || "{}");
    const rows = await cliSample(cfg, ds, tbl, 5).catch(() => []);
    const fields = (info.schema && Array.isArray(info.schema.fields) ? info.schema.fields : []) as Array<{ name: string; type: string; mode?: string }>;
    return {
      columns: fields.map((f) => {
        const vals = rows.map((r) => r[f.name]).filter((v) => v !== null && v !== undefined && v !== "");
        return { name: f.name, type: mapColumnType(f.type), nullable: f.mode !== "REQUIRED" || vals.length < rows.length, ...(vals.length ? { sample: String(vals[0]).slice(0, 80) } : {}) };
      }),
      probedAt,
    };
  },
  async sampleRows(cfg: SourceConfig, tableId: string, n: number): Promise<Record<string, unknown>[]> {
    if (!Number.isFinite(n) || n <= 0) return [];
    const { ds, tbl } = parseBqTableId(tableId);
    const limit = Math.min(500, Math.trunc(n));
    try {
      const { rows } = await restSample(cfg, ds, tbl, limit);
      if (rows.length) return rows;
    } catch { }
    return cliSample(cfg, ds, tbl, limit);
  },
};
