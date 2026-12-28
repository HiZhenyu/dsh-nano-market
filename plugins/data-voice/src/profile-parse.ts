// 数据档案「AI 智能解析」：用户粘贴一段表说明/业务资料/SQL/提示词，后台调用宿主默认模型解析为规范提案，写入 pending 待审批区。
// 严格纪律：AI 解析产出同样必须经 profile.ts 的 Schema 校验后由 store 串行写入 pending；绝不直接覆盖正式规则。
import type { DataVoiceStore } from './store.js';
import { SUGGESTED_RULE_KINDS, type ProposalInput } from './profile.js';

interface ParsedRuleItem {
  rules_name?: string;
  kind?: string;
  content?: string;
  origin?: string;
  sql?: string;
  cases?: Array<{ scene: string; values: string[] }>;
}
interface ParsedPayload {
  overview?: Record<string, unknown>;
  rules?: ParsedRuleItem[];
}

/** 从模型输出中提取第一个完整 JSON 对象（容忍代码块围栏或前后说明文字）。 */
function extractJsonObject(text: string): ParsedPayload {
  const trimmed = text.trim().replace(/^[~\x60]{3}(?:json)?\s*/i, '').replace(/\s*[~\x60]{3}$/i, '').trim();
  try { return JSON.parse(trimmed) as ParsedPayload; } catch { /* 尝试括号切片 */ }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(trimmed.slice(start, end + 1)) as ParsedPayload;
  }
  throw new Error('模型未返回有效 JSON（返回内容前 120 字：' + trimmed.slice(0, 120) + '）');
}

async function collectStreamText(llm: { stream(opts: Record<string, unknown>): AsyncIterable<Record<string, unknown>> }, opts: Record<string, unknown>): Promise<string> {
  let text = '';
  for await (const chunk of llm.stream(opts)) {
    const t = chunk as { type?: string; text?: string; delta?: { text?: string } };
    if (t.type === 'text' && typeof t.text === 'string') text += t.text;
    else if (t.type === 'text-delta' && t.delta && typeof t.delta.text === 'string') text += t.delta.text;
    else if (t.type === 'text-delta' && typeof (t as { text?: string }).text === 'string') text += (t as { text: string }).text;
    else if (t.type === 'finish') {
      const reason = (t as { reason?: { kind?: string; failure?: { message?: string } } }).reason;
      if (reason?.kind === 'error') throw new Error('模型调用失败：' + (reason.failure?.message || 'unknown'));
    }
  }
  return text;
}

export async function parseTextIntoProfileProposals(
  ctx: { get?: (k: string) => unknown; agentDefaultModel?: { currentSelection?: () => { provider: string; model: string } } },
  store: DataVoiceStore,
  opts: {
    tenant: string; sourceId: string; tableId?: string; sourceKind: string; displayName?: string;
    existingProfile: import('./profile.js').DataProfile | null; rawText: string; instruction?: string; useSchema?: boolean; overviewOnly?: boolean;
  },
): Promise<{ overviewProposal: boolean; ruleProposals: number; skipped: number; message: string }> {
  const rawTextRaw = String(opts.rawText || '').trim();
  let rawText = rawTextRaw;
  if (opts.overviewOnly && rawText.length < 2 && !opts.useSchema) {
    throw new Error('请先粘贴一段说明资料或输入整理要求，再让 AI 总结成概述');
  }
  if (rawText.length < 5) {
    const cols = opts.existingProfile && opts.existingProfile.schemaSnapshot ? opts.existingProfile.schemaSnapshot.columns : [];
    if (!cols || cols.length === 0) throw new Error(opts.overviewOnly ? '暂未获取到字段结构信息，请直接粘贴一段表说明资料让 AI 总结' : '请先粘贴一段资料内容（至少 5 个字），或先刷新表结构后使用「AI 根据表结构生成」');
    const colDesc = cols.map((c) => '- ' + c.name + '（' + (c.type || 'string') + '）' + (c.sample !== undefined && c.sample !== null ? '，示例值: ' + JSON.stringify(c.sample) : '')).join('\n');
    rawText = '请根据当前表的字段结构快照生成该表的「概述（summary/when_to_use/when_not_to_use/grain/keywords）」以及 3~6 条有价值的候选使用规则（用户明确要求你生成概述，因此本次必须填写 overview 字段；字段含义不确定时用概括表述，严禁编造具体魔法数值）。\n字段结构：\n' + colDesc;
  }
  if (rawText.length > 24000) throw new Error('单次解析资料过长（上限 24000 字），请分段粘贴');

  const isTable = opts.tableId !== undefined;
  const scopeLabel = isTable ? ('表「' + opts.tableId + '」的数据档案') : ('数据源「' + opts.sourceId + '」的数据源档案');
  const existingSummary = opts.existingProfile ? JSON.stringify(opts.existingProfile.overview) : '（暂无）';
  const existingRulesText = opts.existingProfile && opts.existingProfile.rules.length
    ? opts.existingProfile.rules.map((r) => '#' + r.rules_id + ' [' + r.kind + '] ' + r.rules_name + '：' + r.content).join('\n')
    : '（暂无正式规则）';

  const ovOnlySystemPrompt = [
    '你是数据档案概述撰写助手。你的唯一任务是：根据用户粘贴的资料与提示词，结合该档案当前已有概述，为' + (isTable ? '这张表' : '这个数据源整体') + '整理出高质量的「概述（overview）」。',
    '【只生成概述】rules 字段必须输出空数组 []，绝不生成任何规则提案！',
    '【严格只输出 JSON】格式：{"overview":{"summary":"一句话说清这是什么数据/库（不超过60字，具体不空泛）","when_to_use":"什么时候用它、适合分析什么问题（写清典型业务场景）","when_not_to_use":"什么时候不要用/不适合什么（资料未提及的可基于范围谨慎概括）","grain":"数据粒度（仅表级填，如一行=一笔订单；源级填空字符串）","keywords":["核心关键词1","关键词2","业务别名3"]},"rules":[]}',
    '【忠实与融合】以用户本次粘贴的资料与提示词为主要依据；若已有概述中仍有准确、未被推翻的信息请保留融合；keywords 给 5~8 个最能帮助下次检索选表/选源的业务词（包含资料里提到的俗称或同义词）。',
    '【不编造】绝不编造资料里没有的具体业务事实、魔法数值、计算公式或枚举值。概述描述的是「数据是什么、适合什么场景用」，不要把具体的查询过滤规则或口令写进概述正文（除非用户明确要求写进概述）。',
  ].join('\n');

  const systemPrompt = opts.overviewOnly ? ovOnlySystemPrompt : [
    '你是数据治理助手，负责把用户提供的零散资料解析成结构化的「数据档案（Data Profile）」提案。',
    isTable
      ? '本次目标对象是表：提取「这张表本身」的使用说明与规则，不要凭空捏造资料里没有的事实。'
      : '本次目标对象是数据源（库/数据集整体）：提取「整个数据源/库」层面的概述与跨表通用规则，不要把某一张单表专属的字段细节当成数据源级规则。',
    '',
    '严格只输出一个 JSON 对象（不要输出代码块围栏，不要多余解释），格式如下：',
    '{"overview":null,"rules":[{"rules_name":"具体规则名称(如利润口径确认/剔除测试数据/毛利率公式)","kind":"规则类型","content":"规则正文说明","origin":"engineer或business"}]}',
    '【极其重要】overview 字段：只有当用户明确要求「生成/更新/优化概述、介绍、适用场景、关键词」或者这是「根据表结构从零建档」时，才把 overview 填成 {"summary":"...","when_to_use":"...","when_not_to_use":"...","grain":"...","keywords":[...]}；否则 overview 一律输出 null，绝不自作主张修改概述！',
    '【规则完整性】用户资料里提到的每一条具体规则、固定要求、暗号约定、过滤口径都必须逐条提取成独立的 rule 放进 rules 数组，绝不能只写进 content 或漏掉某一条！',
    '',
    '规则类型 kind 取值说明：推荐从 [' + SUGGESTED_RULE_KINDS.join('、') + '] 中选最贴切的，也允许使用资料中出现的更具体类型名；「业务规则」是最通用类别。',
    '特殊类型附加字段要求：',
    '- 若 kind 为「示例 SQL」，必须额外给出 "sql" 字段（只读 SELECT，且含 WHERE/GROUP BY/JOIN 之一），content 写该 SQL 适用场景；',
    '- 若 kind 为「枚举场景」，必须额外给出 "cases":[{"scene":"场景名","values":["枚举值A","枚举值B"]}]，content 写总体说明；',
    '- 其他类型只给 rules_name/kind/content/origin 即可（不要硬凑 sql 或 cases）。',
    '',
    'origin 判断：资料明确来自数据工程规范/表设计/SQL 规范写 "engineer"；来自业务描述/业务习惯写 "business"。',
    '不要编造公式或枚举值：如果用户还附加了指令要求，优先遵循用户的指令要求（包括用户明确指定的自定义规则类型名），但只允许基于提供的资料整理。',
    '重要：用户粘贴的内容里可能混合了「整理要求」（例如：“帮我把汇率这条归为 A 规则”、“只提取过滤条件不要写公式”、“重点补充一下这张表是干嘛的”），请识别并执行这些整理要求，但不要把整理要求本身当成一条业务规则写进 rules 列表。',
  ].join('\n');

  const ovOnlyUserPrompt = [
    '目标对象：' + scopeLabel + '（sourceId=' + opts.sourceId + '）',
    '',
    '【当前已有概述】（在此基础上融合优化；若当前为空则直接新建）',
    existingSummary,
    '',
    opts.instruction && opts.instruction.trim() ? ('【整理要求】' + opts.instruction.trim() + '\n') : '',
    '【用户粘贴的资料与提示词（请据此总结概述）】',
    rawText,
  ].join('\n');

  const userPrompt = opts.overviewOnly ? ovOnlyUserPrompt : [
    '目标对象：' + scopeLabel + '（sourceId=' + opts.sourceId + '）',
    '',
    '【当前档案已有概述】（默认不要改动它！除非用户明确要求改概述才输出 overview，否则保持 null）',
    existingSummary,
    '',
    '【当前档案已有正式规则】（避免重复提取已有规则；若资料是对已有规则的更精确补充，可在 rules_name 上区分）',
    existingRulesText,
    '',
    opts.instruction && opts.instruction.trim() ? '【用户附加解析要求】\n' + opts.instruction.trim() + '\n' : '',
    '【用户提供的原始资料】',
    rawText,
  ].join('\n');

  const runStreamWith = async (llmSvc: { stream(o: Record<string, unknown>): AsyncIterable<Record<string, unknown>> }, dmSvc?: { currentSelection?: () => { provider: string; model: string } }): Promise<string> => {
    let sel = dmSvc && typeof dmSvc.currentSelection === 'function' ? dmSvc.currentSelection() : null;
    if (!sel || !sel.provider || !sel.model) {
      // 回退：从 ctx.llm.listModels / listProviders 找第一个可用模型
      const anyLlm = llmSvc as unknown as { listProviders?: () => Array<{ id: string }>; listModels?: (p: string) => Promise<Array<{ id: string }>> };
      if (typeof anyLlm.listProviders === 'function' && typeof anyLlm.listModels === 'function') {
        const provs = anyLlm.listProviders() || [];
        for (const pv of provs) {
          try {
            const ms = await anyLlm.listModels(pv.id);
            if (ms && ms.length > 0) { sel = { provider: pv.id, model: ms[0].id }; break; }
          } catch { /* 下一个 provider */ }
        }
      }
    }
    if (!sel || !sel.provider || !sel.model) throw new Error('未找到可用的宿主模型配置');
    return collectStreamText(llmSvc, {
      provider: sel.provider,
      model: sel.model,
      system: systemPrompt,
      messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }],
      temperature: 0.2,
      maxTokens: 4096,
    });
  };

  // 优先用 ctx.get（Cordis 下无需 inject 声明即可读取，不会抛 without inject 属性访问异常）；
  // 仅在没有 ctx.get 的纯测试环境中回退属性读取。
  const llmSvc = ctx.get ? ctx.get('llm') : (ctx as unknown as { llm?: unknown }).llm;
  const dmSvc = ctx.get ? ctx.get('agentDefaultModel') : (ctx as unknown as { agentDefaultModel?: unknown }).agentDefaultModel;
  if (!llmSvc) throw new Error('当前宿主未提供可用的模型服务（llm），无法运行 AI 解析。你可以手动新增规则，或直接在对话中让 AI 帮你整理后提交提案。');
  // 统一 120 秒总超时保护（原先仅回退路径有超时，直连流若挂起会导致档案 AI 解析锁永久不释放）；
  // finally 清理定时器，成功返回后不留驻留定时器句柄。
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutP = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error('AI 解析超时（120 秒未返回），请缩短材料后重试')), 120000);
  });
  let outText = '';
  try {
    outText = await Promise.race([runStreamWith(llmSvc as never, dmSvc as never), timeoutP]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const parsed = extractJsonObject(outText);
  let overviewProposal = false;
  let ruleProposals = 0;
  let skipped = 0;

  if (parsed.overview && typeof parsed.overview === 'object') {
    const ov = parsed.overview as Record<string, unknown>;
    if (String(ov.summary || '').trim() && String(ov.when_to_use || '').trim()) {
      const ovInput: ProposalInput = {
        action: 'update_overview',
        overview: {
          summary: String(ov.summary).trim(),
          when_to_use: String(ov.when_to_use).trim(),
          ...(ov.when_not_to_use ? { when_not_to_use: String(ov.when_not_to_use).trim() } : {}),
          ...(ov.grain ? { grain: String(ov.grain).trim() } : {}),
          keywords: Array.isArray(ov.keywords) ? ov.keywords.map(String).filter(Boolean) : [],
        },
        rationale: 'AI 根据用户提供资料自动整理的概述（本人确认后生效）',
      };
      try {
        if (!isTable) delete (ovInput as { overview?: Record<string, unknown> }).overview!.grain;
      const r = await store.proposeRule(opts.tenant, {
          sourceId: opts.sourceId, ...(opts.tableId ? { tableId: opts.tableId } : {}), sourceKind: opts.sourceKind, displayName: opts.displayName,
          input: ovInput, skipCategoryCheck: true,
        });
        if (r.proposal) overviewProposal = true; else skipped++;
      } catch { skipped++; }
    }
  }

  const rawRules = opts.overviewOnly ? [] : (Array.isArray(parsed.rules) ? parsed.rules.slice(0, 30) : []);
  for (const r of rawRules) {
    if (!r || !r.rules_name || !r.content) { skipped++; continue; }
    const inp: ProposalInput = {
      action: 'add_rule',
      rules_name: String(r.rules_name),
      kind: r.kind ? String(r.kind) : '业务规则',
      content: String(r.content),
      origin: r.origin === 'engineer' ? 'engineer' : 'business',
      ...(r.sql ? { sql: String(r.sql) } : {}),
      ...(Array.isArray(r.cases) ? { cases: r.cases } : {}),
      rationale: 'AI 根据用户粘贴资料自动解析提取（本人确认后生效）',
    };
    try {
      const res = await store.proposeRule(opts.tenant, {
        sourceId: opts.sourceId, ...(opts.tableId ? { tableId: opts.tableId } : {}), sourceKind: opts.sourceKind, displayName: opts.displayName,
        input: inp, skipCategoryCheck: true,
      });
      if (res.proposal) ruleProposals++; else skipped++;
    } catch {
      skipped++;
    }
  }

  if (!overviewProposal && ruleProposals === 0) {
    if (opts.overviewOnly) throw new Error('AI 未能整理出完整概述（需包含一句话概述与适用场景），请补充更具体的说明资料后再试');
    throw new Error('AI 已阅读资料，但未解析出符合格式的新提案' + (skipped ? '（' + skipped + ' 条因缺少必填字段或 SQL 格式不合规范被过滤）' : '（可能资料内容为空泛或与已有档案完全重复）'));
  }
  const msg = opts.overviewOnly
    ? 'AI 已根据你粘贴的内容整理出概述提案，已进入下方「待确认提案」区。请确认后点「批准写入」覆盖生效。'
    : 'AI 解析完成：生成 ' + (overviewProposal ? '1 项概述更新 + ' : '') + ruleProposals + ' 条规则提案，已进入下方「待确认提案」区' + (skipped ? '（另跳过 ' + skipped + ' 条不合规范项）' : '') + '。请确认后点「批准」正式写入。';
  return { overviewProposal, ruleProposals, skipped, message: msg };
}
