// @oh-summy/data-voice — 落盘层（~/.datavoice 宿主数据，插件升级不触碰）。
// 布局：
//   <dataDir>/sources.json（仅无 configEditor 时的源注册表兜底）
//   <dataDir>/workspaces/<tenant>/sources/<sid>/source-profile.json                源级数据档案（纯 JSON）
//   <dataDir>/workspaces/<tenant>/sources/<sid>/tables/<tid>/profile.json         表级数据档案（纯 JSON，唯一事实源）
// 纪律：AI 只传参、仅代码写盘；一切写与「读-改-写」操作在全局串行链中执行并采用「临时文件 + 原子 rename」落盘；
// 一期旧 profile.md 首次读取自动一次性迁移为 profile.json（此后不再读取/维护旧 md）。
import { mkdir, readFile, readdir, rename, stat, writeFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { DataVoiceError, type ColumnSchema, type SourceConfig } from './types.js';
import { SOURCE_KINDS } from './sql-util.js';
import {
  type DataProfile, type ProposalInput, type RuleBucket,
  buildProposal, approveProfileChange, rejectProfileChange, removeRuleEntry,
  createDraftProfile, normalizeLoadedProfile, withSchemaSnapshot,
} from './profile.js';

const VISIBILITIES: readonly string[] = ['personal', 'shared'];
const ID_WHITELIST = /^[A-Za-z0-9_.-]+$/;
const TABLE_ID_WHITELIST = /^[\p{L}\p{N}_]([\p{L}\p{N}_. -]*[\p{L}\p{N}_-])?$/u;

function checkId(value: string, what: string): string {
  const ok = what === 'tableId'
    ? (typeof value === 'string' && value.length > 0 && value.length <= 120 && TABLE_ID_WHITELIST.test(value) && !value.includes('..'))
    : (typeof value === 'string' && value.length > 0 && ID_WHITELIST.test(value) && !value.includes('..'));
  if (!ok) {
    throw new DataVoiceError('bad-id', what + (what === 'tableId' ? ' 含非法字符或逃逸段（支持中文/英文/数字，禁斜杠与 ..）: ' : ' 不在白名单 [A-Za-z0-9_.-]+ 或含 .. 逃逸段: ') + JSON.stringify(value));
  }
  return value;
}

type RegistryFile = { sources: SourceConfig[] };

async function readRegistry(dir: string): Promise<SourceConfig[]> {
  try {
    const raw = await readFile(path.join(dir, 'sources.json'), 'utf8');
    const data: unknown = JSON.parse(raw);
    const arr = Array.isArray(data) ? data : Array.isArray((data as RegistryFile | null)?.sources) ? (data as RegistryFile).sources : [];
    return arr as SourceConfig[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    if (error instanceof SyntaxError) throw new DataVoiceError('corrupt-registry', 'sources.json 无法解析——请备份后删除该文件');
    throw new DataVoiceError('io', 'sources.json 读取失败: ' + (error as Error).message);
  }
}

async function writeRegistry(dir: string, sources: SourceConfig[]): Promise<void> {
  await writeJsonAtomic(path.join(dir, 'sources.json'), { schema: 1, sources }, 0o600);
}

async function writeJsonAtomic(file: string, value: unknown, mode?: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', mode ? { encoding: 'utf8', mode } : 'utf8');
  await rename(tmp, file);
}

/** 把一期旧 profile.md 一次性迁移为 JSON 档案（提取 tags/displayName/正文 note；schema 若未提取成功由下次懒探查补齐）。 */
function migrateLegacyMarkdown(text: string, init: { sourceId: string; tableId: string; sourceKind: string }): DataProfile {
  let head = text;
  let body = '';
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---\n');
    if (end !== -1) {
      head = text.slice(4, end);
      body = text.slice(end + 5).trim();
    }
  }
  const tags: string[] = [];
  const tagMatch = head.match(/^tags:\s*\[([^\]]*)\]/m);
  if (tagMatch) {
    for (const m of tagMatch[1].matchAll(/"([^"]*)"/g)) if (m[1]) tags.push(m[1]);
  }
  const dmMatch = head.match(/^displayName:\s*"?([^"\n]+)"?\s*$/m);
  const displayName = dmMatch ? dmMatch[1].trim() : undefined;
  // 提取 JSON 化的 schemaSnapshot 片段：旧格式 columns 数组项含 name/type/nullable 行，交由下次 schema 探查精确刷新，这里不手解 YAML。
  const cleanBody = body.replace(/^##\s*标签\s*/m, '').trim();
  const draft = createDraftProfile({
    scope: 'table', sourceId: init.sourceId, sourceKind: init.sourceKind, tableName: init.tableId,
    ...(displayName ? { displayName } : {}), tags, ...(cleanBody ? { note: cleanBody } : {}),
  });
  // 尝试从旧 YAML 头提取简单列定义（name/type/nullable/sample），保证懒加载前 index.json 仍能看到字段列表
  const cols: ColumnSchema['columns'] = [];
  const colRegex = /- name:\s*"([^"]+)"\s*\n\s+type:\s*"([^"]+)"\s*\n\s+nullable:\s*(true|false)(?:\s*\n\s+sample:\s*"([^"]*)")?/g;
  for (const m of head.matchAll(colRegex)) {
    cols.push({ name: m[1], type: m[2], nullable: m[3] === 'true', ...(m[4] !== undefined ? { sample: m[4] } : {}) });
  }
  const probedM = head.match(/probedAt:\s*"([^"]+)"/);
  if (cols.length > 0) {
    const probedAt = probedM ? probedM[1] : new Date().toISOString();
    draft.schemaSnapshot = { columns: cols, probedAt };
    draft.freshness = probedAt;
  }
  return draft;
}

const GLOBAL_CHAIN_KEY = '__DATA_VOICE_WRITE_CHAIN__';
type GlobalWithChain = typeof globalThis & { [GLOBAL_CHAIN_KEY]?: Promise<void> };

async function fsRmSafe(dir: string): Promise<void> {
  try { await rm(dir, { recursive: true, force: true }); } catch { /* 目录不存在忽略 */ }
}

/** 清洗标签列表：去空白、去重、单标签 ≤20 字、总数 ≤maxItems */
export function cleanTags(input: unknown, maxItems = 20): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const item of input) {
    const t = String(item ?? '').trim().slice(0, 20);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= maxItems) break;
  }
  return out;
}

export class DataVoiceStore {
  readonly dataDir: string;
  writeChain: Promise<void>;
  private getSources: (() => SourceConfig[]) | null;
  private onPersist: ((sources: SourceConfig[]) => Promise<void>) | null;

  constructor(dataDir?: string, options?: { getSources?: () => SourceConfig[]; onPersist?: (sources: SourceConfig[]) => Promise<void> }) {
    this.dataDir = path.resolve(dataDir && dataDir.trim() !== '' ? dataDir : path.join(homedir(), '.datavoice'));
    this.getSources = typeof options?.getSources === 'function' ? options.getSources : null;
    this.onPersist = typeof options?.onPersist === 'function' ? options.onPersist : null;
    if (!dataDir || dataDir.trim() === '') {
      const legacy = path.join(homedir(), '.data-voice');
      const target = this.dataDir;
      void (async () => {
        try {
          await stat(legacy);
          try { await stat(target); } catch { await rename(legacy, target); return; }
        } catch { /* 旧目录不存在：无需迁移 */ }
      })();
    }
    const g = globalThis as GlobalWithChain;
    this.writeChain = g[GLOBAL_CHAIN_KEY] ?? Promise.resolve();
    g[GLOBAL_CHAIN_KEY] = this.writeChain;
  }

  private chain<T>(task: () => Promise<T>): Promise<T> {
    const prev = (globalThis as GlobalWithChain)[GLOBAL_CHAIN_KEY] || this.writeChain;
    const run = prev.then(task);
    const next = run.then(() => undefined, () => undefined) as Promise<void>;
    this.writeChain = next;
    (globalThis as GlobalWithChain)[GLOBAL_CHAIN_KEY] = next;
    return run;
  }

  private async readSourceList(): Promise<SourceConfig[]> {
    return this.getSources ? this.getSources().map((s) => ({ ...s })) : readRegistry(this.dataDir);
  }

  private async writeSourceList(next: SourceConfig[]): Promise<void> {
    if (this.getSources && this.onPersist) await this.onPersist(next);
    else await writeRegistry(this.dataDir, next);
  }

  updateSourceParamsPatch(sourceId: string, patch: Record<string, string | undefined>): Promise<void> {
    return this.chain(async () => {
      const all = await this.readSourceList();
      const idx = all.findIndex((x) => x.id === sourceId);
      if (idx < 0) throw new DataVoiceError('not-found', '数据源不存在: ' + sourceId);
      const params: Record<string, string> = { ...(all[idx].params || {}) };
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === '') delete params[k];
        else params[k] = String(v);
      }
      all[idx] = { ...all[idx], params };
      await this.writeSourceList(all);
    });
  }

  removeTableProfile(tenant: string, sourceId: string, tableId: string): Promise<void> {
    return this.chain(async () => {
      const dir = path.join(this.dataDir, 'workspaces', checkId(tenant, 'tenantId'), 'sources', checkId(sourceId, 'sourceId'), 'tables', checkId(tableId, 'tableId'));
      await fsRmSafe(dir);
    });
  }

  listSources(): Promise<SourceConfig[]> {
    return this.chain(() => this.readSourceList());
  }

  updateSources(mutator: (current: SourceConfig[]) => SourceConfig[] | null): Promise<SourceConfig[]> {
    return this.chain(async () => {
      const current = await this.readSourceList();
      const next = mutator(current.map((s) => ({ ...s, params: { ...(s.params || {}) } })));
      if (!next) return current;
      await this.writeSourceList(next);
      return next;
    });
  }

  async addSource(cfg: Omit<SourceConfig, 'createdAt'>): Promise<SourceConfig> {
    const id = checkId(cfg?.id ?? '', 'sourceId');
    if (!SOURCE_KINDS.includes(cfg?.kind)) throw new DataVoiceError('bad-kind', 'kind 非法: ' + JSON.stringify(cfg?.kind));
    if (!VISIBILITIES.includes(cfg?.visibility)) throw new DataVoiceError('bad-visibility', 'visibility 非法: ' + JSON.stringify(cfg?.visibility));
    if (typeof cfg?.name !== 'string' || typeof cfg?.owner !== 'string') throw new DataVoiceError('bad-source', 'name/owner 必须是字符串');
    const paramsIn = cfg?.params ?? {};
    if (paramsIn === null || typeof paramsIn !== 'object' || Array.isArray(paramsIn)) throw new DataVoiceError('bad-source', 'params 必须是对象');
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(paramsIn)) params[k] = String(v);
    const entry: SourceConfig = {
      id, kind: cfg.kind, name: cfg.name, visibility: cfg.visibility, owner: cfg.owner, params,
      createdAt: new Date().toISOString(),
      ...(cfg.lastProbe !== undefined ? { lastProbe: String(cfg.lastProbe) } : {}),
      ...(cfg.probeOk !== undefined ? { probeOk: Boolean(cfg.probeOk) } : {}),
      ...(Array.isArray(cfg.tags) && cfg.tags.length ? { tags: Array.from(new Set(cfg.tags.map((t) => String(t).trim()).filter(Boolean))).slice(0, 20) } : {}),
    };
    await this.updateSources((cur) => {
      if (cur.some((s) => s.id === id)) throw new DataVoiceError('dup-id', '源 id 已注册: ' + id);
      return [...cur, entry];
    });
    return entry;
  }

  removeSource(id: string): Promise<void> {
    const safe = checkId(id, 'sourceId');
    return this.updateSources((cur) => {
      const next = cur.filter((s) => s.id !== safe);
      return next.length === cur.length ? null : next;
    }).then(() => undefined);
  }

  // ==================== 数据档案（纯 JSON）存储：内部 *Unlocked 不进锁，公开方法统一进 chain 防嵌套死锁 ====================

  private profileJsonPath(tenant: string, sourceId: string, tableId?: string): string {
    const base = path.join(this.dataDir, 'workspaces', checkId(tenant, 'tenantId'), 'sources', checkId(sourceId, 'sourceId'));
    return tableId !== undefined
      ? path.join(base, 'tables', checkId(tableId, 'tableId'), 'profile.json')
      : path.join(base, 'source-profile.json');
  }

  private legacyMdPath(tenant: string, sourceId: string, tableId: string): string {
    return path.join(this.dataDir, 'workspaces', checkId(tenant, 'tenantId'), 'sources', checkId(sourceId, 'sourceId'), 'tables', checkId(tableId, 'tableId'), 'profile.md');
  }

  private async readProfileUnlocked(tenant: string, sourceId: string, tableId?: string, sourceKindHint?: string): Promise<DataProfile | null> {
    const file = this.profileJsonPath(tenant, sourceId, tableId);
    try {
      const raw = await readFile(file, 'utf8');
      try {
        return normalizeLoadedProfile(JSON.parse(raw));
      } catch (e) {
        throw new DataVoiceError('corrupt-profile', '数据档案 JSON 损坏或不合规范（已保留原文件不覆盖）: ' + file + '（' + (e as Error).message + '）');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // profile.json 不存在时，尝试一次性迁移旧 profile.md（只迁移一次，生成 json 后永远只读 json）
    if (tableId !== undefined) {
      try {
        const mdText = await readFile(this.legacyMdPath(tenant, sourceId, tableId), 'utf8');
        const migrated = migrateLegacyMarkdown(mdText, { sourceId, tableId, sourceKind: sourceKindHint || 'unknown' });
        await writeJsonAtomic(file, migrated);
        return migrated;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return null;
  }

  private async writeProfileUnlocked(tenant: string, profile: DataProfile): Promise<DataProfile> {
    const clean = normalizeLoadedProfile(profile);
    await writeJsonAtomic(this.profileJsonPath(tenant, clean.source_id, clean.scope === 'table' ? clean.table_name : undefined), clean);
    return clean;
  }

  readProfile(tenant: string, sourceId: string, tableId?: string, sourceKindHint?: string): Promise<DataProfile | null> {
    return this.chain(() => this.readProfileUnlocked(tenant, sourceId, tableId, sourceKindHint));
  }

  /** schema 探查/懒建档入口：已有档案只更新 schema 快照，绝不覆盖 overview/rules/pending/note。 */
  upsertSchemaSnapshot(tenant: string, opts: {
    sourceId: string; tableId: string; sourceKind: string; schema: ColumnSchema;
    displayName?: string; access?: string; tags?: string[];
  }): Promise<DataProfile> {
    return this.chain(async () => {
      const existing = await this.readProfileUnlocked(tenant, opts.sourceId, opts.tableId, opts.sourceKind);
      const next: DataProfile = existing
        ? withSchemaSnapshot(existing, opts.schema, opts.displayName, opts.access)
        : createDraftProfile({
            scope: 'table', sourceId: opts.sourceId, sourceKind: opts.sourceKind, tableName: opts.tableId,
            ...(opts.displayName ? { displayName: opts.displayName } : {}), schemaSnapshot: opts.schema,
            tags: opts.tags || [], ...(opts.access ? { access: opts.access } : {}),
          });
      await this.writeProfileUnlocked(tenant, next);
      return next;
    });
  }

  proposeRule(tenant: string, opts: {
    sourceId: string; tableId?: string; sourceKind: string; displayName?: string; input: ProposalInput; skipCategoryCheck?: boolean;
  }): Promise<{ nextProfile: DataProfile; proposal?: DataProfile['pending'][number]; filtered?: { action: 'discarded' | 'deferred'; message: string } }> {
    return this.chain(async () => {
      const existing = await this.readProfileUnlocked(tenant, opts.sourceId, opts.tableId, opts.sourceKind);
      const base = existing || createDraftProfile({
        scope: opts.tableId !== undefined ? 'table' : 'source', sourceId: opts.sourceId, sourceKind: opts.sourceKind,
        ...(opts.tableId !== undefined ? { tableName: opts.tableId } : {}),
        ...(opts.displayName ? { displayName: opts.displayName } : {}),
      });
      const res = buildProposal(base, opts.input, { ...(opts.skipCategoryCheck ? { skipCategoryCheck: true } : {}) });
      if (res.proposal) await this.writeProfileUnlocked(tenant, res.nextProfile);
      return { nextProfile: res.nextProfile, ...(res.proposal ? { proposal: res.proposal } : {}), ...(res.filtered ? { filtered: res.filtered } : {}) };
    });
  }

  approveRule(tenant: string, opts: {
    sourceId: string; tableId?: string; sourceKind: string; displayName?: string; pendingId?: string; direct?: ProposalInput;
  }): Promise<{ nextProfile: DataProfile; applied: DataProfile['pending'][number]; assignedRulesId?: number }> {
    return this.chain(async () => {
      const existing = await this.readProfileUnlocked(tenant, opts.sourceId, opts.tableId, opts.sourceKind);
      const base = existing || createDraftProfile({
        scope: opts.tableId !== undefined ? 'table' : 'source', sourceId: opts.sourceId, sourceKind: opts.sourceKind,
        ...(opts.tableId !== undefined ? { tableName: opts.tableId } : {}),
        ...(opts.displayName ? { displayName: opts.displayName } : {}),
      });
      const res = approveProfileChange(base, {
        ...(opts.pendingId ? { pendingId: opts.pendingId } : {}),
        ...(opts.direct ? { direct: opts.direct } : {}),
      });
      await this.writeProfileUnlocked(tenant, res.nextProfile);
      return { nextProfile: res.nextProfile, applied: res.applied, ...(res.assignedRulesId !== undefined ? { assignedRulesId: res.assignedRulesId } : {}) };
    });
  }

  rejectRule(tenant: string, sourceId: string, tableId: string | undefined, pendingId: string): Promise<DataProfile> {
    return this.chain(async () => {
      const cur = await this.readProfileUnlocked(tenant, sourceId, tableId);
      if (!cur) throw new DataVoiceError('not-found', '该数据档案不存在，无待审批提案: ' + pendingId);
      const next = rejectProfileChange(cur, pendingId);
      await this.writeProfileUnlocked(tenant, next);
      return next;
    });
  }

  deleteRule(tenant: string, sourceId: string, tableId: string | undefined, bucket: RuleBucket, rulesId: number): Promise<DataProfile> {
    return this.chain(async () => {
      const cur = await this.readProfileUnlocked(tenant, sourceId, tableId);
      if (!cur) throw new DataVoiceError('not-found', '数据档案不存在');
      const next = removeRuleEntry(cur, bucket, rulesId);
      await this.writeProfileUnlocked(tenant, next);
      return next;
    });
  }

  // 纯读方法不占全局写锁（profile.json 均为原子 rename 写入，读侧不会拿到半截文件），并按 32 路批量并发读取避免百级文件串行 IO
  async listTableProfiles(tenant: string, sourceId?: string): Promise<Array<{ tableId: string; profile: DataProfile }>> {
    const safeTenant = checkId(tenant, 'tenantId');
    const sourcesRoot = path.join(this.dataDir, 'workspaces', safeTenant, 'sources');
    const sourceIds = sourceId !== undefined ? [checkId(sourceId, 'sourceId')] : await readdir(sourcesRoot).catch(() => []);
    const tasks: Array<() => Promise<{ tableId: string; profile: DataProfile } | null>> = [];
    for (const sid of sourceIds) {
      const tRoot = path.join(sourcesRoot, sid, 'tables');
      const tids = await readdir(tRoot, { withFileTypes: true }).catch(() => []);
      for (const d of tids) {
        if (!d.isDirectory()) continue;
        tasks.push(async () => {
          try {
            const p = await this.readProfileUnlocked(safeTenant, sid, d.name);
            return p ? { tableId: d.name, profile: p } : null;
          } catch { return null; }
        });
      }
    }
    const out: Array<{ tableId: string; profile: DataProfile }> = [];
    for (let i = 0; i < tasks.length; i += 32) {
      const batch = await Promise.all(tasks.slice(i, i + 32).map((fn) => fn()));
      for (const item of batch) if (item) out.push(item);
    }
    return out;
  }

  async listSourceProfiles(tenant: string): Promise<Array<{ sourceId: string; profile: DataProfile }>> {
    const safeTenant = checkId(tenant, 'tenantId');
    const sourcesRoot = path.join(this.dataDir, 'workspaces', safeTenant, 'sources');
    const sourceIds = await readdir(sourcesRoot).catch(() => []);
    const out: Array<{ sourceId: string; profile: DataProfile }> = [];
    for (let i = 0; i < sourceIds.length; i += 32) {
      const batch = await Promise.all(sourceIds.slice(i, i + 32).map(async (sid) => {
        try { const p = await this.readProfileUnlocked(safeTenant, sid); return p ? { sourceId: sid, profile: p } : null; } catch { return null; }
      }));
      for (const item of batch) if (item) out.push(item);
    }
    return out;
  }
}
