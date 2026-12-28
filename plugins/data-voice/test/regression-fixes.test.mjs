import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataVoiceStore, createDataVoiceTools } from '../lib/internal.mjs';

function tempStore(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-reg-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return new DataVoiceStore(d);
}

test('datavoice_add_source 的 tags 参数真实写入源配置；审批消息使用「类型」不再出现「桶」', async (t) => {
  const s = tempStore(t);
  const tools = Object.fromEntries(createDataVoiceTools({ store: s, tenant: 'default' }).map((x) => [x.name, x]));
  const r = await tools.datavoice_add_source.execute({ id: 'demo2', kind: 'demo', name: '第二示例库', visibility: 'personal', tags: ['销售', '演示', '销售'] }, {});
  assert.equal(r.probeOk, true);
  const all = await s.listSources();
  const cfg = all.find((x) => x.id === 'demo2');
  assert.ok(cfg && Array.isArray(cfg.tags), '源配置应持久化 tags 字段');
  assert.deepEqual(cfg.tags, ['销售', '演示'], 'tags 去重且保留顺序');

  // 审批返回消息口径
  const p = await tools.datavoice_rule_propose.execute({ sourceId: 'demo2', rules_name: '审批口径', kind: 'A 规则', content: '测试审批消息格式', category_check: 'must_write', rationale: '验证审批返回消息使用类型字样不再使用旧桶字样' }, {});
  const rev = await tools.datavoice_rule_review.execute({ action: 'approve', sourceId: 'demo2', pendingId: p.pendingId }, {});
  assert.ok(!rev.message.includes('桶'), '审批消息不得再出现旧「桶」口径: ' + rev.message);
});

test('枚举场景规则修改未重传 cases 时保留原枚举子集；显式传 cases 时正常更新', async (t) => {
  const s = tempStore(t);
  const created = await s.approveRule('default', { sourceId: 'demo', tableId: 't1', sourceKind: 'demo', direct: {
    action: 'add_rule', kind: '枚举场景', rules_name: '区域取值', content: '区域字段枚举说明', origin: 'business',
    cases: [{ scene: '华东', values: ['上海', '江苏'] }],
  } });
  const rid = created.assignedRulesId;
  assert.equal(rid, 1);
  // 模拟前端编辑名称/正文（UI 无 cases 编辑器，不回传 cases）
  const edited = await s.approveRule('default', { sourceId: 'demo', tableId: 't1', sourceKind: 'demo', direct: {
    action: 'update_rule', target_id: rid, kind: '枚举场景', rules_name: '区域取值（已复核）', content: '更新后的枚举说明文字',
  } });
  const r1 = edited.nextProfile.rules.find((r) => r.rules_id === rid);
  assert.equal(r1.rules_name, '区域取值（已复核）');
  assert.ok(Array.isArray(r1.cases) && r1.cases.length === 1, '未传 cases 修改必须保留原 cases');
  assert.deepEqual(r1.cases[0].values, ['上海', '江苏']);

  // 显式传新 cases 覆盖更新
  const edited2 = await s.approveRule('default', { sourceId: 'demo', tableId: 't1', sourceKind: 'demo', direct: {
    action: 'update_rule', target_id: rid, kind: '枚举场景', rules_name: '区域取值（已复核）', content: '更新后的枚举说明文字',
    cases: [{ scene: '华南', values: ['广东'] }],
  } });
  const r2 = edited2.nextProfile.rules.find((r) => r.rules_id === rid);
  assert.equal(r2.cases[0].scene, '华南');
});

test('源级概述无粒度是后端硬约束：直接写入与待审批准两条路径均剥离 grain', async (t) => {
  const s = tempStore(t);
  const p1 = await s.approveRule('default', { sourceId: 'demo', sourceKind: 'demo', direct: {
    action: 'update_overview', overview: { summary: '源概述', when_to_use: '查数', grain: '源不应有粒度', keywords: ['源'] }, rationale: '测试源级粒度硬约束',
  } });
  assert.ok(!('grain' in p1.nextProfile.overview), '直接 update_overview 源级 overview 不含 grain');

  const prop = await s.proposeRule('default', { sourceId: 'demo', sourceKind: 'demo', input: {
    action: 'update_overview', overview: { summary: '源概述二', when_to_use: '查数二', grain: 'pending里也不该有', keywords: ['库'] }, category_check: 'must_write', rationale: '测试待审提案源级也不带粒度字段',
  } });
  assert.ok(prop.proposal && !('grain' in (prop.proposal.overview || {})), 'pending 提案对象本身不含 grain');
  const p2 = await s.approveRule('default', { sourceId: 'demo', sourceKind: 'demo', pendingId: prop.proposal.pending_id });
  assert.ok(!('grain' in p2.nextProfile.overview), '批准 pending 后正式源概述也不含 grain');
});

import * as pluginMod from '../lib/index.mjs';

test('宿主低侵入契约：默认不注册 tools/result 或 turn-stopping 后台 LLM 钩子，pre-step 只做 @ 引用展开绝不注入提示；显式开启 backtrackAutoJudge 才注册后台钩子', async (t) => {
  async function boot(extraCfg) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-hpa-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cfg = { enabled: true, dataDir: dir, activeTenant: 'default', sources: [{ id: 'demo', kind: 'demo', name: '内置示例', visibility: 'personal', owner: 't', params: {}, createdAt: '' }], ...extraCfg };
    const handlers = {};
    const ctx = {
      tools: { register() { return () => {}; } },
      logger: { warn() {} },
      on(ev, fn) { handlers[ev] = fn; return () => {}; },
      workspaceRegistry: { list: () => [] },
      get() { return undefined; },
      fiber: { effectiveConfig: cfg },
    };
    const disp = await pluginMod.apply(ctx, cfg);
    return { handlers, async close() { if (typeof disp === 'function') await disp(); } };
  }

  const dflt = await boot({});
  try {
    assert.equal(dflt.handlers['tools/result'], undefined, '默认不注册 tools/result 轨迹采集钩子');
    assert.equal(dflt.handlers['agent/turn-stopping'], undefined, '默认不注册 turn-stopping 后台 LLM 裁判钩子（绝不后台消耗模型额度）');
    const pre = dflt.handlers['agent/pre-step'];
    assert.equal(typeof pre, 'function', 'agent/pre-step 引用展开钩子已注册');
    const nextFn = (msgs) => async () => ({ kind: 'append', messages: msgs });

    // 普通非数据对话：原对象引用返回，零改动、零新增消息
    const plainMsgs = [{ id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我写一个 Python 快速排序算法' }] }];
    const dPlain = await pre({ agent: { session: { id: 's-plain' } } }, nextFn(plainMsgs));
    assert.equal(dPlain.messages, plainMsgs, '普通对话的消息数组原封不动返回');

    // 带 @ 引用标签的数据对话：允许展开附加数据档案与样本，但绝不再注入 dv-hint 提示块
    const dRef = await pre({ agent: { session: { id: 's-ref' } } }, nextFn([{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '<data_source sourceId="demo" tableId="orders" label="orders"/> 这表干什么用' }] }]));
    assert.ok(!dRef.messages.some((m) => typeof m.id === 'string' && m.id.startsWith('dv-hint-')), '@ 引用展开也不得注入 dv-hint 提示消息');
    assert.ok(dRef.messages.every((m) => !(m.source && m.source.kind === 'plugin:data-voice' && JSON.stringify(m.content).includes('用户补充信息归口提示'))), '不含补充信息归口提示块');
  } finally {
    await dflt.close();
  }

  // 显式开启 backtrackAutoJudge: true 时才挂载后台采集与回合末裁判
  const optIn = await boot({ backtrackAutoJudge: true });
  try {
    assert.equal(typeof optIn.handlers['tools/result'], 'function', '显式开启 backtrackAutoJudge 后才注册 tools/result');
    assert.equal(typeof optIn.handlers['agent/turn-stopping'], 'function', '显式开启 backtrackAutoJudge 后才注册 turn-stopping');
  } finally {
    await optIn.close();
  }
});