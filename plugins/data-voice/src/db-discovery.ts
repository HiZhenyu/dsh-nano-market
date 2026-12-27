// 本地数据库探测与按需启动：
//   - SQLite：扫描常见目录（~/.datavoice/local-db、Downloads/Desktop/Documents、工作区根目录一层）下的 .db/.sqlite/.sqlite3
//   - PostgreSQL：检测已监听端口（5432/5433/55432/插件实例端口）上的本地实例并列出数据库；
//     若本机有 postgres 二进制（插件 bundle 或 Homebrew）且插件托管集群未运行，则自动 initdb / pg_ctl start 启动后直接列出库。
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { queryPg } from './adapters/pg.js';
import { mysqlAdapter } from './adapters/mysql.js';
import { clickhouseAdapter } from './adapters/clickhouse.js';

const execFileP = promisify(execFile);

export interface DbCandidate {
  id: string;
  kind: 'sqlite' | 'pg' | 'mysql' | 'clickhouse';
  name: string;
  sub: string;
  params: Record<string, string>;
}

function localUser(): string { return process.env.USER || process.env.USERNAME || 'postgres'; }

function pgDirs(dataDir: string): string[] {
  const dirs: string[] = [];
  const walkBins = (dir: string, depth: number) => {
    if (depth < 0 || !existsSync(dir)) return;
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const sub = path.join(dir, e.name);
        if (e.name === 'bin' && existsSync(path.join(sub, 'postgres'))) dirs.push(sub);
        else if (e.name !== 'lib' && e.name !== 'share') walkBins(sub, depth - 1);
      }
    } catch { /* 权限忽略 */ }
  };
  walkBins(path.join(dataDir, 'pg-bundle'), 4);
  for (const prefix of ['/usr/local/opt', '/opt/homebrew/opt']) {
    try { for (const d of readdirSync(prefix)) if (d.startsWith('postgresql')) walkBins(path.join(prefix, d, 'bin'), 1); } catch { }
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const p of pathDirs) if (existsSync(path.join(p, 'postgres'))) dirs.push(p);
  return Array.from(new Set(dirs));
}

function binIn(dirs: string[], name: string): string | null {
  for (const d of dirs) {
    const p = path.join(d, name);
    try { accessSync(p, constants.X_OK); return p; } catch { }
  }
  return null;
}

export function tcpOpen(host: string, port: number, timeoutMs = 350): Promise<boolean> {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const finish = (v: boolean) => { if (done) return; done = true; try { s.destroy(); } catch { } resolve(v); };
    s.setTimeout(timeoutMs);
    s.once('connect', () => finish(true));
    s.once('timeout', () => finish(false));
    s.once('error', () => finish(false));
    s.connect(port, host);
  });
}

async function psqlRaw(_psqlBin: string, user: string, port: number, db: string, sql: string, readOnly = true): Promise<string> {
  return queryPg({ host: '127.0.0.1', port: String(port), user, database: db, password: process.env.PGPASSWORD || '' }, sql, 'plain', readOnly); 
}

/** 确保插件托管的本地 PG 集群在运行（有 postgres 二进制才启动）；返回端口号（未启动则 0）。 */
export async function ensureLocalPgCluster(dataDir: string): Promise<number> {
  const dirs = pgDirs(dataDir);
  const initdb = binIn(dirs, 'initdb');
  const pgCtl = binIn(dirs, 'pg_ctl');
  if (!initdb || !pgCtl) return 0;
  const user = localUser();
  const pgdata = path.join(dataDir, 'pgdata');
  // 从 postmaster.pid 第 4 行读取本集群真实监听端口（绝不硬编码猜测，防止把种子写进用户 5432 真实实例）
  const readRealPort = (): number => {
    try {
      const pidFile = path.join(pgdata, 'postmaster.pid');
      if (!existsSync(pidFile)) return 0;
      const lines = readFileSync(pidFile, 'utf8').split('\n');
      const p = Number(String(lines[3] || '').trim());
      return Number.isFinite(p) && p > 0 ? p : 0;
    } catch { return 0; }
  };
  try {
    let freshlyInitialized = false;
    let running = false;
    try { await execFileP(pgCtl, ['status', '-D', pgdata], { timeout: 5000 }); running = true; } catch { running = false; }
    if (!running) {
      const port = (await tcpOpen('127.0.0.1', 5432, 300)) ? 55432 : 5432;
      if (!existsSync(path.join(pgdata, 'PG_VERSION'))) {
        await mkdir(pgdata, { recursive: true });
        await execFileP(initdb, ['-D', pgdata, '-U', user, '--auth=trust', '--encoding=UTF8', '--locale=C'], { timeout: 90000 });
        freshlyInitialized = true;
      }
      await mkdir(dataDir, { recursive: true });
      const logFile = path.join(dataDir, 'pg.log');
      await execFileP(pgCtl, ['-D', pgdata, '-l', logFile, '-o', '-p ' + port + ' -c listen_addresses=127.0.0.1 -k /tmp', 'start', '-w', '-t', '25'], { timeout: 35000 });
    }
    const port = readRealPort();
    if (!port) return 0;
    if (freshlyInitialized) {
      await seedSampleDatabases(user, port).catch(() => {});
    }
    return port;
  } catch (error) {
    try { process.emitWarning('[data-voice] 本地 PG 自动启动失败: ' + (error as Error).message.slice(0, 200)); } catch { }
    return 0;
  }
}

async function seedSampleDatabases(user: string, port: number): Promise<void> {
  const run = (db: string, sql: string) => psqlRaw('', user, port, db, sql, false);
  await run('postgres', 'CREATE DATABASE sales_dw');
  await run('sales_dw', `
CREATE TABLE regions (region_id INT PRIMARY KEY, region_name TEXT, manager TEXT);
INSERT INTO regions VALUES (1,'华东','林晓'),(2,'华南','陈默'),(3,'华北','赵一鸣'),(4,'西南','何欢');
CREATE TABLE orders (order_id INT PRIMARY KEY, region_id INT, channel TEXT, category TEXT, amount NUMERIC(12,2), profit NUMERIC(12,2), order_date DATE);
INSERT INTO orders
SELECT g, (g % 4) + 1, (ARRAY['线上','门店','经销商'])[g % 3 + 1], (ARRAY['数码','家电','日用'])[g % 3 + 1],
       round((500 + (g % 37) * 123.45)::numeric, 2), round((40 + (g % 29) * 31.7)::numeric, 2),
       ('2026-10-01'::date + (g % 85)) FROM generate_series(1, 500) AS g;
CREATE VIEW monthly_sales AS SELECT to_char(order_date, 'YYYY-MM') AS month, channel, sum(amount) AS revenue, sum(profit) AS profit FROM orders GROUP BY 1, 2;
  `);
  await run('postgres', 'CREATE DATABASE crm_prod');
  await run('crm_prod', `
CREATE TABLE accounts (account_id INT PRIMARY KEY, company TEXT, industry TEXT, tier TEXT, mrr NUMERIC(12,2));
INSERT INTO accounts SELECT g, '企业' || g || '集团', (ARRAY['制造','零售','金融','教育'])[g % 4 + 1], (ARRAY['标准版','专业版','旗舰版'])[g % 3 + 1], 3000 + (g % 20) * 1500 FROM generate_series(1, 80) AS g;
CREATE TABLE renewals (renewal_id INT PRIMARY KEY, account_id INT, due_date DATE, renewed BOOLEAN);
INSERT INTO renewals SELECT g, g, ('2027-01-01'::date + (g % 60)), (g % 4 <> 0) FROM generate_series(1, 80) AS g;
  `);
}

async function scanSqliteDir(dir: string, depth: number, out: Map<string, DbCandidate>, budget: { n: number }): Promise<void> {
  if (depth < 0 || budget.n <= 0) return;
  let entries: import('node:fs').Dirent[] = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (budget.n <= 0) break;
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { await scanSqliteDir(full, depth - 1, out, budget); continue; }
    if (!/\.(db|sqlite|sqlite3)$/i.test(e.name)) continue;
    if (out.has(full)) continue;
    try {
      const st = statSync(full);
      if (!st.isFile() || st.size === 0) continue;
    } catch { continue; }
    budget.n--; // 每个文件消耗预算
    const name = e.name.replace(/\.(db|sqlite|sqlite3)$/i, '');
    out.set(full, { id: 'sqlite:' + full, kind: 'sqlite', name, sub: full, params: { dbPath: full } });
  }
}

export async function discoverLocalDatabases(dataDir: string, workspaceRoots: string[] = [], autoStartPg = false): Promise<DbCandidate[]> {
  const home = os.homedir();
  const out = new Map<string, DbCandidate>();
  const dirs = [path.join(dataDir, 'local-db'), path.join(home, 'Downloads'), path.join(home, 'Desktop'), path.join(home, 'Documents')];
  for (const w of workspaceRoots) dirs.push(w);
  const budget = { n: 40 };
  for (const d of dirs) await scanSqliteDir(d, 1, out, budget);

  // PG：先按需启动插件托管实例（或直接复用已在跑的本地实例）
  const ownedPort = autoStartPg ? await ensureLocalPgCluster(dataDir) : 0;
  const psql = ''; // 查询由 queryPg 统一选择 psql 或 psycopg2
  const user = localUser();
  const ports = Array.from(new Set([ownedPort || 0, 5432, 5433, 55432].filter((p) => p > 0)));
  for (const port of ports) {
    if (!(await tcpOpen('127.0.0.1', port, 300))) continue;
    try {
      const raw = await psqlRaw(psql, user, port, 'postgres', "SELECT datname FROM pg_database WHERE datistemplate=false ORDER BY CASE WHEN datname='postgres' THEN 1 ELSE 0 END, datname", true);
      const names = raw.split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('psql:'));
      for (const db of names.slice(0, 30)) {
        if (db === 'postgres' && names.length > 1) continue;
        const key = 'pg:127.0.0.1:' + port + '/' + db;
        out.set(key, { id: key, kind: 'pg', name: db, sub: '127.0.0.1:' + port + ' · PostgreSQL', params: { host: '127.0.0.1', port: String(port), user, database: db } });
      }
    } catch { /* 未运行/认证失败则跳过该端口 */ }
  }

  // MySQL / MariaDB 自动发现（端口开启才连接，超时 ≤2s，不拖慢扫描）
  for (const port of [3306, 3307, 13306]) {
    if (!(await tcpOpen('127.0.0.1', port, 250))) continue;
    for (const u of Array.from(new Set([localUser(), 'root']))) {
      try {
        const ts = await Promise.race([
          mysqlAdapter.listTables({ id: 'disc', kind: 'mysql', name: 'disc', visibility: 'personal', owner: u, createdAt: '', params: { host: '127.0.0.1', port: String(port), user: u } }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000)),
        ]);
        const dbs = Array.from(new Set(ts.map((t) => String((t.tags || [])[0] || t.tableId.split('.')[0])).filter(Boolean))).slice(0, 15);
        for (const db of dbs) {
          const key = 'mysql:127.0.0.1:' + port + '/' + db;
          out.set(key, { id: key, kind: 'mysql', name: db, sub: '本机 MySQL · ' + port, params: { host: '127.0.0.1', port: String(port), user: u, database: db } });
        }
        break; // 该端口已找到可用账号则不再尝试下一个用户
      } catch { /* 认证失败或无权限：尝试下一个候选账号 */ }
    }
  }
  // ClickHouse 自动发现（8123 端口开启才探测）
  if (await tcpOpen('127.0.0.1', 8123, 250)) {
    try {
      const ts = await Promise.race([
        clickhouseAdapter.listTables({ id: 'chd', kind: 'clickhouse', name: 'chd', visibility: 'personal', owner: 'default', createdAt: '', params: { host: '127.0.0.1', port: '8123', user: 'default' } }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000)),
      ]);
      const dbs = Array.from(new Set(ts.map((t) => t.tableId.split('.')[0]).filter(Boolean))).slice(0, 10);
      for (const db of dbs) {
        const key = 'clickhouse:127.0.0.1:8123/' + db;
        out.set(key, { id: key, kind: 'clickhouse', name: db, sub: '本机 ClickHouse · 8123', params: { host: '127.0.0.1', port: '8123', user: 'default', database: db } });
      }
    } catch { }
  }
  return Array.from(out.values());
}
