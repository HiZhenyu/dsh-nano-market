import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataVoiceStore, createDataVoiceTools } from '../lib/internal.mjs';
import { TraceTracker, evaluateBacktrackAtTurnEnd } from '../lib/internal.mjs';

function useTempDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-bt-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
const SCHEMA = { columns: [{ name: 'id', type: 'int' }, { name: 'amount', type: 'float' }], rowCount: 5, sampleRows: [{ id: 1, amount: 10 }] };
function ovRes(tables, extra) {
  return { content: [{ type: 'text', text: JSON.stringify({ tables: tables.map((tableId) => ({ tableId })), totalMatchingTables: tables.length, ...(extra || {}) }) }] };
}
function queryRes(n) {
  return { content: [{ type: 'text', text: JSON.stringify({ results: [{ label: 'q', rowCount: n, rows: [] }] }) }] };
}
async function seedStore(t) {
  const d = useTempDir(t);
  const s = new DataVoiceStore(d);
  await s.addSource({ id: 'demo', kind: 'demo', name: '内置示例', visibility: 'personal', owner: 't', params: {}, createdAt: '' });
  await s.upsertSchemaSnapshot('default', { sourceId: 'demo', tableId: 'orders', sourceKind: 'demo', schema: SCHEMA });
  await s.approveRule('default', { sourceId: 'demo', tableId: 'orders', sourceKind: 'demo', direct: { action: 'update_overview', overview: { summary: '订单表', when_to_use: '查订单时用', keywords: ['订单'] }, rationale: '初始化订单表概述关键词与适用场景' } });
  return s;
}

test('回溯门禁：正常使用（1次检索+1次查表）绝不触发信号，绝不调用裁判', async (t) => {
  const s = await seedStore(t);
  const tr = new TraceTracker();
  let judgeCalled = 0;
  tr.recordToolResult('s1', 'datavoice_profile_overviews', { keyword: '订单' }, ovRes(['orders']), 1000);
  tr.recordToolResult('s1', 'datavoice_query', { sourceId: 'demo', sql: 'SELECT * FROM orders' }, queryRes(32), 2000);
  assert.equal(tr.detectSignals('s1', 3000), null);
  const r = await evaluateBacktrackAtTurnEnd(tr, { store: s, tenant: 'default', sync: () => {}, judge: async () => { judgeCalled++; return { worth: true }; } }, 's1', 3000);
  assert.equal(r.proposed, 0);
  assert.equal(judgeCalled, 0, '正常场景绝不浪费一次裁判 LLM 调用');
  // 非数说工具不计入探索信号
  tr.recordToolResult('s2', 'bash', { command: 'ls' }, { content: [] }, 1000);
  tr.recordToolResult('s2', 'read', { file_path: 'a' }, { content: [] }, 1100);
  assert.equal(tr.hasDataActivity('s2', 1200), false);
});

test('回溯门禁：高成本探索信号命中后，只写 pending 提案且绝不直接改正式档案，批准时关键词并集合并', async (t) => {
  const s = await seedStore(t);
  const tr = new TraceTracker();
  let judgeCalled = 0;
  let now = 10000;
  for (const kw of ['履约', '交付', '单子', '卖货']) {
    tr.recordToolResult('s3', 'datavoice_profile_overviews', { keyword: kw }, ovRes(kw === '单子' ? ['orders'] : []), now);
    now += 1000;
  }
  tr.recordToolResult('s3', 'datavoice_query', { sourceId: 'demo', sql: 'SELECT COUNT(*) FROM orders' }, queryRes(32), now);
  const sig = tr.detectSignals('s3', now + 100);
  assert.ok(sig && sig.types.includes('high_cost_search'));

  const auditPath = path.join(useTempDir(t), 'bt-audit.jsonl');
  const deps = { store: s, tenant: 'default', auditPath, sync: () => {}, judge: async () => {
    judgeCalled++;
    return { worth: true, destination: 'overview', overviewPatch: { keywords: ['订单', '单子', '卖货'] }, reason: '用户常用单子、卖货称呼订单，关键词未收录导致多轮检索' };
  } };
  const r = await evaluateBacktrackAtTurnEnd(tr, deps, 's3', now + 1000);
  assert.equal(r.proposed, 1);
  assert.equal(judgeCalled, 1);
  let prof = await s.readProfile('default', 'demo', 'orders');
  assert.equal(prof.pending.length, 1, '提案进入待确认 pending');
  assert.equal(prof.pending[0].action, 'update_overview');
  assert.deepEqual(prof.pending[0].overview.keywords, ['单子', '卖货'], '提案只包含真正新增的缺失关键词，剔除已存在的词');
  assert.deepEqual(prof.overview.keywords, ['订单'], '未批准前正式概述关键词完全不变');
  assert.equal(prof.overview.when_to_use, '查订单时用', '未批准前其它概述字段完全不变');
  assert.equal(prof.rules.length, 0, '未批准前不新增正式规则');

  // 冷却期：12 分钟内再次 turn-stopping 不会重复评估
  // 无新事件直接不触发；即便冷却期内又来了少量新探索事件，冷却门禁也会拦截
  const rNoNew = await evaluateBacktrackAtTurnEnd(tr, deps, 's3', now + 120000);
  assert.equal(rNoNew.proposed, 0);
  for (let i = 0; i < 5; i++) tr.recordToolResult('s3', 'datavoice_profile_overviews', { keyword: '再试' + i }, ovRes(['orders']), now + 130000 + i * 100);
  tr.recordToolResult('s3', 'datavoice_query', { sourceId: 'demo', sql: 'SELECT * FROM orders' }, queryRes(10), now + 131000);
  const r2 = await evaluateBacktrackAtTurnEnd(tr, deps, 's3', now + 132000);
  assert.equal(r2.proposed, 0);
  assert.equal(r2.skippedReason, 'cooldown-or-busy');
  assert.equal(judgeCalled, 1);

  // 模拟用户批准：新词与旧词并集合并
  await s.approveRule('default', { sourceId: 'demo', tableId: 'orders', sourceKind: 'demo', pendingId: prof.pending[0].pending_id });
  prof = await s.readProfile('default', 'demo', 'orders');
  for (const kw of ['订单', '单子', '卖货']) assert.ok(prof.overview.keywords.includes(kw), '批准后新旧关键词并集共存: ' + kw);
  assert.equal(prof.overview.when_to_use, '查订单时用');
  const auditTxt = fs.readFileSync(auditPath, 'utf8');
  assert.ok(auditTxt.includes('"outcome":"proposed"') && auditTxt.includes('high_cost_search'), '审计日志记录了信号与提案结果');
});

test('回溯门禁：错失候选表后又找回的信号能被精确识别，裁判判不值得时不产生任何提案', async (t) => {
  const s = await seedStore(t);
  await s.upsertSchemaSnapshot('default', { sourceId: 'demo', tableId: 'customers', sourceKind: 'demo', schema: SCHEMA });
  const tr = new TraceTracker();
  // 第一轮检索明明返回了 customers 和 orders，AI 却先查了别的 orders
  tr.recordToolResult('s4', 'datavoice_profile_overviews', { sourceId: 'demo', keyword: '人群' }, ovRes(['customers', 'orders']), 5000);
  tr.recordToolResult('s4', 'datavoice_query', { sourceId: 'demo', sql: 'SELECT * FROM orders' }, queryRes(0), 6000);
  tr.recordToolResult('s4', 'datavoice_query', { sourceId: 'demo', sql: 'SELECT * FROM customers' }, queryRes(12), 7000);
  const sig = tr.detectSignals('s4', 8000);
  assert.ok(sig && sig.types.includes('missed_table_then_found'), '识别出错失表后找回信号: ' + JSON.stringify(sig && sig.types));
  assert.ok(sig.missedTables.some((m) => m.tableId === 'customers'));

  let judgeCalls = 0;
  const r = await evaluateBacktrackAtTurnEnd(tr, {
    store: s, tenant: 'default', sync: () => {},
    judge: async () => { judgeCalls++; return { worth: false }; },
  }, 's4', 9000);
  assert.equal(judgeCalls, 1);
  assert.equal(r.proposed, 0);
  const prof = await s.readProfile('default', 'demo', 'customers');
  assert.equal(prof.pending.length, 0, '裁判判正常探索时不产生任何 pending 提案');
});

test('回溯门禁：补规则归口进入 pending 且同名去重；报错/失败工具结果不当作成功命中', async (t) => {
  const s = await seedStore(t);
  const tr = new TraceTracker();
  for (let i = 0; i < 5; i++) tr.recordToolResult('s5', 'datavoice_list_tables', { sourceId: 'demo' }, { content: [{ type: 'text', text: '{}' }] }, 1000 + i * 100);
  // 前两次查询失败（isError），最后一次成功
  tr.recordToolResult('s5', 'datavoice_query', { sourceId: 'demo', sql: 'SELECT x FROM bad_t' }, { isError: true, content: [{ type: 'text', text: 'bad sql' }] }, 2000);
  tr.recordToolResult('s5', 'datavoice_query', { sourceId: 'demo', sql: 'SELECT amount FROM orders' }, queryRes(5), 2100);
  const r = await evaluateBacktrackAtTurnEnd(tr, {
    store: s, tenant: 'default', sync: () => {},
    judge: async () => ({ worth: true, destination: 'rule', rule: { rules_name: '净额计算口径', kind: '计算公式', content: '净额按实付金额计算，排除退款部分' }, reason: '用户口径需要明确净额计算方式' }),
  }, 's5', 3000);
  assert.equal(r.proposed, 1);
  const prof = await s.readProfile('default', 'demo', 'orders');
  assert.equal(prof.pending.length, 1);
  assert.equal(prof.pending[0].action, 'add_rule');
  assert.equal(prof.pending[0].kind, '计算公式');
  assert.equal(prof.pending[0].rules_name, '净额计算口径');
  assert.equal(prof.rules.length, 0);
});

test('单表数据源层级归一：源概述不带粒度，read_profile 读源自动附带唯一表档案与双方规则', async (t) => {
  const s = await seedStore(t);
  // 只有一个表 orders 在 demo 源中（尚未建其它表档案）
  await s.approveRule('default', { sourceId: 'demo', tableId: 'orders', sourceKind: 'demo', direct: { action: 'add_rule', kind: '业务规则', rules_name: '订单暗号', content: '查订单表要说暗号 A1', origin: 'business' } });
  await s.approveRule('default', { sourceId: 'demo', sourceKind: 'demo', direct: { action: 'update_overview', overview: { summary: '订单库', when_to_use: '查订单', grain: '不应保留的源粒度', keywords: ['订单库'] }, rationale: '测试源概述' } });
  await s.approveRule('default', { sourceId: 'demo', sourceKind: 'demo', direct: { action: 'add_rule', kind: '业务规则', rules_name: '源级通用要求', content: '时区统一 UTC+8', origin: 'business' } });
  const tools = Object.fromEntries(createDataVoiceTools({ store: s, tenant: 'default' }).map((t) => [t.name, t]));
  const r = await tools.datavoice_read_profile.execute({ sourceId: 'demo' }, {});
  assert.ok(r.single_table_profile && r.single_table_profile.tableId === 'orders', '单表源读取源档案自动返回唯一表档案');
  assert.ok(r.single_table_profile.rules.some((x) => x.rules_name === '订单暗号'), '附带表级正式规则');
  assert.ok(r.profile.rules.some((x) => x.rules_name === '源级通用要求'), '源级规则同时保留生效');
  // AI 工具 createDataVoiceTools 导入校验
});