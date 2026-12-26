import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { ColumnSchema, SourceConfig, SourceKind, TableRef } from "../types.js";
import { DataVoiceError } from "../types.js";
import type { DataAdapter } from "./contract.js";
import { curlJson } from "../http-curl.js";
import { getGoogleAccessToken, getCredentialsDataDir, readShellEnv, scopeHasBq, tokenScopeText } from "../credentials.js";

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

export function findBqCli(): string | null {
  const cands: string[] = [];
  if (process.env.DATAVOICE_BQ_CLI) cands.push(process.env.DATAVOICE_BQ_CLI);
  for (const d of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) cands.push(path.join(d, "bq"));
  cands.push("/usr/local/bin/bq", path.join(homedir(), ".local/bin/bq"), "/opt/homebrew/bin/bq");
  for (const c of cands) { try { accessSync(c, constants.X_OK); return c; } catch { } }
  return null;
}

let gcloudProjectCache: { at: number; val: string } | null = null;
async function gcloudDefaultProject(): Promise<string> {
  if (gcloudProjectCache && Date.now() - gcloudProjectCache.at < 60000) return gcloudProjectCache.val;
  try {
    const { stdout } = await execFileP("gcloud", ["config", "get-value", "project"], { timeout: 8000 });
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
async function getBqTokenCandidates(): Promise<Array<{ accessToken: string; sourceLabel: string; scope: string }>> {
  const out: Array<{ accessToken: string; sourceLabel: string; scope: string }> = [];
  const dataDir = getCredentialsDataDir();
  const [tk, ad] = await Promise.all([
    getGoogleAccessToken(dataDir).catch(() => null),
    getGoogleAccessToken(dataDir, "gcloud-adc:default").catch(() => null),
  ]);
  const sc1 = tokenScopeText(tk && tk.scope);
  if (tk && tk.accessToken && (!sc1 || scopeHasBq(sc1))) out.push({ accessToken: tk.accessToken, sourceLabel: "Google 统一授权", scope: sc1 });
  const sc2 = tokenScopeText(ad && ad.scope) || "https://www.googleapis.com/auth/cloud-platform";
  if (ad && ad.accessToken && scopeHasBq(sc2) && !out.some((x) => x.accessToken === ad.accessToken)) out.push({ accessToken: ad.accessToken, sourceLabel: "gcloud ADC 登录态（免重复认证）", scope: sc2 });
  return out;
}

let lastGoodCandIdx = 0;
async function bqRestRequest(method: string, pathAndQuery: string, body?: unknown): Promise<any> {
  const cands = await getBqTokenCandidates();
  let lastErr: any = null;
  const order = cands.length > 1 && lastGoodCandIdx === 1 ? [1, 0] : cands.map((_, i) => i);
  for (const idx of order) {
    const c = cands[idx];
    if (!c) continue;
    try {
      const r = await curlJson(method, "https://bigquery.googleapis.com/bigquery/v2" + pathAndQuery, { headers: { Authorization: "Bearer " + c.accessToken }, ...(body !== undefined ? { body } : {}), timeoutSec: 25 });
      if (r.status >= 200 && r.status < 300) {
        lastGoodCandIdx = idx === 1 ? 1 : 0;
        return r.data;
      }
      const msg = String((r.data && r.data.error && r.data.error.message) || "").slice(0, 160);
      lastErr = new DataVoiceError(r.status === 401 || r.status === 403 ? "bq-auth" : "bq-api", "BigQuery 接口返回 HTTP " + r.status + (msg ? ": " + msg : ""));
      if (r.status !== 401 && r.status !== 403) throw lastErr;
    } catch (e) {
      lastErr = e;
      if (!(e instanceof DataVoiceError && e.code === "http-transport")) throw e;
    }
  }
  if (lastErr) throw lastErr;
  throw new DataVoiceError("bq-auth", "BigQuery 暂无可用访问令牌（可复用 gcloud 登录态或点击一键授权 BigQuery）");
}

async function resolveProjectId(cfg: SourceConfig): Promise<string> {
  const p = String(cfg.params?.projectId || cfg.params?.project || "").trim();
  if (p) return safeIdentProject(p);
  const dp = await defaultProjectId();
  if (dp) return dp;
  throw new DataVoiceError("bad-params", "请填写 BigQuery 项目 ID（projectId）");
}
function safeIdentProject(p: string): string {
  if (!/^[A-Za-z0-9:-]+$/.test(p)) throw new DataVoiceError("bad-params", "项目 ID 格式不正确: " + p.slice(0, 60));
  return p;
}

export interface BqAccessInfo {
  readyNow: boolean;
  authModeLabel: string;
  defaultProject: string;
  projects: string[];
}

let bqProjectsCache: { at: number; list: string[] } = { at: 0, list: [] };
export async function inspectBqAccess(): Promise<BqAccessInfo> {
  const dp = await defaultProjectId();
  let readyNow = false;
  let authModeLabel = "";
  const cands = await getBqTokenCandidates();
  // 用真实 BQ REST 轻量探测（maxResults=1 datasets，走缓存 token 秒回）确认哪个候选直接可用
  for (const idx of [0, 1]) {
    const c = cands[idx === 0 ? 0 : 1] || cands[0];
    if (!c || !c.accessToken) continue;
    try {
      const testPath = dp ? ("/projects/" + encodeURIComponent(dp) + "/datasets?maxResults=1") : "/projects/sjsj-385106/datasets?maxResults=1";
      const r = await curlJson("GET", "https://bigquery.googleapis.com/bigquery/v2" + testPath, { headers: { Authorization: "Bearer " + c.accessToken }, timeoutSec: 8 });
      if (r.status >= 200 && r.status < 300) { readyNow = true; authModeLabel = c.sourceLabel; break; }
      if (!dp) continue;
    } catch { }
  }
  if (!readyNow && findBqCli()) {
    try {
      const { stdout } = await execFileP("gcloud", ["auth", "list", "--filter=status:ACTIVE", "--format=value(account)"], { timeout: 8000 });
      if (String(stdout || "").trim()) { readyNow = true; authModeLabel = "gcloud 已登录账号（bq CLI）"; }
    } catch { }
  }
  if (Date.now() - bqProjectsCache.at > 60000) {
    for (const c of cands) {
      try {
        const r = await curlJson("GET", "https://cloudresourcemanager.googleapis.com/v1/projects?filter=lifecycleState:ACTIVE&pageSize=50", { headers: { Authorization: "Bearer " + c.accessToken }, timeoutSec: 6 });
        if (r.status >= 200 && r.status < 300 && r.data && Array.isArray(r.data.projects)) {
          bqProjectsCache = { at: Date.now(), list: r.data.projects.map((p: any) => String(p.projectId || "")).filter(Boolean) };
          break;
        }
      } catch { }
    }
  }
  const projects = Array.from(new Set([dp, ...bqProjectsCache.list].filter(Boolean)));
  return { readyNow, authModeLabel: authModeLabel || "需授权 BigQuery 读取权限", defaultProject: dp, projects };
}

export function clearBqCache(): void { lastGoodCandIdx = 0; }

function mapBqType(t: string): string {
  const u = String(t || "").toUpperCase();
  if (u === "INT64" || u === "INTEGER") return "int";
  if (u === "FLOAT64" || u === "FLOAT" || u === "NUMERIC" || u === "BIGNUMERIC") return "float";
  if (u === "BOOL" || u === "BOOLEAN") return "bool";
  if (u === "DATE" || u === "DATETIME" || u === "TIMESTAMP" || u === "TIME") return "date";
  return "string";
}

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

async function getTableMetaCached(p: string, ds: string, tbl: string): Promise<any> {
  const ck = p + ":" + ds + "." + tbl;
  const hit = tableMetaCache.get(ck);
  if (hit && Date.now() - hit.at < 60000) return hit.info;
  const info = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + ds + "/tables/" + tbl);
  tableMetaCache.set(ck, { at: Date.now(), info });
  return info;
}

async function restSample(cfg: SourceConfig, ds: string, tbl: string, limit: number): Promise<{ rows: Record<string, unknown>[]; fields: Array<{ name: string; type: string; mode?: string }> }> {
  const p = await resolveProjectId(cfg);
  const ck = p + ":" + ds + "." + tbl + ":" + limit;
  const hit = dataSampleCache.get(ck);
  if (hit && Date.now() - hit.at < 10000) return { rows: hit.rows, fields: hit.fields };
  const info = await getTableMetaCached(p, ds, tbl);
  const fields: Array<{ name: string; type: string; mode?: string }> = (info.schema && Array.isArray(info.schema.fields) ? info.schema.fields : []).map((f: any) => ({ name: String(f.name), type: String(f.type || "STRING"), mode: f.mode as string | undefined }));
  const d = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + ds + "/tables/" + tbl + "/data?maxResults=" + limit);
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
  const info = await getTableMetaCached(p, ds, tbl);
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

export const bqAdapter: DataAdapter = {
  kind: "bq" as SourceKind,
  auth: "cli-login",
  prerequisites: [],
  async listTables(cfg: SourceConfig): Promise<TableRef[]> {
    const p = await resolveProjectId(cfg);
    const dsFilter = cfg.params && cfg.params.dataset ? safeIdent(cfg.params.dataset, "dataset") : "";
    try {
      const dsResp = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets?maxResults=200");
      const dss: string[] = (Array.isArray(dsResp.datasets) ? dsResp.datasets : []).map((d: any) => safeIdent(d.datasetReference.datasetId, "dataset"));
      const targets = (dsFilter ? dss.filter((d) => d === dsFilter) : dss).slice(0, 40);
      const out: TableRef[] = [];
      // 并发 6 拉各数据集的表（最多 300 张供列表，probes 建档另有上限）
      let cursor = 0;
      const worker = async () => {
        while (cursor < targets.length && out.length < 300) {
          const ds = targets[cursor++];
          try {
            const tr = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + ds + "/tables?maxResults=1000");
            for (const t of (Array.isArray(tr.tables) ? tr.tables : [])) {
              const type = String(t.type || "TABLE");
              if (type !== "TABLE" && type !== "VIEW" && type !== "MATERIALIZED_VIEW") continue;
              const tid = safeIdent(t.tableReference.tableId, "table");
              out.push({ sourceId: cfg.id, tableId: ds + "." + tid, displayName: ds + "." + tid, tags: dsFilter ? [] : [ds] });
            }
          } catch { /* 单个数据集无权限跳过，不影响其它数据集 */ }
        }
      };
      await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
      if (out.length) return out;
    } catch (e) {
      if (e instanceof DataVoiceError && e.code === "bq-auth") {
        // REST token 无权限时先尝试 bq CLI（用户已登录 gcloud 时可直接用）
      } else if (!(e instanceof DataVoiceError && e.code === "http-transport")) throw e;
    }
    const cli = findBqCli();
    if (!cli) throw new DataVoiceError("bq-auth", "BigQuery 暂无可用读取权限。请在右侧点击「一键授权 BigQuery」完成一次 Google 授权，或先执行 gcloud auth application-default login 登录。");
    const dsOut = await execFileP(cli, ["ls", "--project_id=" + p, "--format=json", "--max_results=40"], { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
    const dsList = JSON.parse(dsOut.stdout || "[]");
    const out: TableRef[] = [];
    for (const d of (Array.isArray(dsList) ? dsList.slice(0, 20) : [])) {
      const ds = safeIdent(d.datasetReference && d.datasetReference.datasetId, "dataset");
      if (dsFilter && ds !== dsFilter) continue;
      try {
        const tOut = await execFileP(cli, ["ls", "--project_id=" + p, "--format=json", "--max_results=200", ds], { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
        const tList = JSON.parse(tOut.stdout || "[]");
        for (const t of (Array.isArray(tList) ? tList : [])) {
          const tid = safeIdent(t.tableReference && t.tableReference.tableId, "table");
          out.push({ sourceId: cfg.id, tableId: ds + "." + tid, displayName: ds + "." + tid, tags: dsFilter ? [] : [ds] });
        }
      } catch { }
      if (out.length >= 300) break;
    }
    if (!out.length && dsFilter) return [];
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
          return { name: f.name, type: mapBqType(f.type), nullable: f.mode !== "REQUIRED" || vals.length < rows.length, ...(vals.length ? { sample: String(vals[0]).slice(0, 80) } : {}) };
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
        return { name: f.name, type: mapBqType(f.type), nullable: f.mode !== "REQUIRED" || vals.length < rows.length, ...(vals.length ? { sample: String(vals[0]).slice(0, 80) } : {}) };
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
