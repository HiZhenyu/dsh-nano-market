import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDataLink, normalizeLarkValue, matrixToSchema, matrixToRows } from '../lib/index.mjs';

test('parseDataLink 识别飞书 wiki/base/sheets 与 Google Sheets，拒绝不支持链接', () => {
  assert.deepEqual(parseDataLink('https://my.feishu.cn/wiki/Nb2twZhNdiqXjykS9fcMsTynDh?from=xxx').urlType, 'wiki');
  assert.deepEqual(parseDataLink('https://my.feishu.cn/wiki/Nb2twZhNdiqXjykS9fcMsTynDh').platform, 'lark');
  const b = parseDataLink('https://xxx.feishu.cn/base/bascnABC123?table=tbl123');
  assert.equal(b.urlType, 'base'); assert.equal(b.token, 'bascnABC123');
  const s = parseDataLink('https://xxx.feishu.cn/sheets/shtcnXYZ?sheet=abc');
  assert.equal(s.urlType, 'sheets'); assert.equal(s.token, 'shtcnXYZ');
  const g = parseDataLink('https://docs.google.com/spreadsheets/d/1AbCdEf/edit#gid=0');
  assert.equal(g.platform, 'gws'); assert.equal(g.token, '1AbCdEf');
  assert.throws(() => parseDataLink('https://example.com/random'), (e) => e.code === 'unsupported-url');
});

test('normalizeLarkValue 飞书富文本/选项数组/时间戳归一', () => {
  assert.equal(normalizeLarkValue([{ text: '华东' }]), '华东');
  assert.equal(normalizeLarkValue([{ text: '标签A' }, { text: '标签B' }]), '标签A标签B');
  assert.equal(normalizeLarkValue({ name: '张三' }), '张三');
  assert.equal(normalizeLarkValue(12.5), 12.5);
});

test('matrixToSchema / matrixToRows 二维表转列类型与对象数组', () => {
  const m = [['城市', '金额', '日期'], ['上海', '120', '2026-01-01'], ['北京', '80', '2026-01-02']];
  const s = matrixToSchema(m);
  assert.deepEqual(s.columns.map(c => c.type), ['string', 'int', 'date']);
  const rows = matrixToRows(m, 10);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]['城市'], '上海');
});


test('matrixToSchema / matrixToRows 剔除表头空且数据全空的占位空列（不生成 列6..列26 假列）', () => {
  const pad = (row) => row.concat(Array(Math.max(0, 26 - row.length)).fill(''));
  const m = [
    pad(['工具', '规格', '进度', '数量', '价格']),
    pad(['刻刀', '5mm', '已购买', '1', '31.11']),
    pad(['螺丝刀', '3mm', '在途', '', '12.5']),
  ];
  const s = matrixToSchema(m);
  assert.deepEqual(s.columns.map(c => c.name), ['工具', '规格', '进度', '数量', '价格']);
  const rows = matrixToRows(m, 10);
  assert.deepEqual(Object.keys(rows[0]), ['工具', '规格', '进度', '数量', '价格']);
  assert.equal(Object.keys(rows[0]).length, 5);
  // 表头为空但数据非空的列仍保留并给占位名
  const m2 = [['名称', ''], ['甲', '99']];
  assert.deepEqual(matrixToSchema(m2).columns.map(c => c.name), ['名称', '列2']);
});
