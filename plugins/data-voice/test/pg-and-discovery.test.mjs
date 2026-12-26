import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getAdapter, parsePgCsv, discoverLocalDatabases } from '../lib/index.mjs';

test('pg: 注册进 DataAdapter 注册表，kind=pg', () => {
  const a = getAdapter('pg');
  assert.equal(a.kind, 'pg');
  assert.equal(a.auth, 'connection-params');
});

test('pg: CSV 解析处理引号内逗号、双引号转义、内嵌换行与 CRLF', () => {
  const text = 'name,desc,extra\r\n"a,b","say ""hi""",1\r\n"line1\nline2",,3\r\n';
  const rows = parsePgCsv(text);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { name: 'a,b', desc: 'say "hi"', extra: '1' });
  assert.equal(rows[1].name, 'line1\nline2');
  assert.equal(rows[1].desc, null);
});

test('local-db discovery: 找到 SQLite 文件并忽略非库文件（不启动 PG）', async () => {
  const d = mkdtempSync(path.join(tmpdir(), 'dv-dbdisc-'));
  try {
    const localDb = path.join(d, 'local-db');
    mkdirSync(localDb);
    writeFileSync(path.join(localDb, 'sales.db'), 'x');
    writeFileSync(path.join(localDb, 'notes.txt'), 'x');
    writeFileSync(path.join(localDb, 'data.csv'), 'id\n1');
    const ws = path.join(d, 'ws');
    mkdirSync(ws);
    writeFileSync(path.join(ws, 'crm.sqlite'), 'x');
    const cands = await discoverLocalDatabases(d, [ws], false);
    const names = cands.filter((c) => c.kind === 'sqlite').map((c) => c.name).sort();
    assert.ok(names.includes('sales'), '应发现 sales.db: ' + JSON.stringify(names));
    assert.ok(names.includes('crm'), '应发现 crm.sqlite: ' + JSON.stringify(names));
    assert.ok(!names.includes('notes') && !names.includes('data'));
    for (const c of cands) {
      if (c.kind === 'sqlite') assert.equal(typeof c.params.dbPath, 'string');
      else assert.equal(c.kind, 'pg');
    }
  } finally { rmSync(d, { recursive: true, force: true }); }
});
