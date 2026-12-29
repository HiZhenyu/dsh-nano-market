import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { assertReadOnlySql, wrapSqlWithLimit, qualifyBareTablesInSql, candidatePreviewKey, querySourceData, createDataVoiceTools, DataVoiceStore } from '../lib/internal.mjs';
import * as pluginMod from '../lib/index.mjs';

test('SQL 只读防线按方言加固：PG 拒反斜杠/美元引用/未闭合/嵌套注释/SET；MySQL 拒 # 与可执行注释', () => {
  const BS = String.fromCharCode(92);
  const Q = String.fromCharCode(39);
  const commonBad = [
    'SELECT ' + Q + 'a' + BS + Q + ' ; DROP TABLE users; -- ' + Q,
    "SELECT 'a' ; SET transaction_read_only=off; DELETE FROM t; -- '",
    'SELECT $tag$ x $tag$ ; DROP TABLE t; -- $tag$',
    "SELECT 'unclosed string with DROP TABLE inside",
    "SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */",
    'SELECT 1 /* outer /* ; */ DROP TABLE t */',
    "SELECT 1 -- note\n; DELETE FROM users",
  ];
  for (const sql of commonBad) {
    assert.throws(() => assertReadOnlySql(sql, 'pg'), (e) => e.code === 'bad-sql', 'pg 应拒绝: ' + sql);
    assert.throws(() => assertReadOnlySql(sql, 'mysql'), (e) => e.code === 'bad-sql', 'mysql 应拒绝: ' + sql);
  }
  const mysqlOnly = "SELECT 1 #" + Q + "\n INTO OUTFILE " + Q + "/tmp/x" + Q + " -- " + Q;
  assert.throws(() => assertReadOnlySql(mysqlOnly, 'mysql'), (e) => e.code === 'bad-sql', 'mysql # 注释逃逸必须拒绝');
  // 合法只读 SQL 不应误伤
  for (const sql of ["SELECT 'DELETE FROM users; DROP TABLE x' AS note", 'SELECT 1 AS ok;', 'SELECT COUNT(*) FROM `proj.ds.t$20260101`', 'WITH a AS (SELECT 1 AS x) SELECT x FROM a']) {
    assert.doesNotThrow(() => assertReadOnlySql(sql), '合法 SQL 不应被误杀: ' + sql);
  }
});

test('wrapSqlWithLimit 处理尾注释与内层 LIMIT 后生成的 SQL 可被 SQLite 真实执行且行数受限正确', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE items (n INTEGER); INSERT INTO items VALUES (1),(2),(3),(4),(5);');
  const cases = [
    { sql: 'SELECT * FROM items -- tail comment', expect: 2 },
    { sql: 'WITH a AS (SELECT n FROM items LIMIT 3) SELECT * FROM a -- tail', expect: 2 },
    { sql: 'WITH a AS (SELECT n FROM items LIMIT 3) SELECT * FROM a', expect: 2 },
    { sql: 'WITH a AS (SELECT n FROM items) SELECT * FROM a LIMIT 4', expect: 2 },
    { sql: 'SELECT * FROM (SELECT n FROM items) AS sub LIMIT 1', expect: 1 },
  ];
  for (const c of cases) {
    const clean = assertReadOnlySql(c.sql, 'sqlite');
    const rows = db.prepare(wrapSqlWithLimit(clean, 2, 'sqlite')).all();
    assert.equal(rows.length, c.expect, '执行应返回 ' + c.expect + ' 行');
  }
  db.close();
});

test('qualifyBareTablesInSql 不误改 CTE/双引号字符串/表函数/普通逗号，支持 ClickHouse 双引号表名与 FROM 首表补全', () => {
  const bt = String.fromCharCode(96);
  const cfg = { id: 'b', kind: 'bq', name: 'b', visibility: 'personal', owner: 't', params: { dataset: 'ds' }, createdAt: '' };
  const out = qualifyBareTablesInSql("SELECT * FROM orders -- join x\nWHERE note = 'from y'", cfg, {});
  assert.ok(out.includes("'from y'") && out.includes('-- join x'));
  assert.ok(out.includes('FROM ' + bt + 'ds.orders' + bt));
  const chOut = qualifyBareTablesInSql('SELECT * FROM orders JOIN "ref_tbl" ON orders.id = ref_tbl.id', { ...cfg, kind: 'clickhouse', params: { database: 'ds' } }, {});
  assert.ok(chOut.includes('JOIN ' + bt + 'ds' + bt + '.' + bt + 'ref_tbl' + bt), 'CH 双引号表名补全: ' + chOut);
  assert.equal(qualifyBareTablesInSql('SELECT "from x" FROM orders', cfg, {}), 'SELECT "from x" FROM ' + bt + 'ds.orders' + bt);
  assert.equal(qualifyBareTablesInSql('SELECT * FROM UNNEST([1,2]) AS x', cfg, {}), 'SELECT * FROM UNNEST([1,2]) AS x');
  assert.equal(qualifyBareTablesInSql('WITH orders AS (SELECT 1 AS x) SELECT * FROM orders', cfg, {}), 'WITH orders AS (SELECT 1 AS x) SELECT * FROM orders');
});

test('路径穿越与软链接越界双重硬拦截：本地源不可读取源目录之外的 CSV', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-sec-trav-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'root');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'ok.csv'), 'a\n1\n');
  fs.writeFileSync(path.join(tmp, 'secret.csv'), 'secret_col\nTOP_SECRET_LEAK\n');
  fs.symlinkSync(path.join(tmp), path.join(root, 'escape_link'));
  const store = new DataVoiceStore(path.join(tmp, 'data'));
  await store.addSource({ id: 'loc1', kind: 'local', name: 'loc1', visibility: 'personal', owner: 't', params: { rootPath: root } });
  for (const bad of ['..__secret', '/tmp/x', 'escape_link__secret']) {
    const r = await querySourceData({ store }, { sourceId: 'loc1', tableId: bad, limit: 5 });
    assert.ok(!JSON.stringify(r).includes('TOP_SECRET_LEAK'), '不可泄露越界文件: ' + bad);
  }
  const okR = await querySourceData({ store }, { sourceId: 'loc1', tableId: 'ok', limit: 5 });
  assert.equal(okR.results[0].rowCount, 1);
});

test('密码防泄露与脱敏粒度：list_sources 不含密码但保留 spreadsheetToken 等业务字段', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-pw-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new DataVoiceStore(dir);
  await store.addSource({ id: 'pgx', kind: 'mysql', name: 'pgx', visibility: 'personal', owner: 't', params: { host: 'h', password: 'SUPER_SECRET_PW', spreadsheetToken: 'shtok_doc_id', user: 'root' } });
  const tools = createDataVoiceTools({ store, tenant: 'default' });
  const out = await tools.find((d) => d.name === 'datavoice_list_sources').execute({});
  assert.ok(!JSON.stringify(out).includes('SUPER_SECRET_PW'));
  assert.equal(out[0].params.spreadsheetToken, 'shtok_doc_id', '文档标识 token 不应被误过滤');
  assert.ok(!candidatePreviewKey('mysql', { host: 'h', password: 'SUPER_SECRET_PW' }).includes('SUPER_SECRET_PW'));
});

test('computeBrowseLayout 在整数与小数偏好下均不跌破最小列宽', () => {
  const src = fs.readFileSync(new URL('../client-src/client.js', import.meta.url), 'utf8');
  const s0 = src.indexOf('/* PURE_FACET_UTILS_START */');
  const s1 = src.indexOf('/* PURE_FACET_UTILS_END */');
  assert.ok(s0 >= 0 && s1 > s0, 'PURE_FACET_UTILS 切分标记必须存在');
  const ctx = {}; vm.createContext(ctx);
  vm.runInContext(src.slice(s0, s1) + ';this.fn = computeBrowseLayout;', ctx);
  for (const p of [{ facet: 164, src: 252, tbl: 220 }, { facet: 230, src: 360, tbl: 330 }, { facet: 164.4, src: 252.5, tbl: 220.6 }]) {
    for (const w of [600, 782, 1060, 1200]) {
      const r = ctx.fn(w, p);
      assert.ok(r.tbl >= 180, 'tbl>=180: ' + JSON.stringify(r));
      assert.ok(r.src >= 196, 'src>=196');
    }
  }
});

test('autoStartLocalPg 配置默认 false（低侵入默认不自动启动本地 PG）', () => {
  assert.equal(pluginMod.Config({}).autoStartLocalPg, false);
});

test('R2 对抗回归：PG 的 # 运算符绝不被当注释吞行，MySQL --1 非注释绕过被拦截', () => {
  const Q = String.fromCharCode(39);
  assert.doesNotThrow(() => assertReadOnlySql("SELECT data #>> '{a}' FROM t LIMIT 5", 'pg'), 'PG 合法 JSON #>> 查询必须放行');
  assert.throws(() => assertReadOnlySql('WITH x AS (SELECT 1) SELECT 1 # 2; COMMIT; SET transaction_read_only=off; DELETE FROM t; -- x', 'pg'), (e) => e.code === 'bad-sql', 'PG # 后夹带分号写操作必须拦截');
  assert.throws(() => assertReadOnlySql('SELECT "LIMIT 5", 1 --1 INTO OUTFILE ' + Q + '/tmp/x' + Q, 'mysql'), (e) => e.code === 'bad-sql', 'MySQL --1 非注释绕过必须拦截');
  assert.doesNotThrow(() => assertReadOnlySql('SELECT 1 # normal mysql comment\n', 'mysql'));
});

test('R2 对抗回归：wrapSqlWithLimit 不改双引号内 LIMIT、正确处理逗号分页与 LIMIT ALL', () => {
  const w1 = wrapSqlWithLimit('SELECT "LIMIT 100000" AS x', 50);
  assert.ok(w1.includes('"LIMIT 100000"'), '双引号内容原样保留: ' + w1);
  assert.ok(w1.includes('LIMIT 50'));
  assert.equal(wrapSqlWithLimit('SELECT * FROM t LIMIT 10, 20', 50, 'mysql'), 'SELECT * FROM t LIMIT 10, 20');
  assert.equal(wrapSqlWithLimit('SELECT * FROM t LIMIT 10, 200', 50, 'mysql'), 'SELECT * FROM t LIMIT 10, 50');
  assert.equal(wrapSqlWithLimit('WITH c AS (SELECT 1) SELECT * FROM c LIMIT ALL', 50), 'WITH c AS (SELECT 1) SELECT * FROM c LIMIT ALL');
  assert.doesNotThrow(() => assertReadOnlySql("SELECT data #>> '{a}' FROM t LIMIT 5", 'pg'));
});

test('R2 对抗回归：qualifyBareTablesInSql 支持带引号/带列清单 CTE 不误改，且不污染标量子查询后的 SELECT 列', () => {
  const bt = String.fromCharCode(96);
  const cfg = { id: 'b', kind: 'bq', name: 'b', visibility: 'personal', owner: 't', params: { dataset: 'ds' }, createdAt: '' };
  assert.equal(qualifyBareTablesInSql('WITH ' + bt + 'orders' + bt + ' AS (SELECT 1) SELECT * FROM orders', cfg, {}), 'WITH ' + bt + 'orders' + bt + ' AS (SELECT 1) SELECT * FROM orders');
  assert.equal(qualifyBareTablesInSql('WITH orders(id) AS (SELECT 1) SELECT * FROM orders', cfg, {}), 'WITH orders(id) AS (SELECT 1) SELECT * FROM orders');
  assert.equal(qualifyBareTablesInSql('WITH "orders" AS (SELECT 1) SELECT * FROM orders', cfg, {}), 'WITH "orders" AS (SELECT 1) SELECT * FROM orders');
  const sub = qualifyBareTablesInSql('SELECT (SELECT 1 FROM u) AS a, x FROM t', cfg, {});
  assert.ok(sub.includes('FROM ' + bt + 'ds.u' + bt), '子查询 FROM u 正常补全: ' + sub);
  assert.ok(sub.includes('AS a, x FROM ' + bt + 'ds.t' + bt), 'SELECT 列表中的列名绝不加表前缀: ' + sub);
});
