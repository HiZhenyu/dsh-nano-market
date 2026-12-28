import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDataVoiceTools } from '../lib/internal.mjs';
import * as internal from '../lib/internal.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readDoc = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');

function tempStore(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-docs-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return new internal.DataVoiceStore(d);
}

test('文档契约防漂移：10 个工具名在 README 与 DESIGN 完整列出且数量一致', (t) => {
  const s = tempStore(t);
  const names = createDataVoiceTools({ store: s, tenant: 'default' }).map((x) => x.name);
  assert.equal(names.length, 10, '代码注册工具数应为 10');
  const readme = readDoc('README.md');
  const design = readDoc('DESIGN.md');
  for (const n of names) {
    assert.ok(readme.includes(n), 'README.md 缺少工具 ' + n);
    assert.ok(design.includes(n), 'DESIGN.md 缺少工具 ' + n);
  }
});

test('文档契约防漂移：handleProfileAction 全部分支与 DESIGN 表格逐一相等（无漏写无死写）', () => {
  const ix = fs.readFileSync(path.join(rootDir, 'src/index.ts'), 'utf8');
  const sIdx = ix.indexOf('const handleProfileAction = async');
  const eIdx = ix.indexOf('未知的数据档案操作 action', sIdx);
  assert.ok(sIdx > 0 && eIdx > sIdx);
  const seg = ix.slice(sIdx, eIdx);
  const codeActions = Array.from(new Set(Array.from(seg.matchAll(/action === '([a-z_]+)'/g)).map((m) => m[1]))).sort();

  const design = readDoc('DESIGN.md');
  const dS = design.indexOf('## 6. 前端面板动作');
  const dE = design.indexOf('其它 volatile 配置字段', dS);
  const dSeg = design.slice(dS, dE);
  const docActions = Array.from(new Set(Array.from(dSeg.matchAll(/^\| `([a-z_]+)` \|/gm)).map((m) => m[1]))).sort();

  assert.deepEqual(docActions, codeActions, 'DESIGN 第 6 节 action 表与 src/index.ts 分支不一致：代码=' + codeActions.join(',') + ' 文档=' + docActions.join(','));
});

test('文档契约防漂移：推荐规则类型与版本环境要求同步；不含已废弃现行口径', () => {
  const pkg = JSON.parse(readDoc('package.json'));
  const readme = readDoc('README.md');
  const designAll = readDoc('DESIGN.md');
  const designCurrent = designAll.split('## 10. 兼容附录')[0];
  const detailZh = readDoc('docs/DETAIL.zh.md');
  const detailEn = readDoc('docs/DETAIL.md');

  const kinds = internal.SUGGESTED_RULE_KINDS || ['业务规则', '计算公式', '枚举场景', '反问规则', '连表规则', '示例 SQL'];
  for (const k of kinds) {
    assert.ok(readme.includes(k), 'README 未提及推荐类型 ' + k);
    assert.ok(designCurrent.includes(k), 'DESIGN 未提及推荐类型 ' + k);
  }
  assert.ok(readme.includes(pkg.version), 'README 版本号与 package.json 不一致');
  assert.ok(readme.includes(pkg.engines.node), 'README 未声明 Node 版本要求 ' + pkg.engines.node);
  for (const dsv of ['0.2.1-rc.4', '0.2.2-0']) assert.ok(readme.includes(dsv), 'README 缺 DSH 版本范围 ' + dsv);

  // 现行使用说明部分绝不出现旧六桶英文 key 或已改名的旧 UI 标题
  for (const [label, txt] of [['README', readme], ['DESIGN现行章节', designCurrent], ['DETAIL.zh', detailZh], ['DETAIL', detailEn]]) {
    for (const bad of ['business_rules', 'example_sql', 'enum_scenarios']) {
      assert.ok(!txt.includes(bad), label + ' 仍残留旧桶 key ' + bad);
    }
  }
  assert.ok(!readme.includes('ask_users'), 'README 仍把旧 ask_users 当作现行 key');
  assert.ok(!designCurrent.includes('ask_users'), 'DESIGN 现行章节仍把旧 ask_users 当作现行 key（只允许出现在兼容附录）');
  for (const [label, txt] of [['README', readme], ['DETAIL.zh', detailZh], ['DETAIL', detailEn]]) {
    assert.ok(!txt.includes('源数据档案') && !txt.includes('待审批提案'), label + ' 仍残留已改名的旧界面标题');
  }
});

test('文档契约防漂移：中英文市场文案结构同构（同数量标题、相近行数）', () => {
  const zh = readDoc('docs/DETAIL.zh.md');
  const en = readDoc('docs/DETAIL.md');
  const zhH2 = zh.split('\n').filter((l) => l.startsWith('## '));
  const enH2 = en.split('\n').filter((l) => l.startsWith('## '));
  assert.equal(zhH2.length, enH2.length, '中英文 DETAIL 二级标题数不一致');
  assert.ok(Math.abs(zh.split('\n').length - en.split('\n').length) <= 4, '中英文 DETAIL 行数差异过大');
  assert.ok(zh.includes('../DESIGN.md') && en.includes('../DESIGN.md'), 'DETAIL 应链接到 DESIGN.md 而不复制参数表');
  // 详情页图文契约：头图与实拍图必须存在于 docs/ 且被中英文 DETAIL 同时引用（防止文案精简时误删图片）
  for (const img of ['preview.svg']) {
    assert.ok(fs.existsSync(path.join(rootDir, 'docs', img)), '详情页图片文件缺失 docs/' + img);
    assert.ok(zh.includes('(' + img + ')'), 'DETAIL.zh.md 缺少图片引用 ' + img);
    assert.ok(en.includes('(' + img + ')'), 'DETAIL.md 缺少图片引用 ' + img);
  }
  assert.ok(!zh.includes('pending_id') && !en.includes('pending_id'), '市场文案不复制字段级技术规范');
});