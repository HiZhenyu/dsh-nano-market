// @oh-summy/data-voice（数说）— 数据源接入、@ 引用自动上下文与只读取数工具。
// 标准 DSH 插件三件套：inject / Config / apply。
import z from "@deepseek-ai/schemastery";
import { isVolatile } from "@deepseek-ai/cosmokit";
import { homedir } from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";

// 模块加载时捕获干净上下文快照（作为无 hmr 服务时的兜底，脱离调用方 AsyncLocalStorage 上下文）
const rootAlsSnapshot = AsyncLocalStorage.snapshot();

/** 在干净的 AsyncLocalStorage 作用域中执行派生任务。
 * 背景：面板的 settings.update 在 HMR runExclusive 内执行，配置事件回调与派生 setTimeout 会继承 executing=true 的 ALS 上下文；
 * 回调里若再调 configEditor.edit（内部也走 hmr.runExclusive）就会被拒绝「HMR transactions cannot be nested」。
 * 通过 hmr.executing.run(undefined, fn) 显式清空该作用域，使异步子回调也不携带 HMR 执行标记。
 */
function runDetached(ctx: unknown, fn: () => void): void {
  let als: { run(store: unknown, cb: () => void): unknown } | null = null;
  try {
    const c = ctx as { get?: (k: string) => unknown; hmr?: unknown } | null;
    const hmr = (c && typeof c.get === "function" ? c.get("hmr") : c?.hmr) as { executing?: unknown } | undefined;
    const ex = hmr?.executing as { run?: unknown } | undefined;
    if (ex && typeof ex.run === "function") als = ex as { run(store: unknown, cb: () => void): unknown };
  } catch { /* 取不到 hmr 服务时走兜底 */ }
  if (als) als.run(undefined, fn);
  else rootAlsSnapshot(fn);
}
import { readdir } from "node:fs/promises";
import path from "node:path";
import { DataVoiceStore } from "./store.js";
import { probeSource, runSourceProbeCheck } from "./probes.js";
import { registerDataVoiceTools, probeSourceTables, refreshSourceTables, refreshTableProfile } from "./tools.js";
import { writeIndexSnapshots } from "./snapshot.js";
import { discoverLocalDatabases, type DbCandidate } from "./db-discovery.js";
import { resolveLinkInfo, type LinkResolution } from "./adapters/remote-links.js";
import { createFeishuSetup, type FeishuSetupState } from "./feishu-setup.js";
import { buildCandidatePreview, candidatePreviewKey, type CandidatePreview } from "./source-preview.js";
import { createCredentialController, type CredentialSnapshot } from "./credential-controller.js";
import { configureCredentials } from "./credentials.js";
import { expandDataSourceInMessages } from "./ref-context.js";
import { DATA_PROFILE_SKILLS } from "./profile-skills.js";
import type { RuleBucket } from "./profile.js";

// configEditor：源注册表写回宿主配置的必经服务（未声明 inject 则 ctx.configEditor 为 undefined）
export const inject = ["tools", "workspaceRegistry", "configEditor"];

export const Config = z.object({
  enabled: z.boolean().default(true),
  // 空 = 默认 ~/.datavoice
  dataDir: z.string().default(""),
  // 一期恒 default；字段保留给租户体系
  activeTenant: z.string().default("default"),
  // 源注册表（v2 单一事实源）：面板 configForms 与 agent 工具都写这里
  sources: z.array(z.object({
    id: z.string(),
    kind: z.string(),
    name: z.string(),
    visibility: z.union(["personal", "shared"]),
    owner: z.string(),
    // 结构校验在 store 层做（schemastery 本版本无 z.record）
    params: z.any(),
    tags: z.array(z.string()).default([]),
    createdAt: z.string(),
  })).default([]).volatile(), // volatile = 热更新字段（settings.update 写通道要求）
  // 面板点「扫描本地数据库」时递增此值 → 触发宿主探测并刷新快照中的 dbCandidates
  scanNonce: z.number().default(0).volatile(),
  // 面板点「扫描该源的表」时写入目标源 id 并递增 probeNonce
  probeSourceId: z.string().default('').volatile(),
  probeNonce: z.number().default(0).volatile(),
  // 面板粘贴链接自动识别：写入 resolveUrl 并递增 resolveNonce → 宿主解析后写回快照 linkResolution
  resolveUrl: z.string().default('').volatile(),
  resolveNonce: z.number().default(0).volatile(),
  // 非空（sourceId||tableId）时单表刷新 schema；为空则刷新整个源的表结构
  probeTableKey: z.string().default('').volatile(),
  // 面板内飞书一站式引导（安装 lark-cli / 扫码授权 / 初始化应用 / 新建多维表）触发字段
  fsAction: z.string().default('').volatile(),
  fsNonce: z.number().default(0).volatile(),
  fsParam: z.string().default('').volatile(),
  // 添加数据源底部「预览」：写入候选参数 JSON 并递增 previewNonce，宿主真实探表后写入快照 candidatePreview
  previewCandidate: z.string().default('').volatile(),
  previewNonce: z.number().default(0).volatile(),
  // 凭据与授权设置页动作（JSON 字符串指令 + 自增序号）
  credAction: z.string().default('').volatile(),
  credNonce: z.number().default(0).volatile(),
  // 侧边栏「数据档案」页的审批/编辑指令（JSON 字符串指令 + 自增序号，走 store 统一串行写锁）
  profileAction: z.string().default('').volatile(),
  profileNonce: z.number().default(0).volatile(),
});

// 宿主 configEditor 值可能是 volatile 包装（cosmokit）：归一为普通值再读（connect-lark plainConfig 同款）。
function plainConfig(config: unknown): { enabled: boolean; dataDir: string; activeTenant: string; sources: Array<Record<string, unknown>> } {
  const out: Record<string, unknown> = {};
  const src = config && typeof config === "object" ? (config as Record<string, unknown>) : {};
  for (const [k, v] of Object.entries(src)) out[k] = isVolatile(v) ? (v as { get(): unknown }).get() : v;
  const sourcesRaw = Array.isArray(out.sources) ? out.sources : [];
  const sources = sourcesRaw
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
    .map((s) => ({
      ...s,
      params: s.params && typeof s.params === "object" && !Array.isArray(s.params)
        ? Object.fromEntries(Object.entries(s.params as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : {},
      tags: Array.isArray(s.tags) ? s.tags.map((t) => String(t)) : [],
    }));
  return {
    enabled: out.enabled === undefined ? true : Boolean(out.enabled),
    dataDir: typeof out.dataDir === "string" ? out.dataDir : "",
    activeTenant: typeof out.activeTenant === "string" && out.activeTenant.trim() !== "" ? out.activeTenant : "default",
    sources,
  };
}

// ---- 契约导出（测试与后续任务经 lib/index.mjs 消费；签名逐字见各源文件）----
export { DataVoiceStore } from "./store.js";
export type { SourceConfig, SourceKind, TableRef, ColumnSchema, Visibility } from "./types.js";
export type { DataProfile, ProfileOverview, RuleBucket, RuleEntry, PendingProposal } from "./profile.js";
export { DataVoiceError } from "./types.js";

function storeDataDir(dataDir: string): string {
  return dataDir && dataDir.trim() ? dataDir : path.join(homedir(), ".datavoice");
}
async function writeRegistryFallback(dir: string, sources: Array<Record<string, unknown>>): Promise<void> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "sources.json"), JSON.stringify({ sources }, null, 2) + "\n", "utf8");
}

export function apply(ctx: any, config: any = {}) {
  const plain = plainConfig(config);
  if (!plain.enabled) return () => {};

  // v2 源注册表：config.sources 单一事实源（configEditorReady 时启用 config 模式）。
  // 迁移策略：宿主侧不做迁移（apply 事务内 configEditor.edit 必嵌套死锁，真机实证）——
  // 由面板首次保存自然迁移：面板把「索引快照中的现有源 + 新源」整体写入 config.sources，
  // config 非空后自动切 config 模式；文件模式期间面板/工具照常读旧注册表。
  // 注意：DSH ConfigEditor.edit(entry, change) 要求传入 Loader Entry 对象实例（内部用 entries().includes(entry) 校验），不能传 id 字符串！
  let entryRef: unknown = undefined;
  try {
    const entries = ctx.configEditor?.entries?.() ?? [];
    entryRef = entries.find((e: { options?: { id?: string }; id?: string; name?: string }) =>
      e?.options?.id === "data-voice" || e?.options?.id === "include:data-voice" ||
      e?.id === "data-voice" || e?.id === "include:data-voice" || e?.name === "@oh-summy/data-voice");
  } catch { entryRef = undefined; }
  const configEditorReady = !!entryRef && typeof ctx?.configEditor?.edit === "function";
  // 源注册表唯一事实源为 config.sources（不论 configEditor 是否可写）：
  // - configEditor 可用时经 configEditor.edit 原子持久化回 cordis.patch.yml；
  // - configEditor 不可用（纯运行/受限宿主）时内存持有初始 config.sources，写入变更同步落 dataDir/sources.json。
  const localList: Array<Record<string, unknown>> = plain.sources.map((s) => ({ ...s }));
  const storeOptions = configEditorReady
    ? { getSources: () => plainConfig((ctx?.fiber?.effectiveConfig as Record<string, unknown> | undefined) || config).sources as never,
        onPersist: async (next: Array<Record<string, unknown>>) => {
          await new Promise<void>((resolve, reject) => {
            runDetached(ctx, () => {
              Promise.resolve(ctx.configEditor.edit(entryRef, (current: Record<string, unknown>) => ({ ...current, sources: next }))).then(() => resolve(), reject);
            });
          });
        } }
    : { getSources: () => localList as never,
        onPersist: async (next: Array<Record<string, unknown>>) => {
          localList.splice(0, localList.length, ...next.map((s) => ({ ...s })));
          await writeRegistryFallback(storeDataDir(plain.dataDir), next);
        } };
  const store = new DataVoiceStore(plain.dataDir, storeOptions as never);

  // 服务注册：client 面板（Task 6/7）与后续任务经 ctx.dataVoice 消费；
  // ctx 被宿主冻结时降级（工具与 store 不受影响——装配闭包持有引用）。
  try {
    ctx.dataVoice = { store, probeSource };
  } catch (error) {
    ctx?.logger?.warn?.("[data-voice] ctx.dataVoice 挂载失败（ctx 只读？）: " + (error as Error).message);
  }

  // 4 个 agent 工具 → 宿主工具注册表（inject: ['tools'] 保证注册表在场；
  // 老宿主无注册表时降级：服务仍可用，仅工具缺席）
  if (!ctx?.tools?.register) {
    ctx?.logger?.warn?.("[data-voice] 宿主无工具注册表（ctx.tools）——4 个 agent 工具未注册，服务 ctx.dataVoice 仍可用");
  }
  // client 可见索引快照：注册表/档案变更后重写 index.json，落宿主数据目录 + 每个已注册工作区
  // （workspaceRegistry.list() 实时取；老宿主缺该服务时降级仅写数据目录）
  let dbCandidates: DbCandidate[] = [];
  let linkResolution: LinkResolution | null = null;
  let feishuSetupState: FeishuSetupState | null = null;
  let candidatePreviewState: CandidatePreview | null = null;
  let credentialsState: CredentialSnapshot | null = null;
  const probeErrors: Record<string, { message: string; code?: string; at: string }> = {};
  const probeChecks: Record<string, import('./probes.js').SourceProbeCheck> = {};
  const workspaceRoots = (): string[] => {
    try { return Array.from(new Set((ctx.workspaceRegistry?.list?.() ?? []).map((w: { path: string }) => String(w.path)))); } catch { return []; }
  };
  let syncChain: Promise<void> = Promise.resolve();
  const sync = (): Promise<void> => {
    const next = syncChain.then(async () => {
      if (disposed) return;
      await writeIndexSnapshots(store, plain.activeTenant, workspaceRoots(), dbCandidates, linkResolution, feishuSetupState, probeErrors, candidatePreviewState, credentialsState, probeChecks);
    }).catch(() => {});
    syncChain = next;
    return next;
  };
const DATA_VOICE_PROMPT_GUIDE = [
  '<data_source> 或 @名称 的数据源引用与数据档案（数说 Data Profile）：',
  '- 当用户消息含 <data_source> 引用时，插件会自动附带 <referenced-data-sources> 真实数据快照（表名、字段与真实样本）。已有该快照时直接基于它分析，不要重复拉取同样样本。',
  '- 若用户想查数据但未指定表，加载 Skill「datavoice-table-matching」按渐进式规范找表：先调 datavoice_profile_overviews 读实时概述，选 2~5 张候选表后用 datavoice_read_profile 读它们的完整数据档案规则，再用 datavoice_query 拉样本反查验证，命中 ask_users 规则先反问用户再算。',
  '- 取数/样本验证统一用只读工具 datavoice_query（返回 results 数组），禁止用 bash/find 翻数据源底层路径、禁止摸索 --help。',
  '- 对话中产生值得长期沉淀的稳定口径/公式/枚举场景/连表规范时，遵循 Skill「datavoice-rules-archive」的三分类过滤（只写真正必要的）向用户确认后沉淀进数据档案。',
].join("\n");
  const toolDisposer = registerDataVoiceTools(ctx, { store, tenant: plain.activeTenant, sync });

  // 向所有会话注入精炼的 <data_source> 使用指引（与官方 FILE_REFERENCE_PROMPT 同一机制），确保 AI 看到 @ 引用就直奔 datavoice_query
  try {
    const ctxAny: any = ctx;
    if (typeof ctxAny.inject === 'function') {
      ctxAny.inject(['systemPrompt'], (scope: any) => {
        try {
          scope.effect(() => scope.systemPrompt.section({
            name: 'context:data-voice',
            order: (typeof scope.systemPrompt.getSectionOrder === 'function' ? (scope.systemPrompt.getSectionOrder('FILE_REFERENCE') || 900) : 900) + 5,
            text: DATA_VOICE_PROMPT_GUIDE,
            retirement: '数说 <data_source> 引用使用指引已不再适用。',
          }), 'data-voice: prompt section');
        } catch { }
      });
    }
  } catch { }

  // 原生注册两个数据档案 Skill 到宿主 ctx.skills（AI 可通过宿主 skill 工具直接加载，disposer 随插件卸载清理）
  const skillDisposers: Array<() => void> = [];
  try {
    const skillsSvc = (typeof ctx.get === 'function' ? ctx.get('skills') : undefined) || (ctx as any).skills;
    if (skillsSvc && typeof skillsSvc.register === 'function') {
      for (const sk of DATA_PROFILE_SKILLS) {
        try {
          const off = skillsSvc.register({ name: sk.name, description: sk.description, whenToUse: sk.whenToUse, content: sk.content, source: 'runtime' });
          if (typeof off === 'function') skillDisposers.push(off);
        } catch (e) {
          ctx?.logger?.warn?.('[data-voice] Skill 注册失败 ' + sk.name + ': ' + (e as Error).message);
        }
      }
    }
  } catch { /* 老宿主无 skills 服务时跳过（工具仍可用） */ }

  // 侧边栏「数据档案」页操作入口：与 AI 工具 datavoice_rule_review 调用完全相同的 store 串行写方法（零重复实现）
  const handleProfileAction = async (cmd: Record<string, unknown>): Promise<unknown> => {
    const action = String(cmd.action || '');
    const sourceId = String(cmd.sourceId || '');
    const tableId = cmd.tableId ? String(cmd.tableId) : undefined;
    if (!sourceId) throw new Error('缺少 sourceId');
    const list = await store.listSources();
    const cfg = list.find((s) => s.id === sourceId);
    const kind = cfg ? cfg.kind : String(cmd.sourceKind || 'unknown');
    if (action === 'approve') {
      return store.approveRule(plain.activeTenant, { sourceId, ...(tableId ? { tableId } : {}), sourceKind: kind, pendingId: String(cmd.pendingId || '') });
    }
    if (action === 'reject') {
      return { nextProfile: await store.rejectRule(plain.activeTenant, sourceId, tableId, String(cmd.pendingId || '')) };
    }
    if (action === 'save_overview') {
      return store.approveRule(plain.activeTenant, { sourceId, ...(tableId ? { tableId } : {}), sourceKind: kind, direct: { action: 'update_overview', overview: (cmd.overview || {}) as never, rationale: '侧边栏本人编辑保存' } });
    }
    if (action === 'add_rule') {
      return store.approveRule(plain.activeTenant, { sourceId, ...(tableId ? { tableId } : {}), sourceKind: kind, direct: { action: 'add_rule', bucket: String(cmd.bucket || '') as RuleBucket, rules_name: String(cmd.rules_name || ''), content: String(cmd.content || ''), origin: (cmd.origin === 'engineer' ? 'engineer' : 'business'), ...(cmd.sql ? { sql: String(cmd.sql) } : {}), ...(Array.isArray(cmd.cases) ? { cases: cmd.cases as never } : {}), rationale: '侧边栏本人直接新增规则' } });
    }
    if (action === 'delete_rule') {
      return { nextProfile: await store.deleteRule(plain.activeTenant, sourceId, tableId, String(cmd.bucket || '') as RuleBucket, Number(cmd.rulesId)) };
    }
    throw new Error('未知的数据档案操作 action: ' + action);
  };
  try { (ctx as any).dataVoice = { ...(ctx as any).dataVoice, handleProfileAction }; } catch { /* ignore */ }

  void sync().catch(() => {}); // 装配即刷一次快照（best effort）

  // volatile config 热更新不重跑 apply：监听配置提交事件 → 防抖重建快照。
  // 覆盖两条写路径：settings.update（面板表单）与 configEditor.edit（agent 工具 add/remove）。
  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => { pendingTimers.delete(t); runDetached(ctx, fn); }, ms);
    pendingTimers.add(t);
    return t;
  };
  const readScanNonce = (): number => Number(readField('scanNonce') || 0);
  const readField = (key: string): unknown => {
    const live = (ctx?.fiber?.effectiveConfig as Record<string, unknown> | undefined) || (config as Record<string, unknown>);
    const raw = live?.[key];
    return isVolatile(raw) ? (raw as { get(): unknown }).get() : raw;
  };
  let lastProbeNonce = Number(readField('probeNonce') || 0);
  const seenSourceIds = new Set<string>();
  void store.listSources().then((l) => { for (const s of l) seenSourceIds.add(s.id); }).catch(() => {});
  let probingBg = false;
  const manualInflight = new Set<string>();

  // 手动刷新（点「刷新表」/「刷新 schema」）：不走全局后台锁、永不丢弃；同一源并发去重即可（档案写入有 store 串行锁）
  const sidKey = (id: string) => id;
  const runManualProbe = async (targetId: string, tableKey: string) => {
    if (disposed) return;
    const scopeKey = tableKey.includes("||") ? tableKey : targetId;
    if (!scopeKey || manualInflight.has(scopeKey)) return;
    manualInflight.add(scopeKey);
    try {
      if (tableKey === 'probe-test') {
        const list = await store.listSources();
        const cfg = list.find((s) => s.id === targetId);
        if (cfg) {
          const chk = await runSourceProbeCheck(cfg);
          probeChecks[sidKey(targetId)] = chk;
          if (chk.ok) delete probeErrors[targetId];
          else probeErrors[targetId] = { message: chk.detail, at: new Date().toISOString() };
          await store.updateSources((cur) => cur.map((s) => (s.id === targetId ? { ...s, lastProbe: chk.checkedAt, probeOk: chk.ok } : s)));
        }
      } else if (tableKey.includes("||")) {
        const parts = tableKey.split("||");
        const sid = parts[0]; const tid = parts.slice(1).join("||");
        await refreshTableProfile(store, plain.activeTenant, sid, tid);
        delete probeErrors[sid];
      } else if (targetId) {
        await refreshSourceTables(store, plain.activeTenant, targetId, async () => {});
        delete probeErrors[targetId];
      } else { return; }
    } catch (e) {
      const sid = targetId || tableKey.split("||")[0];
      if (sid) probeErrors[sid] = { message: (e as Error)?.message || String(e), code: (e as { code?: string })?.code, at: new Date().toISOString() };
    } finally {
      manualInflight.delete(scopeKey);
      await sync().catch(() => {});
    }
  };

  // 后台自动补探：只在启动后或发现新源时运行，仅针对未见过或无表的源
  const runAutoProbe = async () => {
    if (probingBg || disposed) return;
    probingBg = true;
    try {
      const list = await store.listSources();
      const rootDir = path.join(store.dataDir, "workspaces", plain.activeTenant, "sources");
      const targets: string[] = [];
      for (const s of list) {
        if (!seenSourceIds.has(s.id)) { seenSourceIds.add(s.id); targets.push(s.id); continue; }
        try {
          const dirs = await readdir(path.join(rootDir, s.id, "tables"), { withFileTypes: true });
          if (!dirs.some((d) => d.isDirectory())) targets.push(s.id);
        } catch { targets.push(s.id); }
      }
      for (const id of targets) {
        try {
          await probeSourceTables(store, plain.activeTenant, id, async () => {});
          delete probeErrors[id];
        } catch (e) {
          probeErrors[id] = { message: (e as Error)?.message || String(e), code: (e as { code?: string })?.code, at: new Date().toISOString() };
        }
      }
      if (targets.length) await sync();
    } catch { /* best effort */ } finally { probingBg = false; }
  };

  const checkNewSourcesBg = async () => {
    try {
      const list = await store.listSources();
      if (list.some((s) => !seenSourceIds.has(s.id))) await runAutoProbe();
    } catch { /* best effort */ }
  };
  const fsSetup = createFeishuSetup({
    dataDir: store.dataDir,
    publish: async (s) => { feishuSetupState = s; await sync(); },
    onResolvedLink: async (res) => {
      linkResolution = { ...res, nonce: Number(readField('resolveNonce') || Date.now()) };
      await sync();
    },
    onAuthorized: async () => {
      // 授权完成后：自动重试所有还没拉到表的已登记源
      const list = await store.listSources();
      for (const s of list) {
        if (s.kind === 'demo' || s.kind === 'local') continue;
        try {
          await refreshSourceTables(store, plain.activeTenant, s.id, async () => {});
          delete probeErrors[s.id];
        } catch (e) {
          probeErrors[s.id] = { message: (e as Error).message || String(e), code: (e as { code?: string }).code, at: new Date().toISOString() };
        }
      }
      await sync();
    },
  });
  configureCredentials(store.dataDir);
  const credController = createCredentialController({
    dataDir: store.dataDir,
    publish: async (s) => { credentialsState = s; await sync(); },
    resolveLink: async (url) => resolveLinkInfo(url),
    onResolvedLink: async (res) => { linkResolution = { ...(res as LinkResolution), nonce: Date.now() }; await sync(); },
    onCredentialChanged: async (platform) => {
      // 凭据变更后：自动重拉该平台的源，并重试当前未成功的链接识别
      const list = await store.listSources();
      for (const s of list) {
        const match = platform === 'google' ? s.kind === 'gws-sheet' : (s.kind === 'lark-base' || s.kind === 'lark-sheet');
        if (!match) continue;
        try {
          await refreshSourceTables(store, plain.activeTenant, s.id, async () => {});
          delete probeErrors[s.id];
        } catch (e) {
          probeErrors[s.id] = { message: (e as Error)?.message || String(e), code: (e as { code?: string })?.code, at: new Date().toISOString() };
        }
      }
      if (linkResolution && !linkResolution.ok) {
        const url = linkResolution.url;
        const res = await resolveLinkInfo(url).catch(() => null);
        if (res) linkResolution = { ...res, nonce: Number(readField('resolveNonce') || Date.now()) };
      }
      await sync();
    },
  });
  let lastCredNonce = Number(readField('credNonce') || 0);
  let lastProfileNonce = Number(readField('profileNonce') || 0);
  const initCredTimer = later(() => { void credController.handle(JSON.stringify({ action: 'refresh' })).catch(() => {}); }, 2200);
  let lastFsNonce = Number(readField('fsNonce') || 0);
  const initFsTimer = setTimeout(() => { void fsSetup.check().catch(() => {}); }, 1800);
  let lastPreviewNonce = Number(readField('previewNonce') || 0);
  const runCandidatePreview = async () => {
    let spec: { kind?: string; params?: Record<string, string> } = {};
    try { spec = JSON.parse(String(readField('previewCandidate') || '{}')); } catch { return; }
    if (!spec || !spec.kind || !spec.params) return;
    const nonceAtStart = Number(readField('previewNonce') || 0);
    let previewTimer: ReturnType<typeof setTimeout> | null = null;
    const timeoutP = new Promise<never>((_, rej) => { previewTimer = setTimeout(() => rej(new Error("预览拉取超时（超过 45 秒），可缩小数据集范围后点「刷新预览」重试")), 45000); });
    let res: CandidatePreview;
    try { res = await Promise.race([buildCandidatePreview(spec.kind as any, spec.params), timeoutP]); }
    catch (e) {
      res = { key: candidatePreviewKey(spec.kind || "", spec.params || {}), ok: false, kind: spec.kind as any, typeLabel: "数据源", totalTables: 0, tables: [], error: String((e as Error)?.message || e), updatedAt: new Date().toISOString() };
    } finally { if (previewTimer) clearTimeout(previewTimer); }
    if (nonceAtStart !== Number(readField('previewNonce') || 0)) return; // 已发起新预览，丢弃旧结果
    candidatePreviewState = res;
    await sync();
  };
  let lastResolveNonce = Number(readField('resolveNonce') || 0);
  const runLinkResolve = async () => {
    const url = String(readField('resolveUrl') || '').trim();
    const nonce = Number(readField('resolveNonce') || 0);
    if (!url) return;
    const res = await resolveLinkInfo(url);
    if (nonce !== Number(readField('resolveNonce') || 0)) return; // 期间用户又改链接了，丢弃旧结果
    linkResolution = { ...res, nonce };
    await sync();
    if (!res.ok && (url.toLowerCase().includes('feishu') || url.toLowerCase().includes('lark'))) {
      await fsSetup.check(false).catch(() => {}); // 不覆盖正在进行的授权
    }
  };
  let lastScanNonce = readScanNonce();
  let scanning = false;
  const runDiscovery = async (autoStartPg: boolean) => {
    if (scanning || disposed) return;
    scanning = true;
    try {
      dbCandidates = await discoverLocalDatabases(store.dataDir, workspaceRoots(), autoStartPg);
      await sync();
    } catch { /* best effort */ } finally { scanning = false; }
  };
  const scheduleSync = (withDiscovery = false) => {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncTimer = null; void sync().then(() => { if (withDiscovery) return runDiscovery(false); }).catch(() => {}); }, 200);
  };
  // 启动后自动探测一次（含按需启动本地 PG 实例，本机有实例/库即直接可见可选）
  const initTimer = later(() => { void runDiscovery(true); }, 1000);
  const bootProbeTimer = setTimeout(() => { void runAutoProbe(); }, 2400);
  const unsubs: Array<() => void> = [];
  // 对齐官方 @session 的 agent/pre-step 机制：模型每一步前由插件后端自动展开用户消息中的 <data_source> 引用并预读真实数据上下文
  try {
    if (typeof ctx.on === "function") {
      const offPre = ctx.on("agent/pre-step", async (_payload: any, next: any) => {
        const decision = await next();
        if (!decision || decision.kind === "reject" || !Array.isArray(decision.messages)) return decision;
        try {
          const expanded = await expandDataSourceInMessages(decision.messages, store);
          return { ...decision, messages: expanded };
        } catch {
          return decision;
        }
      }, { prepend: true });
      if (typeof offPre === "function") unsubs.push(offPre as () => void);
    }
  } catch { }
  if (typeof ctx.on === 'function') {
    for (const ev of ['settings/document-updated', 'internal/commit']) {
      try {
        const off = ctx.on(ev, (...args: unknown[]) => {
          if (ev === 'settings/document-updated' && args[0] !== undefined && String(args[0]) !== 'data-voice') return;
          const pNonce2 = Number(readField('profileNonce') || 0);
          if (pNonce2 !== lastProfileNonce) {
            lastProfileNonce = pNonce2;
            const pRaw = String(readField('profileAction') || '');
            if (pRaw) later(() => { void handleProfileAction(JSON.parse(pRaw)).then(() => sync()).catch((e) => { ctx?.logger?.warn?.('[data-voice] 档案操作失败: ' + (e as Error).message); }); }, 80);
          }
          const cN = Number(readField('credNonce') || 0);
          if (cN !== lastCredNonce) {
            lastCredNonce = cN;
            const cRaw = String(readField('credAction') || '');
            if (cRaw) later(() => { void credController.handle(cRaw).catch(() => {}); }, 80);
          }
          const pvN = Number(readField('previewNonce') || 0);
          if (pvN !== lastPreviewNonce) {
            lastPreviewNonce = pvN;
            later(() => { void runCandidatePreview().catch(() => {}); }, 80);
          }
          const fsN = Number(readField('fsNonce') || 0);
          if (fsN !== lastFsNonce) {
            lastFsNonce = fsN;
            const act = String(readField('fsAction') || '');
            const prm = String(readField('fsParam') || '');
            if (act) later(() => { void fsSetup.handle(act, prm).catch(() => {}); }, 80);
          }
          const rNonce = Number(readField('resolveNonce') || 0);
          if (rNonce !== lastResolveNonce) {
            lastResolveNonce = rNonce;
            later(() => { void runLinkResolve().catch(() => {}); }, 150);
          }
          const nonce = readScanNonce();
          const scanRequested = nonce !== lastScanNonce;
          lastScanNonce = nonce;
          const pNonce = Number(readField("probeNonce") || 0);
          const probeRequested = pNonce !== lastProbeNonce;
          lastProbeNonce = pNonce;
          if (probeRequested) {
            const target = String(readField("probeSourceId") || "");
            const tKey = String(readField("probeTableKey") || "");
            scheduleSync(false);
            later(() => { void runManualProbe(target, tKey); }, 120);
            return;
          }
          if (scanRequested) { scheduleSync(false); later(() => { void runDiscovery(true); }, 300); return; }
          scheduleSync(false);
          later(() => { void checkNewSourcesBg(); }, 400);        });
        if (typeof off === 'function') unsubs.push(off as () => void);
      } catch { /* 老宿主无该事件则跳过 */ }
    }
  }

  return async () => {
    // disposer：注销工具（宿主 register 返回的 disposer 逐个转发）；
    // store 的写链是进程级 globalThis 链，随进程退场，无需显式清理。
    disposed = true;
    clearTimeout(initTimer);
    clearTimeout(initFsTimer);
    clearTimeout(bootProbeTimer);
    clearTimeout(initCredTimer);
    credController.dispose();
    for (const off of skillDisposers) { try { off(); } catch { /* ignore */ } }
    toolDisposer();
    if (syncTimer) clearTimeout(syncTimer);
    for (const off of unsubs) { try { off(); } catch { /* ignore */ } }
    try { delete ctx.dataVoice; } catch { /* 只读 ctx：保留（无害） */ }
  };
}

