window.__ModuleLoader__.load({
	id: "@oh-summy/data-voice",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");
		// data-voice client v2：左侧栏入口 + 数据源面板 + @ 引用浮层。
try { window.__DV_LOAD__ = (window.__DV_LOAD__ || 0) + 1; } catch { }
// 数据通道（DESIGN.md「client 通道实测」）：
//   host 把索引快照写 <dataDir>/index.json + 每个注册工作区根 .datavoice/index.json；
//   client 经 ctx.remote.session.list() 找会话 → 其 cwd → ctx.remote.workspaceFiles.read(
//   sessionId, 宿主绝对路径) 读取。remote.session/workspaceFiles 软读（ctx.get），老宿主缺失时降级。
// 写操作（登记/删除/刷新）走 agent 工具（datavoice_add_source 等）——面板只做浏览与引导。
const P = require("@deepseek-ai/dsh-client-ui-primitives");
const inject = ["slots", "locale", "remote", "remote.directoryPicker", "configForms"];

const NS = "data-voice.panel";
const PACKAGE = "@oh-summy/data-voice";
const PANEL_ID = "dataVoice";
const ENTRY = "data-voice"; // cordis.patch.yml 的 entry id（configForms 写通道定位用）
const POLL_MS = 10000;

const zh = {
  panel: "数据源",
  panelSubtitle: "多源接入 · @ 引用 · 表档案",
  personalGroup: "个人数据源",
  sharedGroup: "公共数据源",
  noIndex: "索引快照未就绪",
  noIndexHint: "先在对话里让 agent 登记一个数据源（datavoice_add_source），再打开此页。",
  noSources: "还没有数据源",
  noSourcesHint: "在对话里说「帮我登记一个本地数据源（CSV / SQLite）」，agent 会完成登记与探查。",
  agentHint: "登记 / 删除数据源、刷新 schema 快照：在对话里告诉 agent（工具：datavoice_add_source / datavoice_remove_source / datavoice_refresh_schema）",
  refreshHint: "刷新该表 schema：让 agent 执行 datavoice_refresh_schema",
  schema: "表结构",
  tags: "标签",
  noTags: "（无）",
  probedAt: "最后探查",
  params: "连接参数",
  status: "状态",
  probeOk: "可用",
  probeFail: "探查失败",
  tablesCount: "张表",
  emptyProfile: "该表尚无档案（未探查 schema）——让 agent 执行 datavoice_list_tables 懒建档。",
  panelTitle: "data-voice 数据源",
  noMatch: "没有匹配的表——继续输入或让 agent 执行 datavoice_list_tables 浏览全部表。",
  loadFail: "索引快照读取失败（首次使用请先让 agent 登记数据源）。",
  insertHint: "点击插入 @源.表 引用",
  addSourceBtn: "＋ 添加数据源",
  formTitle: "登记数据源",
  formId: "源 ID",
  formIdHint: "字母数字点连字符，如 local-sales；@引用的前缀",
  formName: "显示名",
  formKind: "类型",
  formVisibility: "可见范围",
  visPersonal: "个人（仅本人）",
  visShared: "公共（团队共享）",
  formOwner: "登记人",
  formPathLocal: "本地路径（文件夹或 CSV/Excel/TSV/JSON/JSONL 文件）",
  formPathSqlite: "SQLite 文件路径（.db / .sqlite）",
  formTags: "业务标签（逗号分隔，初始键：订单/客户/财务…）",
  submit: "登记并探查",
  cancel: "取消",
  saving: "保存中…",
  saved: "已保存 ✓（正在生效…）",
  saveFail: "保存失败：",
  deleteSource: "删除",
  confirmDelete: "再点一次确认删除",
  dupId: "源 ID 已存在",
  badId: "ID 只允许字母数字点连字符",
};

const en = {
  panel: "Data Sources",
  panelSubtitle: "multi-source · @ refs · table profiles",
  personalGroup: "Personal sources",
  sharedGroup: "Shared sources",
  noIndex: "Index snapshot not ready",
  noIndexHint: "Ask the agent to register a source first (datavoice_add_source), then open this panel.",
  noSources: "No sources yet",
  noSourcesHint: "Say “register a local data source (CSV / SQLite)” in the chat — the agent will register and probe it.",
  agentHint: "Register / remove sources or refresh schema snapshots: ask the agent (tools: datavoice_add_source / datavoice_remove_source / datavoice_refresh_schema)",
  refreshHint: "Refresh this table's schema: ask the agent to run datavoice_refresh_schema",
  schema: "Schema",
  tags: "Tags",
  noTags: "(none)",
  probedAt: "Last probed",
  params: "Connection params",
  status: "Status",
  probeOk: "ok",
  probeFail: "probe failed",
  tablesCount: "tables",
  emptyProfile: "No profile for this table yet — ask the agent to run datavoice_list_tables to create one.",
  panelTitle: "data-voice sources",
  noMatch: "No matching table — keep typing or ask the agent to run datavoice_list_tables.",
  loadFail: "Index snapshot unavailable (register a source first).",
  insertHint: "Click to insert a @source.table reference",
  addSourceBtn: "＋ Add source",
  formTitle: "Register a data source",
  formId: "Source ID",
  formIdHint: "letters/digits/dots/dashes, e.g. local-sales; used as @ prefix",
  formName: "Display name",
  formKind: "Type",
  formVisibility: "Visibility",
  visPersonal: "Personal",
  visShared: "Shared",
  formOwner: "Owner",
  formPathLocal: "Local path (folder or CSV/TSV/JSON/JSONL file)",
  formPathSqlite: "SQLite file path (.db / .sqlite)",
  formTags: "Business tags (comma-separated; seed keys: orders/customers/finance…)",
  submit: "Register & probe",
  cancel: "Cancel",
  saving: "Saving…",
  saved: "Saved ✓ (taking effect…)",
  saveFail: "Save failed: ",
  deleteSource: "Delete",
  confirmDelete: "Click again to confirm",
  dupId: "Source ID already exists",
  badId: "ID allows letters/digits/dots/dashes only",
};

// ---- 索引快照读取（宿主绝对路径 + 会话作用域）----
async function loadIndex(ctx) {
  try {
    const sess = typeof ctx.get === "function" ? ctx.get("remote.session") : (ctx.remote && ctx.remote.session);
    const wf = typeof ctx.get === "function" ? ctx.get("remote.workspaceFiles") : (ctx.remote && ctx.remote.workspaceFiles);
    if (!sess || typeof sess.list !== "function" || !wf || typeof wf.read !== "function") return null;
    const listed = await sess.list({});
    if (!listed || !listed.ok || !Array.isArray(listed.value && listed.value.items)) return null;
    const items = listed.value.items.filter((s) => s && typeof s.cwd === "string" && s.cwd);
    if (items.length === 0) return null;
    items.sort((a, b) => ((b.agentAvailable ? 1 : 0) - (a.agentAvailable ? 1 : 0)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
    for (const s of items.slice(0, 5)) {
      const abs = s.cwd.replace(/\/+$/, "") + "/.datavoice/index.json";
      const res = await wf.read(s.sessionId, abs, {});
      if (res && res.ok && res.value && typeof res.value.text === "string" && res.value.text.trim()) {
        try { return JSON.parse(res.value.text); } catch { continue; }
      }
    }
    return null;
  } catch { return null; }
}

// ---- 侧边栏入口图标（logo 迷你版：三递进条 + 琥珀火花）----
function DataVoiceIcon(props) {
  const size = props && props.size ? props.size : 18;
  const active = !!(props && props.active);
  const main = active ? "#3b82f6" : "currentColor";
  return React.createElement("svg", { width: size, height: size, viewBox: "0 0 48 48", "aria-hidden": true },
    React.createElement("rect", { x: 11, y: 27, width: 6, height: 10, rx: 2.5, fill: main, opacity: 0.7 }),
    React.createElement("rect", { x: 21, y: 21, width: 6, height: 16, rx: 2.5, fill: main, opacity: 0.85 }),
    React.createElement("rect", { x: 31, y: 14, width: 6, height: 23, rx: 2.5, fill: main }),
    React.createElement("circle", { cx: 34, cy: 9.5, r: 3.5, fill: "#fbbf24" }),
  );
}

// ---- 数据源面板（main 面板，key = PANEL_ID；浏览 + agent 引导，写操作走工具）----
const KIND_LABEL = { demo: "示例", local: "本地", sqlite: "SQLite", pg: "PostgreSQL", bq: "BigQuery", "lark-base": "飞书多维", "lark-sheet": "飞书表格", "gws-sheet": "Google 表格" };
const KIND_ENUM = ["demo", "local", "sqlite", "bq", "lark-base", "lark-sheet", "gws-sheet"];

// ---- sources 字段定义（configForms JSON 往返：面板程序化写，用户不见原始文本）----
function sourcesFieldDefinition(field) {
  const base = P.settingsTextField(field.path);
  return {
    ...base,
    format(value) { return JSON.stringify(Array.isArray(value) ? value : [], null, 2); },
    parse(text) {
      let list;
      try { list = JSON.parse(text); } catch { return undefined; }
      if (!Array.isArray(list)) return undefined;
      const ok = list.every((s) => s && typeof s === "object"
        && typeof s.id === "string" && /^[A-Za-z0-9_.-]+$/.test(s.id)
        && typeof s.name === "string"
        && (s.visibility === "personal" || s.visibility === "shared")
        && typeof s.owner === "string"
        && s.params && typeof s.params === "object" && !Array.isArray(s.params)
        && Object.entries(s.params).every(([k, v]) => typeof k === "string" && typeof v === "string"));
      if (!ok) return undefined;
      return { kind: "set", value: list.map((s) => ({
        id: s.id, kind: s.kind, name: s.name, visibility: s.visibility, owner: s.owner,
        params: { ...s.params }, tags: Array.isArray(s.tags) ? s.tags.map(String) : [], createdAt: String(s.createdAt || ""),
      })) };
    },
  };
}

// 面板写通道：configForms get(ENTRY) → SettingsFormModel → edit+save（connect-lark 设置页同型）
function createSourcesWriter(ctx) {
  // 写通道 v2：ctx.remote.settings.update（官方 remote，无 configForms writable 栅栏）。
  // settings.update(ns, patch, expectedRevision) 把 patch 合并进 data-voice 的用户配置节。
  const getSettings = () => {
    try {
      const s = typeof ctx.get === "function" ? ctx.get("remote.settings") : (ctx.remote && ctx.remote.settings);
      return s && typeof s.update === "function" ? s : null;
    } catch { return null; }
  };
  const dbg = (m) => { try { window.__DV_WRITER_DBG__ = (window.__DV_WRITER_DBG__ || []).concat(m); } catch { } };
  const settings = getSettings();
  if (!settings) { dbg("remote.settings.update 不可用"); return null; }
  dbg("writer ready (settings.update)");
  return {
    async save(next) {
      const res = await settings.update("data-voice", { sources: next }, undefined);
      if (res && res.ok === false) throw new Error(res.error && res.error.message || "settings.update 被拒绝");
    },
    async scan() {
      await settings.update("data-voice", { scanNonce: Date.now() }, undefined);
    },
    async probeTables(sourceId) {
      await settings.update("data-voice", { probeSourceId: sourceId, probeNonce: Date.now() }, undefined);
    },
    async resolveLink(url) {
      const nonce = Date.now();
      await settings.update("data-voice", { resolveUrl: url, resolveNonce: nonce }, undefined);
      return nonce;
    },
  };
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

// 轻量目录浏览弹窗：调宿主 remote.directoryPicker.list（复用 DSH 本身的能力，不自造文件树 API）
function DataVoicePanel(ctx, writer, renderFactorySlot) {
  const t = ctx.locale.bind(NS);
  const [index, setIndex] = React.useState(null);
  const [failed, setFailed] = React.useState(false);
  const [src, setSrc] = React.useState(null);
  const [tbl, setTbl] = React.useState(null);
  const [showForm, setShowForm] = React.useState(false);
  const [formErr, setFormErr] = React.useState('');
  const [saveState, setSaveState] = React.useState('idle');
  const [confirmId, setConfirmId] = React.useState(null);
  const [draft, setDraft] = React.useState({
    mode: 'local', kind: 'local', name: '', autoName: '', visibility: 'personal', owner: 'current-user',
    rootPath: '', dbSubKind: 'sqlite', dbPath: '', pgHost: '127.0.0.1', pgPort: '5432', pgUser: '', pgDatabase: '',
    selectedDbId: '', url: '', tags: [],
  });
  const [pickOpen, setPickOpen] = React.useState(false);
  const [tagInput, setTagInput] = React.useState('');
  const [dbManual, setDbManual] = React.useState(false);
  const [scanning, setScanning] = React.useState(false);
  const [linkMeta, setLinkMeta] = React.useState(null);
  const [linkResolving, setLinkResolving] = React.useState(false);
  const [linkExpectNonce, setLinkExpectNonce] = React.useState(0);
  const linkTimerRef = React.useRef(null);

  const PRESET_TAGS = ['订单', '客户', '财务', '商品', '营销', '供应链', '运营', '用户', '人力', '风控'];
  const selectedTags = Array.isArray(draft.tags) ? draft.tags : [];
  const allTagChips = PRESET_TAGS.concat(selectedTags.filter((x) => !PRESET_TAGS.includes(x)));

  const refresh = React.useCallback(() => {
    let alive = true;
    loadIndex(ctx).then((idx) => { if (alive) { setIndex(idx); setFailed(idx === null); } });
    return () => { alive = false; };
  }, [ctx]);

  React.useEffect(() => {
    const dispose = refresh();
    const timer = setInterval(() => { loadIndex(ctx).then((idx) => { setIndex(idx); setFailed(idx === null); }); }, POLL_MS);
    return () => { dispose(); clearInterval(timer); };
  }, [refresh]);

  const sources = index && Array.isArray(index.sources) ? index.sources : [];
  const tables = index && Array.isArray(index.tables) ? index.tables : [];
  const dbCandidates = index && Array.isArray(index.dbCandidates) ? index.dbCandidates : [];
  const personal = sources.filter((s) => s.visibility !== 'shared');
  const shared = sources.filter((s) => s.visibility === 'shared');
  const activeSrc = src ? sources.find((s) => s.id === src) : null;
  const activeTables = activeSrc ? tables.filter((x) => x.sourceId === activeSrc.id) : [];
  const activeTbl = activeSrc && tbl ? activeTables.find((x) => x.tableId === tbl) : null;

  const basename = (p) => { let s = String(p || ''); while (s.endsWith('/')) s = s.slice(0, -1); return s.split('/').pop() || s; };
  const fillName = (base, cur) => ({ name: (!cur.name || cur.name === cur.autoName) ? base : cur.name, autoName: base });
  const toggleTag = (tag) => {
    const next = selectedTags.includes(tag) ? selectedTags.filter((x) => x !== tag) : selectedTags.concat([tag]);
    setDraft((prev) => { const cur = Array.isArray(prev.tags) ? prev.tags : []; return { ...prev, tags: cur.includes(tag) ? cur.filter((x) => x !== tag) : cur.concat([tag]) }; });
  };
  const addCustomTag = () => {
    const v = tagInput.trim().slice(0, 20);
    if (!v) return;
    setDraft((prev) => { const cur = Array.isArray(prev.tags) ? prev.tags : []; return { ...prev, tags: cur.includes(v) ? cur : cur.concat([v]) }; });
    setTagInput('');
  };
  const pickDbCandidate = (c) => {
    setFormErr('');
    if (c.kind === 'pg') {
      setDraft((prev) => ({ ...prev, ...fillName(c.name, prev), dbSubKind: 'pg', kind: 'pg', pgHost: c.params.host || '127.0.0.1', pgPort: String(c.params.port || '5432'), pgUser: c.params.user || '', pgDatabase: c.params.database || '', selectedDbId: c.id }));
    } else {
      setDraft((prev) => ({ ...prev, ...fillName(c.name, prev), dbSubKind: 'sqlite', kind: 'sqlite', dbPath: c.params.dbPath || '', selectedDbId: c.id }));
    }
  };
  const runDbScan = async () => {
    if (!writer || scanning) return;
    setScanning(true); setFormErr('');
    try { if (writer.scan) await writer.scan(); } catch (e) { setFormErr(String((e && e.message) || e)); setScanning(false); return; }
    [1500, 4000, 8000, 12000].forEach((ms) => setTimeout(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, ms));
    setTimeout(() => setScanning(false), 12000);
  };

  // 粘贴链接自动识别（防抖 450ms）：宿主解析标题/类型/表预览 → 快照 linkResolution 回填
  const triggerLinkResolve = async (u) => {
    const url = String(u || '').trim();
    if (!writer || !url.startsWith('http')) return;
    setLinkResolving(true);
    setLinkMeta(null);
    try {
      const nonce = await writer.resolveLink(url);
      setLinkExpectNonce(nonce);
    } catch (e) {
      setLinkResolving(false);
      setLinkMeta({ url, ok: false, error: '发起识别失败：' + String((e && e.message) || e) });
    }
  };

  React.useEffect(() => {
    if (!linkResolving) return undefined;
    const t = setInterval(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, 900);
    const stop = setTimeout(() => { setLinkResolving(false); setLinkMeta((m) => m || { url: '', ok: false, error: '识别超时：链接可能无法访问或权限未配置，可点「重新拉取」重试' }); }, 35000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [linkResolving, ctx]);

  React.useEffect(() => {
    const res = index && index.linkResolution;
    if (!res || !linkExpectNonce || res.nonce !== linkExpectNonce) return;
    setLinkResolving(false);
    if (res.ok) {
      setDraft((prev) => ({ ...prev, kind: res.kind || prev.kind, ...fillName(res.title || prev.name || '数据源', prev) }));
    }
    setLinkMeta(res);
  }, [index && index.linkResolution, linkExpectNonce, draft.mode]);

  React.useEffect(() => () => { if (linkTimerRef.current) clearTimeout(linkTimerRef.current); }, []);

  const onLinkUrlChange = (v) => {
    setDraft((prev) => ({ ...prev, url: v }));
    if (linkTimerRef.current) clearTimeout(linkTimerRef.current);
    const u = String(v || '').trim();
    if (!u || u.length < 12 || u.indexOf('http') !== 0) { setLinkMeta(null); setLinkResolving(false); return; }
    linkTimerRef.current = setTimeout(() => { triggerLinkResolve(u); }, 450);
  };

  const linkStatusView = draft.mode === 'link' ? (
    linkResolving && !linkMeta
      ? React.createElement('div', { style: { marginTop: '6px', fontSize: '12px', color: '#3b82f6' } }, '⟳ 正在识别链接类型并拉取文档标题…')
      : linkMeta && linkMeta.ok
        ? React.createElement('div', { style: { marginTop: '6px', padding: '8px 10px', borderRadius: '8px', border: '1px solid rgba(34,197,94,0.4)', background: 'rgba(34,197,94,0.07)', fontSize: '12px' } },
            React.createElement('div', { style: { fontWeight: 600 } }, '✓ 已识别：' + (linkMeta.typeLabel || '') + ' · 《' + (linkMeta.title || '') + '》'),
            React.createElement('div', { style: { opacity: 0.75, marginTop: '2px' } }, '显示名已自动填入' + (linkMeta.tableCount !== undefined ? '；共 ' + linkMeta.tableCount + ' 张表' + (linkMeta.previewTables && linkMeta.previewTables.length ? '（' + linkMeta.previewTables.join('、') + (linkMeta.tableCount > linkMeta.previewTables.length ? '…' : '') + '）' : '') : '')))
        : linkMeta && !linkMeta.ok
          ? React.createElement('div', { style: { marginTop: '6px', padding: '8px 10px', borderRadius: '8px', border: '1px solid rgba(245,158,11,0.45)', background: 'rgba(245,158,11,0.08)', fontSize: '12px' } },
              React.createElement('div', { style: { lineHeight: 1.5 } }, linkMeta.error || '未能识别该链接'),
              React.createElement('button', { type: 'button', className: 'dv-btn', style: { marginTop: '6px', fontSize: '12px', padding: '2px 10px' }, onClick: () => triggerLinkResolve(draft.url) }, '重新拉取'))
          : null
  ) : null;

  const scanTables = (sourceId) => {
    if (!writer || !sourceId) return;
    writer.probeTables(sourceId).then(() => {
      [1500, 4000, 8000].forEach((ms) => setTimeout(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, ms));
    }).catch((e) => setFormErr(String((e && e.message) || e)));
  };

  const submitSource = async () => {
    if (!writer) return;
    const id = 'src-' + Date.now().toString(36);
    const list = sources.map((s) => ({
      id: s.id, kind: s.kind, name: s.name, visibility: s.visibility,
      owner: s.owner || 'current-user', params: s.params || {}, tags: s.tags || [], createdAt: s.createdAt || '',
    }));
    let kind = 'local';
    const params = {};
    if (draft.mode === 'local') {
      if (!draft.rootPath.trim()) { setFormErr('请先点「选择」挑选文件夹/文件，或直接输入路径'); return; }
      kind = 'local'; params.rootPath = draft.rootPath.trim();
    } else if (draft.mode === 'db') {
      if (draft.dbSubKind === 'pg') {
        if (!draft.pgDatabase.trim()) { setFormErr('请选择一个 PostgreSQL 数据库，或展开手动输入填写数据库名'); return; }
        kind = 'pg';
        params.host = (draft.pgHost || '127.0.0.1').trim();
        params.port = String(draft.pgPort || '5432').trim();
        params.database = draft.pgDatabase.trim();
        if (draft.pgUser && draft.pgUser.trim()) params.user = draft.pgUser.trim();
      } else {
        if (!draft.dbPath.trim()) { setFormErr('请点选一个 SQLite 数据库，或展开手动输入文件路径'); return; }
        kind = 'sqlite'; params.dbPath = draft.dbPath.trim();
      }
    } else if (draft.mode === 'link') {
      const u0 = draft.url.trim();
      if (!u0) { setFormErr('请粘贴数据源链接'); return; }
      if (!linkMeta || linkMeta.url !== u0) {
        triggerLinkResolve(u0);
        setFormErr(linkMeta && !linkMeta.ok && linkMeta.url === u0 ? '' : '正在自动识别链接，识别出标题后会填入显示名，请稍候再点登记');
        return;
      }
      if (!linkMeta.ok) { setFormErr('链接暂未能识别（可先修复权限/授权后点重新拉取，或手动填显示名后再次尝试）'); return; }
      params.url = u0;
      kind = linkMeta.kind || 'lark-base';
      if (linkMeta.appToken) params.appToken = linkMeta.appToken;
      if (linkMeta.spreadsheetToken) params.spreadsheetToken = linkMeta.spreadsheetToken;
    }
    const entry = {
      id, kind, name: draft.name.trim() || (params.database || params.dbPath || params.rootPath || id),
      visibility: draft.visibility, owner: draft.owner.trim() || 'current-user', params,
      tags: selectedTags.slice(), createdAt: new Date().toISOString(),
    };
    setSaveState('saving'); setFormErr('');
    try {
      await writer.save(list.concat([entry]));
      setSaveState('saved'); setShowForm(false);
      setDraft({ mode: 'local', kind: 'local', name: '', autoName: '', visibility: 'personal', owner: 'current-user', rootPath: '', dbSubKind: 'sqlite', dbPath: '', pgHost: '127.0.0.1', pgPort: '5432', pgUser: '', pgDatabase: '', selectedDbId: '', url: '', tags: [] });
      setTimeout(() => refresh(), 1200); setTimeout(() => refresh(), 4000);
      setTimeout(() => setSaveState('idle'), 4000);
    } catch (error) {
      setSaveState('idle');
      setFormErr(t('saveFail') + ((error && error.message) ? error.message : String(error)));
    }
  };

  const deleteSource = async (id) => {
    if (!writer) return;
    if (confirmId !== id) { setConfirmId(id); return; }
    setConfirmId(null);
    try {
      const next = (Array.isArray(sources) ? sources : []).filter((s) => s.id !== id).map((s) => ({
        id: s.id, kind: s.kind, name: s.name, visibility: s.visibility,
        owner: s.owner || 'current-user', params: s.params || {}, tags: s.tags || [], createdAt: s.createdAt || '',
      }));
      await writer.save(next);
      if (src === id) { setSrc(null); setTbl(null); }
      setTimeout(() => refresh(), 1200);
    } catch (error) { setFormErr(t('saveFail') + ((error && error.message) ? error.message : String(error))); }
  };

  const card = { border: '1px solid rgba(127,127,127,0.25)', borderRadius: '10px', padding: '10px 12px', cursor: 'pointer', background: 'transparent' };
  const cardActive = { ...card, borderColor: '#3b82f6', background: 'rgba(59,130,246,0.05)' };
  const small = { fontSize: '12px', opacity: 0.65 };
  const groupLabel = { fontSize: '12px', fontWeight: 600, opacity: 0.7, margin: '14px 0 6px' };
  const dot = (color) => ({ width: '8px', height: '8px', borderRadius: '50%', background: color, display: 'inline-block', flexShrink: 0 });

  const SourceRow = (s) => {
    const count = tables.filter((x) => x.sourceId === s.id).length;
    const dotColor = s.probeOk === false ? '#ef4444' : (count > 0 ? '#22c55e' : '#3b82f6');
    return React.createElement('div', {
      key: s.id, className: 'dv-card',
      style: { ...(activeSrc && activeSrc.id === s.id ? cardActive : card), position: 'relative' },
      onClick: () => { setSrc(activeSrc && activeSrc.id === s.id ? null : s.id); setTbl(null); },
    },
      React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', paddingRight: '8px' } },
        React.createElement('span', { style: dot(dotColor) }),
        React.createElement('span', { style: { fontWeight: 600, flex: '0 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, s.name || s.id),
        React.createElement('span', { className: 'dv-pill' }, KIND_LABEL[s.kind] || s.kind),
      ),
      s.params && Object.keys(s.params).length > 0 ? React.createElement('div', { style: { ...small, marginTop: '4px', wordBreak: 'break-all' } },
        Object.entries(s.params).map(([k, v]) => k + '=' + v).join('  ')) : null,
      React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px' } },
        React.createElement('span', { style: small }, count + ' ' + t('tablesCount')),
        React.createElement('button', {
          className: 'dv-btn dv-btn-danger', style: { marginLeft: 'auto' },
          onClick: (e) => { e.stopPropagation(); deleteSource(s.id); },
        }, confirmId === s.id ? t('confirmDelete') : t('deleteSource')),
      ),
    );
  };

  const sourceGroup = (label, list, color) => {
    if (list.length === 0) return null;
    return [React.createElement('div', { key: 'g-' + label, style: groupLabel },
      React.createElement('span', { style: { ...dot(color), marginRight: '6px' } }), label),
      React.createElement('div', { key: 'gl-' + label, style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, list.map(SourceRow))];
  };

  const tableRow = (x) => {
    const active2 = activeTbl && activeTbl.tableId === x.tableId;
    return React.createElement('div', {
      key: x.tableId,
      style: { ...card, ...(active2 ? { borderColor: '#3b82f6', background: 'rgba(59,130,246,0.05)' } : {}), padding: '8px 10px' },
      onClick: () => setTbl(active2 ? null : x.tableId),
    },
      React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        React.createElement('span', { style: { fontWeight: 600 } }, x.displayName || x.tableId),
        (x.tags || []).slice(0, 4).map((tag) => React.createElement('span', { key: tag, className: 'dv-pill' }, tag)),
      ),
      x.probedAt ? React.createElement('div', { style: small }, fmtTime(x.probedAt)) : null,
    );
  };

  const profileView = activeTbl ? React.createElement('div', { style: { marginTop: '10px', ...card, cursor: 'default' } },
      React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' } },
        React.createElement('span', { style: { fontWeight: 700 } }, '@' + activeSrc.id + '.' + activeTbl.tableId),
        (activeTbl.tags || []).length > 0 ? React.createElement('span', { style: small }, t('tags') + ': ' + activeTbl.tags.join(', ')) : null,
      ),
      activeTbl.columns && activeTbl.columns.length > 0
        ? React.createElement('div', null,
            React.createElement('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' } },
              React.createElement('thead', null, React.createElement('tr', null, ['列名', '类型', '可空', '示例'].map((h) => React.createElement('th', { key: h, style: { textAlign: 'left', padding: '3px 8px', borderBottom: '1px solid rgba(127,127,127,0.3)' } }, h)))),
              React.createElement('tbody', null, activeTbl.columns.map((c) => React.createElement('tr', { key: c.name },
                React.createElement('td', { style: { padding: '3px 8px', borderBottom: '1px solid rgba(127,127,127,0.15)' } }, c.name),
                React.createElement('td', { style: { padding: '3px 8px', borderBottom: '1px solid rgba(127,127,127,0.15)', opacity: 0.8 } }, c.type),
                React.createElement('td', { style: { padding: '3px 8px', borderBottom: '1px solid rgba(127,127,127,0.15)' } }, c.nullable ? '✓' : ''),
                React.createElement('td', { style: { padding: '3px 8px', borderBottom: '1px solid rgba(127,127,127,0.15)', opacity: 0.6 } }, String(c.sample !== undefined ? c.sample : '')),
              ))),
            ),
            React.createElement('div', { style: { ...small, marginTop: '6px' } }, t('probedAt') + ': ' + fmtTime(activeTbl.probedAt)),
          )
        : React.createElement('div', { style: { ...small, padding: '8px 0' } }, t('emptyProfile')),
      activeSrc ? React.createElement('div', { style: { ...small, marginTop: '8px', color: '#3b82f6' } }, '⟳ ' + t('refreshHint') + '（sourceId=' + activeSrc.id + ', tableId=' + activeTbl.tableId + '）') : null,
    ) : null;

  const input = (label, key, placeholder, onValue) => React.createElement('label', { key, style: { display: 'block', marginTop: '8px' } },
    React.createElement('div', { style: { ...small, marginBottom: '3px' } }, label),
    React.createElement('input', {
      className: 'dv-input', value: draft[key] || '', placeholder: placeholder || '',
      onChange: (e) => { if (onValue) onValue(e.target.value); else setDraft((prev) => ({ ...prev, [key]: e.target.value })); },
    }));

  // 本地数据库候选列表（宿主探测结果：SQLite 文件 + 运行中的 PG 库）
  const selectedDbSummary = (() => {
    if (!draft.selectedDbId) return '';
    if (draft.dbSubKind === 'pg') return 'PostgreSQL · ' + (draft.pgHost || '127.0.0.1') + ':' + (draft.pgPort || '5432') + ' / ' + draft.pgDatabase;
    return 'SQLite · ' + draft.dbPath;
  })();
  const dbPickerView = React.createElement('div', { style: { marginTop: '8px' } },
    React.createElement('div', { style: { display: 'flex', alignItems: 'center', marginBottom: '8px' } },
      React.createElement('span', { style: { fontSize: '13px', fontWeight: 600 } }, '本机数据库（点选即接入）'),
      React.createElement('button', { type: 'button', className: 'dv-btn', style: { marginLeft: 'auto' }, disabled: scanning, onClick: runDbScan },
        scanning ? '正在探测 / 启动本地服务…' : '⟳ 扫描 / 启动本地服务'),
    ),
    dbCandidates.length > 0
      ? React.createElement('div', { style: { maxHeight: '240px', overflowY: 'auto' } },
          dbCandidates.map((c) => React.createElement('div', {
            key: c.id, className: 'dv-db-item' + (draft.selectedDbId === c.id ? ' dv-db-item-on' : ''),
            onClick: () => pickDbCandidate(c),
          },
            React.createElement('div', { style: { flex: 1, minWidth: 0 } },
              React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                React.createElement('span', { style: { fontWeight: 600, fontSize: '13px' } }, (c.kind === 'pg' ? '🐘 ' : '🗄 ') + c.name),
                React.createElement('span', { className: 'dv-pill' }, c.kind === 'pg' ? 'PostgreSQL' : 'SQLite'),
              ),
              React.createElement('div', { style: { ...small, marginTop: '2px', wordBreak: 'break-all' } }, c.sub || ''),
            ),
            draft.selectedDbId === c.id
              ? React.createElement('span', { style: { color: '#3b82f6', fontWeight: 600, fontSize: '12px', flexShrink: 0 } }, '✓ 已选')
              : React.createElement('span', { className: 'dv-btn', style: { fontSize: '12px', flexShrink: 0 } }, '选择'),
          )),
        )
      : React.createElement('div', { style: { ...card, cursor: 'default', borderStyle: 'dashed', ...small, marginBottom: '6px' } },
          scanning ? '正在扫描本机 SQLite 文件并检测/启动 PostgreSQL…' : '还没检测到数据库——点「扫描 / 启动本地服务」自动发现本机 SQLite 文件与 PostgreSQL（检测到未启动的本机 PG 会自动启动）'),
    selectedDbSummary ? React.createElement('div', { style: { fontSize: '12px', color: '#3b82f6', marginTop: '4px' } }, '已选：' + selectedDbSummary) : null,
    React.createElement('div', { style: { marginTop: '8px' } },
      React.createElement('button', { type: 'button', className: 'dv-btn', style: { fontSize: '12px', padding: '3px 10px' }, onClick: () => setDbManual(!dbManual) }, dbManual ? '收起手动输入 ▲' : '手动输入连接 ▼'),
    ),
    dbManual ? React.createElement('div', { style: { marginTop: '4px' } },
      React.createElement('div', { style: { display: 'flex', gap: '6px', margin: '6px 0' } },
        [['sqlite', 'SQLite 文件'], ['pg', 'PostgreSQL']].map(([k, label]) => React.createElement('button', {
          key: k, type: 'button', className: 'dv-seg' + (draft.dbSubKind === k ? ' dv-seg-on' : ''),
          onClick: () => setDraft((prev) => ({ ...prev, dbSubKind: k })),
        }, label))),
      draft.dbSubKind === 'pg'
        ? React.createElement('div', null,
            React.createElement('div', { style: { display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '8px' } }, input('主机', 'pgHost', '127.0.0.1'), input('端口', 'pgPort', '5432')),
            React.createElement('div', { style: { display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '8px' } }, input('数据库名', 'pgDatabase', 'mydb'), input('用户名（留空用当前系统用户）', 'pgUser', '')),
          )
        : input('SQLite 文件路径', 'dbPath', '/path/to/db.sqlite'),
    ) : null,
  );

  const formCard = showForm ? React.createElement('div', { className: 'dv-card', style: { margin: '12px 0', cursor: 'default', padding: '16px 18px' } },
    React.createElement('div', { className: 'dv-modes', style: { marginBottom: '6px' } },
      [['local', '📁 文件夹 / 文件'], ['db', '🗄 本地数据库'], ['link', '🔗 链接']].map(([key, label]) => React.createElement('button', {
        key, type: 'button', className: 'dv-mode' + (draft.mode === key ? ' dv-mode-on' : ''),
        onClick: () => setDraft((prev) => ({ ...prev, mode: key })),
      }, label))),
    draft.mode === 'local' ? React.createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'flex-end' } },
      React.createElement('div', { style: { flex: 1 } }, input('本地路径（文件夹或 CSV/Excel/TSV/JSON/JSONL 文件）', 'rootPath', '/path/to/folder-or-file.csv', (v) => {
        const base = basename(v);
        if (base) setDraft((prev) => ({ ...prev, rootPath: v, ...fillName(base, prev) }));
      })),
      React.createElement('button', { type: 'button', className: 'dv-btn', style: { marginBottom: '2px', flexShrink: 0 }, onClick: () => setPickOpen(true) }, '📂 选择'),
    ) : null,
    draft.mode === 'db' ? dbPickerView : null,
    draft.mode === 'link' ? React.createElement('div', null,
      input('🔗 粘贴数据源链接（飞书 wiki/base/sheets 或 Google Sheets 链接，粘贴后自动拉取标题）', 'url', 'https://xxx.feishu.cn/wiki/… 或 https://docs.google.com/spreadsheets/d/…', onLinkUrlChange),
      linkStatusView) : null,
    input(t('formName'), 'name', '默认取文件 / 库名，可修改'),
    React.createElement('div', { style: { marginTop: '10px' } },
      React.createElement('div', { style: { ...small, marginBottom: '4px' } }, t('formVisibility')),
      React.createElement('div', { style: { display: 'flex', gap: '6px' } },
        [['personal', t('visPersonal')], ['shared', t('visShared')]].map(([v, label]) => React.createElement('button', {
          key: v, type: 'button', className: 'dv-seg' + (draft.visibility === v ? ' dv-seg-on' : ''),
          onClick: () => setDraft((prev) => ({ ...prev, visibility: v })),
        }, label)))),
    React.createElement('div', { style: { marginTop: '10px' } },
      React.createElement('div', { style: { ...small, marginBottom: '4px' } }, '业务标签（点击选择，或自定义添加）'),
      React.createElement('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
        allTagChips.map((tag) => React.createElement('button', {
          key: tag, type: 'button', className: 'dv-tag' + (selectedTags.includes(tag) ? ' dv-tag-on' : ''),
          onClick: () => toggleTag(tag),
        }, (selectedTags.includes(tag) ? '✓ ' : '') + tag))),
      React.createElement('div', { style: { display: 'flex', gap: '6px', marginTop: '6px', maxWidth: '360px' } },
        React.createElement('input', {
          className: 'dv-input', style: { fontSize: '12px', padding: '4px 8px' }, value: tagInput, placeholder: '自定义标签，回车或点添加',
          onChange: (e) => setTagInput(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); addCustomTag(); } },
        }),
        React.createElement('button', { type: 'button', className: 'dv-btn', style: { flexShrink: 0 }, onClick: addCustomTag }, '添加'),
      ),
    ),
    formErr ? React.createElement('div', { style: { marginTop: '8px', color: '#ef4444', fontSize: '12px' } }, formErr) : null,
    React.createElement('div', { style: { display: 'flex', gap: '8px', marginTop: '14px' } },
      React.createElement('button', { type: 'button', className: 'dv-btn dv-btn-primary', onClick: submitSource, disabled: saveState === 'saving' },
        saveState === 'saving' ? t('saving') : t('submit')),
      React.createElement('button', { type: 'button', className: 'dv-btn', onClick: () => { setShowForm(false); setFormErr(''); } }, t('cancel')),
      saveState === 'saved' ? React.createElement('span', { style: { ...small, color: '#22c55e', alignSelf: 'center' } }, t('saved')) : null,
    ),
  ) : null;

  // DSH 原生目录选择弹窗（与「添加工作区」完全同款 Component Factory，不自绘）
  try { window.__DV_RFS_TYPE__ = typeof renderFactorySlot; window.__DV_PICK_OPEN_STATE__ = pickOpen; } catch { }
  let nativeDirDialog = null;
  try { nativeDirDialog = (typeof renderFactorySlot === 'function')
    ? renderFactorySlot('directory.browser.web', {
        open: pickOpen && draft.mode === 'local',
        busy: false,
        onPicked: (p) => {
          const base = basename(p);
          setDraft((prev) => ({ ...prev, rootPath: p, ...fillName(base, prev) }));
          setPickOpen(false);
          setFormErr('');
        },
        onCancel: () => setPickOpen(false),
        onError: (msg) => { setPickOpen(false); setFormErr('目录选择失败：' + (msg || '')); },
      })
    : null; } catch (err) { try { window.__DV_FACTORY_ERR__ = String(err && err.stack || err); } catch { } nativeDirDialog = null; }

  return React.createElement('div', { className: 'dv-panel-root', style: { padding: '20px 24px', maxWidth: '960px', height: '100%', overflowY: 'auto' } },
    nativeDirDialog,
    React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' } },
      React.createElement('h2', { style: { margin: 0, fontSize: '18px' } }, t('panel')),
      React.createElement('span', { style: small }, t('panelSubtitle')),
      React.createElement('button', {
        className: 'dv-btn dv-btn-primary', style: { marginLeft: 'auto' },
        onClick: () => { setShowForm(!showForm); setFormErr(''); if (!showForm && draft.mode === 'db') setTimeout(runDbScan, 300); }, disabled: !writer,
      }, t('addSourceBtn')),
      saveState === 'saved' ? React.createElement('span', { style: { ...small, color: '#22c55e' } }, t('saved')) : null,
    ),
    formErr && !showForm ? React.createElement('div', { style: { marginTop: '6px', color: '#ef4444', fontSize: '12px' } }, formErr) : null,
    formCard,
    failed
      ? React.createElement('div', { style: { ...card, borderStyle: 'dashed', margin: '12px 0' } },
          React.createElement('div', null, t('noIndex')),
          React.createElement('div', { style: small }, t('noIndexHint')),
        )
      : sources.length === 0
        ? React.createElement('div', { style: { ...card, borderStyle: 'dashed', margin: '12px 0' } },
            React.createElement('div', null, t('noSources')),
            React.createElement('div', { style: small }, t('noSourcesHint')),
          )
        : [
            React.createElement('div', { key: 'layout', style: { display: 'grid', gridTemplateColumns: 'minmax(260px, 340px) 1fr', gap: '16px', marginTop: '8px' } },
              React.createElement('div', null,
                sourceGroup(t('personalGroup'), personal, '#3b82f6'),
                sourceGroup(t('sharedGroup'), shared, '#22c55e'),
              ),
              React.createElement('div', null,
                activeSrc
                  ? [
                      React.createElement('div', { key: 'tables-label', style: groupLabel }, (activeSrc.name || activeSrc.id) + ' · ' + activeTables.length + ' ' + t('tablesCount')),
                      activeTables.length > 0 ? activeTables.map(tableRow) : React.createElement('div', { key: 'no-tbl', style: { ...card, borderStyle: 'dashed', cursor: 'default' } }, '该源还没有已建档的表。点击下面按钮探查表结构：'),
                      React.createElement('div', { key: 'scan-tbls', style: { marginTop: '8px' } },
                        React.createElement('button', { className: 'dv-btn', onClick: () => scanTables(activeSrc.id) }, '扫描该源的表')),
                      profileView,
                    ]
                  : React.createElement('div', { key: 'idle-hint', style: { ...small, padding: '12px 4px' } }, '← 点击左侧数据源查看表与档案'),
              ),
            ),
            React.createElement('div', { key: 'agent', style: { ...small, marginTop: '18px', padding: '8px 10px', border: '1px dashed rgba(127,127,127,0.3)', borderRadius: '8px' } }, t('agentHint')),
          ],
  );
}

// ---- 原生 @ 引用源（宿主 ctx.inputTriggers.registerSource；复用 DSH 菜单与 chip 渲染）----
function dvRefToClip(ref) {
  if (typeof ref !== 'string') return String(ref || '');
  if (ref.startsWith('src:')) return '@' + ref.slice(4);
  if (ref.startsWith('tbl:')) { const r = ref.slice(4); const i = r.indexOf(':'); return i > 0 ? '@' + r.slice(0, i) + '.' + r.slice(i + 1) : '@' + r; }
  return ref;
}
function createDataVoiceSource(ctx) {
  let cached = null;
  let cachedAt = 0;
  let inflight = null;
  const getIndex = () => {
    if (cached && Date.now() - cachedAt < 2000) return Promise.resolve(cached);
    if (inflight) return inflight;
    inflight = Promise.resolve(loadIndex(ctx)).then((idx) => {
      inflight = null;
      if (idx && Array.isArray(idx.sources)) { cached = idx; cachedAt = Date.now(); return idx; }
      return cached || { sources: [], tables: [] };
    }).catch(() => { inflight = null; return cached || { sources: [], tables: [] }; });
    return inflight;
  };
  try { if (ctx.remote && typeof ctx.remote.$on === 'function') ctx.remote.$on('settings/document-updated', () => { cachedAt = 0; }); } catch { }
  const kindLabel = (k) => KIND_LABEL[k] || k || '';
  return {
    trigger: '@',
    name: 'dataVoice', // 必须与 onPick insert.source 一致（controller.serializeReference 按 s.name === source 查 codec）
    order: 3,
    showGroupTitle: false,
    async candidates(_session, req) {
      const idx = await getIndex();
      if (req.signal && req.signal.aborted) return [];
      const sources = Array.isArray(idx.sources) ? idx.sources : [];
      const tables = Array.isArray(idx.tables) ? idx.tables : [];
      const query = String((req && req.query) || '');
      const q = query.toLowerCase();
      // 下钻态：@<源id>/<过滤词> → 显示该源所有表 + 整个源选项
      const drillSrc = sources.find((s) => query === s.id + '/' || query.startsWith(s.id + '/'));
      if (drillSrc) {
        const sub = query.slice(drillSrc.id.length + 1).toLowerCase();
        const rows = [];
        if (!sub) rows.push({
          name: drillSrc.id, label: drillSrc.name + '（整个数据源）',
          description: '引用该源全部表，由 agent 按需选表', section: drillSrc.name,
          value: 'src:' + drillSrc.id,
        });
        for (const t of tables) {
          if (t.sourceId !== drillSrc.id) continue;
          const hay = (String(t.tableId) + ' ' + String(t.displayName || '') + ' ' + (t.tags || []).join(' ')).toLowerCase();
          if (sub && !hay.includes(sub)) continue;
          rows.push({
            name: t.sourceId + '.' + t.tableId,
            label: t.displayName && t.displayName !== t.tableId ? (t.displayName + ' · ' + t.tableId) : t.tableId,
            description: kindLabel(t.kind) + ' · ' + drillSrc.name, section: drillSrc.name + ' / 表',
            value: 'tbl:' + t.sourceId + ':' + t.tableId,
          });
        }
        return rows.slice(0, 60);
      }
      // 根态：按关键字搜数据源（可 Tab/点击下钻）与数据表（可直接引用）
      const rows = [];
      for (const s of sources) {
        const tCount = tables.filter((x) => x.sourceId === s.id).length;
        const hay = (String(s.id) + ' ' + String(s.name || '')).toLowerCase();
        if (q && !hay.includes(q)) continue;
        rows.push({
          name: s.id, label: s.name || s.id,
          description: kindLabel(s.kind) + ' · ' + tCount + ' 张表' + (s.visibility === 'shared' ? ' · 公共' : ''),
          section: '数据源', drill: true, value: 'src:' + s.id,
        });
      }
      if (q) {
        let n = 0;
        for (const t of tables) {
          if (n >= 15) break;
          const hay = (String(t.tableId) + ' ' + String(t.displayName || '') + ' ' + String(t.sourceName || '') + ' ' + (t.tags || []).join(' ')).toLowerCase();
          if (!hay.includes(q)) continue;
          rows.push({
            name: t.sourceId + '.' + t.tableId,
            label: t.displayName && t.displayName !== t.tableId ? (t.displayName + '（' + t.sourceId + '.' + t.tableId + '）') : (t.sourceId + '.' + t.tableId),
            description: kindLabel(t.kind) + ' · ' + (t.sourceName || t.sourceId), section: '数据表',
            value: 'tbl:' + t.sourceId + ':' + t.tableId,
          });
          n++;
        }
      }
      return rows;
    },
    onPick(pick) {
      const c = pick && pick.candidate;
      const v = c && c.value;
      if (typeof v !== 'string') return undefined;
      if (v.startsWith('src:')) {
        const srcId = v.slice(4);
        if (pick.action === 'drill') return { text: srcId + '/', continue: true };
        return { insert: { source: 'dataVoice', ref: v, label: (c.label || srcId).replace(/（整个数据源）$/, ''), appearance: 'folder', clipboardText: '@' + srcId } };
      }
      if (v.startsWith('tbl:')) {
        const rest = v.slice(4);
        const colon = rest.indexOf(':');
        if (colon < 0) return undefined;
        const srcId = rest.slice(0, colon);
        const tableId = rest.slice(colon + 1);
        return { insert: { source: 'dataVoice', ref: v, label: srcId + '.' + tableId, appearance: 'file', clipboardText: '@' + srcId + '.' + tableId } };
      }
      return undefined;
    },
    codec: {
      clipboardText(ref) {
        return dvRefToClip(ref);
      },
      serialize(ref) {
        const clip = dvRefToClip(ref);
        if (typeof ref === 'string' && ref.startsWith('tbl:')) {
          const r = ref.slice(4); const i = r.indexOf(':');
          const src = i > 0 ? r.slice(0, i) : r; const tbl = i > 0 ? r.slice(i + 1) : '';
          return Promise.resolve('<data_source ref="' + clip + '" sourceId="' + src + '" tableId="' + tbl + '">（表引用：请先调用 datavoice_read_profile 读取该表档案，含列结构与业务规则）</data_source>');
        }
        if (typeof ref === 'string' && ref.startsWith('src:')) {
          const src = ref.slice(4);
          return Promise.resolve('<data_source ref="' + clip + '" sourceId="' + src + '">（数据源引用：请先调用 datavoice_list_tables 浏览该源表，再用 datavoice_read_profile 读取相关表档案）</data_source>');
        }
        return Promise.resolve(clip);
      },
    },
    openReference() { return false; },
  };
}

function apply(ctx) {
  try { window.__DV_APPLY__ = (window.__DV_APPLY__ || 0) + 1; } catch { }
  try {
  const t = ctx.locale.bind(NS);
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), "data-voice: dictionaries");

  // 面板写通道（configForms）+ 组件样式（hover/按钮/输入框；主题继承 currentColor）
  const writer = createSourcesWriter(ctx);
  if (!writer) {
    try { ctx.logger && ctx.logger.warn && ctx.logger.warn("[data-voice] configForms 不可用——面板添加降级为只读"); } catch { }
  }
  ctx.effect(() => {
    const style = document.createElement("style");
    style.textContent = [
      ".dv-card{transition:background .15s ease,border-color .15s ease}",
      ".dv-card:hover{background:rgba(127,127,127,0.08)}",
      ".dv-input{width:100%;box-sizing:border-box;padding:6px 10px;border-radius:8px;border:1px solid rgba(127,127,127,0.35);background:transparent;color:inherit;font:inherit;font-size:13px}",
      ".dv-input:focus{outline:none;border-color:#3b82f6}",
      ".dv-btn{padding:5px 12px;border-radius:8px;border:1px solid rgba(127,127,127,0.35);background:transparent;color:inherit;font:inherit;font-size:13px;cursor:pointer}",
      ".dv-btn:hover{background:rgba(127,127,127,0.1)}",
      ".dv-btn-primary{border-color:#3b82f6;color:#3b82f6}",
      ".dv-btn-primary:hover{background:rgba(59,130,246,0.12)}",
      ".dv-btn-primary:disabled{opacity:0.5;cursor:default}",
      ".dv-btn-danger{border-color:rgba(239,68,68,0.5);color:#ef4444;padding:2px 8px;font-size:11px}",
      ".dv-btn-danger:hover{background:rgba(239,68,68,0.12)}",
      ".dv-seg{padding:6px 14px;border-radius:8px;border:1px solid rgba(127,127,127,0.35);background:transparent;color:inherit;font:inherit;font-size:13px;cursor:pointer}",
      ".dv-seg:hover{background:rgba(127,127,127,0.08)}",
      ".dv-seg-on{border-color:#3b82f6;color:#3b82f6;background:rgba(59,130,246,0.08);font-weight:600}",
      ".dv-modes{display:inline-flex;gap:4px;padding:4px;border-radius:10px;background:rgba(127,127,127,0.1)}",
      ".dv-mode{padding:6px 16px;border-radius:8px;border:0;background:transparent;color:inherit;font:inherit;font-size:13px;cursor:pointer;opacity:0.8}",
      ".dv-mode-on{background:var(--dsh-bg,#fff);color:#3b82f6;font-weight:600;opacity:1;box-shadow:0 1px 3px rgba(0,0,0,0.12)}",
      ".dv-pill{font-size:11px;border:1px solid rgba(127,127,127,0.35);border-radius:10px;padding:0 7px;opacity:0.8;line-height:18px;white-space:nowrap}",
      ".dv-tag{display:inline-flex;align-items:center;padding:3px 11px;border-radius:14px;border:1px solid rgba(127,127,127,0.35);background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}",
      ".dv-tag:hover{border-color:#3b82f6;color:#3b82f6}",
      ".dv-tag-on{border-color:#3b82f6;background:rgba(59,130,246,0.12);color:#3b82f6;font-weight:600}",
      ".dv-db-item{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:10px;border:1px solid rgba(127,127,127,0.22);margin-bottom:6px;cursor:pointer}",
      ".dv-db-item:hover{background:rgba(127,127,127,0.06)}",
      ".dv-db-item-on{border-color:#3b82f6;background:rgba(59,130,246,0.07)}",
    ].join("\n");
    document.head.appendChild(style);
    return () => style.remove();
  }, "data-voice: panel styles");

  // slots 注册统一带错误捕获：重复注册若抛错会静默回滚全部 slots（真机踩坑）。
  const safeSlots = (slotName, makeReg, component) => ctx.effect(() => {
    try { window.__DV_SLOT_RUN__ = (window.__DV_SLOT_RUN__ || []).concat(slotName); } catch { }
    try {
      const result = ctx.slots.inject(slotName, () => ctx.slots.register(makeReg(), component));
      try { window.__DV_SLOT_INJ__ = (window.__DV_SLOT_INJ__ || []).concat(slotName + " ok"); } catch { }
      return result;
    } catch (error) {
      try { window.__DV_SLOT_ERR__ = (window.__DV_SLOT_ERR__ || []).concat(slotName + ": " + (error && error.message)); } catch { }
    }
  }, slotName);

  // 左侧栏入口（sidebar.panellist：id + order + label → 图标组件）
  safeSlots("sidebar.panellist", () => ({
    name: "sidebar.panellist", id: PANEL_ID, order: 100, label: () => t("panel"), locale: NS,
  }), DataVoiceIcon);

  // 面板内容（main 槽 keyed = PANEL_ID；无 Session 绑定）
  safeSlots("main", () => ({
    name: "main", key: PANEL_ID, locale: NS,
  }), (props) => DataVoicePanel(ctx, writer, props && props.renderFactorySlot));

  // @ 引用：接入宿主原生 inputTriggers（菜单/键盘导航/chip 插入全部由 DSH 原生渲染）
  try {
    ctx.effect(() => {
      try {
        return ctx.inject(["inputTriggers"], (scope) => {
          try { scope.effect(() => scope.inputTriggers.registerSource(createDataVoiceSource(ctx)), "data-voice: @ source"); } catch (e) { try { window.__DV_AT_ERR__ = String(e && e.stack || e); } catch { } }
        });
      } catch (e) { try { window.__DV_AT_ERR__ = String(e && e.message || e); } catch { } }
    }, "data-voice: inputTriggers inject");
  } catch (e) { try { window.__DV_AT_ERR__ = String(e && e.message || e); } catch { } }

  // 已发送消息中的 <data_source ...>…</data_source> 渲染成原生 Tag 胶囊（不暴露 XML 原文）
  try {
    ctx.effect(() => {
      try {
        return ctx.inject(["uiConversation", "slots"], (scope) => {
          try {
            scope.effect(() => scope.uiConversation.userText.register({
              id: "dataSource", order: 20,
              match(text, from) {
                if (typeof text !== 'string') return undefined;
                const idx = text.indexOf('<data_source ', from);
                if (idx < 0) return undefined;
                const closeTag = '</data_source>';
                const ci = text.indexOf(closeTag, idx);
                if (ci < 0) return undefined;
                const head = text.slice(idx, ci);
                const r0 = head.indexOf('ref="');
                let label = '@数据源';
                if (r0 >= 0) { const r1 = head.indexOf('"', r0 + 5); if (r1 > r0 + 5) label = head.slice(r0 + 5, r1); }
                return { id: 'dataSource', start: idx, end: ci + closeTag.length, data: { label } };
              },
            }), "data-voice: userText rule");
            scope.slots.inject("conversation.user.text.node", () => scope.slots.register({
              name: "conversation.user.text.node", key: "dataSource", priority: 100,
            }, (props) => {
              const label = (props && props.node && props.node.data && props.node.data.label) || '@数据源';
              const inner = React.createElement('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px' } }, label);
              return React.createElement('span', { title: (props && props.raw) || label, style: { display: 'inline-block' } },
                typeof P.Tag === 'function' ? React.createElement(P.Tag, { tone: 'neutral' }, inner) : inner);
            }));
          } catch (e) { try { window.__DV_TAG_ERR__ = String(e && e.message || e); } catch { } }
        });
      } catch { return () => {}; }
    }, "data-voice: transcript chip");
  } catch { }
  } catch (error) {
    try { window.__DV_APPLY_ERR__ = (error && error.stack || String(error)); } catch { }
    try { ctx?.logger?.warn?.("[data-voice] client apply 失败: " + (error && error.message)); } catch { }
  }
}
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
