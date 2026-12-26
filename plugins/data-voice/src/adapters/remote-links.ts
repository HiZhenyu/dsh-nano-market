// 链接型数据源适配器：飞书多维表格（lark-base）、飞书电子表格（lark-sheet）、Google Sheets（gws-sheet）。
// 零 npm 新依赖：经宿主本机已配置的 lark-cli / gws CLI 访问（user 身份优先，未登录自动回落 bot 身份）；
// Google Sheets 若 gws 授权不足，对「任何人可查看」的公开表格自动回落公开 CSV 导出（只读）。
import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ColumnSchema, SourceConfig, SourceKind, TableRef } from '../types.js';
import { DataVoiceError } from '../types.js';
import type { DataAdapter } from './contract.js';
import { resolveFeishuAuth, getCredentialsDataDir, feishuDirectApi, getGoogleAccessToken } from '../credentials.js';

const execFileP = promisify(execFile);

export function findCli(name: string, envVar?: string): string | null {
  const cands: string[] = [];
  if (envVar && process.env[envVar]) cands.push(process.env[envVar]!);
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) cands.push(path.join(dir, name));
  cands.push(path.join(homedir(), '.npm-global', 'bin', name), '/usr/local/bin/' + name, '/opt/homebrew/bin/' + name);
  for (const c of cands) { try { accessSync(c, constants.X_OK); return c; } catch { } }
  return null;
}

async function runCliJson(cli: string, args: string[], timeoutMs = 30000): Promise<any> {
  try {
    const { stdout } = await execFileP(cli, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (e) {
    const ex = e as { stdout?: string; stderr?: string; message?: string };
    for (const raw of [ex.stdout, ex.stderr, ex.message]) {
      if (!raw) continue;
      try { return JSON.parse(raw); } catch { }
      const i = raw.indexOf('{'); const j = raw.lastIndexOf('}');
      if (i >= 0 && j > i) { try { return JSON.parse(raw.slice(i, j + 1)); } catch { } }
    }
    throw new DataVoiceError('cli-error', cli + ' 执行失败: ' + String(ex.stderr || ex.message || e).slice(0, 200));
  }
}

// ---- 飞书 OpenAPI 访问（lark-cli api）----
function mapLarkError(errObj: any, rawCode?: number): DataVoiceError {
  const msg = String(errObj?.message || rawCode || '飞书接口调用失败');
  const code = rawCode || errObj?.code || 0;
  const sub = String(errObj?.subtype || '');
  const type = String(errObj?.type || '');
  if (type === 'authentication' || sub === 'token_missing' || code === 99991663) {
    return new DataVoiceError('lark-auth', '飞书凭证不可用：user 身份未登录且 bot token 获取失败（' + msg + '）');
  }
  if (type === 'permission' || sub === 'permission_denied' || code === 131005 || code === 91403 || code === 99991672 || code === 1254036 || msg.includes('permission') || msg.includes('forbidden')) {
    const hint = '暂时读不到这篇飞书文档：可在下方「一键授权飞书」后重试，或把文档分享给你的飞书应用机器人';
    return new DataVoiceError('lark-permission', hint + '（接口原始信息：' + msg.slice(0, 80) + '）');
  }
  return new DataVoiceError('lark-api', '飞书接口错误' + (code ? '(' + code + ')' : '') + ': ' + msg.slice(0, 200));
}

let cachedIdentity: { value: 'user' | 'bot'; at: number } | null = null;

async function larkCall(method: string, apiPath: string, params?: Record<string, unknown>, body?: Record<string, unknown>): Promise<any> {
  // 按「凭据设置」选中的飞书凭据路由：① 自定义 AppID/Secret（隐藏库/环境变量/外部文件）→ HTTPS 直连 tenant_access_token，无需 lark-cli；
  // ② 指定 lark-cli profile → 用 --profile 单次调用，绝不切换用户全局默认 profile；③ 默认 lark-cli 当前 profile。
  const feAuth = await resolveFeishuAuth(getCredentialsDataDir()).catch(() => ({ mode: 'default-cli' as const }));
  if (feAuth.mode === 'app') {
    return feishuDirectApi(feAuth.appId, feAuth.appSecret, feAuth.brand, method, apiPath, params, body);
  }
  const cli = findCli('lark-cli', 'DATAVOICE_LARK_CLI');
  if (!cli) throw new DataVoiceError('lark-missing', '未找到 lark-cli（可在「凭据设置」选择 AppID/Secret 直连凭据，无需安装 lark-cli）');
  const profilePrefix = feAuth.mode === 'profile' && feAuth.profileName ? ['--profile', feAuth.profileName] : [];
  const baseArgs = [...profilePrefix, 'api', method, apiPath];
  if (params && Object.keys(params).length) baseArgs.push('--params', JSON.stringify(params));
  if (body) baseArgs.push('--data', JSON.stringify(body));
  const tryAs = async (identity: 'user' | 'bot'): Promise<any> => {
    const r = await runCliJson(cli, [...baseArgs, '--as', identity], 30000);
    if (r && r.ok === false && r.error) throw mapLarkError(r.error, r.error.code);
    if (r && typeof r.code === 'number' && r.code !== 0) throw mapLarkError({ code: r.code, message: r.msg }, r.code);
    return r;
  };
  // 优先上次成功的身份，减少无效重试
  const order: Array<'user' | 'bot'> = cachedIdentity ? (cachedIdentity.value === 'user' ? ['user', 'bot'] : ['bot', 'user']) : ['user', 'bot'];
  let lastErr: Error | null = null;
  for (const id of order) {
    try {
      const r = await tryAs(id);
      cachedIdentity = { value: id, at: Date.now() };
      // lark-cli api 成功信封解包：剥掉 { ok, data: <上游响应> } 外层，取上游 data 载荷
      let cur: any = r;
      for (let i = 0; i < 4; i++) {
        if (cur && typeof cur === 'object' && cur.data && typeof cur.data === 'object' && (cur.code === 0 || cur.ok === true)) cur = cur.data;
        else break;
      }
      return cur;
    } catch (e) {
      lastErr = e as Error;
      if (id === 'user' && e instanceof DataVoiceError && (e.code === 'lark-auth' || e.code === 'lark-permission')) continue; // user 不可用/无权限时尝试 bot
      if (id === 'user') continue;
      throw e;
    }
  }
  throw lastErr || new DataVoiceError('lark-api', '飞书接口调用失败');
}

export interface ParsedLink {
  platform: 'lark' | 'gws';
  urlType: 'wiki' | 'base' | 'sheets' | 'docx' | 'gws';
  token: string;
  url: string;
}

export function parseDataLink(rawUrl: string): ParsedLink {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new DataVoiceError('bad-url', '请输入 http(s) 链接');
  let u: URL;
  try { u = new URL(url); } catch { throw new DataVoiceError('bad-url', '链接格式不正确: ' + url.slice(0, 80)); }
  const host = u.hostname.toLowerCase();
  const segs = u.pathname.split('/').filter(Boolean);
  if (host.includes('docs.google.com') && segs[0] === 'spreadsheets' && segs[1] === 'd' && segs[2]) {
    return { platform: 'gws', urlType: 'gws', token: segs[2], url };
  }
  if (host.includes('feishu') || host.includes('larksuite') || host.includes('lark')) {
    // 形如 /wiki/<token>?from=... 或 /base/<token>?table=tbl...
    const kind = segs[0];
    const token = segs[1];
    if (kind === 'wiki' && token) return { platform: 'lark', urlType: 'wiki', token, url };
    if ((kind === 'base' || kind === 'bitable') && token) return { platform: 'lark', urlType: 'base', token, url };
    if (kind === 'sheets' && token) return { platform: 'lark', urlType: 'sheets', token, url };
    if ((kind === 'docx' || kind === 'docs' || kind === 'doc') && token) return { platform: 'lark', urlType: 'docx', token, url };
  }
  throw new DataVoiceError('unsupported-url', '暂不支持自动识别该链接：支持飞书 wiki/base/sheets 链接与 Google Sheets 链接（当前域名: ' + host + '）');
}

export interface ResolvedLark { kind: SourceKind; appToken?: string; spreadsheetToken?: string; title: string; }

export async function resolveLarkLink(url: string): Promise<ResolvedLark> {
  const p = parseDataLink(url);
  if (p.platform !== 'lark') throw new DataVoiceError('bad-url', '非飞书链接');
  if (p.urlType === 'docx') throw new DataVoiceError('unsupported-type', '这是飞书云文档（文字文档），不是表格；请粘贴多维表格（base）或电子表格（sheets）链接');
  if (p.urlType === 'wiki') {
    const d = await larkCall('GET', '/open-apis/wiki/v2/spaces/get_node', { token: p.token });
    const node = d?.node || d;
    const objToken = node?.obj_token;
    const objType = String(node?.obj_type || '');
    const title = String(node?.title || '');
    if (!objToken) throw new DataVoiceError('lark-api', '飞书 wiki 节点解析失败：未返回 obj_token');
    if (objType === 'bitable') return { kind: 'lark-base', appToken: objToken, title: title || '飞书多维表格' };
    if (objType === 'sheet') return { kind: 'lark-sheet', spreadsheetToken: objToken, title: title || '飞书电子表格' };
    throw new DataVoiceError('unsupported-type', '该知识库节点对应的是「' + (objType || '非表格') + '」类型，数说暂只支持多维表格与电子表格');
  }
  if (p.urlType === 'base') {
    let title = '飞书多维表格';
    try {
      const d = await larkCall('GET', '/open-apis/bitable/v1/apps/' + encodeURIComponent(p.token));
      title = d?.app?.name || d?.name || title;
    } catch (e) {
      if (e instanceof DataVoiceError && e.code === 'lark-permission') throw e; // 权限不足立即反馈
    }
    return { kind: 'lark-base', appToken: p.token, title };
  }
  // sheets
  let title = '飞书电子表格';
  try {
    const d = await larkCall('GET', '/open-apis/sheets/v3/spreadsheets/' + encodeURIComponent(p.token));
    title = d?.spreadsheet?.title || d?.title || title;
  } catch (e) {
    if (e instanceof DataVoiceError && e.code === 'lark-permission') throw e;
  }
  return { kind: 'lark-sheet', spreadsheetToken: p.token, title };
}

/** 飞书 Base 字段值归一化为简单标量（文本段数组 / 富文本对象 / 人员对象 / 日期等转成字符串或数值）。 */
export function normalizeLarkValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') {
    if (typeof v === 'number' && v > 1e11 && v < 1e13) return new Date(v).toISOString(); // 毫秒时间戳
    return v;
  }
  if (Array.isArray(v)) {
    if (v.every((x) => x && typeof x === 'object' && 'text' in (x as Record<string, unknown>))) return v.map((x) => String((x as Record<string, unknown>).text ?? '')).join('');
    return v.map((x) => String(normalizeLarkValue(x) ?? '')).join(', ');
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('text' in o && typeof o.text === 'string') return o.text;
    if ('name' in o && typeof o.name === 'string') return o.name;
    if ('link' in o && typeof o.link === 'string') return o.link;
    return JSON.stringify(o);
  }
  return String(v);
}

export function inferSimpleType(values: unknown[]): string {
  const nonNull = values.filter((x) => x !== null && x !== undefined && x !== '');
  if (!nonNull.length) return 'string';
  if (nonNull.every((x) => typeof x === 'number')) return 'float';
  if (nonNull.every((x) => typeof x === 'boolean')) return 'bool';
  const strs = nonNull.map((x) => String(x));
  if (strs.every((s) => /^-?\d+$/.test(s))) return 'int';
  if (strs.every((s) => /^-?\d+(\.\d+)?$/.test(s))) return 'float';
  if (strs.every((s) => /^\d{4}-\d{2}-\d{2}/.test(s))) return 'date';
  return 'string';
}

const LARK_FIELD_TYPE: Record<number, string> = { 1: 'text', 2: 'number', 3: 'select', 4: 'multi_select', 5: 'datetime', 7: 'checkbox', 11: 'user', 13: 'phone', 15: 'url', 17: 'attachment', 18: 'link', 19: 'lookup', 20: 'formula', 21: 'duplex_link', 22: 'location', 23: 'group_chat', 1001: 'created_time', 1002: 'modified_time', 1003: 'created_by', 1004: 'modified_by', 1005: 'auto_number' };

async function larkBaseTables(cfg: SourceConfig): Promise<TableRef[]> {
  const resolved = cfg.params?.appToken ? null : await resolveLarkLink(String(cfg.params?.url || ''));
  const appToken = cfg.params?.appToken || resolved?.appToken || '';
  if (!appToken) throw new DataVoiceError('missing-param', '飞书多维表格缺少 appToken / url');
  const items: any[] = [];
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const params: Record<string, unknown> = { page_size: 100 };
    if (pageToken) params.page_token = pageToken;
    const d = await larkCall('GET', '/open-apis/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables', params);
    const list = Array.isArray(d?.items) ? d.items : [];
    items.push(...list);
    if (!d?.has_more || !d?.page_token) break;
    pageToken = String(d.page_token);
  }
  return items.map((t) => ({ sourceId: cfg.id, tableId: String(t.table_id), displayName: String(t.name || t.table_id), tags: [] }));
}

const larkBaseAdapter: DataAdapter = {
  kind: 'lark-base',
  auth: 'cli-login',
  prerequisites: [{ name: 'lark-cli', check: 'lark-cli auth status', guide: '安装并配置 lark-cli（飞书用户授权或机器人文档权限）' }],
  listTables: larkBaseTables,
  async describeSchema(cfg: SourceConfig, tableId: string): Promise<ColumnSchema> {
    const resolved = cfg.params?.appToken ? null : await resolveLarkLink(String(cfg.params?.url || ''));
    const appToken = cfg.params?.appToken || resolved?.appToken || '';
    const d = await larkCall('GET', '/open-apis/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables/' + encodeURIComponent(tableId) + '/fields', { page_size: 200 });
    const fields: any[] = Array.isArray(d?.items) ? d.items : [];
    let sampleRecs: Record<string, unknown>[] = [];
    try {
      const rd = await larkCall('GET', '/open-apis/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables/' + encodeURIComponent(tableId) + '/records', { page_size: 5 });
      sampleRecs = (Array.isArray(rd?.items) ? rd.items : []).map((r: any) => {
        const o: Record<string, unknown> = {};
        const f = r?.fields || {};
        for (const [k, v] of Object.entries(f)) o[k] = normalizeLarkValue(v);
        return o;
      });
    } catch { sampleRecs = []; }
    const probedAt = new Date().toISOString();
    return {
      columns: fields.map((f) => {
        const name = String(f.field_name || f.name || f.field_id);
        const vals = sampleRecs.map((r) => r[name]).filter((v) => v !== null && v !== undefined && v !== '');
        return {
          name,
          type: LARK_FIELD_TYPE[Number(f.type)] || 'string',
          nullable: vals.length < sampleRecs.length || Number(f.type) !== 2,
          ...(vals.length > 0 ? { sample: String(vals[0]) } : {}),
        };
      }),
      probedAt,
    };
  },
  async sampleRows(cfg: SourceConfig, tableId: string, n: number): Promise<Record<string, unknown>[]> {
    if (!Number.isFinite(n) || n <= 0) return [];
    const limit = Math.min(Math.trunc(n), 2000);
    const resolved = cfg.params?.appToken ? null : await resolveLarkLink(String(cfg.params?.url || ''));
    const appToken = cfg.params?.appToken || resolved?.appToken || '';
    const out: Record<string, unknown>[] = [];
    let pageToken = '';
    while (out.length < limit) {
      const size = Math.min(500, limit - out.length);
      const params: Record<string, unknown> = { page_size: size };
      if (pageToken) params.page_token = pageToken;
      const d = await larkCall('GET', '/open-apis/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables/' + encodeURIComponent(tableId) + '/records', params);
      const list = Array.isArray(d?.items) ? d.items : [];
      for (const r of list) {
        const o: Record<string, unknown> = {};
        const f = (r && r.fields) || {};
        for (const [k, v] of Object.entries(f)) o[k] = normalizeLarkValue(v);
        out.push(o);
      }
      if (!d?.has_more || !d?.page_token || !list.length) break;
      pageToken = String(d.page_token);
    }
    return out.slice(0, limit);
  },
};

const isBlankCell = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/** 有效列索引：剔除「表头为空且采样数据全空」的尾部/夹缝空列（飞书 A1:Z 固定范围会带回 26 列占位） */
function effectiveColumnIndices(matrix: unknown[][]): number[] {
  if (!Array.isArray(matrix) || !matrix.length) return [];
  const header = matrix[0] || [];
  const body = matrix.slice(1, 21);
  const idxs: number[] = [];
  for (let i = 0; i < header.length; i++) {
    const hasHeader = !isBlankCell(header[i]);
    const hasData = body.some((r) => Array.isArray(r) && !isBlankCell(r[i]));
    if (hasHeader || hasData) idxs.push(i);
  }
  return idxs;
}

/** 二维数组（首行表头）→ ColumnSchema。 */
export function matrixToSchema(matrix: unknown[][], probedAt = new Date().toISOString()): ColumnSchema {
  const idxs = effectiveColumnIndices(matrix);
  if (!idxs.length) return { columns: [], probedAt };
  const header = matrix[0] || [];
  const body = matrix.slice(1, 21);
  return {
    columns: idxs.map((i) => {
      const name = String(header[i] ?? '').trim() || ('列' + (i + 1));
      const vals = body.map((r) => (Array.isArray(r) ? r[i] : undefined)).filter((v) => !isBlankCell(v));
      return { name, type: inferSimpleType(vals), nullable: vals.length < body.length, ...(vals.length > 0 ? { sample: String(vals[0]) } : {}) };
    }),
    probedAt,
  };
}

export function matrixToRows(matrix: unknown[][], limit: number): Record<string, unknown>[] {
  if (!Array.isArray(matrix) || matrix.length < 2) return [];
  const idxs = effectiveColumnIndices(matrix);
  const header = matrix[0] || [];
  const out: Record<string, unknown>[] = [];
  for (const r of matrix.slice(1)) {
    if (!Array.isArray(r)) continue;
    if (idxs.every((i) => isBlankCell(r[i]))) continue;
    const o: Record<string, unknown> = {};
    idxs.forEach((i) => { o[String(header[i] ?? '').trim() || ('列' + (i + 1))] = r[i] ?? null; });
    out.push(o);
    if (out.length >= limit) break;
  }
  return out;
}

async function resolveSheetToken(cfg: SourceConfig): Promise<string> {
  if (cfg.params?.spreadsheetToken) return cfg.params.spreadsheetToken;
  const r = await resolveLarkLink(String(cfg.params?.url || ''));
  return r.spreadsheetToken || '';
}

async function larkSheetTabs(cfg: SourceConfig): Promise<Array<{ sheet_id: string; title: string }>> {
  const token = await resolveSheetToken(cfg);
  const d = await larkCall('GET', '/open-apis/sheets/v3/spreadsheets/' + encodeURIComponent(token) + '/sheets/query');
  const sheets: any[] = Array.isArray(d?.sheets) ? d.sheets : [];
  return sheets.filter((s) => !s.hidden).map((s) => ({ sheet_id: String(s.sheet_id), title: String(s.title || s.sheet_id) }));
}

async function larkSheetMatrix(cfg: SourceConfig, tableId: string, maxRows: number): Promise<unknown[][]> {
  const token = await resolveSheetToken(cfg);
  const range = encodeURIComponent(tableId + '!A1:Z' + Math.max(2, Math.min(2000, maxRows)));
  const d = await larkCall('GET', '/open-apis/sheets/v2/spreadsheets/' + encodeURIComponent(token) + '/values/' + range, { valueRenderOption: 'ToString' });
  const vals = d?.valueRange?.values || d?.values || [];
  return Array.isArray(vals) ? vals : [];
}

const larkSheetAdapter: DataAdapter = {
  kind: 'lark-sheet',
  auth: 'cli-login',
  prerequisites: [{ name: 'lark-cli', check: 'lark-cli auth status', guide: '安装并配置 lark-cli（飞书用户授权或机器人文档权限）' }],
  async listTables(cfg: SourceConfig): Promise<TableRef[]> {
    const tabs = await larkSheetTabs(cfg);
    return tabs.map((t) => ({ sourceId: cfg.id, tableId: t.sheet_id, displayName: t.title, tags: [] }));
  },
  async describeSchema(cfg: SourceConfig, tableId: string): Promise<ColumnSchema> {
    return matrixToSchema(await larkSheetMatrix(cfg, tableId, 25));
  },
  async sampleRows(cfg: SourceConfig, tableId: string, n: number): Promise<Record<string, unknown>[]> {
    if (!Number.isFinite(n) || n <= 0) return [];
    return matrixToRows(await larkSheetMatrix(cfg, tableId, Math.min(2000, Math.trunc(n) + 1)), Math.trunc(n));
  },
};

// ---- Google Sheets（gws CLI；公开表格回落公开 CSV）----
function gwsSpreadsheetId(cfg: SourceConfig): string {
  if (cfg.params?.spreadsheetToken) return cfg.params.spreadsheetToken;
  const p = parseDataLink(String(cfg.params?.url || ''));
  if (p.platform !== 'gws') throw new DataVoiceError('bad-url', '不是 Google Sheets 链接');
  return p.token;
}

interface GwsMetaShape { title: string; sheets: Array<{ id: number; title: string }> }
const metaMemCache = new Map<string, { at: number; val: GwsMetaShape }>();

/** 用「凭据设置」选中的 Google 凭据（OAuth refresh token 自动续期 / 服务账号 JWT / Access Token / API Key）调 Sheets v4 REST */
async function googleV4FetchJson(spreadsheetId: string, subPathAndQuery: string): Promise<any> {
  const tk = await getGoogleAccessToken(getCredentialsDataDir()).catch(() => ({ modeLabel: '', accessToken: undefined as string | undefined, apiKey: undefined as string | undefined }));
  const accessToken = tk.accessToken;
  const apiKey = tk.apiKey;
  if (!accessToken && !apiKey) throw new DataVoiceError('gws-auth', 'no-cred-token');
  const sep = subPathAndQuery.includes('?') ? '&' : '?';
  const url = 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(spreadsheetId) + subPathAndQuery + (apiKey ? sep + 'key=' + encodeURIComponent(apiKey) : '');
  const label = apiKey ? 'API Key' : (tk.modeLabel || 'OAuth');
  const headers: Record<string, string> = accessToken ? { Authorization: 'Bearer ' + accessToken } : {};
  const resp = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  const j: any = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = String(j?.error?.message || resp.statusText || '').slice(0, 140);
    throw new DataVoiceError('gws-auth', 'Google 凭据（' + label + '）读取被拒绝（HTTP ' + resp.status + '）：' + msg);
  }
  return j;
}

async function googleV4MetaWithCred(cfg: SourceConfig): Promise<GwsMetaShape> {
  const id = gwsSpreadsheetId(cfg);
  const ck = 'v4:' + id;
  const hit = metaMemCache.get(ck);
  if (hit && Date.now() - hit.at < 20000) return hit.val;
  const j = await googleV4FetchJson(id, '?fields=properties.title,sheets.properties(sheetId,title,hidden,index)');
  const sheets: Array<{ id: number; title: string }> = (Array.isArray(j.sheets) ? j.sheets : [])
    .filter((s: any) => s && s.properties && !s.properties.hidden)
    .sort((a: any, b: any) => Number(a.properties.index || 0) - Number(b.properties.index || 0))
    .map((s: any) => ({ id: Number(s.properties.sheetId ?? 0), title: String(s.properties.title || 'Sheet') }));
  const val: GwsMetaShape = { title: String(j.properties?.title || 'Google Sheets'), sheets };
  metaMemCache.set(ck, { at: Date.now(), val });
  return val;
}

async function googleV4ValuesWithCred(id: string, sheetTitle: string, maxRows: number): Promise<unknown[][]> {
  const sq = String.fromCharCode(39);
  const safeTitle = String(sheetTitle || 'Sheet1').split(sq).join(sq + sq);
  const range = encodeURIComponent(sq + safeTitle + sq + '!A1:Z' + Math.max(2, Math.min(2000, Math.trunc(maxRows))));
  const j = await googleV4FetchJson(id, '/values/' + range + '?valueRenderOption=FORMATTED_VALUE');
  return Array.isArray(j.values) ? j.values : [];
}

function gwsMetaCached(cfg: SourceConfig): Promise<GwsMetaShape> {
  const ck = 'gws:' + gwsSpreadsheetId(cfg);
  const hit = metaMemCache.get(ck);
  if (hit && Date.now() - hit.at < 20000) return Promise.resolve(hit.val);
  return gwsMeta(cfg).then((val) => { metaMemCache.set(ck, { at: Date.now(), val }); return val; });
}

async function gwsMeta(cfg: SourceConfig): Promise<{ title: string; sheets: Array<{ id: number; title: string }> }> {
  const cli = findCli('gws', 'DATAVOICE_GWS_CLI');
  if (!cli) throw new DataVoiceError('gws-missing', '未找到 gws CLI（请安装 Google Workspace CLI）');
  const id = gwsSpreadsheetId(cfg);
  const r = await runCliJson(cli, ['sheets', 'spreadsheets', 'get', '--params', JSON.stringify({ spreadsheetId: id })], 8000);
  if (r && r.error) {
    const msg = String(r.error.message || 'gws 调用失败');
    if (r.error.code === 403 || r.error.code === 401) {
      const err = new DataVoiceError('gws-auth', 'Google Sheets 授权范围不足（' + msg.slice(0, 80) + '）。请运行 gws auth login --scopes https://www.googleapis.com/auth/spreadsheets.readonly 重新授权；若表格已设为「知道链接可查看」，数说会尝试公开读取。');
      throw err;
    }
    throw new DataVoiceError('gws-api', 'Google Sheets 接口错误: ' + msg.slice(0, 180));
  }
  const sheets = (Array.isArray(r?.sheets) ? r.sheets : []).map((s: any) => ({ id: Number(s.properties?.sheetId ?? 0), title: String(s.properties?.title || 'Sheet') }));
  return { title: String(r?.properties?.title || 'Google Sheets'), sheets };
}

async function publicGvizMatrix(id: string, sheetTitle?: string, maxRows = 200): Promise<unknown[][] | null> {
  try {
    const url = 'https://docs.google.com/spreadsheets/d/' + encodeURIComponent(id) + '/gviz/tq?tqx=out:json&headers=1' + (sheetTitle ? '&sheet=' + encodeURIComponent(sheetTitle) : '');
    const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!resp.ok) return null;
    const text = await resp.text();
    const m = text.match(/setResponse\(([\s\S]*)\);?\s*$/);
    if (!m) return null;
    const json = JSON.parse(m[1]);
    if (json?.status === 'error' || !json?.table) return null;
    const cols = (json.table.cols || []).map((c: any) => String(c.label || c.id || ''));
    const out: unknown[][] = [cols];
    for (const row of (json.table.rows || []).slice(0, maxRows)) {
      const cells = (row.c || []).map((c: any) => (c == null || c.v == null ? '' : (c.f !== undefined && c.f !== null ? c.f : c.v)));
      out.push(cells);
    }
    return out;
  } catch { return null; }
}

const gwsSheetAdapter: DataAdapter = {
  kind: 'gws-sheet',
  auth: 'cli-login',
  prerequisites: [{ name: 'gws', check: 'gws auth status', guide: '安装并授权 Google Workspace CLI（sheets 读取权限）' }],
  async listTables(cfg: SourceConfig): Promise<TableRef[]> {
    let lastErr: unknown = null;
    try {
      const cm = await googleV4MetaWithCred(cfg);
      return cm.sheets.map((s) => ({ sourceId: cfg.id, tableId: String(s.id), displayName: s.title, tags: [] }));
    } catch (e) { lastErr = e; }
    try {
      const meta = await gwsMetaCached(cfg);
      if (meta.sheets.length) return meta.sheets.map((s) => ({ sourceId: cfg.id, tableId: String(s.id), displayName: s.title, tags: [] }));
    } catch (e) { lastErr = lastErr || e; }
    const m = await publicGvizMatrix(gwsSpreadsheetId(cfg), undefined, 25);
    if (m) return [{ sourceId: cfg.id, tableId: '0', displayName: '工作表 1', tags: [] }];
    throw new DataVoiceError('gws-auth', '该 Google 表格当前无法读取（未公开分享，且所选凭据无权限）。请在右上角「⚙ 凭据设置」点击「一键授权 Google Sheets」授权你的 Google 账号，或选择其他带表格权限的凭据。' + (lastErr instanceof DataVoiceError && lastErr.code === 'gws-auth' && !lastErr.message.includes('no-cred-token') ? '（' + lastErr.message.slice(0, 110) + '）' : ''));
  },
  async describeSchema(cfg: SourceConfig, tableId: string): Promise<ColumnSchema> {
    let tabTitle: string | undefined;
    try {
      const cm = await googleV4MetaWithCred(cfg);
      tabTitle = (cm.sheets.find((s) => String(s.id) === String(tableId)) || cm.sheets[0])?.title;
      if (tabTitle !== undefined) {
        const matrix = await googleV4ValuesWithCred(gwsSpreadsheetId(cfg), tabTitle, 25);
        if (matrix.length) return matrixToSchema(matrix);
      }
    } catch { /* 继续回落 gws / 公开 */ }
    try {
      const meta = await gwsMetaCached(cfg);
      const tab = meta.sheets.find((s) => String(s.id) === String(tableId)) || meta.sheets[0];
      if (tab) {
        tabTitle = tabTitle || tab.title;
        const cli = findCli('gws', 'DATAVOICE_GWS_CLI');
        if (cli) {
          const r = await runCliJson(cli, ['sheets', '+read', '--spreadsheet', gwsSpreadsheetId(cfg), '--range', tab.title + '!A1:Z25']);
          const vals = r?.values || r?.data?.values || [];
          if (Array.isArray(vals) && vals.length) return matrixToSchema(vals);
        }
      }
    } catch { }
    const m = await publicGvizMatrix(gwsSpreadsheetId(cfg), tabTitle, 25);
    if (m) return matrixToSchema(m);
    return { columns: [], probedAt: new Date().toISOString() };
  },
  async sampleRows(cfg: SourceConfig, tableId: string, n: number): Promise<Record<string, unknown>[]> {
    if (!Number.isFinite(n) || n <= 0) return [];
    const limit = Math.min(2000, Math.trunc(n));
    let tabTitle: string | undefined;
    try {
      const cm = await googleV4MetaWithCred(cfg);
      tabTitle = (cm.sheets.find((s) => String(s.id) === String(tableId)) || cm.sheets[0])?.title;
      if (tabTitle !== undefined) {
        const matrix = await googleV4ValuesWithCred(gwsSpreadsheetId(cfg), tabTitle, limit + 1);
        if (matrix.length) return matrixToRows(matrix, limit);
      }
    } catch { }
    try {
      const meta = await gwsMetaCached(cfg);
      const tab = meta.sheets.find((s) => String(s.id) === String(tableId)) || meta.sheets[0];
      if (tab) {
        tabTitle = tabTitle || tab.title;
        const cli = findCli('gws', 'DATAVOICE_GWS_CLI');
        if (cli) {
          const r = await runCliJson(cli, ['sheets', '+read', '--spreadsheet', gwsSpreadsheetId(cfg), '--range', tab.title + '!A1:Z' + (limit + 1)]);
          const vals = r?.values || r?.data?.values || [];
          if (Array.isArray(vals) && vals.length) return matrixToRows(vals, limit);
        }
      }
    } catch { }
    const m = await publicGvizMatrix(gwsSpreadsheetId(cfg), tabTitle, limit);
    if (m) return matrixToRows(m, limit);
    return [];
  },
};

// ---- 粘贴链接自动识别（标题 + 真实类型 + 表预览），供面板回填显示名 ----
export interface LinkResolution {
  url: string; nonce?: number; created?: boolean; ok: boolean; kind?: SourceKind; title?: string; typeLabel?: string;
  tableCount?: number; previewTables?: string[]; appToken?: string; spreadsheetToken?: string;
  error?: string;
}

async function publicGsheetTitle(id: string): Promise<string | null> {
  try {
    const resp = await fetch('https://docs.google.com/spreadsheets/d/' + encodeURIComponent(id) + '/edit', { signal: AbortSignal.timeout(8000), headers: { Range: 'bytes=0-32767' } });
    if (!resp.ok) return null;
    // 流式读取，拿到 </title> 立即断开（不必下载 2MB 的完整编辑器 HTML）
    let html = '';
    if (resp.body) {
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      for (let i = 0; i < 64; i++) {
        const { done, value } = await reader.read();
        if (done) break;
        html += dec.decode(value, { stream: true });
        if (html.includes('</title>')) break;
      }
      try { await reader.cancel(); } catch { }
    } else {
      html = await resp.text();
    }
    const m = html.match(/<title>([^<]*)<\/title>/i);
    if (!m) return null;
    return m[1].replace(/\s*-\s*Google( Sheets| 表格)\s*$/i, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim() || null;
  } catch { return null; }
}

export async function resolveLinkInfo(rawUrl: string): Promise<LinkResolution> {
  const url = String(rawUrl || '').trim();
  try {
    const p = parseDataLink(url);
    if (p.platform === 'lark') {
      const r = await resolveLarkLink(url);
      const kindLabel = r.kind === 'lark-base' ? '飞书多维表格' : '飞书电子表格';
      let tableCount: number | undefined;
      let previewTables: string[] | undefined;
      try {
        if (r.kind === 'lark-base') {
          const t = await larkBaseTables({ id: 'preview', kind: r.kind, name: r.title, visibility: 'personal', owner: '', params: { appToken: r.appToken || '' }, createdAt: '' });
          tableCount = t.length; previewTables = t.slice(0, 6).map((x) => x.displayName);
        } else {
          const t = await larkSheetTabs({ id: 'preview', kind: r.kind, name: r.title, visibility: 'personal', owner: '', params: { spreadsheetToken: r.spreadsheetToken || '' }, createdAt: '' });
          tableCount = t.length; previewTables = t.slice(0, 6).map((x) => x.title);
        }
      } catch { /* 表预览失败不影响标题展示 */ }
      return { url, ok: true, kind: r.kind, title: r.title, typeLabel: kindLabel, tableCount, previewTables, appToken: r.appToken, spreadsheetToken: r.spreadsheetToken };
    }
    // Google Sheets：并发尝试 ①「凭据设置」选中的 Google 凭据 v4 ② gws CLI ③ 公开只读 gviz；互不抛 AggregateError
    const cfgPreview: SourceConfig = { id: 'preview', kind: 'gws-sheet', name: '', visibility: 'personal', owner: '', params: { spreadsheetToken: p.token }, createdAt: '' };
    let credErrMsg = '';
    const fromCred = googleV4MetaWithCred(cfgPreview).then((m) => {
      if (!m || !m.sheets.length) throw new Error('empty-cred');
      return { url, ok: true as const, kind: 'gws-sheet' as SourceKind, title: m.title, typeLabel: 'Google 表格', tableCount: m.sheets.length, previewTables: m.sheets.slice(0, 6).map((s) => s.title), spreadsheetToken: p.token };
    }).catch((e) => { credErrMsg = (e as Error)?.message || ''; throw e; });
    const fromGws = gwsMetaCached(cfgPreview).then((m) => {
      if (!m || !m.sheets.length) throw new Error('empty-gws');
      return { url, ok: true as const, kind: 'gws-sheet' as SourceKind, title: m.title, typeLabel: 'Google 表格', tableCount: m.sheets.length, previewTables: m.sheets.slice(0, 6).map((s) => s.title), spreadsheetToken: p.token };
    });
    const fromPublic = Promise.all([publicGvizMatrix(p.token, undefined, 25), publicGsheetTitle(p.token)]).then(([m, title]) => {
      if (!m) throw new Error('non-public');
      return { url, ok: true as const, kind: 'gws-sheet' as SourceKind, title: title || 'Google 表格', typeLabel: 'Google 表格（公开只读）', tableCount: 1, previewTables: ['工作表 1'], spreadsheetToken: p.token };
    });
    // 谁先成功用谁（OAuth 凭据通常 2~3 秒返回，不再等 gws/公开接口超时）；全失败时捕获 AggregateError 给中文提示
    try {
      const hit = await Promise.any([fromCred, fromGws, fromPublic]);
      if (hit) return hit;
    } catch { /* 全部失败走下方中文提示 */ }
    const detail = credErrMsg && !credErrMsg.includes('no-cred-token') ? '（当前凭据返回：' + credErrMsg.slice(0, 90) + '）' : '';
    return { url, ok: false, kind: 'gws-sheet', error: '该 Google 表格未公开分享，当前 Google 凭据也无权限读取。请点右上角「⚙ 凭据设置」→「一键授权 Google Sheets」用浏览器登录你的 Google 账号（凭据保存在插件隐藏目录）后，回来点「重新识别」。' + detail };
  } catch (e) {
    return { url, ok: false, error: (e as Error).message || String(e) };
  }
}

export { larkBaseAdapter, larkSheetAdapter, gwsSheetAdapter };
