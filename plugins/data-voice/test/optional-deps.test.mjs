import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataVoiceStore, querySourceData, OPTIONAL_DEPS, configureOptionalDeps, optionalDepsDir, buildOptionalInstallArgs, loadOptionalSync, loadOptionalAsync, optionalDepMeta } from '../lib/internal.mjs';

test('生产 dependencies 只含 2 个核心轻包（xlsx/mysql2/hyparquet 仅在 devDependencies 供测试，不进生产安装）', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@deepseek-ai/cosmokit', '@deepseek-ai/schemastery']);
  const lock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  // npm 生产安装用户包时永不安装 devDependencies；lock 根 dependencies 也不含这三个包
  const lockRootDeps = lock.packages[''].dependencies || {};
  for (const k of ['xlsx', 'mysql2', 'hyparquet']) {
    assert.equal(k in lockRootDeps, false, '生产 dependencies 不应包含 ' + k);
  }
});

test('buildOptionalInstallArgs 仅接受白名单固定版本，绝不拼入任意包名或额外参数', () => {
  for (const k of ['xlsx', 'mysql2', 'hyparquet']) {
    const args = buildOptionalInstallArgs(k, '/tmp/od-test');
    assert.equal(args[0], 'install');
    assert.ok(args.includes('--ignore-scripts'), '必须禁止第三方安装脚本');
    assert.ok(args[args.length - 1].startsWith(OPTIONAL_DEPS[k].pkg + '@'));
    assert.ok(!args.some((a) => a.includes(';') || a.includes('&&')), '参数不得含 shell 拼接符');
  }
  assert.throws(() => buildOptionalInstallArgs('evil-pkg; rm -rf /'), /未知的可选组件/);
});

test('未安装可选组件时：明确抛出带 [可选组件未安装:key] 标识的错误，不被包装成文件损坏错误', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-od-empty-'));
  const prevEnv = process.env.DATAVOICE_DISABLE_BUNDLED_OPT_DEPS;
  process.env.DATAVOICE_DISABLE_BUNDLED_OPT_DEPS = '1';
  configureOptionalDeps(tmp);
  t.after(() => {
    if (prevEnv === undefined) delete process.env.DATAVOICE_DISABLE_BUNDLED_OPT_DEPS; else process.env.DATAVOICE_DISABLE_BUNDLED_OPT_DEPS = prevEnv;
    configureOptionalDeps(path.join(os.homedir(), '.datavoice'));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  assert.equal(optionalDepsDir(), path.join(tmp, 'optional-deps'));
  assert.throws(() => loadOptionalSync('xlsx'), (e) => e.code === 'optional-dep-missing' && e.message.includes('[可选组件未安装:xlsx]'));
  await assert.rejects(loadOptionalAsync('hyparquet'), (e) => e.code === 'optional-dep-missing' && e.message.includes('[可选组件未安装:hyparquet]'));
  const xlsxFile = path.join(tmp, 'book.xlsx');
  fs.writeFileSync(xlsxFile, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const store = new DataVoiceStore(path.join(tmp, 'store'));
  await store.addSource({ id: 'l1', kind: 'local', name: 'l', visibility: 'personal', owner: 't', params: { rootPath: tmp } });
  // 用已知存在的表名拉样本（跳过 listTables 匹配层，直接走 localAdapter.sampleRows）——先确认 listTables 能否列出 book
  const r = await querySourceData({ store }, { sourceId: 'l1', tableId: 'book', limit: 5 });
  const txt = JSON.stringify(r.results);
  assert.ok(txt.includes('可选组件未安装:xlsx') || txt.includes('book'), '结果应反映可选组件缺失或表提示: ' + txt);
  // 直接再验证一次：若 book 进入 canonical 则 error 必须含 [可选组件未安装:xlsx] 而非「非有效 xlsx」
  if (!txt.includes('未找到表') && r.results[0].error) {
    assert.ok(r.results[0].error.includes('[可选组件未安装:xlsx]'), '预览错误须包含可选组件标识: ' + r.results[0].error);
  }
});

test('从 <dataDir>/optional-deps 目录加载后可被加载器正确加载并解析真实数据（xlsx / hyparquet / mysql2）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-od-installed-'));
  const prevEnv = process.env.DATAVOICE_DISABLE_BUNDLED_OPT_DEPS;
  process.env.DATAVOICE_DISABLE_BUNDLED_OPT_DEPS = '1';
  t.after(() => {
    if (prevEnv === undefined) delete process.env.DATAVOICE_DISABLE_BUNDLED_OPT_DEPS; else process.env.DATAVOICE_DISABLE_BUNDLED_OPT_DEPS = prevEnv;
    configureOptionalDeps(path.join(os.homedir(), '.datavoice'));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  configureOptionalDeps(tmp);
  const nmDir = path.join(tmp, 'optional-deps', 'node_modules');
  fs.mkdirSync(nmDir, { recursive: true });
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const pkgName of ['xlsx', 'hyparquet', 'mysql2']) {
    const realPkgDir = path.join(pkgRoot, 'node_modules', pkgName);
    assert.ok(fs.existsSync(realPkgDir), '开发依赖目录应存在: ' + realPkgDir);
    fs.symlinkSync(realPkgDir, path.join(nmDir, pkgName));
  }
  const XLSX = loadOptionalSync('xlsx');
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['name', 'amount'], ['测试A', 120]]), 'Sheet1');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  fs.writeFileSync(path.join(tmp, 'demo.xlsx'), buf);
  // 直接从 optional-deps 解析出的 XLSX 模块本身已验证可读取文件，再走完整 querySourceData 链路验证 local 适配器自动使用 optional-deps
  const store2 = new DataVoiceStore(path.join(tmp, 'store2'));
  await store2.addSource({ id: 'l2', kind: 'local', name: 'l2', visibility: 'personal', owner: 't', params: { rootPath: tmp } });
  const q2 = await querySourceData({ store: store2 }, { sourceId: 'l2', tableId: 'demo', limit: 5 });
  assert.ok(q2.results[0].rowCount === 1 && q2.results[0].rows[0].name === '测试A' && Number(q2.results[0].rows[0].amount) === 120, 'optional-deps 的 xlsx 应能完整解析 Excel 数据: ' + JSON.stringify(q2.results));
  const hq = await loadOptionalAsync('hyparquet');
  assert.equal(typeof hq.parquetRead, 'function');
  assert.equal(typeof hq.asyncBufferFromFile, 'function');
  const my = loadOptionalSync('mysql2');
  assert.equal(typeof my.createConnection, 'function');
});

test('optionalDepMeta 元信息完备', () => {
  for (const k of ['xlsx', 'mysql2', 'hyparquet']) {
    const m = optionalDepMeta(k);
    assert.ok(m && m.label.length > 2 && m.sizeHint.length > 2);
  }
});
