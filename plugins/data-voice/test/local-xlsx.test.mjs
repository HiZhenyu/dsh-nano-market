import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getAdapter, DataVoiceStore } from '../lib/index.mjs';

const require = createRequire(import.meta.url);
const XLSX = require('xlsx');

test('local: .xlsx 入表清单、首表类型推断与 sampleRows 取值', async () => {
  const d = mkdtempSync(path.join(tmpdir(), 'dv-xlsx-'));
  try {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([['商品','数量','日期','单价'],['苹果',10,'2026-01-02',3.5],['香蕉',20,'2026-01-03',2.8]]);
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    XLSX.writeFile(wb, path.join(d, '水果销量.xlsx'));
    writeFileSync(path.join(d, '备注.txt'), '非表文件');
    const cfg = { id: 'lx', kind: 'local', name: 'lx', visibility: 'personal', owner: 't', params: { rootPath: d }, createdAt: '' };
    const a = getAdapter('local');
    const refs = await a.listTables(cfg);
    assert.deepEqual(refs.map((r) => r.tableId), ['水果销量']);
    const schema = await a.describeSchema(cfg, '水果销量');
    const byName = Object.fromEntries(schema.columns.map((c) => [c.name, c]));
    assert.equal(byName['数量'].type, 'int');
    assert.equal(byName['单价'].type, 'float');
    assert.equal(byName['日期'].type, 'date');
    const rows = await a.sampleRows(cfg, '水果销量', 5);
    assert.equal(rows.length, 2);
    assert.equal(Number(rows[0]['数量']), 10);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('local: UTF-8 BOM CSV 首列表头无 BOM 前缀', async () => {
  const d = mkdtempSync(path.join(tmpdir(), 'dv-bom-'));
  try {
    writeFileSync(path.join(d, 'bom.csv'), '\uFEFF订单号,金额\nA1,100\n', 'utf8');
    const cfg = { id: 'lb', kind: 'local', name: 'lb', visibility: 'personal', owner: 't', params: { rootPath: d }, createdAt: '' };
    const schema = await getAdapter('local').describeSchema(cfg, 'bom');
    assert.deepEqual(schema.columns.map((c) => c.name), ['订单号', '金额']);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('store: 中文 tableId 可写读档案，路径逃逸仍被拒', async () => {
  const d = mkdtempSync(path.join(tmpdir(), 'dv-cn-'));
  try {
    const store = new DataVoiceStore(d);
    const doc = { source: 'desktop-samples', table: '销售订单明细', updatedAt: new Date().toISOString(), tags: [], access: 'local', freshness: new Date().toISOString(), rules: [] };
    await store.writeProfile('default', doc);
    const got = await store.readProfile('default', 'desktop-samples', '销售订单明细');
    assert.equal(got.table, '销售订单明细');
    await assert.rejects(() => store.readProfile('default', 'desktop-samples', '../escape'), (e) => e.code === 'bad-id');
  } finally { rmSync(d, { recursive: true, force: true }); }
});
