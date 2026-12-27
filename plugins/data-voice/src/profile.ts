// 数据档案（Data Profile）领域模型与纯函数规则引擎（不含 IO，存储与发号由 DataVoiceStore 串行锁统一执行）。
// 命名与格式已定稿：中文「数据档案」，英文 Data Profile；落盘纯 JSON，AI 只传参、仅代码写盘。
import { randomUUID } from 'node:crypto';
import { DataVoiceError, type ColumnSchema } from './types.js';
import { assertReadOnlySql } from './sql-util.js';

export type ProfileScope = 'source' | 'table';
export type RuleOrigin = 'engineer' | 'business';
export type RuleBucket = 'ask_users' | 'business_rules' | 'metrics' | 'enum_scenarios' | 'join_rules' | 'example_sql';

export const RULE_BUCKETS: readonly RuleBucket[] = [
  'ask_users', 'business_rules', 'metrics', 'enum_scenarios', 'join_rules', 'example_sql',
];

export const RULE_BUCKET_LABEL: Record<RuleBucket, string> = {
  ask_users: '反问用户规则（提问前需要向用户澄清的口径）',
  business_rules: '业务与书写规则（必须遵守的过滤、业务约束或格式规范）',
  metrics: '指标计算公式（怎么算、分子分母、需加什么过滤与聚合）',
  enum_scenarios: '枚举值使用场景（什么场景该用哪一组枚举值子集）',
  join_rules: '连表规则（用什么关联键、大小写处理、等值或大于小于区间比较符）',
  example_sql: '典型示例 SQL（含维度、指标、枚举与谓词条件的经典查询，非简单聚合）',
};

export const RULE_BUCKET_SHORT: Record<RuleBucket, string> = {
  ask_users: '反问规则',
  business_rules: '业务规则',
  metrics: '计算公式',
  enum_scenarios: '枚举场景',
  join_rules: '连表规则',
  example_sql: '示例 SQL',
};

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
  content: string;
  origin: RuleOrigin;
  sql?: string;
  cases?: EnumCase[];
}

export type ProposalAction = 'add_rule' | 'update_rule' | 'update_overview';

export interface PendingProposal {
  pending_id: string;
  action: ProposalAction;
  bucket?: RuleBucket;
  target_id?: number;
  rules_name?: string;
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
  rules: Record<RuleBucket, RuleEntry[]>;
  pending: PendingProposal[];
  tags: string[];
  schemaSnapshot?: ColumnSchema;
  freshness?: string;
  access?: string;
  displayName?: string;
  note?: string;
}

export type CategoryCheck = 'must_write' | 'not_allowed' | 'not_now';

export interface ProposalInput {
  action?: ProposalAction;
  bucket?: string;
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

export function isRuleBucket(v: unknown): v is RuleBucket {
  return typeof v === 'string' && (RULE_BUCKETS as readonly string[]).includes(v);
}

function cleanOrigin(v: unknown): RuleOrigin {
  if (v === undefined || v === null || v === '') return 'business';
  if (v !== 'engineer' && v !== 'business') bad('规则来源 origin 只能是 engineer（数据工程师规范）或 business（业务使用经验）');
  return v;
}

/** 校验并规范化概述字段（patch=true 时允许只传部分字段，合并 current 后校验完整必填）。 */
export function cleanOverview(input: unknown, current?: ProfileOverview, patch = false): ProfileOverview {
  if (!isPlainObj(input)) bad('概述 overview 必须是 JSON 对象');
  const base: ProfileOverview = current
    ? { ...current }
    : { summary: '', when_to_use: '', keywords: [] };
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

/** 校验并规范化单条规则载荷；严格按桶裁剪字段（其他桶绝不携带 sql/cases）。 */
export function cleanRulePayload(bucket: string, input: unknown): Omit<RuleEntry, 'rules_id'> {
  if (!isRuleBucket(bucket)) bad('规则分类桶 bucket 非法: ' + String(bucket) + '（可选：' + RULE_BUCKETS.join(', ') + '）');
  if (!isPlainObj(input)) bad('规则内容必须是 JSON 对象');
  const label = RULE_BUCKET_SHORT[bucket as RuleBucket];
  const rules_name = reqStr(input.rules_name, 'rules_name', 60, label + '名称');
  const content = reqStr(input.content, 'content', 3000, label + '规则说明');
  const origin = cleanOrigin(input.origin);
  if (bucket === 'example_sql') {
    const rawSql = reqStr(input.sql, 'sql', 4000, '示例 SQL');
    const sql = assertReadOnlySql(rawSql);
    if (!/\b(WHERE|GROUP BY|JOIN)\b/i.test(sql)) {
      bad('示例 SQL 不能是简单聚合或裸 SELECT，必须包含典型过滤条件（WHERE）、维度分组（GROUP BY）或关联（JOIN）之一');
    }
    return { rules_name, content, origin, sql };
  }
  if (bucket === 'enum_scenarios') {
    if (!Array.isArray(input.cases) || input.cases.length === 0) bad('枚举值使用场景桶必须提供非空 cases 数组（[{ scene, values }]）');
    if (input.cases.length > 20) bad('单条枚举场景的 cases 最多 20 组');
    const cases: EnumCase[] = input.cases.map((c, i) => {
      if (!isPlainObj(c)) bad('cases[' + i + '] 必须是对象 { scene, values }');
      const scene = reqStr(c.scene, 'scene', 120, 'cases[' + i + '].scene 场景');
      if (!Array.isArray(c.values) || c.values.length === 0) bad('cases[' + i + '].values 枚举子集必须是非空字符串数组');
      const values: string[] = [];
      for (const v of c.values) {
        const vs = reqStr(String(v ?? ''), 'values', 80, '枚举值');
        if (!values.includes(vs)) values.push(vs);
      }
      return { scene, values };
    });
    return { rules_name, content, origin, cases };
  }
  return { rules_name, content, origin };
}

export function emptyBuckets(): Record<RuleBucket, RuleEntry[]> {
  return { ask_users: [], business_rules: [], metrics: [], enum_scenarios: [], join_rules: [], example_sql: [] };
}

export function createDraftProfile(init: {
  scope: ProfileScope; sourceId: string; sourceKind: string; tableName?: string;
  displayName?: string; schemaSnapshot?: ColumnSchema; tags?: string[]; access?: string; note?: string; now?: string;
}): DataProfile {
  const now = init.now || new Date().toISOString();
  const tname = init.scope === 'table' ? String(init.tableName || '') : init.sourceId;
  const overview: ProfileOverview = {
    summary: String(init.displayName || tname),
    when_to_use: '（待完善：自动建档草稿，请补充该表/源适合回答什么业务问题）',
    keywords: [],
  };
  const p: DataProfile = {
    version: 1,
    scope: init.scope,
    table_name: tname,
    table_source: init.sourceKind,
    source_id: init.sourceId,
    updatedAt: now,
    overview,
    overview_status: 'draft',
    rules: emptyBuckets(),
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

/** 从磁盘 JSON 解析并规整为合法 DataProfile（结构损坏抛 bad-profile，由 store 层决定是否报错）。 */
export function normalizeLoadedProfile(raw: unknown): DataProfile {
  if (!isPlainObj(raw) || raw.version !== 1) bad('数据档案 version 必须为 1 且为 JSON 对象');
  const scope = raw.scope === 'source' ? 'source' : raw.scope === 'table' ? 'table' : bad('scope 必须为 source 或 table');
  const source_id = reqStr(raw.source_id, 'source_id', 200, '数据档案');
  const table_name = reqStr(raw.table_name, 'table_name', 200, '数据档案');
  const table_source = reqStr(raw.table_source, 'table_source', 60, '数据档案');
  const overview = cleanOverview(raw.overview);
  const rules = emptyBuckets();
  if (isPlainObj(raw.rules)) {
    for (const b of RULE_BUCKETS) {
      const arr = raw.rules[b];
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (!isPlainObj(item) || !Number.isInteger(item.rules_id) || Number(item.rules_id) <= 0) bad('规则 rules_id 必须是正整数');
        const clean = cleanRulePayload(b, item);
        rules[b].push({ ...clean, rules_id: Number(item.rules_id) });
      }
    }
  }
  const p: DataProfile = {
    version: 1,
    scope,
    table_name,
    table_source,
    source_id,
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

export function maxRulesId(p: DataProfile): number {
  let m = 0;
  for (const b of RULE_BUCKETS) {
    for (const r of p.rules[b] || []) if (Number.isInteger(r.rules_id) && r.rules_id > m) m = r.rules_id;
  }
  return m;
}

export function ruleTargetDescription(p: Pick<PendingProposal, 'action' | 'bucket' | 'target_id'>): string {
  if (p.action === 'update_overview') return '更新数据档案「概述」字段（第一部分）';
  const bLabel = isRuleBucket(p.bucket) ? RULE_BUCKET_SHORT[p.bucket] : String(p.bucket || '');
  if (p.action === 'update_rule') return '修改「' + bLabel + '」桶中已有规则 #' + String(p.target_id) + '（保留原编号）';
  return '新增到「' + bLabel + '」桶（批准后自动分配新编号）';
}

/** 三分类 + Schema 校验后生成纯函数结果：非 must_write 直接分流丢弃/暂缓，不写入档案。 */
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
  const rationale = reqStr(input.rationale, 'rationale', 400, '写入理由 rationale（说明为何属于必须长期沉淀的稳定规则）');
  const minRationale = opts?.skipCategoryCheck ? 1 : 10;
  if (rationale.length < minRationale) throw new DataVoiceError('bad-rule', '写入理由 rationale 至少 ' + minRationale + ' 个字（AI 提案须说明为什么这条经验值得长期写进数据档案）');

  let action: ProposalAction = 'add_rule';
  if (input.action !== undefined) action = input.action;
  const origin = cleanOrigin(input.origin);
  const now = opts?.now || new Date().toISOString();
  const pending_id = opts?.id || ('p_' + randomUUID().replace(/-/g, '').slice(0, 10));
  let item: PendingProposal;

  if (action === 'update_overview') {
    const cleaned = cleanOverview(input.overview, profile.overview, true);
    const partial: Partial<ProfileOverview> = {};
    const src = input.overview || {};
    for (const k of ['summary', 'when_to_use', 'when_not_to_use', 'grain', 'keywords'] as const) {
      if (Object.prototype.hasOwnProperty.call(src, k)) (partial as Record<string, unknown>)[k] = cleaned[k];
    }
    item = { pending_id, action, origin, overview: partial, rationale, proposedAt: now };
  } else if (action === 'update_rule') {
    if (!isRuleBucket(input.bucket)) throw new DataVoiceError('bad-rule', 'update_rule 必须指定合法的 bucket');
    const tid = Number(input.target_id);
    if (!Number.isInteger(tid) || tid <= 0) throw new DataVoiceError('bad-rule', 'update_rule 必须提供要修改的已有规则 target_id（正整数）');
    const exists = profile.rules[input.bucket].some((r) => r.rules_id === tid);
    if (!exists) throw new DataVoiceError('not-found', '要修改的规则 #' + tid + ' 在「' + RULE_BUCKET_SHORT[input.bucket] + '」桶中不存在');
    const clean = cleanRulePayload(input.bucket, input);
    item = { pending_id, action, bucket: input.bucket, target_id: tid, ...clean, rationale, proposedAt: now };
  } else if (action === 'add_rule') {
    if (!isRuleBucket(input.bucket)) throw new DataVoiceError('bad-rule', 'add_rule 必须指定 bucket，可选值：' + RULE_BUCKETS.join(', '));
    const clean = cleanRulePayload(input.bucket, input);
    item = { pending_id, action: 'add_rule', bucket: input.bucket, ...clean, rationale, proposedAt: now };
  } else {
    throw new DataVoiceError('bad-rule', 'action 只能是 add_rule / update_rule / update_overview');
  }

  const next: DataProfile = { ...profile, pending: profile.pending.slice() };
  // 同名同目标未批提案自动合并去重（更新内容与理由，保持队列整洁）
  const dupIdx = next.pending.findIndex((x) =>
    x.action === item.action && x.bucket === item.bucket && x.target_id === item.target_id && x.rules_name === item.rules_name);
  if (dupIdx >= 0) {
    item = { ...next.pending[dupIdx], ...item, pending_id: next.pending[dupIdx].pending_id };
    next.pending[dupIdx] = item;
  } else {
    next.pending.push(item);
  }
  next.updatedAt = now;
  return { nextProfile: next, proposal: item };
}

/** 审批通过（在存储层串行锁内对最新档案调用）：pendingId 或 directInput 二选一，原子分配正式 rules_id。 */
export function approveProfileChange(
  profile: DataProfile,
  input: { pendingId?: string; direct?: ProposalInput },
  now = new Date().toISOString(),
): { nextProfile: DataProfile; applied: PendingProposal; assignedRulesId?: number } {
  const next: DataProfile = {
    ...profile,
    overview: { ...profile.overview, keywords: profile.overview.keywords.slice() },
    rules: { ...emptyBuckets(), ...Object.fromEntries(RULE_BUCKETS.map((b) => [b, profile.rules[b].slice()])) } as Record<RuleBucket, RuleEntry[]>,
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

  let assignedRulesId: number | undefined;
  if (item.action === 'update_overview' && item.overview) {
    next.overview = cleanOverview(item.overview, next.overview, true);
    next.overview_status = 'ready';
  } else if (item.action === 'add_rule' && item.bucket) {
    assignedRulesId = maxRulesId(next) + 1;
    const entry: RuleEntry = {
      rules_id: assignedRulesId,
      rules_name: String(item.rules_name),
      content: String(item.content),
      origin: item.origin || 'business',
    };
    if (item.bucket === 'example_sql' && item.sql) entry.sql = item.sql;
    if (item.bucket === 'enum_scenarios' && item.cases) entry.cases = item.cases.map((c) => ({ scene: c.scene, values: c.values.slice() }));
    next.rules[item.bucket].push(entry);
  } else if (item.action === 'update_rule' && item.bucket) {
    const tid = Number(item.target_id);
    const idx = next.rules[item.bucket].findIndex((r) => r.rules_id === tid);
    if (idx < 0) throw new DataVoiceError('not-found', '目标规则 #' + tid + ' 已不存在，无法修改（未改动档案）');
    const entry: RuleEntry = {
      rules_id: tid,
      rules_name: String(item.rules_name),
      content: String(item.content),
      origin: item.origin || 'business',
    };
    if (item.bucket === 'example_sql' && item.sql) entry.sql = item.sql;
    if (item.bucket === 'enum_scenarios' && item.cases) entry.cases = item.cases.map((c) => ({ scene: c.scene, values: c.values.slice() }));
    next.rules[item.bucket][idx] = entry;
  }
  next.updatedAt = now;
  return { nextProfile: next, applied: item, ...(assignedRulesId !== undefined ? { assignedRulesId } : {}) };
}

export function rejectProfileChange(profile: DataProfile, pendingId: string, now = new Date().toISOString()): DataProfile {
  const idx = profile.pending.findIndex((x) => x.pending_id === pendingId);
  if (idx < 0) throw new DataVoiceError('not-found', '待审批提案不存在或已被处理: ' + pendingId);
  return { ...profile, pending: profile.pending.filter((_, i) => i !== idx), updatedAt: now };
}

export function removeRuleEntry(profile: DataProfile, bucket: RuleBucket, rulesId: number, now = new Date().toISOString()): DataProfile {
  if (!isRuleBucket(bucket)) throw new DataVoiceError('bad-profile', 'bucket 非法');
  if (!profile.rules[bucket].some((r) => r.rules_id === rulesId)) throw new DataVoiceError('not-found', '规则 #' + rulesId + ' 不存在');
  return { ...profile, rules: { ...profile.rules, [bucket]: profile.rules[bucket].filter((r) => r.rules_id !== rulesId) }, updatedAt: now };
}

/** schema 探查/刷新只更新 schema 快照与新鲜度，绝不触碰 overview、rules、pending、note。 */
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

/** 实时动态组装概述清单（无独立索引文件，直接从各档案顶层 overview 现场汇总并支持关键词检索打分）。 */
export function buildOverviewCatalog(
  sources: Array<{ profile: DataProfile; sourceName: string }>,
  tables: Array<{ profile: DataProfile; sourceName: string; tableId: string }>,
  keyword?: string,
): Record<string, unknown> {
  const kw = String(keyword || '').trim().toLowerCase();
  const terms = kw ? kw.split(/\s+/).filter(Boolean) : [];
  const scoreOf = (parts: Array<{ text: string; weight: number }>): number => {
    if (terms.length === 0) return 1;
    let s = 0;
    for (const t of terms) {
      let hit = false;
      for (const p of parts) {
        if (p.text.toLowerCase().includes(t)) { s += p.weight; hit = true; }
      }
      if (!hit) return 0; // 每个关键词 token 至少命中一处
    }
    return s;
  };

  const sItems = sources.map(({ profile, sourceName }) => ({
    sourceId: profile.source_id,
    sourceName,
    table_source: profile.table_source,
    overview_status: profile.overview_status,
    summary: profile.overview.summary,
    when_to_use: profile.overview.when_to_use,
    ...(profile.overview.when_not_to_use ? { when_not_to_use: profile.overview.when_not_to_use } : {}),
    keywords: profile.overview.keywords,
  })).filter((item) => scoreOf([
    { text: item.keywords.join(' '), weight: 5 },
    { text: item.summary, weight: 3 },
    { text: item.when_to_use, weight: 2 },
    { text: item.sourceId + ' ' + item.sourceName, weight: 2 },
  ]) > 0);

  const tItems = tables.map(({ profile, sourceName, tableId }) => {
    const ruleCounts: Record<string, number> = {};
    for (const b of RULE_BUCKETS) {
      const n = profile.rules[b].length;
      if (n > 0) ruleCounts[b] = n;
    }
    return {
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
      ruleCounts,
      pendingCount: profile.pending.length,
    };
  }).map((item) => ({
    item,
    score: scoreOf([
      { text: item.keywords.join(' '), weight: 6 },
      { text: item.tableId + ' ' + item.displayName, weight: 4 },
      { text: item.summary, weight: 4 },
      { text: item.when_to_use, weight: 2 },
      { text: item.sourceName + ' ' + item.sourceId, weight: 1 },
    ]),
  })).filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item);

  const maxTables = 200;
  return {
    generated_at: new Date().toISOString(),
    ...(kw ? { keyword: kw } : {}),
    guide: '概览清单（实时从各数据档案顶层 overview 现场组装，无独立聚合文件）。先按 summary / when_to_use / keywords 选出 2~5 张候选表，再用 datavoice_read_profile 读候选表完整规则，并用 datavoice_query 拉样本反查验证。overview_status=draft 表示该表概述尚未人工完善，判断时需结合表名与样本谨慎确认。',
    sourceCount: sItems.length,
    sources: sItems.slice(0, 50),
    totalMatchingTables: tItems.length,
    tablesTruncated: tItems.length > maxTables,
    tables: tItems.slice(0, maxTables),
  };
}
