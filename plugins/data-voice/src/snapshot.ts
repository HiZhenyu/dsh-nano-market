// client 可见的索引快照通道：宿主写 index.json，面板经 workspaceFiles.read 读取。
//   ctx.remote 固定挂载官方命名空间、无插件自定义通道（dsh-api-remotes/src/client/index.ts 实证），
//   但 workspaceFiles.read 允许 client 按绝对路径读文本文件——因此把 sources + 表索引
//   写成 <dataDir>/index.json 与 <cwd>/.datavoice/index.json 两份快照，client 轮询读取。
// 纯派生数据：注册表与档案仍是唯一事实源；快照写失败不阻塞主流程（best effort）。
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { DataVoiceStore } from './store.js';
import type { SourceConfig } from './types.js';
import type { DbCandidate } from './db-discovery.js';
import type { LinkResolution } from './adapters/remote-links.js';
import type { FeishuSetupState } from './feishu-setup.js';
import { getPreview } from './source-preview.js';
import type { CandidatePreview } from './source-preview.js';
import type { CredentialSnapshot } from './credential-controller.js';

export interface DataVoiceIndexEntry {
  sourceId: string; sourceName: string; kind: string;
  visibility: 'personal' | 'shared'; owner: string;
  tableId: string; displayName: string; tags: string[]; probedAt: string;
  /** 面板档案视图所需：schema 快照列（name/type/nullable/sample） */
  columns?: { name: string; type: string; nullable: boolean; sample?: string }[];
  /** 前 5 行样本预览（探 schema 时缓存写入，面板「数据预览」展示） */
  previewRows?: Array<Record<string, unknown>>;
}

export interface DataVoiceIndexSnapshot {
  schema: 1; generatedAt: string;
  sources: Array<{
    id: string; name: string; kind: string; visibility: 'personal' | 'shared'; owner: string;
    /** 非敏感连接参数（路径等），面板展示用 */
    params: Record<string, string>;
    lastProbe?: string; probeOk?: boolean;
  }>;
  tables: DataVoiceIndexEntry[];
  /** 本地可接入数据库候选（SQLite 文件 + 运行中的 PG 库），面板「本地数据库」列表直选用 */
  dbCandidates?: DbCandidate[];
  /** 粘贴链接自动解析结果（标题/真实类型/表预览），面板回填显示名用 */
  linkResolution?: LinkResolution | null;
  /** 面板内飞书一站式引导状态（安装/授权/新建表进度） */
  feishuSetup?: FeishuSetupState | null;
  /** 各源最近一次探表失败原因（面板展示真实原因与解决入口，不静默显示 0 张表） */
  probeErrors?: Record<string, { message: string; code?: string; at: string }>;
  /** 各源最近一次测试连接与依赖检查结果（含 prereqs） */
  probeChecks?: Record<string, unknown>;
  /** 添加数据源时底部「预览」的结果（未落库的真实表与样本） */
  candidatePreview?: CandidatePreview | null;
  /** 凭据与授权设置快照（只含脱敏元信息与状态，绝不含 secret 原文） */
  credentials?: CredentialSnapshot | null;
}

async function readAllProfiles(store: DataVoiceStore, tenant: string, sources: SourceConfig[]): Promise<DataVoiceIndexEntry[]> {
  const out: DataVoiceIndexEntry[] = [];
  const wsRoot = path.join(store.dataDir, 'workspaces', tenant, 'sources');
  for (const cfg of sources) {
    let tableIds: string[] = [];
    try {
      tableIds = (await readdir(path.join(wsRoot, cfg.id, 'tables'), { withFileTypes: true }))
        .filter((d) => d.isDirectory()).map((d) => d.name);
    } catch { continue; } // 该源还没有任何已建档表
    for (const tableId of tableIds) {
      const doc = await store.readProfile(tenant, cfg.id, tableId).catch(() => null);
      if (!doc) continue;
      const pv = getPreview(cfg.id, tableId);
      out.push({
        sourceId: cfg.id, sourceName: cfg.name, kind: cfg.kind,
        visibility: cfg.visibility, owner: cfg.owner,
        tableId, displayName: doc.displayName || (doc.table === tableId ? tableId : doc.table),
        tags: doc.tags, probedAt: doc.schemaSnapshot?.probedAt ?? doc.freshness ?? doc.updatedAt,
        columns: doc.schemaSnapshot?.columns,
        ...(pv && pv.length ? { previewRows: pv } : {}),
      });
    }
  }
  return out;
}

export function sanitizeParamsForSnapshot(params: Record<string, unknown> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (/^(password|passwd|pwd|client_secret|secret|token_secret)$/i.test(k)) continue;
    out[k] = String(v);
  }
  return out;
}

export async function buildIndexSnapshot(store: DataVoiceStore, tenant: string, dbCandidates: DbCandidate[] = [], linkResolution: LinkResolution | null = null, feishuSetup: FeishuSetupState | null = null, probeErrors: Record<string, { message: string; code?: string; at: string }> = {}, candidatePreview: CandidatePreview | null = null, credentials: CredentialSnapshot | null = null, probeChecks: Record<string, unknown> = {}): Promise<DataVoiceIndexSnapshot> {
  const sources = await store.listSources();
  const tables = await readAllProfiles(store, tenant, sources);
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    dbCandidates: (dbCandidates || []).map((c) => ({ ...c, params: sanitizeParamsForSnapshot(c.params as Record<string, unknown>) })),
    linkResolution,
    feishuSetup,
    probeErrors,
    probeChecks,
    candidatePreview,
    credentials,
    sources: sources.map((s) => ({
      id: s.id, name: s.name, kind: s.kind, visibility: s.visibility, owner: s.owner,
      params: sanitizeParamsForSnapshot(s.params as Record<string, unknown>),
      // 面板首次保存自然迁移需要完整 SourceConfig 字段（合并进 config.sources）
      createdAt: s.createdAt ?? "",
      ...(s.lastProbe !== undefined ? { lastProbe: s.lastProbe } : {}),
      ...(s.probeOk !== undefined ? { probeOk: s.probeOk } : {}),
    })),
    tables,
  };
}

/**
 * 写快照：宿主数据目录一份 + 每个已注册工作区根一份（client 经 workspaceFiles.read 按
 * 工作区绝对路径读取；host cwd≠工作区，2026-12-26 真机实测确认）。best effort。
 * 已知局限 v1：新登记工作区在下一次索引变更（工具调用）时才会补写快照。
 */
export async function writeIndexSnapshots(store: DataVoiceStore, tenant: string, workspaceRoots: string[] = [], dbCandidates: DbCandidate[] = [], linkResolution: LinkResolution | null = null, feishuSetup: FeishuSetupState | null = null, probeErrors: Record<string, { message: string; code?: string; at: string }> = {}, candidatePreview: CandidatePreview | null = null, credentials: CredentialSnapshot | null = null, probeChecks: Record<string, unknown> = {}): Promise<void> {
  const snap = await buildIndexSnapshot(store, tenant, dbCandidates, linkResolution, feishuSetup, probeErrors, candidatePreview, credentials, probeChecks);
  const body = JSON.stringify(snap, null, 2) + '\n';
  const targets = [path.join(store.dataDir, 'index.json')]
    .concat(workspaceRoots.map((root) => path.join(root, '.datavoice', 'index.json')));
  for (const target of targets) {
    try {
      await mkdir(path.dirname(target), { recursive: true });
      const existing = await readFile(target, 'utf8').catch(() => '');
      if (existing === body) continue; // 内容未变不重写（volatile config 高频 commit 防抖）
      await writeFile(target, body, 'utf8');
    } catch { /* best effort：快照失败不影响注册表与档案 */ }
  }
}
