// 测试连接探针与按需依赖检查（设计 §8 / 验收 T3）：
// 1) probeSource：通过 DataAdapter 只读探测源连通性；2) checkPrerequisites：仅检查当前源声明的 prerequisites（绝不静默安装）。
import { DatabaseSync } from 'node:sqlite';
import { stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SourceConfig } from './types.js';
import { getAdapter } from './adapters/contract.js';

const execFileP = promisify(execFile);

export interface ProbeResult {
  ok: boolean;
  detail: string;
}

export interface PrereqCheckItem {
  name: string;
  installed: boolean;
  optional: boolean; // true = 该源已有直连/凭据方式可替代 CLI，未装 CLI 不影响使用
  guide: string;
  docUrl?: string;
}

export interface SourceProbeCheck {
  ok: boolean;
  detail: string;
  checkedAt: string;
  prereqs: PrereqCheckItem[];
}

const PREREQ_DOC_URLS: Record<string, string> = {
  'lark-cli': 'https://github.com/larksuite/cli',
  'gws': 'https://github.com/googleworkspace/cli',
  'bq': 'https://cloud.google.com/bigquery/docs/bq-cli',
};

export async function checkPrerequisites(kind: string): Promise<PrereqCheckItem[]> {
  const adapter = getAdapter(kind as SourceConfig['kind']);
  const out: PrereqCheckItem[] = [];
  for (const p of adapter.prerequisites || []) {
    const bin = p.check ? p.check.split(/\s+/)[0] : p.name;
    let installed = false;
    try {
      await execFileP('sh', ['-c', 'command -v ' + bin.replace(/[^A-Za-z0-9_-]/g, '')], { timeout: 3000 });
      installed = true;
    } catch { installed = false; }
    // 可选 CLI：数说具备不依赖该 CLI 的直连通道时标记 optional=true
    const optional = ['pg', 'bq', 'lark-base', 'lark-sheet', 'gws-sheet'].includes(kind);
    out.push({ name: p.name, installed, optional, guide: p.guide, ...(PREREQ_DOC_URLS[p.name] ? { docUrl: PREREQ_DOC_URLS[p.name] } : {}) });
  }
  return out;
}

export async function runSourceProbeCheck(cfg: SourceConfig): Promise<SourceProbeCheck> {
  const res = await probeSource(cfg);
  const prereqs = await checkPrerequisites(cfg.kind);
  return { ok: res.ok, detail: res.detail, checkedAt: new Date().toISOString(), prereqs };
}

export async function probeSource(cfg: SourceConfig): Promise<ProbeResult> {
  if (!cfg || !cfg.kind) return { ok: false, detail: '缺少数据源类型 kind' };
  try {
    if (cfg.kind === 'demo' && !cfg.params?.demoRoot) {
      const tables = await getAdapter('demo').listTables(cfg);
      return { ok: tables.length > 0, detail: '内置示例数据（包内 CSV）可用，共 ' + tables.length + ' 张表' };
    }
    if (cfg.kind === 'local' || (cfg.kind === 'demo' && cfg.params?.demoRoot)) {
      const root = cfg.kind === 'local' ? cfg.params?.rootPath : cfg.params?.demoRoot;
      if (!root) return { ok: false, detail: '缺路径参数（本地文件夹或文件路径 rootPath）' };
      const s = await stat(root).catch(() => null);
      return s
        ? { ok: true, detail: (s.isDirectory() ? '目录' : '文件') + '存在且可读: ' + root }
        : { ok: false, detail: '路径不存在或不可读: ' + root };
    }
    if (cfg.kind === 'sqlite') {
      const dbPath = cfg.params?.dbPath;
      if (!dbPath) return { ok: false, detail: '缺 params.dbPath（本地 SQLite 文件路径）' };
      const db = new DatabaseSync(dbPath, { readOnly: true });
      db.close();
      return { ok: true, detail: 'SQLite 只读连接成功: ' + dbPath };
    }
    const tables = await getAdapter(cfg.kind).listTables(cfg);
    return { ok: true, detail: cfg.kind + ' 连接成功，共 ' + tables.length + ' 张表' };
  } catch (error) {
    return { ok: false, detail: (error as Error)?.message || String(error) };
  }
}
