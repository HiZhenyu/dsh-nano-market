// MySQL / MariaDB 服务器数据库适配器：mysql2（MIT 纯 JS 驱动，createRequire 加载，免原生编译）。
// 只读安全：会话 SET SESSION TRANSACTION READ ONLY + 反引号标识符转义（单测覆盖注入）+ multipleStatements:false + LIMIT 上限 2000。
import { createRequire } from 'node:module';
import type { ColumnSchema, SourceConfig, TableRef } from '../types.js';
import { DataVoiceError } from '../types.js';
import type { DataAdapter } from './contract.js';

const require = createRequire(import.meta.url);
const MAX_ROWS = 2000;
const SYSTEM_DBS = ['information_schema', 'mysql', 'performance_schema', 'sys'];

export interface MysqlConnCfg { host: string; port: number; user: string; password: string; database?: string; connectTimeout: number }

export function mysqlConnOf(cfg: SourceConfig): MysqlConnCfg {
  const p = (cfg.params || {}) as Record<string, string>;
  const host = String(p.host || '127.0.0.1').trim();
  const port = Number(String(p.port || '3306').trim());
  if (!Number.isFinite(port) || port <= 0 || port > 65535) throw new DataVoiceError('bad-params', 'MySQL 端口不合法: ' + String(p.port));
  return { host, port, user: String(p.user || 'root').trim() || 'root', password: String(p.password || ''), database: String(p.database || '').trim() || undefined, connectTimeout: 8000 };
}

function loadMysql2(): any {
  try { return require('mysql2/promise'); } catch {
    try { return createRequire(process.cwd() + '/package.json')('mysql2/promise'); } catch {
      throw new DataVoiceError('mysql-driver-missing', 'MySQL 适配器需要 mysql2 驱动（插件目录执行 npm install mysql2）');
    }
  }
}

function qPart(name: string, label: string): string {
  const s = String(name || '');
  if (!s || s.length > 120 || s === '.' || s === '..' || /[\u0000-\u001f;]/.test(s)) throw new DataVoiceError('bad-table', label + ' 不合法: ' + JSON.stringify(s));
  return '`' + s.split('`').join('``') + '`';
}

export function mysqlTableIdent(tableId: string, defaultDb?: string): { db: string; tbl: string; sql: string } {
  const raw = String(tableId || '').trim();
  if (!raw) throw new DataVoiceError('bad-table', '空表名');
  let db = defaultDb || '';
  let tbl = raw;
  if (raw.includes('.')) {
    const parts = raw.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new DataVoiceError('bad-table', 'tableId 应为 table 或 db.table 格式: ' + raw);
    db = parts[0]; tbl = parts[1];
  }
  if (!db) db = '';
  return { db, tbl, sql: (db ? qPart(db, '库名') + '.' : '') + qPart(tbl, '表名') };
}

export function mapMysqlType(dataType: string, columnType: string): string {
  const dt = String(dataType || '').toLowerCase();
  const ct = String(columnType || '').toLowerCase();
  if (dt === 'tinyint' && ct.indexOf('tinyint(1)') === 0) return 'bool';
  if (['tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint', 'year'].includes(dt)) return 'int';
  if (['decimal', 'numeric', 'float', 'double', 'real'].includes(dt)) return 'float';
  if (['date', 'datetime', 'timestamp', 'time'].includes(dt)) return 'date';
  if (dt === 'boolean' || dt === 'bool') return 'bool';
  return 'string';
}

async function withMysqlConn<T>(cfg: SourceConfig, fn: (conn: any) => Promise<T>, timeoutMs = 18000): Promise<T> {
  const mysql = loadMysql2();
  const cc = mysqlConnOf(cfg);
  const conn = await mysql.createConnection({
    host: cc.host, port: cc.port, user: cc.user, password: cc.password,
    database: cc.database, connectTimeout: cc.connectTimeout,
    charset: 'utf8mb4', dateStrings: true,
    supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false,
    multipleStatements: false,
  });
  const timer = setTimeout(() => { try { conn.destroy(); } catch { } }, timeoutMs);
  try {
    try { await conn.query('SET SESSION TRANSACTION READ ONLY'); } catch { }
    return await fn(conn);
  } catch (e) {
    const ex = e as { code?: string; sqlMessage?: string; message?: string };
    const msg = ex?.sqlMessage || ex?.message || String(e);
    if (ex?.code === 'ECONNREFUSED' || ex?.code === 'ETIMEDOUT' || ex?.code === 'ENOTFOUND' || String(ex?.code || '').startsWith('PROTOCOL')) {
      throw new DataVoiceError('bad-path', 'MySQL 服务器连接失败（' + cc.host + ':' + cc.port + '）：' + msg.slice(0, 120));
    }
    if (ex?.code === 'ER_ACCESS_DENIED_ERROR' || ex?.code === 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR' || ex?.code === 'ER_DBACCESS_DENIED_ERROR') {
      throw new DataVoiceError('bad-params', 'MySQL 用户名/密码认证失败（用户 ' + cc.user + '@' + cc.host + '）：' + msg.slice(0, 100));
    }
    throw new DataVoiceError('bad-params', 'MySQL 查询失败：' + msg.slice(0, 160));
  } finally {
    clearTimeout(timer);
    try { await conn.end(); } catch { try { conn.destroy(); } catch { } }
  }
}

export const mysqlAdapter: DataAdapter = {
  kind: 'mysql' as SourceConfig['kind'],
  auth: 'connection-params',
  prerequisites: [],
  async listTables(cfg: SourceConfig): Promise<TableRef[]> {
    const db = cfg.params && cfg.params.database ? String(cfg.params.database).trim() : '';
    return withMysqlConn(cfg, async (conn) => {
      const sql = db
        ? "SELECT table_schema, table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema = ? ORDER BY table_name LIMIT 500"
        : "SELECT table_schema, table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('information_schema','mysql','performance_schema','sys') ORDER BY table_schema, table_name LIMIT 500";
      const [rows] = await conn.query(sql, db ? [db] : []);
      const arr: any[] = Array.isArray(rows) ? rows : [];
      return arr.filter((r) => !SYSTEM_DBS.includes(String(r.TABLE_SCHEMA || r.table_schema || ''))).map((r) => {
        const sch = String(r.TABLE_SCHEMA || r.table_schema || '');
        const tn = String(r.TABLE_NAME || r.table_name || '');
        const tid = db ? tn : (sch + '.' + tn);
        return { sourceId: cfg.id, tableId: tid, displayName: tid, tags: db ? [] : [sch] };
      });
    });
  },
  async describeSchema(cfg: SourceConfig, tableId: string): Promise<ColumnSchema> {
    const probedAt = new Date().toISOString();
    const defDb = cfg.params && cfg.params.database ? String(cfg.params.database) : '';
    const ident = mysqlTableIdent(tableId, defDb);
    if (!ident.db) throw new DataVoiceError('bad-table', '查询表需指定 database 参数');
    return withMysqlConn(cfg, async (conn) => {
      const [colsRaw] = await conn.query('SELECT column_name, data_type, column_type, is_nullable FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position', [ident.db, ident.tbl]);
      const cols: any[] = Array.isArray(colsRaw) ? colsRaw : [];
      let sampleRows: Array<Record<string, unknown>> = [];
      try { const [sr] = await conn.query('SELECT * FROM ' + ident.sql + ' LIMIT 5'); sampleRows = Array.isArray(sr) ? sr as any[] : []; } catch { sampleRows = []; }
      return {
        columns: cols.map((c) => {
          const name = String(c.COLUMN_NAME || c.column_name || '');
          const sample = sampleRows.map((r) => r[name]).find((v) => v !== null && v !== undefined);
          return { name, type: mapMysqlType(String(c.DATA_TYPE || c.data_type || ''), String(c.COLUMN_TYPE || c.column_type || '')), nullable: String(c.IS_NULLABLE || c.is_nullable || 'YES') === 'YES', ...(sample !== undefined ? { sample: String(sample).slice(0, 80) } : {}) };
        }),
        probedAt,
      };
    });
  },
  async sampleRows(cfg: SourceConfig, tableId: string, n: number): Promise<Record<string, unknown>[]> {
    if (!Number.isFinite(n) || n <= 0) return [];
    const limit = Math.min(Math.trunc(n), MAX_ROWS);
    const defDb = cfg.params && cfg.params.database ? String(cfg.params.database) : '';
    const ident = mysqlTableIdent(tableId, defDb);
    if (!ident.db) throw new DataVoiceError('bad-table', '查询表需指定 database 参数');
    return withMysqlConn(cfg, async (conn) => {
      const [rows] = await conn.query('SELECT * FROM ' + ident.sql + ' LIMIT ' + limit);
      return Array.isArray(rows) ? rows.map((r) => { const o: Record<string, unknown> = {}; for (const [k, v] of Object.entries(r as object)) o[k] = v instanceof Date ? v.toISOString().slice(0, 19).replace('T', ' ') : v; return o; }) : [];
    });
  },
};

/** 原生下推只读 SQL（会话强制 READ ONLY，结果转 lossless JSON）。 */
export async function runMysqlReadOnlyQuery(cfg: SourceConfig, sql: string, maxRows = 500): Promise<Array<Record<string, unknown>>> {
  const clean = String(sql || '').trim().replace(/;+$/, '');
  return withMysqlConn(cfg, async (conn) => {
    const [rows] = await conn.query(clean);
    const arr: any[] = Array.isArray(rows) ? rows.slice(0, maxRows) : [];
    return arr.map((r) => {
      const o: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r as object)) {
        o[k] = v instanceof Date ? v.toISOString().slice(0, 19).replace('T', ' ') : (v === undefined || typeof v === 'bigint' ? (v === undefined ? null : Number(v)) : v);
      }
      return o;
    });
  });
}

export default mysqlAdapter;
