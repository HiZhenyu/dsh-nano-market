// client 可见的索引快照通道：宿主写 index.json，面板经 workspaceFiles.read 读取。
//   ctx.remote 固定挂载官方命名空间、无插件自定义通道（dsh-api-remotes/src/client/index.ts 实证），
//   但 workspaceFiles.read 允许 client 按绝对路径读文本文件——因此把 sources + 表索引
//   写成 <dataDir>/index.json 与 <cwd>/.datavoice/index.json 两份快照，client 轮询读取。
// 纯派生数据：注册表与档案仍是唯一事实源；快照写失败不阻塞主流程（best effort）。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { DataVoiceStore } from './store.js';
import type { SourceConfig } from './types.js';
import type { DbCandidate } from './db-discovery.js';
import type { LinkResolution } from './adapters/remote-links.js';
import type { FeishuSetupState } from './feishu-setup.js';
import { getPreview } from './source-preview.js';
import type { CandidatePreview } from './source-preview.js';
import type { CredentialSnapshot } from './credential-controller.js';
import type { DataProfile } from './profile.js';

export interface DataVoiceIndexEntry {
  sourceId: string; sourceName: string; kind: string;
  visibility: 'personal' | 'shared'; owner: string;
  tableId: string; displayName: string; tags: string[]; probedAt: string;
  /** 面板档案视图所需：schema 快照列（name/type/nullable/sample） */
  columns?: { name: string; type: string; nullable: boolean; sample?: string }[];
  /** 前 5 行样本预览（探 schema 时缓存写入，面板「数据预览」展示） */
  previewRows?: Array<Record<string, unknown>>;
  /** 表级数据档案（overview + rules + pending 等，供侧边栏数据档案视图直接展示） */
  profile?: DataProfile;
}

export interface DataVoiceIndexSnapshot {
  schema: 1; generatedAt: string;
  sources: Array<{
    id: string; name: string; kind: string; visibility: 'personal' | 'shared'; owner: string;
    /** 非敏感连接参数（路径等），面板展示用 */
    params: Record<string, string>;
    lastProbe?: string; probeOk?: boolean;
    createdAt?: string;
    /** 源级数据档案（可选） */
    profile?: DataProfile;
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
  const cfgById = new Map(sources.map((s) => [s.id, s]));
  const profs = await store.listTableProfiles(tenant).catch(() => []);
  for (const { tableId, profile } of profs) {
    const cfg = cfgById.get(profile.source_id);
    if (!cfg) continue; // 已删除源的孤儿档案不进索引
    const pv = getPreview(cfg.id, tableId);
    out.push({
      sourceId: cfg.id, sourceName: cfg.name, kind: cfg.kind,
      visibility: cfg.visibility, owner: cfg.owner,
      tableId, displayName: profile.displayName || tableId,
      tags: profile.tags, probedAt: profile.schemaSnapshot?.probedAt || profile.freshness || profile.updatedAt,
      ...(profile.schemaSnapshot?.columns ? { columns: profile.schemaSnapshot.columns } : {}),
      ...(pv && pv.length ? { previewRows: pv } : {}),
      profile: compactProfileForSnapshot(profile),
    });
  }
  return out;
}

/** 快照中的 profile 去掉与表条目顶层 columns 重复的 schemaSnapshot，避免冗余嵌套膨胀。 */
function compactProfileForSnapshot(p: DataProfile): Omit<DataProfile, 'schemaSnapshot'> {
  const { schemaSnapshot: _omit, ...rest } = p;
  return rest;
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
  const srcProfMap = new Map((await store.listSourceProfiles(tenant).catch(() => [])).map((x) => [x.sourceId, x.profile]));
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
      ...(srcProfMap.has(s.id) ? { profile: compactProfileForSnapshot(srcProfMap.get(s.id)!) } : {}),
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
  // 必须写紧凑 JSON：workspaceFiles.read 默认 maxLines=5000，缩进多行 JSON 一旦超 5000 行会被截断导致 JSON.parse 全部失败！
  const body = JSON.stringify(snap) + '\n';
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
