// PostgreSQL 只读适配器：通过本机 psql CLI 执行（--csv 输出），零 npm 依赖。
// 安全：PGOPTIONS 强制 default_transaction_read_only=on（服务端拒绝任何写操作）；
// 表名白名单 + 双引号标识符转义；连接参数全部走 env/位置参数（-h/-p/-U/-d 独立 argv，无 shell 拼接）。
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ColumnSchema, SourceConfig, TableRef } from '../types.js';
import { DataVoiceError } from '../types.js';
import type { DataAdapter } from './contract.js';

const execFileP = promisify(execFile);
const MAX_ROWS = 2000;
const TABLE_ID = /^[A-Za-z0-9_.-]+$/;

function findPsql(): string {
  const candidates: string[] = [];
  if (process.env.DATAVOICE_PSQL) candidates.push(process.env.DATAVOICE_PSQL);
  const home = homedir();
  const bundle = path.join(home, '.datavoice', 'pg-bundle');
  candidates.push(path.join(bundle, 'bin', 'psql'));
  try {
    for (const sub of readdirSync(bundle)) candidates.push(path.join(bundle, sub, 'bin', 'psql'));
  } catch { /* 目录不存在 */ }
  candidates.push(
    '/usr/local/bin/psql', '/opt/homebrew/bin/psql', '/usr/bin/psql',
    '/usr/local/opt/postgresql@16/bin/psql', '/usr/local/opt/postgresql@15/bin/psql', '/usr/local/opt/postgresql@14/bin/psql',
    '/opt/homebrew/opt/postgresql@16/bin/psql', '/opt/homebrew/opt/postgresql@15/bin/psql',
  );
  for (const c of candidates) { try { accessSync(c, constants.X_OK); return c; } catch { } }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(dir, 'psql');
    try { accessSync(p, constants.X_OK); return p; } catch { }
  }
  return null as unknown as string; // 本机无 psql 可执行文件
}

function pgCliScript(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url)); // <pkg>/lib 或打包后位置
    const cand = path.resolve(here, '..', 'scripts', 'pg-cli.py');
    accessSync(cand, constants.R_OK);
    return cand;
  } catch {
    return path.join(homedir(), '.datavoice', 'pg-cli.py');
  }
}

function runPythonStdin(args: string[], sql: string, env: Record<string, string | undefined>, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { } }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else { const e = new Error(err.trim() || ('python exit ' + code)); (e as Error & { stderr?: string }).stderr = err; reject(e); }
    });
    try { child.stdin.end(sql, 'utf8'); } catch (e) { clearTimeout(timer); reject(e); }
  });
}

/** 统一 PG 查询：本机有 psql 用 psql（--csv / -At），没有则用随包 pg-cli.py（psycopg2）。 */
export async function queryPg(conn: PgConn, sql: string, mode: 'csv' | 'plain', readOnly: boolean, timeoutMs = 30000): Promise<string> {
  const psql = findPsql();
  const dataDir = process.env.DATAVOICE_DATA_DIR || path.join(homedir(), '.datavoice');
  const pyPath = [path.join(dataDir, 'py-pg'), process.env.PYTHONPATH || ''].filter(Boolean).join(path.delimiter);
  const env = { ...process.env, PGPASSWORD: conn.password, PYTHONPATH: pyPath, ...(readOnly ? { PGOPTIONS: '-c default_transaction_read_only=on' } : {}) };
  try {
    if (psql) {
      const args = ['-X', '-w', '-h', conn.host, '-p', conn.port, '-U', conn.user, '-d', conn.database,
        '-v', 'ON_ERROR_STOP=1', ...(mode === 'csv' ? ['--csv'] : ['-A', '-t']), '-c', sql];
      const { stdout } = await execFileP(psql, args, { env: { ...env, PGCONNECT_TIMEOUT: '5' }, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
      return stdout;
    }
    const args = [pgCliScript(), '--host', conn.host, '--port', conn.port, '--user', conn.user, '--db', conn.database,
      '--mode', mode, ...(readOnly ? ['--readonly'] : []), '--max-rows', String(MAX_ROWS)];
    const stdout = await runPythonStdin(args, sql, env, timeoutMs);
    return mode === 'csv' && !stdout.trim() ? ' ' : stdout;
  } catch (error) {
    const e = error as { stderr?: string; message?: string; code?: number };
    const detail = (e.stderr || e.message || 'PG 查询失败').trim().split('\n')[0];
    throw new DataVoiceError('pg-error', 'PostgreSQL 连接/查询失败: ' + detail);
  }
}

export interface PgConn { host: string; port: string; user: string; database: string; password: string; }

export function pgConnOf(cfg: SourceConfig): PgConn {
  const p = cfg?.params || {};
  return {
    host: String(p.host || '127.0.0.1'),
    port: String(p.port || '5432'),
    user: String(p.user || p.username || process.env.USER || process.env.USERNAME || 'postgres'),
    database: String(p.database || p.dbName || p.db || 'postgres'),
    password: String(p.password || ''),
  };
}

export async function runPsql(conn: PgConn, sql: string, csv = true, timeoutMs = 30000): Promise<string> {
  return queryPg(conn, sql, csv ? 'csv' : 'plain', true, timeoutMs);
}

/** 解析 psql --csv 输出（RFC4180：双引号包裹、内部双引号翻倍、允许字段内换行）。 */
export function parseCsv(text: string): Array<Record<string, string | null>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQ = false;
  let dirty = false;
  const s = text.replace(/\r\n/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += ch;
    } else if (ch === '"' && field === '') { inQ = true; dirty = true; }
    else if (ch === ',') { row.push(dirty ? field : (field === '' ? '' : field)); field = ''; dirty = false; }
    else if (ch === '\n') { if (field !== '' || row.length > 0 || dirty) { row.push(field); rows.push(row); } row = []; field = ''; dirty = false; }
    else field += ch;
  }
  if (field !== '' || row.length > 0 || dirty) { row.push(field); rows.push(row); }
  if (rows.length === 0) return [];
  const header = rows[0];
  return rows.slice(1).map((r) => {
    const o: Record<string, string | null> = {};
    header.forEach((k, i) => { o[k] = r[i] === undefined || r[i] === '' ? null : r[i]; });
    return o;
  });
}

function identPart(name: string): string {
  return '"' + name.split('"').join('""') + '"';
}
function fullIdent(tableId: string): string {
  if (!TABLE_ID.test(tableId) || tableId.includes('..')) throw new DataVoiceError('bad-table', 'tableId 不合法: ' + JSON.stringify(tableId));
  return tableId.split('.').map(identPart).join('.');
}
function lit(s: string): string { return "'" + s.replace(/'/g, "''") + "'"; }

const pgAdapter: DataAdapter = {
  kind: 'pg',
  auth: 'connection-params',
  prerequisites: [{ name: 'psql 或 psycopg2', check: 'psql --version', guide: '推荐安装 psql 客户端；若本机无 psql，插件自动使用 python3 + psycopg2（pip install psycopg2-binary）' }],
  async listTables(cfg: SourceConfig): Promise<TableRef[]> {
    const sql = "SELECT table_schema, table_name FROM information_schema.tables WHERE table_type='BASE TABLE' AND table_schema NOT IN ('pg_catalog','information_schema') ORDER BY table_schema, table_name LIMIT 2000";
    const out = await runPsql(pgConnOf(cfg), sql);
    return parseCsv(out).map((r) => {
      const schema = String(r.table_schema || 'public');
      const name = String(r.table_name || '');
      const tid = schema === 'public' ? name : schema + '.' + name;
      return { sourceId: cfg.id, tableId: tid, displayName: tid, tags: [] };
    });
  },
  async describeSchema(cfg: SourceConfig, tableId: string): Promise<ColumnSchema> {
    fullIdent(tableId);
    const parts = tableId.split('.');
    const table = parts[parts.length - 1];
    const schema = parts.length > 1 ? parts[parts.length - 2] : 'public';
    const sql = "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema=" + lit(schema) + " AND table_name=" + lit(table) + " ORDER BY ordinal_position";
    const conn = pgConnOf(cfg);
    const cols = parseCsv(await runPsql(conn, sql));
    let probe: Array<Record<string, string | null>> = [];
    try { probe = parseCsv(await runPsql(conn, 'SELECT * FROM ' + fullIdent(tableId) + ' LIMIT 5')); } catch { probe = []; }
    return {
      columns: cols.map((c) => {
        const name = String(c.column_name);
        const sample = probe.map((r) => r[name]).find((v) => v !== null && v !== undefined);
        return { name, type: String(c.data_type || 'text'), nullable: c.is_nullable !== 'NO', ...(sample !== undefined ? { sample: String(sample) } : {}) };
      }),
      probedAt: new Date().toISOString(),
    };
  },
  async sampleRows(cfg: SourceConfig, tableId: string, n: number): Promise<Record<string, unknown>[]> {
    if (!Number.isFinite(n) || n <= 0) return [];
    const limit = Math.min(Math.trunc(n), MAX_ROWS);
    const rows = parseCsv(await runPsql(pgConnOf(cfg), 'SELECT * FROM ' + fullIdent(tableId) + ' LIMIT ' + limit));
    return rows.map((r) => r as Record<string, unknown>);
  },
};

export { pgAdapter };
export default pgAdapter;
