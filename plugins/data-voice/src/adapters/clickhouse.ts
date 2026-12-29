// ClickHouse 服务器数据库适配器：原生 HTTP 接口（默认 8123），零第三方依赖。
// 只读安全：URL readonly=1 服务端拒绝一切写操作；反引号标识符转义；密码走 X-ClickHouse-Key 头且不入快照。
import type { ColumnSchema, SourceConfig, TableRef } from '../types.js';
import { DataVoiceError } from '../types.js';
import { mapColumnType, assertReadOnlySql, wrapSqlWithLimit } from '../sql-util.js';
import type { DataAdapter } from './contract.js';

const MAX_ROWS = 2000;

function chEndpoint(cfg: SourceConfig): { baseUrl: string; user: string; password: string } {
  const p = (cfg.params || {}) as Record<string, string>;
  const host = String(p.host || '127.0.0.1').trim();
  const port = Number(String(p.port || '8123').trim());
  if (!Number.isFinite(port) || port <= 0 || port > 65535) throw new DataVoiceError('bad-params', 'ClickHouse 端口不合法: ' + String(p.port));
  const scheme = String(p.protocol || (port === 8443 ? 'https' : 'http')).replace(':', '') === 'https' ? 'https' : 'http';
  return { baseUrl: scheme + '://' + host + ':' + port + '/', user: String(p.user || 'default').trim(), password: String(p.password || '') };
}

function sqlStr(s: string): string {
  return "'" + String(s || '').replace(/'/g, "''") + "'";
}

async function chQuery(cfg: SourceConfig, sql: string, maxRows = 10000): Promise<Array<Record<string, unknown>>> {
  const ep = chEndpoint(cfg);
  const fullSql = sql.trim().replace(/;+$/, '') + ' FORMAT JSON';
  const url = ep.baseUrl + '?readonly=1&max_result_rows=' + Math.min(200000, maxRows) + '&result_overflow_mode=break&max_execution_time=25';
  let resp: Response;
  try {
    resp = await fetch(url, { method: 'POST', headers: { 'X-ClickHouse-User': ep.user, 'X-ClickHouse-Key': ep.password }, body: fullSql, signal: AbortSignal.timeout(30000) });
  } catch (e) {
    throw new DataVoiceError('bad-path', 'ClickHouse 服务器连接失败（' + ep.baseUrl + '）：' + String((e as Error)?.message || e).slice(0, 120));
  }
  const text = await resp.text();
  if (!resp.ok) {
    const msg = text.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (resp.status === 401 || resp.status === 403 || msg.indexOf('AUTHENTICATION_FAILED') >= 0) throw new DataVoiceError('bad-params', 'ClickHouse 认证失败：' + msg);
    throw new DataVoiceError('bad-params', 'ClickHouse 查询失败（HTTP ' + resp.status + '）：' + msg);
  }
  const j = JSON.parse(text);
  return Array.isArray(j.data) ? j.data : [];
}

function qIdent(s: string): string {
  const v = String(s || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(v)) throw new DataVoiceError('bad-table', 'ClickHouse 标识符不合法: ' + JSON.stringify(v));
  return '`' + v.split('`').join('``') + '`';
}


/** 统一解析并白名单校验 database.table（三处方法共用，杜绝未过 qIdent 就直接拼元数据 SQL）。 */
function resolveChTable(cfg: SourceConfig, tableId: string): { db: string; tbl: string } {
  const defDb = cfg.params && cfg.params.database ? String(cfg.params.database).trim() : '';
  let db = defDb, tbl = String(tableId || '');
  if (tbl.includes('.')) {
    const parts = tbl.split('.');
    if (parts.length !== 2) throw new DataVoiceError('bad-table', 'tableId 格式错误: ' + tbl);
    db = parts[0]; tbl = parts[1];
  }
  qIdent(db);
  qIdent(tbl);
  return { db, tbl };
}

/** ClickHouse 原生只读 SQL 下推：URL readonly=1 由服务端强制拒绝一切写操作，全量精确执行 */
export async function runClickhouseReadOnlyQuery(cfg: SourceConfig, sql: string, limit: number): Promise<Array<Record<string, unknown>>> {
  const clean = assertReadOnlySql(sql, "clickhouse");
  const maxRows = Math.max(1, Math.min(2000, Math.trunc(limit) || 50));
  const wrapped = wrapSqlWithLimit(clean, maxRows, "clickhouse");
  const rows = await chQuery(cfg, wrapped, maxRows);
  return rows.slice(0, maxRows).map((r) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r || {})) {
      if (typeof v === "string" && /^-?(0|[1-9]\d{0,14})$/.test(v)) o[k] = Number(v);
      else o[k] = v === undefined ? null : v;
    }
    return o;
  });
}

export const clickhouseAdapter: DataAdapter = {
  kind: 'clickhouse' as SourceConfig['kind'],
  auth: 'connection-params',
  prerequisites: [],
  async listTables(cfg: SourceConfig): Promise<TableRef[]> {
    const db = cfg.params && cfg.params.database ? qIdent(String(cfg.params.database).trim()) && String(cfg.params.database).trim() : '';
    const sql = db
      ? 'SELECT database, name FROM system.tables WHERE database = ' + sqlStr(db) + ' ORDER BY name LIMIT 1000'
      : "SELECT database, name FROM system.tables WHERE database NOT IN ('system') ORDER BY database, name LIMIT 2000";
    const rows = await chQuery(cfg, sql);
    return rows.map((r) => {
      const sch = String(r.database || '');
      const tn = String(r.name || '');
      const tid = db ? tn : (sch + '.' + tn);
      return { sourceId: cfg.id, tableId: tid, displayName: tid, tags: db ? [] : [sch] };
    });
  },
  async describeSchema(cfg: SourceConfig, tableId: string): Promise<ColumnSchema> {
    const probedAt = new Date().toISOString();
    const { db, tbl } = resolveChTable(cfg, tableId);
    const rows = await chQuery(cfg, 'SELECT name, type FROM system.columns WHERE database = ' + sqlStr(db) + ' AND table = ' + sqlStr(tbl) + ' ORDER BY position');
    const sample = await chQuery(cfg, 'SELECT * FROM ' + qIdent(db) + '.' + qIdent(tbl) + ' LIMIT 5', 10).catch(() => [] as Record<string, unknown>[]);
    return {
      columns: rows.map((x) => {
        const name = String(x.name);
        const vals = sample.map((row) => row[name]).filter((v) => v !== null && v !== undefined);
        return { name, type: mapColumnType(String(x.type)), nullable: String(x.type).indexOf('Nullable') === 0, ...(vals.length ? { sample: String(vals[0]).slice(0, 80) } : {}) };
      }),
      probedAt,
    };
  },
  async sampleRows(cfg: SourceConfig, tableId: string, n: number): Promise<Record<string, unknown>[]> {
    if (!Number.isFinite(n) || n <= 0) return [];
    const limit = Math.min(Math.trunc(n), MAX_ROWS);
    const { db, tbl } = resolveChTable(cfg, tableId);
    return chQuery(cfg, 'SELECT * FROM ' + qIdent(db) + '.' + qIdent(tbl) + ' LIMIT ' + limit, limit);
  },
};

export default clickhouseAdapter;
