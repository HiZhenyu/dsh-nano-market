import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataVoiceStore, ensureBuiltinSamplesSeeded, createDataVoiceTools } from '../lib/internal.mjs';

test('预置模拟数据源：生成两个完全不同域的 CSV 文件夹并写齐已生效档案与规则，预置 SQL 可执行，重复运行不覆盖用户改动', async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-bsample-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const store = new DataVoiceStore(d);
  const r1 = await ensureBuiltinSamplesSeeded(store, d, 'default');
  assert.equal(r1.seeded, true);
  assert.deepEqual(r1.sourceIds.slice().sort(), ['builtin-ecommerce', 'builtin-saas']);

  const srcs = await store.listSources();
  const eSrc = srcs.find((s) => s.id === 'builtin-ecommerce');
  const sSrc = srcs.find((s) => s.id === 'builtin-saas');
  assert.ok(eSrc && sSrc, '两个预置源均注册成功');
  assert.equal(eSrc.kind, 'local');
  assert.equal(sSrc.kind, 'local');
  assert.ok(fs.existsSync(eSrc.params.rootPath) && fs.existsSync(sSrc.params.rootPath), '两个本地 CSV 文件夹真实存在');

  const csvLines = (dir, name) => fs.readFileSync(path.join(dir, name + '.csv'), 'utf8').trim().split('\n').length - 1;
  const er = eSrc.params.rootPath, sr = sSrc.params.rootPath;
  assert.equal(csvLines(er, 'orders'), 300);
  assert.equal(csvLines(er, 'customers'), 120);
  assert.equal(csvLines(er, 'sku_products'), 80);
  assert.equal(csvLines(er, 'refunds'), 70);
  assert.equal(csvLines(er, 'transactions'), 260);
  assert.equal(csvLines(er, 'logistics'), 240);
  assert.equal(csvLines(sr, 'accounts'), 100);
  assert.equal(csvLines(sr, 'feature_adoption'), 300);
  assert.equal(csvLines(sr, 'support_tickets'), 200);
  assert.equal(csvLines(sr, 'releases'), 48);
  assert.equal(csvLines(sr, 'incidents'), 36);

  // 表名与主题零交集：绝不两个源都有订单/SKU/顾客
  const eTables = fs.readdirSync(er).map((f) => f.replace(/\.csv$/, '')).sort();
  const sTables = fs.readdirSync(sr).map((f) => f.replace(/\.csv$/, '')).sort();
  const overlap = eTables.filter((x) => sTables.includes(x));
  assert.deepEqual(overlap, [], '两个预置源表名零交集: ' + overlap.join(','));

  // 所有表档案已生效、带粒度、>=3 条正式规则、无 pending；源档案无粒度、>=3 条规则
  for (const [sid, tids] of [['builtin-ecommerce', eTables], ['builtin-saas', sTables]]) {
    const sp = await store.readProfile('default', sid);
    assert.equal(sp.overview_status, 'ready');
    assert.ok(!('grain' in sp.overview));
    assert.ok(sp.rules.length >= 3 && sp.overview.summary.includes('模拟'));
    for (const tid of tids) {
      const p = await store.readProfile('default', sid, tid);
      assert.equal(p.overview_status, 'ready', tid + ' 概述已生效');
      assert.ok(p.overview.grain && p.overview.keywords.length >= 5, tid + ' 粒度与关键词齐全');
      assert.ok(p.rules.length >= 3 && p.pending.length === 0, tid + ' 预写规则齐全且无待审');
      assert.deepEqual(p.rules.map((x) => x.rules_id), p.rules.map((_, i) => i + 1), 'rules_id 从 1 连续');
    }
  }

  // 预置示例 SQL 与跨表 JOIN 真机可跑
  const tools = Object.fromEntries(createDataVoiceTools({ store, tenant: 'default' }).map((x) => [x.name, x]));
  const q1 = await tools.datavoice_query.execute({ sourceId: 'builtin-ecommerce', sql: 'SELECT c.category_l1, SUM(o.quantity) AS qty FROM orders o JOIN sku_products c ON o.sku_id = c.sku_id WHERE o.order_status = \'已完成\' GROUP BY c.category_l1' }, {});
  assert.ok(q1.results[0] && q1.results[0].rowCount > 0 && !q1.results[0].error, '电商跨表 JOIN 可执行: ' + JSON.stringify(q1.results[0]));
  // 跑通预置档案里所有示例 SQL（6 + 5 条示例 SQL 规则全部真机校验）
  for (const [sid, tids] of [['builtin-ecommerce', eTables], ['builtin-saas', sTables]]) {
    for (const tid of tids) {
      const p = await store.readProfile('default', sid, tid);
      for (const r of p.rules.filter((x) => x.sql)) {
        const res = await tools.datavoice_query.execute({ sourceId: sid, sql: r.sql }, {});
        assert.ok(!res.results[0].error, sid + '/' + tid + ' 示例 SQL 执行无报错: ' + res.results[0].error);
      }
    }
  }

  // 二次运行幂等保护：用户删掉 SaaS 预置源、删掉电商某条规则后，重跑 seed 绝不加回/恢复
  await store.removeSource('builtin-saas');
  await store.deleteRule('default', 'builtin-ecommerce', 'orders', '', 1);
  const r2 = await ensureBuiltinSamplesSeeded(store, d, 'default');
  assert.equal(r2.seeded, false);
  const srcs2 = await store.listSources();
  assert.ok(!srcs2.some((s) => s.id === 'builtin-saas'), '用户删除的预置源绝不自动加回');
  const ep2 = await store.readProfile('default', 'builtin-ecommerce', 'orders');
  assert.ok(!ep2.rules.some((x) => x.rules_id === 1), '用户删除的规则绝不自动恢复');
});