// 回溯自进化后台运行时（可选增强，由 Config.backtrackAutoJudge 开启，默认关闭以避免后台消耗前台模型额度）：
// 通过宿主工具结果 Hook 只读采集探索轨迹，回合结束门禁判断是否有「高成本找表 / 错失表返工」信号，
// 有信号才在后台做一次轻量 LLM 过滤（防止把正常业务探索误报为档案缺陷），通过后只写入 pending 待确认提案供用户审批，
// 绝不直接写正式档案、绝不在对话中途插话打扰用户。
import type { DataVoiceStore } from './store.js';

export interface TraceEvent {
  at: number;
  kind: 'explore' | 'read' | 'query';
  tool: string;
  sourceId?: string;
  keyword?: string;
  returnedTables?: string[];
  zeroHit?: boolean;
  tables?: string[];
  rows?: number;
  isError?: boolean;
}

export interface SessionTraceState {
  events: TraceEvent[];
  lastJudgedAt: number;
  lastTouchedAt: number;
  reportedKeys: Set<string>;
  judging: boolean;
}

export interface TriggerSignal {
  types: string[];
  exploreCount: number;
  zeroHitCount: number;
  missedTables: Array<{ sourceId: string; tableId: string }>;
  searchedKeywords: string[];
  presentedRounds: string[][];
  queriedSequence: Array<{ sourceId: string; tableId: string; rows?: number; isError?: boolean }>;
}

const EXPLORE_TOOLS = new Set(['datavoice_profile_overviews', 'datavoice_list_tables', 'datavoice_list_sources']);

function extractTablesFromSql(sql: string): string[] {
  const out: string[] = [];
  const re = /\b(?:FROM|JOIN)\s+["'`\[]?([A-Za-z0-9_\u4e00-\u9fa5.]+)["'`\]]?/gi;
  let m: RegExpExecArray | null = null;
  while ((m = re.exec(String(sql || ''))) !== null) {
    const full = String(m[1] || '').replace(/["'`\[\]]/g, '');
    const parts = full.split('.').filter(Boolean);
    const t = parts[parts.length - 1];
    if (t && !out.includes(t) && t.toLowerCase() !== 'select') out.push(t);
  }
  return out;
}

function summarizeResultPayload(toolName: string, result: any): { rows?: number; zeroHit?: boolean; returnedTables: string[]; isError: boolean } {
  let parsed: any = null;
  const isError = Boolean(result && result.isError);
  try {
    if (result && typeof result === 'object' && Array.isArray(result.content)) {
      const txt = result.content.filter((b: any) => b && typeof b.text === 'string').map((b: any) => b.text).join('\n').slice(0, 40000);
      if (txt.trim().startsWith('{') || txt.trim().startsWith('[')) parsed = JSON.parse(txt);
    } else if (result && typeof result === 'object' && !('content' in result)) {
      parsed = result;
    } else if (result && typeof result.value === 'object') {
      parsed = result.value;
    }
  } catch { /* 解析失败不影响 */ }
  if (parsed && typeof parsed === 'object' && parsed.error) {
    return { isError: true, returnedTables: [] };
  }
  if (toolName === 'datavoice_profile_overviews' && parsed && typeof parsed === 'object') {
    const tables = Array.isArray(parsed.tables) ? parsed.tables.map((t: any) => String(t.tableId || '')).filter(Boolean).slice(0, 12) : [];
    const zeroHit = Boolean(parsed.zeroKeywordHit) || (Array.isArray(parsed.tables) && parsed.tables.length === 0);
    return { zeroHit, returnedTables: tables, isError };
  }
  if (parsed && Array.isArray(parsed.results)) {
    let rows = 0;
    for (const r of parsed.results) rows += Number(r && typeof r.rowCount === 'number' ? r.rowCount : (Array.isArray(r && r.rows) ? r.rows.length : 0)) || 0;
    return { rows, returnedTables: [], isError: isError || parsed.results.some((r: any) => r && r.error) };
  }
  if (parsed && typeof parsed.rowCount === 'number') return { rows: parsed.rowCount, returnedTables: [], isError };
  return { returnedTables: [], isError };
}

export class TraceTracker {
  private sessions = new Map<string, SessionTraceState>();
  private readonly maxSessions = 400;
  private readonly ttlMs = 30 * 60 * 1000;

  private getOrCreate(sessionId: string, now: number): SessionTraceState {
    let st = this.sessions.get(sessionId);
    if (st) { st.lastTouchedAt = now; return st; }
    if (this.sessions.size >= this.maxSessions) {
      const entries = Array.from(this.sessions.entries()).sort((a, b) => a[1].lastTouchedAt - b[1].lastTouchedAt);
      for (const [k] of entries.slice(0, 40)) this.sessions.delete(k);
    }
    st = { events: [], lastJudgedAt: 0, lastTouchedAt: now, reportedKeys: new Set(), judging: false };
    this.sessions.set(sessionId, st);
    return st;
}

  /** 由 tools/result Hook 调用；只处理数说的检索/读档案/查数工具，其它工具直接忽略。 */
  recordToolResult(sessionId: string, toolName: string, args: any, result: any, now = Date.now()): void {
    if (!sessionId || !toolName || (!toolName.startsWith('datavoice_'))) return;
    const isExplore = EXPLORE_TOOLS.has(toolName);
    const isRead = toolName === 'datavoice_read_profile';
    const isQuery = toolName === 'datavoice_query';
    if (!isExplore && !isRead && !isQuery) return;
    const a = (args && typeof args === 'object') ? args : {};
    const sum = summarizeResultPayload(toolName, result);
    const st = this.getOrCreate(sessionId, now);
    // 清理 30 分钟前的过期轨迹
    st.events = st.events.filter((e) => now - e.at <= this.ttlMs);
    const ev: TraceEvent = { at: now, kind: isExplore ? 'explore' : (isRead ? 'read' : 'query'), tool: toolName, isError: sum.isError };
    if (a.sourceId) ev.sourceId = String(a.sourceId);
    if (isExplore) {
      if (a.keyword) ev.keyword = String(a.keyword).slice(0, 120);
      if (sum.returnedTables.length) ev.returnedTables = sum.returnedTables;
      if (sum.zeroHit !== undefined) ev.zeroHit = sum.zeroHit;
    } else if (isRead) {
      const tids: string[] = [];
      if (a.tableId) tids.push(String(a.tableId));
      if (Array.isArray(a.tableIds)) for (const t of a.tableIds) tids.push(String(t));
      if (tids.length) ev.tables = Array.from(new Set(tids)).slice(0, 5);
    } else if (isQuery) {
      const tset: string[] = [];
      if (a.tableId) tset.push(String(a.tableId));
      if (typeof a.sql === 'string') for (const t of extractTablesFromSql(a.sql)) tset.push(t);
      if (Array.isArray(a.queries)) for (const q of a.queries) { if (q && typeof q.sql === 'string') for (const t of extractTablesFromSql(q.sql)) tset.push(t); }
      if (tset.length) ev.tables = Array.from(new Set(tset)).slice(0, 6);
      if (sum.rows !== undefined) ev.rows = sum.rows;
    }
    st.events.push(ev);
    if (st.events.length > 80) st.events.splice(0, st.events.length - 80);
  }

  /** 本会话近期是否确实在查数说数据表（避免在完全没用数据表的闲聊会话里注入提示）。 */
  hasDataActivity(sessionId: string, now = Date.now()): boolean {
    const st = this.sessions.get(sessionId);
    if (!st) return false;
    return st.events.some((e) => now - e.at < 30 * 60 * 1000 && (e.kind === 'query' || e.kind === 'read' || e.kind === 'explore'));
  }

  /** 记录用户消息计数（供场景 3 判断是否为新用户消息以及节流提示）。 */
  

  /** 提取回合结束时的确定性信号（只评估上次评估之后新增的轨迹）。 */
  detectSignals(sessionId: string, now = Date.now()): TriggerSignal | null {
    const st = this.sessions.get(sessionId);
    if (!st || st.judging) return null;
    const since = Math.max(st.lastJudgedAt, now - 20 * 60 * 1000);
    const win = st.events.filter((e) => e.at > since && !e.isError);
    const explore = win.filter((e) => e.kind === 'explore');
    const queries = win.filter((e) => e.kind === 'query' && e.tables && e.tables.length);
    if (!explore.length && !queries.length) return null;

    const exploreCount = explore.length;
    const zeroHitCount = explore.filter((e) => e.zeroHit).length;
    const searchedKeywords = Array.from(new Set(explore.map((e) => e.keyword).filter((x): x is string => Boolean(x)))).slice(0, 10);
    const presentedRounds = explore.filter((e) => e.returnedTables && e.returnedTables.length).map((e) => (e.returnedTables || []).slice(0, 6)).slice(0, 6);
    const queriedSequence = queries.map((q) => ({ sourceId: q.sourceId || '', tableId: (q.tables || [])[0], ...(q.rows !== undefined ? { rows: q.rows } : {}), ...(q.isError ? { isError: true } : {}) })).slice(0, 12);

    // 错失表证据：某张表早先出现在检索候选列表里，但第一次被实际查询之前，AI 已经先查过别的表
    const missed: Array<{ sourceId: string; tableId: string }> = [];
    const firstQueryAtByTable = new Map<string, number>();
    for (const q of win.filter((e) => e.kind === 'query' && e.tables && e.tables.length)) {
      for (const t of (q.tables || [])) {
        const k = (q.sourceId || '') + '::' + t;
        if (!firstQueryAtByTable.has(k)) firstQueryAtByTable.set(k, q.at);
      }
    }
    for (const e of explore) {
      if (!e.returnedTables) continue;
      for (const tid of e.returnedTables) {
        const k = (e.sourceId || '') + '::' + tid;
        const firstQ = firstQueryAtByTable.get(k);
        if (firstQ === undefined || firstQ <= e.at) continue;
        // 在第一次查这张表之前，是否先查过别的表？
        const earlierOtherQuery = win.some((q) => q.kind === 'query' && q.at > e.at && q.at < firstQ && q.tables && q.tables.some((t) => t !== tid));
        if (earlierOtherQuery && !missed.some((m) => m.tableId === tid)) missed.push({ sourceId: e.sourceId || '', tableId: tid });
      }
    }

    const types: string[] = [];
    if (exploreCount >= 4 && queries.length >= 1) types.push('high_cost_search');
    if (zeroHitCount >= 1 && exploreCount >= 3) types.push('zero_keyword_miss');
    if (missed.length >= 1 && (queries.length >= 2 || exploreCount >= 3)) types.push('missed_table_then_found');
    if (!types.length) return null;

    return { types, exploreCount, zeroHitCount, missedTables: missed.slice(0, 3), searchedKeywords, presentedRounds, queriedSequence };
  }

  markJudgedStart(sessionId: string, now = Date.now()): boolean {
    const st = this.sessions.get(sessionId);
    if (!st || st.judging) return false;
    // 同一会话冷却：距离上次开始评估不足 12 分钟则跳过
    if (st.lastJudgedAt > 0 && now - st.lastJudgedAt < 12 * 60 * 1000) return false;
    st.judging = true;
    st.lastJudgedAt = now;
    return true;
  }

  markJudgedEnd(sessionId: string): void {
    const st = this.sessions.get(sessionId);
    if (st) st.judging = false;
  }

  isAlreadyReported(sessionId: string, key: string): boolean {
    const st = this.sessions.get(sessionId);
    return st ? st.reportedKeys.has(key) : false;
  }

  markReported(sessionId: string, key: string): void {
    const st = this.sessions.get(sessionId);
    if (st) st.reportedKeys.add(key);
  }

  /** 场景 3 节流：会话内每累计 3 条新用户消息且间隔 >=3 分钟，才允许注入一次极短的「用户补充信息归口」提示。 */
  

}

export interface BacktrackJudgeOutput {
  worth: boolean;
  destination?: 'overview' | 'rule';
  tableId?: string;
  overviewPatch?: { keywords?: string[]; when_to_use?: string; when_not_to_use?: string };
  rule?: { rules_name?: string; kind?: string; content?: string };
  reason?: string;
}

function extractJson(text: string): any {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const a = s.indexOf('{');
  if (a < 0) throw new Error('模型未返回 JSON 对象');
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let i = a; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  const raw = end > a ? s.slice(a, end + 1) : s.slice(a);
  try { return JSON.parse(raw); } catch {
    const cleaned = raw.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(cleaned);
  }
}

export interface BacktrackDeps {
  auditPath?: string;
  store: DataVoiceStore;
  tenant: string;
  sync: () => Promise<void> | void;
  /** 可注入自定义裁判便于单测；默认使用宿主 llm.stream + 当前默认模型。 */
  judge?: (evidence: Record<string, unknown>, targetOverview: Record<string, unknown>) => Promise<BacktrackJudgeOutput>;
  ctx?: any;
  logger?: { warn?: (msg: string) => void };
}

const JUDGE_SYSTEM_PROMPT = [
  '你是数据档案元数据质量的「门禁审查员」。你的职责是拦截误报，宁缺毋滥，绝不为了刷提案而提案。',
  '背景：数说数据档案中每张表有概述（summary 一句话介绍、when_to_use 适用场景、when_not_to_use 不适用场景、keywords 检索关键词）和规则。AI 靠概述与关键词选表。',
  '我们只在以下情况认为「档案本身有缺口、值得回溯补充」：',
  '1. 概述或关键词里漏了关键业务叫法/概念，导致 AI 用常见业务词搜不到或找了很多轮才找到；',
  '2. 概述写窄了，或者 when_not_to_use（不适用场景）误把本表能处理的场景排除了，导致 AI 起初误排除这张表、先查了别的表才发现不对又回来用它。',
  '【反例·必须判 worth=false】：只是业务本身复杂需要跨表核对；AI 自己的疏忽没按提示先看候选；字段本身就在列名里一眼能看出来；仅仅多调了一两次工具没有明显误排除；现有概述已经清楚覆盖该概念。',
  '输出严格 JSON（不要 Markdown 代码围栏）：',
  '{"worth":true或false,"destination":"overview或rule","tableId":"目标表tableId","overviewPatch":{"keywords":["要新增的2~4个关键词"],"when_to_use":"可选的修正或补充","when_not_to_use":"可选的修正"},"rule":{"rules_name":"若写规则则填","kind":"业务规则","content":""},"reason":"30~50字通俗说明为什么值得补"}',
  '优先选 destination="overview"（补关键词或修正适用/不适用描述），只有当缺的是「怎么用/怎么算的约束口径」时才选 rule。若不通过审查，只需输出 {"worth":false}。',
].join('\n');

async function defaultJudge(ctx: any, evidence: Record<string, unknown>, targetOverview: Record<string, unknown>): Promise<BacktrackJudgeOutput> {
  const llm = ctx?.get ? ctx.get('llm') : ctx?.llm;
  const dm = ctx?.get ? ctx.get('agentDefaultModel') : ctx?.agentDefaultModel;
  if (!llm || typeof llm.stream !== 'function') throw new Error('未找到可用的宿主 llm 服务');
  let sel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : null;
  if (!sel || !sel.provider || !sel.model) throw new Error('未找到当前默认模型');
  const userText = ['【本次找表轨迹证据摘要】', JSON.stringify(evidence, null, 2), '', '【目标表当前概述】', JSON.stringify(targetOverview, null, 2)].join('\n');
  let text = '';
  const stream = llm.stream({ provider: sel.provider, model: sel.model, system: JUDGE_SYSTEM_PROMPT, messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }], temperature: 0.2, maxTokens: 4096 });
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutP = new Promise<never>((_, rej) => { timeoutTimer = setTimeout(() => rej(new Error('回溯裁判超时(60s)')), 60000); });
  let stats = { textDeltas: 0, reasoningDeltas: 0, finishKind: '' };
  const readP = (async () => {
    for await (const chunk of stream as AsyncIterable<any>) {
      if (!chunk) continue;
      if (chunk.type === 'text' && typeof chunk.text === 'string') { text += chunk.text; stats.textDeltas++; }
      else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') { text += chunk.text; stats.textDeltas++; }
      else if (chunk.type === 'reasoning-delta') { stats.reasoningDeltas++; }
      else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
        if (!text) text = chunk.block.text;
      } else if (chunk.type === 'finish') {
        stats.finishKind = String((chunk.reason && chunk.reason.kind) || 'finish');
        if (chunk.reason && chunk.reason.kind === 'error') {
          throw new Error('模型流返回错误: ' + String((chunk.reason.failure && chunk.reason.failure.message) || 'unknown'));
        }
      }
    }
    return text;
  })();
  const out = await Promise.race([readP, timeoutP]).finally(() => { if (timeoutTimer) clearTimeout(timeoutTimer); });
  try { return extractJson(out) as BacktrackJudgeOutput; }
  catch (e) { throw new Error('裁判JSON解析失败(' + String((e as Error).message) + ') [finish=' + stats.finishKind + ', textDeltas=' + stats.textDeltas + ', reasoningDeltas=' + stats.reasoningDeltas + '], 片段: ' + out.slice(0, 500)); }
}

/** 执行一次回合结束后的回溯门禁评估；通过后只写 pending 待审批（绝不自动生效、绝不向聊天插话）。 */
async function writeAudit(deps: BacktrackDeps, entry: Record<string, unknown>): Promise<void> {
  if (!deps.auditPath) return;
  try {
    const fs = await import('node:fs/promises');
    try {
      const st = await fs.stat(deps.auditPath);
      if (st.size > 512 * 1024) {
        const txt = await fs.readFile(deps.auditPath, 'utf8');
        const lines = txt.split('\n');
        await fs.writeFile(deps.auditPath, lines.slice(Math.floor(lines.length / 2)).join('\n'), 'utf8');
      }
    } catch { /* 首次写入 */ }
    await fs.appendFile(deps.auditPath, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  } catch { /* 审计失败不影响功能 */ }
}

export async function evaluateBacktrackAtTurnEnd(
  tracker: TraceTracker,
  deps: BacktrackDeps,
  sessionId: string,
  now = Date.now(),
): Promise<{ proposed: number; skippedReason?: string }> {
  return evaluateInner(tracker, deps, sessionId, now);
}

async function evaluateInner(tracker: TraceTracker, deps: BacktrackDeps, sessionId: string, now: number): Promise<{ proposed: number; skippedReason?: string }> {
  const signal = tracker.detectSignals(sessionId, now);
  if (!signal) {
    if (tracker.hasDataActivity(sessionId, now)) await writeAudit(deps, { sessionId, outcome: 'no-signal' });
    return { proposed: 0, skippedReason: 'no-signal' };
  }
  const outcome = await evaluateWithSignal(tracker, deps, sessionId, signal, now);
  await writeAudit(deps, {
    sessionId, signalTypes: signal.types, exploreCount: signal.exploreCount, zeroHitCount: signal.zeroHitCount,
    missedTables: signal.missedTables.map((m) => m.tableId), outcome: outcome.proposed > 0 ? 'proposed' : 'skipped', detail: outcome.skippedReason || ('proposed=' + outcome.proposed),
  });
  return outcome;
}

async function evaluateWithSignal(tracker: TraceTracker, deps: BacktrackDeps, sessionId: string, signal: TriggerSignal, now: number): Promise<{ proposed: number; skippedReason?: string }> {
  if (!tracker.markJudgedStart(sessionId, now)) return { proposed: 0, skippedReason: 'cooldown-or-busy' };
  try {
    // 确定候选目标表（优先错失表，其次按查询顺序取前几个不重复表）
    const candidates: Array<{ sourceId: string; tableId: string }> = [];
    for (const m of signal.missedTables) { if (m.tableId && !candidates.some((c) => c.tableId === m.tableId)) candidates.push(m); }
    for (const q of signal.queriedSequence) { if (q.tableId && !candidates.some((c) => c.tableId === q.tableId)) candidates.push({ sourceId: q.sourceId, tableId: q.tableId }); }
    if (!candidates.length) return { proposed: 0, skippedReason: 'no-target-table' };

    // 解析候选表的真实 sourceId 与现有档案
    const resolved: Array<{ sourceId: string; tableId: string; profile: any }> = [];
    const allSrc = await deps.store.listSources();
    for (const c of candidates.slice(0, 4)) {
      let sid = c.sourceId;
      if (!sid || !allSrc.some((s) => s.id === sid)) {
        const hit = allSrc.find((s) => s.id === sid || s.name === sid);
        sid = hit ? hit.id : ''; 
      }
      if (sid) {
        const p = await deps.store.readProfile(deps.tenant, sid, c.tableId).catch(() => null);
        if (p) { resolved.push({ sourceId: sid, tableId: c.tableId, profile: p }); continue; }
      }
      // 若轨迹里未带 sourceId，则跨源按 tableId 搜索一次
      for (const s of allSrc) {
        const p = await deps.store.readProfile(deps.tenant, s.id, c.tableId).catch(() => null);
        if (p) { resolved.push({ sourceId: s.id, tableId: c.tableId, profile: p }); break; }
      }
    }
    if (!resolved.length) return { proposed: 0, skippedReason: 'profile-not-found' };

    // 选一个未在同会话报告过的目标表（一轮最多针对 1 张表出 1 份回溯提案，绝不刷屏）
    const target = resolved.find((r) => !tracker.isAlreadyReported(sessionId, 'tbl:' + r.sourceId + ':' + r.tableId)) || null;
    if (!target) return { proposed: 0, skippedReason: 'all-already-reported' };

    const ov = target.profile.overview || {};
    const targetOverview = { summary: ov.summary || '', when_to_use: ov.when_to_use || '', when_not_to_use: ov.when_not_to_use || '', keywords: ov.keywords || [], existingRuleNames: (target.profile.rules || []).map((r: any) => r.rules_name) };
    const evidence = {
      触发信号类型: signal.types,
      探索检索工具调用次数: signal.exploreCount,
      关键词零命中次数: signal.zeroHitCount,
      用户搜索用过的关键词: signal.searchedKeywords,
      各轮检索返回的候选表清单: signal.presentedRounds,
      实际查表先后顺序与行数: signal.queriedSequence,
      起初被跳过后来才查的候选表: signal.missedTables.map((m) => m.tableId),
    };

    const judgeFn = deps.judge || ((e: Record<string, unknown>, o: Record<string, unknown>) => defaultJudge(deps.ctx, e, o));
    const out = await judgeFn(evidence, targetOverview);
    if (!out || out.worth !== true) return { proposed: 0, skippedReason: 'judge-rejected' };

    const reasonClean = String(out.reason || '').trim();
    const rationale = ('回溯自进化提案：本次找表轨迹中检索 ' + signal.exploreCount + ' 次' + (signal.zeroHitCount ? ('、关键词零命中 ' + signal.zeroHitCount + ' 次') : '') + (signal.missedTables.length ? ('、起初跳过候选表后绕路才用回本表') : '') + '。' + (reasonClean || '概述信息补充有助于下次更快选表')).slice(0, 390);
    if (rationale.length < 10) return { proposed: 0, skippedReason: 'rationale-too-short' };

    const srcKind = String(target.profile.source_kind || (target.profile as any).sourceKind || 'demo');
    let proposed = 0;

    if (out.destination !== 'rule') {
      const patch = out.overviewPatch || {};
      const partial: Record<string, unknown> = {};
      const oldKws: string[] = Array.isArray(ov.keywords) ? ov.keywords : [];
      const normLower = (s: string) => s.toLowerCase().replace(/\s+/g, '');
      if (Array.isArray(patch.keywords)) {
        const fresh = Array.from(new Set(patch.keywords.map((k) => String(k).trim()).filter(Boolean))).filter((k) => k.length <= 20 && !oldKws.some((ok) => normLower(ok) === normLower(k))).slice(0, 4);
        if (fresh.length) partial.keywords = fresh;
      }
      if (patch.when_to_use && typeof patch.when_to_use === 'string') {
        const t = patch.when_to_use.trim();
        if (t.length >= 8 && t !== String(ov.when_to_use || '').trim() && t.length <= 300) partial.when_to_use = t;
      }
      if (patch.when_not_to_use && typeof patch.when_not_to_use === 'string') {
        const t = patch.when_not_to_use.trim();
        if (t.length >= 8 && t !== String(ov.when_not_to_use || '').trim() && t.length <= 300) partial.when_not_to_use = t;
      }
      if (Object.keys(partial).length === 0) return { proposed: 0, skippedReason: 'empty-overview-diff' };
      const res = await deps.store.proposeRule(deps.tenant, {
        sourceId: target.sourceId, tableId: target.tableId, sourceKind: srcKind,
        input: { action: 'update_overview', overview: partial, category_check: 'must_write', origin: 'business', rationale } as any,
      });
      if (res.proposal) { proposed += 1; tracker.markReported(sessionId, 'tbl:' + target.sourceId + ':' + target.tableId); }
    } else {
      const r = out.rule || {};
      const name = String(r.rules_name || '').trim();
      const content = String(r.content || '').trim();
      if (name.length < 3 || content.length < 8) return { proposed: 0, skippedReason: 'invalid-rule-draft' };
      const dup = (target.profile.rules || []).some((x: any) => x.rules_name === name) || (target.profile.pending || []).some((x: any) => x.rules_name === name);
      if (dup) return { proposed: 0, skippedReason: 'duplicate-rule-name' };
      const kind = String(r.kind || '业务规则').trim() || '业务规则';
      const input: any = { action: 'add_rule', kind, rules_name: name, content, category_check: 'must_write', origin: 'business', rationale };
      if (kind === '示例 SQL') return { proposed: 0, skippedReason: 'backtrack-no-example-sql' };
      const res = await deps.store.proposeRule(deps.tenant, {
        sourceId: target.sourceId, tableId: target.tableId, sourceKind: srcKind, input,
      });
      if (res.proposal) { proposed += 1; tracker.markReported(sessionId, 'tbl:' + target.sourceId + ':' + target.tableId); }
    }
    if (proposed > 0) await Promise.resolve(deps.sync());
    return { proposed };
  } catch (e) {
    try { deps.logger?.warn?.('[data-voice] 回溯自进化后台评估跳过：' + String((e as Error)?.message || e)); } catch { }
    return { proposed: 0, skippedReason: 'error: ' + String((e as Error)?.message || e).slice(0, 200) };
  } finally {
    tracker.markJudgedEnd(sessionId);
  }
}

