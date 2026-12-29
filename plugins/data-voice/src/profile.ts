// 数据档案（Data Profile）领域模型与纯函数规则引擎（不含 IO，存储与发号由 DataVoiceStore 串行锁统一执行）。
// 定稿：中文「数据档案」；源级「数据源档案」、表级「数据档案」；落盘纯 JSON，AI 只传参、仅代码写盘。
// 规则模型：单一规则列表（每条含 rules_id 编号 + rules_name 规则名称 + kind 规则类型(可自定义) + content + 可选 sql/cases），
// 不按固定桶强制切分——规则类型支持用户/AI 自定义任意名称（如「业务规则」「A 规则」「财务口径」）。
import { randomUUID } from 'node:crypto';
import { DataVoiceError, type ColumnSchema } from './types.js';
import { assertReadOnlySql } from './sql-util.js';

export type ProfileScope = 'source' | 'table';
export type RuleOrigin = 'engineer' | 'business';
/** 兼容早期草稿 bucket 类型的重命名（不再用于固定分桶展示）。 */
export type RuleBucket = string;

/** 推荐的规则类型名（仅作提示候选，用户可输入任意自定义类型名如「A 规则」）。 */
export const SUGGESTED_RULE_KINDS: readonly string[] = [
  '业务规则', '计算公式', '枚举场景', '反问规则', '连表规则', '示例 SQL',
];


/** 旧草稿英文桶名 → 推荐类型中文名（仅用于一次性平滑迁移，不作为限制）。 */
const LEGACY_BUCKET_KIND_MAP: Record<string, string> = {
  ask_users: '反问规则',
  business_rules: '业务规则',
  metrics: '计算公式',
  enum_scenarios: '枚举场景',
  join_rules: '连表规则',
  example_sql: '示例 SQL',
};

export function normalizeRuleKind(kind: unknown): string {
  const s = String(kind ?? '').trim();
  if (!s) return '业务规则';
  if (LEGACY_BUCKET_KIND_MAP[s]) return LEGACY_BUCKET_KIND_MAP[s];
  return s;
}

export interface ProfileOverview {
  summary: string;
  when_to_use: string;
  when_not_to_use?: string;
  grain?: string;
  keywords: string[];
}

export interface EnumCase {
  scene: string;
  values: string[];
}

export interface RuleEntry {
  rules_id: number;
  rules_name: string;
  kind: string;
  content: string;
  origin: RuleOrigin;
  sql?: string;
  cases?: EnumCase[];
}

export type ProposalAction = 'add_rule' | 'update_rule' | 'update_overview';

export interface PendingProposal {
  pending_id: string;
  action: ProposalAction;
  bucket?: string; // 兼容旧字段（值为 kind）
  target_id?: number;
  rules_name?: string;
  kind?: string;
  content?: string;
  origin: RuleOrigin;
  sql?: string;
  cases?: EnumCase[];
  overview?: Partial<ProfileOverview>;
  rationale: string;
  proposedAt: string;
}

export interface DataProfile {
  version: 1;
  scope: ProfileScope;
  table_name: string;
  table_source: string;
  source_id: string;
  updatedAt: string;
  overview: ProfileOverview;
  overview_status: 'ready' | 'draft';
  rules: RuleEntry[];
  pending: PendingProposal[];
  tags: string[];
  schemaSnapshot?: ColumnSchema;
  freshness?: string;
  access?: string;
  displayName?: string;
  note?: string;
}

export interface ProposalInput {
  action?: ProposalAction;
  bucket?: string;
  kind?: string;
  target_id?: number;
  rules_name?: string;
  content?: string;
  origin?: string;
  sql?: string;
  cases?: EnumCase[];
  overview?: Partial<ProfileOverview>;
  category_check?: string;
  rationale?: string;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function bad(msg: string): never {
  throw new DataVoiceError('bad-profile', msg);
}

function reqStr(v: unknown, field: string, maxLen: number, label: string): string {
  if (typeof v !== 'string' || v.trim() === '') bad(label + '（' + field + '）必填且为非空字符串');
  const s = v.trim();
  if (s.length > maxLen) bad(label + '（' + field + '）过长，上限 ' + maxLen + ' 字符');
  return s;
}

function optStr(v: unknown, field: string, maxLen: number, label: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  return reqStr(v, field, maxLen, label);
}

function cleanKeywords(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) bad('关键词 keywords 必须是字符串数组');
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string') bad('关键词 keywords 每一项都必须是字符串');
    const s = x.trim();
    if (!s || s.length > 40) bad('关键词不能为空且单个不超过 40 字符');
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > 16) bad('关键词最多 16 个');
  return out;
}

function cleanRuleKind(input: Record<string, unknown>, fallbackKind?: string): string {
  const raw = input.kind !== undefined && input.kind !== '' ? input.kind : (input.bucket !== undefined && input.bucket !== '' ? input.bucket : fallbackKind);
  const s = normalizeRuleKind(raw);
  if (s.length > 24) bad('规则类型 kind 过长（最多 24 个字符，可自定义如「业务规则」「A 规则」）');
  return s;
}

export function cleanOverview(input: unknown, current?: ProfileOverview, patch = false): ProfileOverview {
  if (!isPlainObj(input)) bad('概述 overview 必须是 JSON 对象');
  const base: ProfileOverview = current ? { ...current } : { summary: '', when_to_use: '', keywords: [] };
  const merged: Record<string, unknown> = { ...base };
  for (const k of ['summary', 'when_to_use', 'when_not_to_use', 'grain', 'keywords']) {
    if (Object.prototype.hasOwnProperty.call(input, k)) merged[k] = input[k];
  }
  if (patch && !current) bad('概述合并缺少基准值');
  const out: ProfileOverview = {
    summary: reqStr(merged.summary, 'summary', 200, '一句话概述 summary'),
    when_to_use: reqStr(merged.when_to_use, 'when_to_use', 500, '什么时候使用 when_to_use'),
    keywords: cleanKeywords(merged.keywords),
  };
  const wnu = optStr(merged.when_not_to_use, 'when_not_to_use', 500, '不适用场景 when_not_to_use');
  const grain = optStr(merged.grain, 'grain', 120, '粒度 grain');
  if (wnu !== undefined) out.when_not_to_use = wnu;
  if (grain !== undefined) out.grain = grain;
  return out;
}

/** 通用规则载荷校验：rules_name + content 必填，kind 支持任意自定义类型，sql / cases 为可选附加结构（sql 强制只读）。 */
export function cleanRulePayload(bucketHint: unknown, input: unknown, fallbackKind?: string): Omit<RuleEntry, 'rules_id'> {
  if (!isPlainObj(input)) bad('规则内容必须是 JSON 对象');
  const rules_name = reqStr(input.rules_name, 'rules_name', 60, '规则名称');
  const content = reqStr(input.content, 'content', 4000, '规则内容');
  const fb = fallbackKind || (bucketHint !== undefined && bucketHint !== '' ? String(bucketHint) : undefined);
  const kind = cleanRuleKind(input as Record<string, unknown>, fb);
  const origin = input.origin === undefined || input.origin === null || input.origin === '' ? 'business' : (input.origin === 'engineer' || input.origin === 'business' ? input.origin : bad('origin 只能是 engineer 或 business'));
  const out: Omit<RuleEntry, 'rules_id'> = { rules_name, kind, content, origin };

  if (input.sql !== undefined && input.sql !== null && String(input.sql).trim() !== '') {
    out.sql = assertReadOnlySql(String(input.sql).trim());
  } else if (kind === '示例 SQL') {
    bad('示例 SQL 类型的规则必须提供只读 SQL 代码（sql 字段），且不能是简单裸 COUNT(*)');
  }
  if (out.sql && !/\b(WHERE|GROUP BY|JOIN)\b/i.test(out.sql)) {
    bad('示例 SQL 需包含典型条件（WHERE / GROUP BY / JOIN 之一），不能只是无过滤的简单查询');
  }

  if (Array.isArray(input.cases) && input.cases.length > 0) {
    out.cases = input.cases.slice(0, 20).map((c, i) => {
      if (!isPlainObj(c)) bad('cases[' + i + '] 需为 { scene, values }');
      const scene = reqStr(c.scene, 'scene', 120, '枚举场景');
      if (!Array.isArray(c.values) || c.values.length === 0) bad('cases[' + i + '].values 枚举子集不能为空');
      const values: string[] = [];
      for (const v of c.values) {
        const vs = reqStr(String(v ?? ''), 'values', 80, '枚举值');
        if (!values.includes(vs)) values.push(vs);
      }
      return { scene, values };
    });
  } else if (kind === '枚举场景') {
    bad('枚举场景类型的规则建议附带结构化 cases（[{ scene: "场景", values: ["枚举值"] }]）以明确各场景枚举子集');
  }
  return out;
}

export function createDraftProfile(init: {
  scope: ProfileScope; sourceId: string; sourceKind: string; tableName?: string;
  displayName?: string; schemaSnapshot?: ColumnSchema; tags?: string[]; access?: string; note?: string; now?: string;
}): DataProfile {
  const now = init.now || new Date().toISOString();
  const tname = init.scope === 'table' ? String(init.tableName || '') : init.sourceId;
  const p: DataProfile = {
    version: 1,
    scope: init.scope,
    table_name: tname,
    table_source: init.sourceKind,
    source_id: init.sourceId,
    updatedAt: now,
    overview: {
      summary: String(init.displayName || tname),
      when_to_use: '（待完善：自动建档草稿，建议补充该表/源适合回答什么业务问题）',
      keywords: [],
    },
    overview_status: 'draft',
    rules: [],
    pending: [],
    tags: Array.isArray(init.tags) ? init.tags.map(String) : [],
  };
  if (init.schemaSnapshot) p.schemaSnapshot = init.schemaSnapshot;
  if (init.displayName && init.displayName !== tname) p.displayName = init.displayName;
  if (init.access) p.access = init.access;
  if (init.note && init.note.trim()) p.note = init.note.trim();
  if (init.schemaSnapshot?.probedAt) p.freshness = init.schemaSnapshot.probedAt;
  return p;
}

export function normalizeLoadedProfile(raw: unknown): DataProfile {
  if (!isPlainObj(raw) || raw.version !== 1) bad('数据档案 version 必须为 1 且为 JSON 对象');
  const scope = raw.scope === 'source' ? 'source' : raw.scope === 'table' ? 'table' : bad('scope 必须为 source 或 table');
  const source_id = reqStr(raw.source_id, 'source_id', 200, '数据档案');
  const table_name = reqStr(raw.table_name, 'table_name', 200, '数据档案');
  const table_source = reqStr(raw.table_source, 'table_source', 60, '数据档案');
  const overview = cleanOverview(raw.overview);
  const rules: RuleEntry[] = [];

  if (Array.isArray(raw.rules)) {
    for (const item of raw.rules) {
      if (!isPlainObj(item)) continue;
      const clean = cleanRulePayload(undefined, item);
      rules.push({ ...clean, rules_id: Number(item.rules_id) });
    }
  } else if (isPlainObj(raw.rules)) {
    // 平滑兼容 0.3.0 早期 6 桶对象格式：展平为数组并映射中文类型名
    for (const [b, arr] of Object.entries(raw.rules)) {
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (!isPlainObj(item)) continue;
        const clean = cleanRulePayload(b, item, LEGACY_BUCKET_KIND_MAP[b] || b);
        rules.push({ ...clean, rules_id: Number(item.rules_id) });
      }
    }
    rules.sort((a, b) => a.rules_id - b.rules_id);
  }

  const p: DataProfile = {
    version: 1,
    scope, table_name, table_source, source_id,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    overview,
    overview_status: raw.overview_status === 'ready' ? 'ready' : 'draft',
    rules,
    pending: Array.isArray(raw.pending) ? raw.pending.filter(isPlainObj).map((x) => x as unknown as PendingProposal) : [],
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
  };
  if (raw.schemaSnapshot && typeof raw.schemaSnapshot === 'object') p.schemaSnapshot = raw.schemaSnapshot as ColumnSchema;
  if (typeof raw.freshness === 'string') p.freshness = raw.freshness;
  if (typeof raw.access === 'string') p.access = raw.access;
  if (typeof raw.displayName === 'string') p.displayName = raw.displayName;
  if (typeof raw.note === 'string') p.note = raw.note;
  return p;
}

function maxRulesId(p: DataProfile): number {
  let m = 0;
  for (const r of p.rules) if (Number.isInteger(r.rules_id) && r.rules_id > m) m = r.rules_id;
  return m;
}

export function ruleTargetDescription(p: Pick<PendingProposal, 'action' | 'kind' | 'bucket' | 'target_id'>): string {
  if (p.action === 'update_overview') return '更新「概述」部分（什么时候用）';
  const kind = normalizeRuleKind(p.kind || p.bucket);
  if (p.action === 'update_rule') return '修改已有规则 #' + String(p.target_id) + '（类型「' + kind + '」，保留原编号）';
  return '新增规则（类型「' + kind + '」，批准后自动分配新编号）';
}

export function buildProposal(
  profile: DataProfile,
  input: ProposalInput,
  opts?: { id?: string; now?: string; skipCategoryCheck?: boolean },
): { nextProfile: DataProfile; proposal?: PendingProposal; filtered?: { action: 'discarded' | 'deferred'; message: string } } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new DataVoiceError('bad-rule', '提案参数必须是 JSON 对象');
  if (!opts?.skipCategoryCheck) {
    if (input.category_check === 'not_allowed') {
      return { nextProfile: profile, filtered: { action: 'discarded', message: '三分类判断为 not_allowed（不能写：一次性临时条件/具体数值结果/敏感信息/未确认猜测），已按规范丢弃，不写入数据档案。' } };
    }
    if (input.category_check === 'not_now') {
      return { nextProfile: profile, filtered: { action: 'deferred', message: '三分类判断为 not_now（暂缓写：尚未验证通用性或档案已覆盖），本次不写入数据档案。' } };
    }
    if (input.category_check !== 'must_write') {
      throw new DataVoiceError('bad-rule', 'category_check 必填，且只能是 must_write（必须写）/ not_allowed（不能写）/ not_now（不需要现在写）');
    }
  }
  const rationale = reqStr(input.rationale, 'rationale', 400, '写入理由 rationale');
  const minRationale = opts?.skipCategoryCheck ? 1 : 10;
  if (rationale.length < minRationale) throw new DataVoiceError('bad-rule', '写入理由 rationale 至少 ' + minRationale + ' 个字（AI 提案须说明为什么这条经验值得长期写进数据档案）');

  let action: ProposalAction = 'add_rule';
  if (input.action !== undefined) action = input.action;
  const origin = input.origin === 'engineer' ? 'engineer' : 'business';
  const now = opts?.now || new Date().toISOString();
  const pending_id = opts?.id || ('p_' + randomUUID().replace(/-/g, '').slice(0, 10));
  let item: PendingProposal;

  if (action === 'update_overview') {
    const cleaned = cleanOverview(input.overview, profile.overview, true);
    const partial: Partial<ProfileOverview> = {};
    const src = (input.overview || {}) as Record<string, unknown>;
    for (const k of ['summary', 'when_to_use', 'when_not_to_use', 'grain', 'keywords'] as const) {
      if (Object.prototype.hasOwnProperty.call(src, k)) (partial as Record<string, unknown>)[k] = cleaned[k];
    }
    if (profile.scope === 'source') delete (partial as Record<string, unknown>).grain;
    item = { pending_id, action, origin, overview: partial, rationale, proposedAt: now };
  } else if (action === 'update_rule') {
    const tid = Number(input.target_id);
    if (!Number.isInteger(tid) || tid <= 0) throw new DataVoiceError('bad-rule', 'update_rule 必须提供要修改的已有规则 target_id');
    const exists = profile.rules.some((r) => r.rules_id === tid);
    if (!exists) throw new DataVoiceError('not-found', '要修改的规则 #' + tid + ' 不存在');
    const prevEntry = profile.rules.find((r) => r.rules_id === tid);
    const mergedInput = (input.cases === undefined && prevEntry && prevEntry.cases) ? { ...input, cases: prevEntry.cases } : input;
    const clean = cleanRulePayload(undefined, mergedInput);
    item = { pending_id, action, ...clean, target_id: tid, rationale, proposedAt: now };
  } else if (action === 'add_rule') {
    const clean = cleanRulePayload(undefined, input);
    item = { pending_id, action: 'add_rule', ...clean, rationale, proposedAt: now };
  } else {
    throw new DataVoiceError('bad-rule', 'action 只能是 add_rule / update_rule / update_overview');
  }
  void origin;

  const next: DataProfile = { ...profile, pending: profile.pending.slice() };
  const normName = (n: string) => String(n || '').replace(/[\s_\-·]/g, '').toLowerCase();
  // 通用后缀词剥离（只剥后缀不剥数字；剩余不同部分若仅由通用词组成才视为同义命名，防止「规则 1」误合并「规则 11」）
  const stripTail = (s: string) => s.replace(/(规则|口径|计算规则|规则说明|规范|说明)+$/g, '');
  const isGenericSuffix = (s: string) => /^[\u4e00-\u9fa5]*$/.test(s) && s.length <= 8;
  const normNew = normName(String(item.rules_name || ''));
  const dupIdx = next.pending.findIndex((x) => {
    if (x.action !== item.action || (x.target_id || 0) !== (item.target_id || 0)) return false;
    if (item.action === 'update_overview') return true;
    if (x.rules_name === item.rules_name) return true;
    const nx = normName(String(x.rules_name || ''));
    const sa = stripTail(normNew);
    const sb = stripTail(nx);
    if (sa && sa === sb) return true;
    if (sa.length >= 4 && sb.startsWith(sa) && isGenericSuffix(sb.slice(sa.length))) return true;
    if (sb.length >= 4 && sa.startsWith(sb) && isGenericSuffix(sa.slice(sb.length))) return true;
    return false;
  });
  if (dupIdx >= 0) {
    item = { ...next.pending[dupIdx], ...item, pending_id: next.pending[dupIdx].pending_id };
    next.pending[dupIdx] = item;
  } else {
    next.pending.push(item);
  }
  next.updatedAt = now;
  return { nextProfile: next, proposal: item };
}

export function approveProfileChange(
  profile: DataProfile,
  input: { pendingId?: string; direct?: ProposalInput },
  now = new Date().toISOString(),
): { nextProfile: DataProfile; applied: PendingProposal; assignedRulesId?: number } {
  const next: DataProfile = {
    ...profile,
    overview: { ...profile.overview, keywords: profile.overview.keywords.slice() },
    rules: profile.rules.map((r) => ({ ...r })),
    pending: profile.pending.slice(),
  };
  let item: PendingProposal;
  if (input.pendingId) {
    const idx = next.pending.findIndex((x) => x.pending_id === input.pendingId);
    if (idx < 0) throw new DataVoiceError('not-found', '待审批提案不存在或已被处理: ' + input.pendingId);
    item = next.pending[idx];
    next.pending.splice(idx, 1);
  } else if (input.direct) {
    const directInput: ProposalInput = { ...input.direct, rationale: input.direct.rationale ? String(input.direct.rationale) : '本人在对话/面板中确认直接写入' };
    const res = buildProposal(profile, directInput, { now, skipCategoryCheck: input.direct.category_check !== undefined ? false : true });
    if (!res.proposal) throw new DataVoiceError('bad-rule', '直接入库内容未通过校验');
    item = res.proposal;
  } else {
    throw new DataVoiceError('bad-rule', '审批需指定 pendingId 或提供直接入库内容');
  }

  // 兼容 pending 中可能存的是旧英文 bucket 名
  if (item.kind === undefined && item.bucket) item.kind = normalizeRuleKind(item.bucket);

  let assignedRulesId: number | undefined;
  if (item.action === 'update_overview' && item.overview) {
    const prevKws = Array.isArray(next.overview.keywords) ? next.overview.keywords : [];
    const nextClean = cleanOverview(item.overview, next.overview, true);
    nextClean.keywords = Array.from(new Set([...prevKws, ...(Array.isArray(nextClean.keywords) ? nextClean.keywords : [])])).slice(0, 16);
    if (next.scope === 'source') delete nextClean.grain;
    next.overview = nextClean;
    next.overview_status = 'ready';
  } else if (item.action === 'add_rule') {
    const entryName = String(item.rules_name);
    // 防重复入库：若已有同名正式规则则更新原规则内容并保留原编号；否则分配新编号
    const existIdx = next.rules.findIndex((r) => r.rules_name === entryName);
    const entry: RuleEntry = {
      rules_id: existIdx >= 0 ? next.rules[existIdx].rules_id : (maxRulesId(next) + 1),
      rules_name: entryName,
      kind: normalizeRuleKind(item.kind),
      content: String(item.content),
      origin: item.origin || 'business',
    };
    if (item.sql) entry.sql = item.sql;
    if (item.cases) entry.cases = item.cases.map((c) => ({ scene: c.scene, values: c.values.slice() }));
    if (existIdx >= 0) { assignedRulesId = entry.rules_id; next.rules[existIdx] = entry; }
    else { assignedRulesId = entry.rules_id; next.rules.push(entry); }
    next.rules.sort((a, b) => a.rules_id - b.rules_id);
  } else if (item.action === 'update_rule') {
    const tid = Number(item.target_id);
    const idx = next.rules.findIndex((r) => r.rules_id === tid);
    if (idx < 0) throw new DataVoiceError('not-found', '目标规则 #' + tid + ' 已不存在，无法修改');
    const entry: RuleEntry = {
      rules_id: tid,
      rules_name: String(item.rules_name),
      kind: normalizeRuleKind(item.kind),
      content: String(item.content),
      origin: item.origin || 'business',
    };
    if (item.sql) entry.sql = item.sql;
    if (item.cases) entry.cases = item.cases.map((c) => ({ scene: c.scene, values: c.values.slice() }));
    next.rules[idx] = entry;
  }
  next.updatedAt = now;
  return { nextProfile: next, applied: item, ...(assignedRulesId !== undefined ? { assignedRulesId } : {}) };
}

export function rejectProfileChange(profile: DataProfile, pendingId: string, now = new Date().toISOString()): DataProfile {
  const idx = profile.pending.findIndex((x) => x.pending_id === pendingId);
  if (idx < 0) throw new DataVoiceError('not-found', '待审批提案不存在或已被处理: ' + pendingId);
  return { ...profile, pending: profile.pending.filter((_, i) => i !== idx), updatedAt: now };
}

export function removeRuleEntry(profile: DataProfile, _kindOrBucket: string, rulesId: number, now = new Date().toISOString()): DataProfile {
  if (!profile.rules.some((r) => r.rules_id === rulesId)) throw new DataVoiceError('not-found', '规则 #' + rulesId + ' 不存在');
  return { ...profile, rules: profile.rules.filter((r) => r.rules_id !== rulesId), updatedAt: now };
}

export function withSchemaSnapshot(profile: DataProfile, schema: ColumnSchema, displayName?: string, access?: string): DataProfile {
  const next: DataProfile = {
    ...profile,
    updatedAt: new Date().toISOString(),
    schemaSnapshot: schema,
    freshness: schema.probedAt || new Date().toISOString(),
  };
  if (displayName) next.displayName = displayName;
  if (access) next.access = access;
  if (next.overview_status === 'draft' && displayName && profile.overview.summary === profile.table_name) {
    next.overview = { ...profile.overview, summary: displayName };
  }
  return next;
}

// ---- 实时动态概述汇总（无独立索引文件；关键词支持中文长词组拆解与回退，源概述永不因过滤清空为 0） ----

function buildKeywordMatchers(keyword: string): Array<{ whole: string; pieces: string[] }> {
  const raw = String(keyword || '').toLowerCase();
  const terms = raw.split(/[\s,，、;；/]+/).map((t) => t.trim()).filter(Boolean).slice(0, 12);
  return terms.map((t) => {
    if (Array.from(t).length <= 3) return { whole: t, pieces: [t] };
    const chars = Array.from(t);
    const pieces: string[] = [];
    for (let i = 0; i < chars.length - 1; i++) {
      const bi = chars[i] + chars[i + 1];
      if (!pieces.includes(bi)) pieces.push(bi);
    }
    return { whole: t, pieces };
  });
}

function scoreParts(parts: Array<{ text: string; weight: number }>, matchers: Array<{ whole: string; pieces: string[] }>): { score: number; ok: boolean } {
  if (matchers.length === 0) return { score: 1, ok: true };
  let total = 0;
  let okTerms = 0;
  for (const m of matchers) {
    if (m.pieces.length === 1) {
      let hitW = 0;
      for (const p of parts) if (p.text.toLowerCase().includes(m.whole)) hitW = Math.max(hitW, p.weight);
      if (hitW > 0) { total += hitW * 4; okTerms++; }
    } else {
      let wholeW = 0;
      for (const p of parts) if (p.text.toLowerCase().includes(m.whole)) wholeW = Math.max(wholeW, p.weight);
      if (wholeW > 0) { total += wholeW * 6; okTerms++; continue; }
      let pieceScore = 0;
      const hitPieces: string[] = [];
      for (const piece of m.pieces) {
        let hitW = 0;
        for (const p of parts) if (p.text.toLowerCase().includes(piece)) hitW = Math.max(hitW, p.weight);
        if (hitW > 0 && !hitPieces.includes(piece)) { hitPieces.push(piece); pieceScore += hitW; }
      }
      if (hitPieces.length >= 2) { total += pieceScore; okTerms++; }
    }
  }
  return { score: total, ok: okTerms >= 1 };
}

export function buildOverviewCatalog(
  sources: Array<{ profile: DataProfile; sourceName: string }>,
  tables: Array<{ profile: DataProfile; sourceName: string; tableId: string }>,
  keyword?: string,
  filterSourceId?: string,
  limitNum?: number,
): Record<string, unknown> {
  const kw = String(keyword || '').trim().toLowerCase();
  const matchers = buildKeywordMatchers(kw);
  const srcFilter = String(filterSourceId || '').trim();

  const sScored = sources.map(({ profile, sourceName }) => {
    const item: Record<string, unknown> = {
      sourceId: profile.source_id,
      sourceName,
      table_source: profile.table_source,
      overview_status: profile.overview_status,
      summary: profile.overview.summary,
      when_to_use: profile.overview.when_to_use,
      ...(profile.overview.when_not_to_use ? { when_not_to_use: profile.overview.when_not_to_use } : {}),
      keywords: profile.overview.keywords,
      sourceRuleCount: Array.isArray(profile.rules) ? profile.rules.length : 0,
    };
    const r = scoreParts([
      { text: profile.overview.keywords.join(' '), weight: 5 },
      { text: profile.overview.summary, weight: 4 },
      { text: profile.overview.when_to_use, weight: 2 },
      { text: profile.source_id + ' ' + sourceName, weight: 3 },
    ], matchers);
    if (matchers.length) item.keywordMatched = r.ok;
    return { item, score: r.score };
  }).sort((a, b) => b.score - a.score).map((x) => x.item);

  const tScored = tables.filter(({ profile }) => !srcFilter || profile.source_id === srcFilter).map(({ profile, sourceName, tableId }) => {
    const item: Record<string, unknown> = {
      sourceId: profile.source_id,
      sourceName,
      tableId,
      displayName: profile.displayName || tableId,
      table_source: profile.table_source,
      overview_status: profile.overview_status,
      summary: profile.overview.summary,
      when_to_use: profile.overview.when_to_use,
      ...(profile.overview.when_not_to_use ? { when_not_to_use: profile.overview.when_not_to_use } : {}),
      keywords: profile.overview.keywords,
      ruleCount: Array.isArray(profile.rules) ? profile.rules.length : 0,
      pendingCount: profile.pending.length,
    };
    const r = scoreParts([
      { text: profile.overview.keywords.join(' '), weight: 6 },
      { text: (profile.displayName || tableId) + ' ' + tableId, weight: 4 },
      { text: profile.overview.summary, weight: 4 },
      { text: profile.overview.when_to_use, weight: 2 },
      { text: sourceName + ' ' + profile.source_id, weight: 1 },
    ], matchers);
    return { item, score: r.score, ok: r.ok };
  });

  // Top-K 关键词检索：按得分降序只返回最相关的前 maxTables 张（默认 12 张），不一股脑塞 200 张；
  // 未命中关键词时返回空表列表 + 明确指引让 AI 提炼 2~4 个核心业务名词再试一次或反问用户（绝不返回全量 200 张浪费上下文）
  let maxK = 12;
  if (typeof limitNum === 'number' && Number.isFinite(limitNum) && limitNum >= 1) maxK = Math.min(50, Math.floor(limitNum));
  const strictHit = tScored.filter((x) => x.ok).sort((a, b) => b.score - a.score).map((x) => x.item);
  const matched = matchers.length > 0 ? strictHit.slice(0, maxK) : tScored.slice().sort((a, b) => b.score - a.score).map((x) => x.item).slice(0, maxK);
  const totalMatching = matchers.length > 0 ? strictHit.length : tScored.length;
  const zeroHit = matchers.length > 0 && strictHit.length === 0;
  return {
    generated_at: new Date().toISOString(),
    ...(kw ? { keyword: kw } : {}),
    ...(srcFilter ? { sourceId: srcFilter } : {}),
    ...(zeroHit ? { zeroKeywordHit: true } : {}),
    guide: zeroHit
      ? '本次关键词（' + kw + '）未命中任何表概述（zeroKeywordHit=true）。请勿反复穷举相似词！请换一组用户原话之外的 2~4 个核心业务名词（如「订单」「销售」「客户」「财务」）再试最后 1 次；若仍 0 命中，直接向用户说明没搜到并反问应查哪个数据源/表，或用 datavoice_list_tables 查某个已知源下的表名。'
      : (matchers.length > 0
          ? '关键词召回结果（实时从各档案 overview 打分排序，已按相关度降序取前 ' + matched.length + ' 张）。下一步：直接挑出最匹配的 2~3 张候选表，用一次 datavoice_read_profile({ sourceId: "...", tableIds: ["表A", "表B"] }) 批量读它们的完整规则对比（或分别读不同源的候选表），必要时用一次 datavoice_query({ queries: [...] }) 批量拉样本反查验证，尽量减少反复调用工具！若检索了 3 次以上才找准或曾选错表，完成后请按 datavoice-rules-archive 向用户做「元数据缺口回溯反馈」并提议补全关键词。'
          : '按概述完整度与相关度展示的前 ' + matched.length + ' 张表。若用户未指定表，建议用 datavoice_profile_overviews({ keyword: "核心业务关键词1 关键词2" }) 精准召回候选表，再用 datavoice_read_profile({ sourceId, tableIds }) 批量读取对比。'),
    sourceCount: sScored.length,
    sources: srcFilter ? sScored.filter((s) => s.sourceId === srcFilter) : sScored.slice(0, 30),
    totalMatchingTables: totalMatching,
    returnedTables: matched.length,
    tablesTruncated: totalMatching > matched.length,
    tables: matched,
  };
}
