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
      await settings.update("data-voice", { probeSourceId: sourceId, probeTableKey: "", probeNonce: Date.now() }, undefined);
    },
    async refreshTable(sourceId, tableId) {
      await settings.update("data-voice", { probeSourceId: sourceId, probeTableKey: sourceId + "||" + tableId, probeNonce: Date.now() }, undefined);
    },
    async fsAction(action, param, nonceOverride) {
      const nonce = nonceOverride || Date.now();
      const patch = { fsAction: action, fsParam: param || '', fsNonce: nonce };
      await settings.update('data-voice', patch, undefined);
      return nonce;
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
// 轻巧线条图标（stroke SVG，贴合浅色/深色主题）
function dvKindIcon(kind, size) {
  const props = { width: size || 16, height: size || 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' };
  if (kind === 'local') return React.createElement('svg', props, React.createElement('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z' }));
  if (kind === 'sqlite' || kind === 'pg') return React.createElement('svg', props,
    React.createElement('ellipse', { cx: 12, cy: 5.5, rx: 7.5, ry: 2.8 }),
    React.createElement('path', { d: 'M4.5 5.5v13c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-13' }),
    React.createElement('path', { d: 'M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8' }));
  if (kind === 'demo') return React.createElement('svg', props, React.createElement('path', { d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z' }));
  return React.createElement('svg', props, React.createElement('rect', { x: 3.5, y: 4, width: 17, height: 16, rx: 2.5 }), React.createElement('path', { d: 'M3.5 9.5h17M9.5 4v16' }));
}

function dvKindTint(kind) {
  if (kind === 'local') return { background: 'rgba(59,130,246,0.10)', color: '#3b82f6' };
  if (kind === 'sqlite') return { background: 'rgba(16,185,129,0.12)', color: '#10b981' };
  if (kind === 'pg') return { background: 'rgba(139,92,246,0.12)', color: '#8b5cf6' };
  if (kind === 'demo') return { background: 'rgba(245,158,11,0.14)', color: '#d97706' };
  if (kind === 'lark-base' || kind === 'lark-sheet') return { background: 'rgba(14,165,233,0.12)', color: '#0284c7' };
  if (kind === 'gws-sheet') return { background: 'rgba(34,197,94,0.12)', color: '#16a34a' };
  return { background: 'rgba(100,116,139,0.12)', color: '#64748b' };
}

function DataVoicePanel(ctx, writer, renderFactorySlot) {
  const t = ctx.locale.bind(NS);
  const Btn = (props) => React.createElement('button', { type: 'button', className: props.variant === 'primary' ? 'dv-primary-btn' : ('dv-sub-btn' + (props.size === 'sm' ? ' dv-sub-sm' : '')), onClick: props.onClick, disabled: props.disabled, style: props.style, title: props.title }, props.children);
  const TagC = (typeof P !== 'undefined' && P && typeof P.Tag === 'function') ? P.Tag : ((props) => React.createElement('span', { className: 'dv-pill' }, props.children));
  const PillC = (props) => React.createElement('button', { type: 'button', className: 'dv-cap' + (props.active ? ' dv-cap-on' : ''), onClick: props.onClick }, props.children);

  const [index, setIndex] = React.useState(null);
  const [failed, setFailed] = React.useState(false);
  const [src, setSrc] = React.useState(null);
  const [tbl, setTbl] = React.useState(null);
  const [showForm, setShowForm] = React.useState(false);
  const [formErr, setFormErr] = React.useState('');
  const [saveState, setSaveState] = React.useState('idle');
  const [confirmId, setConfirmId] = React.useState(null);
  const [scanningSrc, setScanningSrc] = React.useState(false);
  const [refreshingTbl, setRefreshingTbl] = React.useState(false);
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
  const [fsBusy, setFsBusy] = React.useState(false);
  const lastLinkKeyRef = React.useRef('');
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
  const shortenPath = (p) => {
    const s0 = String(p || '');
    const m = s0.match(/^\/Users\/[^/]+\//);
    const s = m ? ('~/' + s0.slice(m[0].length)) : s0;
    return s.length > 34 ? s.slice(0, 14) + '…' + s.slice(-18) : s;
  };
  const metaSub = (s) => {
    const p = s.params || {};
    if (s.kind === 'demo') return '内置演示数据集';
    if (s.kind === 'local') return shortenPath(p.rootPath || '');
    if (s.kind === 'sqlite') return 'SQLite · ' + basename(p.dbPath || '');
    if (s.kind === 'pg') return 'PostgreSQL · ' + String(p.host || '127.0.0.1') + ':' + String(p.port || '5432');
    if (s.kind === 'gws-sheet') return 'Google 表格';
    if (s.kind === 'lark-base') return '飞书多维表格';
    if (s.kind === 'lark-sheet') return '飞书电子表格';
    return s.kind;
  };
  const kindShort = (k) => ({ demo: '示例', local: '本地', sqlite: 'SQLite', pg: 'PG', 'lark-base': '多维表', 'lark-sheet': '飞书表格', 'gws-sheet': 'Google 表' })[k] || k;

  const fillName = (base, cur) => ({ name: (!cur.name || cur.name === cur.autoName) ? base : cur.name, autoName: base });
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
  const refreshSourceNow = (sourceId) => {
    if (!writer || scanningSrc) return;
    setScanningSrc(true);
    writer.probeTables(sourceId).then(() => {
      [1400, 3500, 6500, 10000].forEach((ms) => setTimeout(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, ms));
    }).catch((e) => setFormErr(String((e && e.message) || e))).finally(() => setTimeout(() => setScanningSrc(false), 3500));
  };
  const refreshOneTable = (sourceId, tableId) => {
    if (!writer || refreshingTbl || !writer.refreshTable) return;
    setRefreshingTbl(true);
    writer.refreshTable(sourceId, tableId).then(() => {
      [1500, 3500, 6000].forEach((ms) => setTimeout(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, ms));
    }).catch(() => undefined).finally(() => setTimeout(() => setRefreshingTbl(false), 2500));
  };

  // 链接粘贴自动识别
  const triggerLinkResolve = async (u) => {
    const url = String(u || '').trim();
    if (!writer || !url.startsWith('http')) return;
    setLinkResolving(true); setLinkMeta(null);
    try { const nonce = await writer.resolveLink(url); setLinkExpectNonce(nonce); }
    catch (e) { setLinkResolving(false); setLinkMeta({ url, ok: false, error: '发起识别失败：' + String((e && e.message) || e) }); }
  };
  React.useEffect(() => {
    if (!linkResolving) return undefined;
    const t2 = setInterval(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, 700);
    const stop = setTimeout(() => { setLinkResolving(false); setLinkMeta((m) => m || { url: '', ok: false, error: '识别超时，可点「重新拉取」重试' }); }, 35000);
    return () => { clearInterval(t2); clearTimeout(stop); };
  }, [linkResolving, ctx]);
  React.useEffect(() => {
    const res = index && index.linkResolution;
    if (!res) return;
    if (res.created && res.url) {
      const k = "created:" + res.url;
      if (lastLinkKeyRef.current === k) return;
      lastLinkKeyRef.current = k;
      setLinkResolving(false); setLinkMeta(res);
      setDraft((prev) => ({ ...prev, mode: "link", url: res.url, kind: res.kind || "lark-base", ...fillName(res.title || "新建飞书表格", { ...prev, name: "" }) }));
      return;
    }
    const urlMatches = draft.mode === "link" && res.url && draft.url.trim() === res.url && (!linkMeta || !linkMeta.ok);
    if (!urlMatches && (!linkExpectNonce || res.nonce !== linkExpectNonce)) return;
    const k = "url:" + res.url + ":" + res.nonce;
    if (lastLinkKeyRef.current === k) return;
    lastLinkKeyRef.current = k;
    setLinkResolving(false);
    if (res.ok) setDraft((prev) => ({ ...prev, kind: res.kind || prev.kind, ...fillName(res.title || prev.name || "数据源", prev) }));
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
      if (!draft.rootPath.trim()) { setFormErr('请先选择文件夹/文件，或直接输入路径'); return; }
      kind = 'local'; params.rootPath = draft.rootPath.trim();
    } else if (draft.mode === 'db') {
      if (draft.dbSubKind === 'pg') {
        if (!draft.pgDatabase.trim()) { setFormErr('请选择或填写一个 PostgreSQL 数据库名'); return; }
        kind = 'pg';
        params.host = (draft.pgHost || '127.0.0.1').trim(); params.port = String(draft.pgPort || '5432').trim();
        params.database = draft.pgDatabase.trim();
        if (draft.pgUser && draft.pgUser.trim()) params.user = draft.pgUser.trim();
      } else {
        if (!draft.dbPath.trim()) { setFormErr('请点选一个 SQLite 数据库'); return; }
        kind = 'sqlite'; params.dbPath = draft.dbPath.trim();
      }
    } else if (draft.mode === 'link') {
      const u0 = draft.url.trim();
      if (!u0) { setFormErr('请粘贴数据源链接'); return; }
      if (!linkMeta || linkMeta.url !== u0) {
        triggerLinkResolve(u0);
        setFormErr(linkMeta && !linkMeta.ok && linkMeta.url === u0 ? '' : '正在识别链接并拉取标题，请稍候一两秒再点添加');
        return;
      }
      if (!linkMeta.ok) { setFormErr('链接暂未能读取权限，请按上方提示授权后点「重新拉取」'); return; }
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
      setSrc(entry.id); setTbl(null);
      setDraft({ mode: 'local', kind: 'local', name: '', autoName: '', visibility: 'personal', owner: 'current-user', rootPath: '', dbSubKind: 'sqlite', dbPath: '', pgHost: '127.0.0.1', pgPort: '5432', pgUser: '', pgDatabase: '', selectedDbId: '', url: '', tags: [] });
      setLinkMeta(null);
      setTimeout(() => refresh(), 1000); setTimeout(() => refresh(), 3000);
      setTimeout(() => setSaveState('idle'), 3000);
    } catch (error) {
      setSaveState('idle');
      setFormErr(t('saveFail') + ((error && error.message) ? error.message : String(error)));
    }
  };

  const deleteSource = async (id) => {
    if (!writer) return;
    if (confirmId !== id) { setConfirmId(id); setTimeout(() => setConfirmId((c) => (c === id ? null : c)), 3500); return; }
    setConfirmId(null);
    try {
      const next = (Array.isArray(sources) ? sources : []).filter((s) => s.id !== id).map((s) => ({
        id: s.id, kind: s.kind, name: s.name, visibility: s.visibility,
        owner: s.owner || 'current-user', params: s.params || {}, tags: s.tags || [], createdAt: s.createdAt || '',
      }));
      await writer.save(next);
      if (src === id) { setSrc(null); setTbl(null); }
      setTimeout(() => refresh(), 1000);
    } catch (error) { setFormErr(t('saveFail') + ((error && error.message) ? error.message : String(error))); }
  };

  const small = { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, #94a3b8)' };

  // 左侧源卡片：柔和图标块 + 名称 + 轻量标签 + 隐藏式删除按钮
  const SourceCard = (s) => {
    const count = tables.filter((x) => x.sourceId === s.id).length;
    const active = activeSrc && activeSrc.id === s.id;
    const tint = dvKindTint(s.kind);
    return React.createElement('div', {
      key: s.id,
      className: 'dv-src-card' + (active ? ' dv-src-active' : ''),
      onClick: () => { setSrc(active ? null : s.id); setTbl(null); setConfirmId(null); },
    },
      React.createElement('div', { className: 'dv-icon-tile', style: tint }, dvKindIcon(s.kind, 17)),
      React.createElement('div', { style: { flex: 1, minWidth: 0 } },
        React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
          React.createElement('span', { className: 'dv-ellipsis', style: { fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary, #0f172a)' } }, s.name || s.id),
          React.createElement(TagC, { tone: 'quiet' }, kindShort(s.kind)),
        ),
        React.createElement('div', { className: 'dv-ellipsis', style: { ...small, marginTop: '3px' } }, metaSub(s)),
        React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '6px' } },
          React.createElement('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: count > 0 ? '#22c55e' : '#94a3b8' } }),
          React.createElement('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #64748b)' } }, count + ' 张表'),
        ),
      ),
      React.createElement('div', { className: 'dv-del-wrap', onClick: (e) => e.stopPropagation() },
        confirmId === s.id
          ? React.createElement('button', { className: 'dv-mini-danger', onClick: () => deleteSource(s.id) }, '确认删除')
          : React.createElement('button', { className: 'dv-icon-btn', title: '移除数据源', onClick: () => deleteSource(s.id) }, '×'),
      ),
    );
  };

  const sourceGroup = (label, list) => {
    if (!list.length) return null;
    return React.createElement('div', { key: label, style: { marginBottom: '16px' } },
      React.createElement('div', { style: { fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-tertiary, #94a3b8)', marginBottom: '8px', paddingLeft: '2px' } }, label + ' · ' + list.length),
      React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, list.map(SourceCard)),
    );
  };

  const tableItem = (x) => {
    const active2 = activeTbl && activeTbl.tableId === x.tableId;
    return React.createElement('div', {
      key: x.tableId,
      className: 'dv-tbl-item' + (active2 ? ' dv-tbl-active' : ''),
      onClick: () => setTbl(active2 ? null : x.tableId),
    },
      React.createElement('span', { style: { color: 'var(--dsw-alias-label-tertiary, #94a3b8)', display: 'inline-flex' } }, dvKindIcon('sheet', 15)),
      React.createElement('span', { className: 'dv-ellipsis', style: { flex: 1, fontSize: '13.5px', fontWeight: active2 ? 600 : 500, color: 'var(--dsw-alias-label-primary, #0f172a)' } }, x.displayName || x.tableId),
      (x.tags || []).slice(0, 2).map((tag) => React.createElement(TagC, { key: tag, tone: 'quiet' }, tag)),
      x.columns && x.columns.length ? React.createElement('span', { style: small }, x.columns.length + ' 列') : null,
      React.createElement('span', { style: { color: 'var(--dsw-alias-label-tertiary, #94a3b8)', fontSize: '15px' } }, '›'),
    );
  };

  const profileCard = activeTbl ? React.createElement('div', { className: 'dv-clean-card', style: { marginTop: '12px', padding: '16px 18px' } },
      React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' } },
        React.createElement('span', { style: { fontSize: '14px', fontWeight: 600, color: '#3b82f6' } }, '@' + activeSrc.id + '.' + activeTbl.tableId),
        (activeTbl.tags || []).map((tag) => React.createElement(TagC, { key: tag, tone: 'info' }, tag)),
        React.createElement('div', { style: { marginLeft: 'auto' } },
          React.createElement(Btn, { variant: 'outline', size: 'sm', disabled: refreshingTbl, onClick: () => refreshOneTable(activeSrc.id, activeTbl.tableId) }, refreshingTbl ? '刷新中…' : '↻ 刷新 schema')),
      ),
      activeTbl.columns && activeTbl.columns.length > 0
        ? React.createElement('div', { style: { overflowX: 'auto' } },
            React.createElement('table', { className: 'dv-schema-table' },
              React.createElement('thead', null, React.createElement('tr', null, ['列名', '类型', '可空', '示例'].map((h) => React.createElement('th', { key: h }, h)))),
              React.createElement('tbody', null, activeTbl.columns.map((c) => React.createElement('tr', { key: c.name },
                React.createElement('td', { style: { fontWeight: 500 } }, c.name),
                React.createElement('td', null, React.createElement(TagC, { tone: 'neutral' }, c.type)),
                React.createElement('td', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, c.nullable ? '✓' : '—'),
                React.createElement('td', { className: 'dv-sample-cell' }, String(c.sample !== undefined && c.sample !== null ? c.sample : '')),
              ))),
            ),
            React.createElement('div', { style: { ...small, marginTop: '10px' } }, '最后探查：' + fmtTime(activeTbl.probedAt)),
          )
        : React.createElement('div', { style: { ...small, padding: '8px 0' } }, '暂无 schema 快照，点右上角「刷新 schema」获取'),
    ) : null;

  // 表单输入与按钮（原生 token 清爽样式）
  const field = (label, key, placeholder, onValue, extraStyle) => React.createElement('div', { key, style: { marginTop: '12px', ...(extraStyle || {}) } },
    label ? React.createElement('div', { style: { fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary, #64748b)', marginBottom: '6px' } }, label) : null,
    React.createElement('input', {
      className: 'dv-in', value: draft[key] || '', placeholder: placeholder || '',
      onChange: (e) => { if (onValue) onValue(e.target.value); else setDraft((prev) => ({ ...prev, [key]: e.target.value })); },
    }));

  const selectedDbSummary = (() => {
    if (!draft.selectedDbId) return '';
    if (draft.dbSubKind === 'pg') return 'PostgreSQL · ' + (draft.pgHost || '127.0.0.1') + ':' + (draft.pgPort || '5432') + ' / ' + draft.pgDatabase;
    return 'SQLite · ' + basename(draft.dbPath);
  })();
  const dbPickerView = React.createElement('div', { style: { marginTop: '12px' } },
    React.createElement('div', { style: { display: 'flex', alignItems: 'center', marginBottom: '10px' } },
      React.createElement('span', { style: { fontSize: '12.5px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary, #64748b)' } }, '自动检测到本机 ' + dbCandidates.length + ' 个数据库，点击选择'),
      React.createElement('div', { style: { marginLeft: 'auto' } },
        React.createElement('button', { type: 'button', className: 'dv-link-btn', disabled: scanning, onClick: runDbScan }, scanning ? '扫描中…' : '重新扫描')),
    ),
    dbCandidates.length > 0
      ? React.createElement('div', { style: { maxHeight: '256px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' } },
          dbCandidates.map((c) => {
            const on = draft.selectedDbId === c.id;
            return React.createElement('div', { key: c.id, className: 'dv-db-opt' + (on ? ' dv-db-opt-on' : ''), onClick: () => pickDbCandidate(c) },
              React.createElement('div', { className: 'dv-icon-tile', style: { width: '30px', height: '30px', borderRadius: '8px', ...dvKindTint(c.kind === 'pg' ? 'pg' : 'sqlite') } }, dvKindIcon(c.kind === 'pg' ? 'pg' : 'sqlite', 15)),
              React.createElement('div', { style: { flex: 1, minWidth: 0 } },
                React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                  React.createElement('span', { style: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, c.name),
                  React.createElement(TagC, { tone: 'quiet' }, c.kind === 'pg' ? 'PostgreSQL' : 'SQLite'),
                ),
                React.createElement('div', { className: 'dv-ellipsis', style: { ...small, fontSize: '11.5px', marginTop: '2px' } }, c.kind === 'pg' ? ('本机服务 · ' + c.params.port) : shortenPath(c.sub)),
              ),
              on ? React.createElement('span', { style: { color: '#3b82f6', fontWeight: 700, fontSize: '14px' } }, '✓') : null,
            );
          }),
        )
      : React.createElement('div', { style: { padding: '16px 12px', textAlign: 'center', color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' } },
          scanning ? '正在扫描本机数据库…' : '暂未自动发现数据库，点右上角「重新扫描」再试一次'),
  );
  const fs = index && index.feishuSetup ? index.feishuSetup : null;
  const runFs = async (action, param) => {
    if (!writer || !writer.fsAction) return;
    try {
      const nonce = await writer.fsAction(action, param || "");
      if (action === "auth" && param) { setLinkExpectNonce(0); setLinkMeta(null); }
      setFsBusy(true);
      [1200, 3000, 6000].forEach((ms) => setTimeout(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, ms));
      setTimeout(() => setFsBusy(false), 8000);
    } catch (e) { setFsBusy(false); }
  };
  const fsActiveStatus = fs && ["checking", "installing-cli", "authorizing", "config-init", "creating"].includes(fs.status);
  React.useEffect(() => {
    if (!showForm || draft.mode !== "link") return undefined;
    const t3 = setInterval(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, 1300);
    return () => clearInterval(t3);
  }, [showForm, draft.mode, ctx]);

  const isFeishuLink = (draft.url || "").toLowerCase().includes("feishu") || (draft.url || "").toLowerCase().includes("lark");
  const showFsCard = isFeishuLink || fsBusy || fsActiveStatus || (fs && fs.status === "authorizing") || (fs && fs.createdUrl);
  const renderQr = (dataUrl) => dataUrl ? React.createElement("img", { src: dataUrl, alt: "飞书授权二维码", style: { width: 132, height: 132, borderRadius: 8, border: "1px solid var(--dsw-alias-border-l1)", flexShrink: 0 } }) : null;
  const primaryLink = (href, label) => React.createElement("a", { className: "dv-primary-btn", href, target: "_blank", rel: "noreferrer", style: { display: "inline-block", textDecoration: "none", fontSize: "12px", padding: "6px 12px" } }, label);

  const feishuCard = showFsCard && fs ? React.createElement("div", { className: "dv-clean-card", style: { marginTop: "10px", padding: "13px 14px", background: "var(--dsw-alias-bg-layer-2, #f8fafc)", borderRadius: "12px" } },
    (fs.status === "need-cli" || fs.status === "error") ? React.createElement("div", null,
      React.createElement("div", { style: { fontSize: "13px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, "使用飞书数据源需要 lark-cli"),
      React.createElement("div", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)", marginTop: "4px" } }, fs.message || "飞书官方命令行工具"),
      fs.detail ? React.createElement("div", { style: { ...small, marginTop: "3px" } }, fs.detail) : null,
      React.createElement("div", { style: { marginTop: "10px" } }, React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => runFs("install-cli") }, "一键安装 lark-cli"))
    ) : fs.status === "installing-cli" ? React.createElement("div", { style: { fontSize: "12.5px", color: "#3b82f6" } },
        "⟳ " + (fs.message || "正在安装 lark-cli…"),
        React.createElement("div", { style: { ...small, marginTop: "4px" } }, fs.detail || "")
      ) : fs.status === "need-app-config" ? React.createElement("div", null,
        React.createElement("div", { style: { fontSize: "13px", fontWeight: 600 } }, "一键配置飞书应用"),
        React.createElement("div", { style: { ...small, marginTop: "4px" } }, fs.message + "——点下方按钮自动创建，无需手动填密钥"),
        React.createElement("div", { style: { marginTop: "10px" } }, React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => runFs("config-init") }, "一键创建并配置飞书应用"))
      ) : fs.status === "config-init" ? React.createElement("div", { style: { display: "flex", gap: "14px", alignItems: "center" } },
          renderQr(fs.qrDataUrl),
          React.createElement("div", null,
            React.createElement("div", { style: { fontSize: "12.5px", fontWeight: 600 } }, fs.message || "请完成飞书应用配置"),
            fs.verificationUrl ? React.createElement("div", { style: { marginTop: "8px" } }, primaryLink(fs.verificationUrl, "在浏览器中打开确认")) : null,
            React.createElement("div", { style: { ...small, marginTop: "6px" } }, fs.detail || "完成后自动进入登录授权")
          )
        ) : fs.status === "authorizing" ? React.createElement("div", { style: { display: "flex", gap: "14px", alignItems: "center" } },
            renderQr(fs.qrDataUrl),
            React.createElement("div", null,
              React.createElement("div", { style: { fontSize: "12.5px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, fs.qrDataUrl ? fs.message : "正在生成授权二维码…"),
              fs.verificationUrl ? React.createElement("div", { style: { marginTop: "8px" } }, primaryLink(fs.verificationUrl, "在浏览器中授权")) : null,
              React.createElement("div", { style: { ...small, marginTop: "6px" } }, fs.detail || "")
            )
          ) : fs.status === "need-user-auth" ? React.createElement("div", null,
            React.createElement("div", { style: { fontSize: "12.5px", fontWeight: 500, color: "var(--dsw-alias-label-primary)" } }, fs.message),
            fs.detail ? React.createElement("div", { style: { ...small, marginTop: "3px" } }, fs.detail) : null,
            React.createElement("div", { style: { display: "flex", gap: "8px", alignItems: "center", marginTop: "10px", flexWrap: "wrap" } },
              React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => runFs("auth", isFeishuLink ? draft.url.trim() : "") }, "一键授权飞书"),
              React.createElement("button", { type: "button", className: "dv-link-btn", onClick: () => runFs("create-base") }, "没有表格？新建一个飞书多维表")
            )
          ) : React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "12px" } },
            React.createElement("span", { style: { color: fs.status === "creating" ? "#3b82f6" : "#16a34a" } }, fs.status === "creating" ? ("⟳ " + fs.message) : ("✓ " + (fs.message || "飞书已就绪"))),
            React.createElement("button", { type: "button", className: "dv-link-btn", style: { marginLeft: "auto" }, onClick: () => runFs("create-base") }, "＋ 新建飞书表格")
          )
  ) : null;

  const linkStatusView = draft.mode === "link" ? (
    linkResolving && !linkMeta
      ? React.createElement("div", { style: { marginTop: "8px", fontSize: "12px", color: "#3b82f6" } }, "⟳ 正在识别链接并拉取标题…")
      : linkMeta && linkMeta.ok
        ? React.createElement("div", { style: { marginTop: "8px", padding: "9px 12px", borderRadius: "10px", background: "rgba(34,197,94,0.08)", fontSize: "12px" } },
            React.createElement("div", { style: { fontWeight: 600, color: "#16a34a" } }, "✓ " + (linkMeta.typeLabel || "") + " · " + (linkMeta.title || "")),
            linkMeta.tableCount !== undefined ? React.createElement("div", { style: { opacity: 0.8, marginTop: "3px", color: "var(--dsw-alias-label-secondary)" } }, "共 " + linkMeta.tableCount + " 张表" + (linkMeta.previewTables && linkMeta.previewTables.length ? "：" + linkMeta.previewTables.join("、") : "")) : null)
        : linkMeta && !linkMeta.ok
          ? React.createElement("div", { style: { marginTop: "8px", padding: "9px 12px", borderRadius: "10px", background: "rgba(245,158,11,0.10)", fontSize: "12px", lineHeight: 1.6 } },
              React.createElement("div", { style: { wordBreak: "break-word" } }, linkMeta.error || "未能识别链接"),
              React.createElement("div", { style: { marginTop: "6px" } }, React.createElement("button", { type: "button", className: "dv-link-btn", onClick: () => triggerLinkResolve(draft.url) }, "重新拉取"))
          )
          : null
  ) : null;

  const formCard = showForm ? React.createElement('div', { className: 'dv-clean-card', style: { margin: '14px 0 18px', padding: '18px 20px' } },
    React.createElement('div', { style: { display: 'flex', alignItems: 'center', marginBottom: '12px' } },
      React.createElement('span', { style: { fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, '接入数据源'),
      React.createElement('button', { className: 'dv-icon-btn', style: { marginLeft: 'auto', opacity: 0.6 }, onClick: () => { setShowForm(false); setFormErr(''); } }, '×'),
    ),
    React.createElement('div', { className: 'dv-track' },
      [['local', '本地文件夹 / 文件'], ['db', '本地数据库'], ['link', '在线表格链接']].map(([key, label]) => React.createElement('button', {
        key, type: 'button', className: 'dv-track-btn' + (draft.mode === key ? ' dv-track-on' : ''),
        onClick: () => setDraft((prev) => ({ ...prev, mode: key })),
      }, label))),
    draft.mode === 'local' ? React.createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'flex-end' } },
      React.createElement('div', { style: { flex: 1 } }, field('本地路径（支持文件夹或 CSV / Excel / TSV / JSON 文件）', 'rootPath', '/path/to/folder-or-file.csv', (v) => {
        const base = basename(v);
        if (base) setDraft((prev) => ({ ...prev, rootPath: v, ...fillName(base, prev) }));
      })),
      React.createElement('div', { style: { marginBottom: '0', paddingBottom: '0' } }, React.createElement(Btn, { variant: 'outline', style: { height: '34px', marginBottom: '1px' }, onClick: () => setPickOpen(true) }, '📂 选择…')),
    ) : null,
    draft.mode === 'db' ? dbPickerView : null,
    draft.mode === "link" ? React.createElement("div", null,
      field("粘贴链接（飞书 wiki / base / sheets 或 Google Sheets）", "url", "https://…", onLinkUrlChange),
      linkStatusView,
      feishuCard,
      !showFsCard ? React.createElement("div", { style: { display: "flex", gap: "10px", marginTop: "8px", alignItems: "center" } },
        React.createElement("button", { type: "button", className: "dv-link-btn", onClick: () => runFs("auth") }, fs && fs.status === "ready" ? "已授权 ✓ · 重新授权" : "一键授权飞书"),
        React.createElement("button", { type: "button", className: "dv-link-btn", style: { color: "var(--dsw-alias-label-secondary)" }, onClick: () => runFs("create-base") }, "＋ 新建一个飞书表格")) : null) : null,
    field('显示名（留空自动使用文件 / 文档名）', 'name', '自动带出名称，可修改'),
    React.createElement('div', { style: { marginTop: '12px' } },
      React.createElement('div', { style: { fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary, #64748b)', marginBottom: '6px' } }, '可见范围'),
      React.createElement('div', { style: { display: 'flex', gap: '6px' } },
        [['personal', '个人（仅自己）'], ['shared', '公共（团队共享）']].map(([v, label]) => React.createElement(PillC, { key: v, active: draft.visibility === v, onClick: () => setDraft((prev) => ({ ...prev, visibility: v })) }, label)))),
    React.createElement('div', { style: { marginTop: '12px' } },
      React.createElement('div', { style: { fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary, #64748b)', marginBottom: '6px' } }, '业务标签（可选）'),
      React.createElement('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
        allTagChips.map((tag) => React.createElement(PillC, {
          key: tag, active: selectedTags.includes(tag),
          onClick: () => setDraft((prev) => { const cur = Array.isArray(prev.tags) ? prev.tags : []; return { ...prev, tags: cur.includes(tag) ? cur.filter((x) => x !== tag) : cur.concat([tag]) }; }),
        }, tag))),
      React.createElement("div", { style: { display: "flex", gap: "6px", marginTop: "8px", alignItems: "center", maxWidth: "286px" } },
        React.createElement("input", {
          className: "dv-in dv-tag-in", value: tagInput, placeholder: "输入标签，回车添加",
          onChange: (e) => setTagInput(e.target.value),
          onKeyDown: (e) => {
            if (e.key !== "Enter") return;
            e.preventDefault(); const v = tagInput.trim().slice(0, 20); if (!v) return;
            setDraft((prev) => { const cur = Array.isArray(prev.tags) ? prev.tags : []; return { ...prev, tags: cur.includes(v) ? cur : cur.concat([v]) }; });
            setTagInput("");
          },
        }),
        React.createElement("button", { type: "button", className: "dv-tag-add-btn", onClick: () => {
          const v = tagInput.trim().slice(0, 20); if (!v) return;
          setDraft((prev) => { const cur = Array.isArray(prev.tags) ? prev.tags : []; return { ...prev, tags: cur.includes(v) ? cur : cur.concat([v]) }; });
          setTagInput("");
        } }, "添加"),
      ),
    ),
    formErr ? React.createElement('div', { style: { marginTop: '10px', fontSize: '12px', color: 'var(--dsw-alias-label-error, #ef4444)' } }, formErr) : null,
    React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '18px' } },
      React.createElement(Btn, { variant: 'primary', onClick: submitSource, disabled: saveState === 'saving' }, saveState === 'saving' ? '正在接入…' : '接入数据源'),
      React.createElement(Btn, { variant: 'ghost', onClick: () => { setShowForm(false); setFormErr(''); } }, '取消'),
    ),
  ) : null;

  const nativeDirDialog = (() => {
    try {
      if (typeof renderFactorySlot !== 'function') return null;
      return renderFactorySlot('directory.browser.web', {
        open: pickOpen && draft.mode === 'local',
        busy: false,
        onPicked: (p) => { setDraft((prev) => ({ ...prev, rootPath: p, ...fillName(basename(p), prev) })); setPickOpen(false); setFormErr(''); },
        onCancel: () => setPickOpen(false),
        onError: (msg) => { setPickOpen(false); setFormErr('目录选择失败：' + (msg || '')); },
      });
    } catch { return null; }
  })();

  const probeErr = activeSrc ? (index && index.probeErrors && index.probeErrors[activeSrc.id]) : null;
  const errIsLark = probeErr && (probeErr.code === "lark-permission" || probeErr.code === "lark-auth" || probeErr.code === "lark-missing" || (activeSrc && (activeSrc.kind === "lark-base" || activeSrc.kind === "lark-sheet")));
  const scopeApplyUrl = (fs && fs.scopeApplyUrl) || "";
  const probeErrCard = probeErr ? React.createElement("div", { className: "dv-clean-card", style: { padding: "18px 20px", borderRadius: "14px", border: "1px solid rgba(245,158,11,0.35)", background: "rgba(245,158,11,0.05)" } },
    React.createElement("div", { style: { fontSize: "14px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } },
      errIsLark ? ("已读到《" + (activeSrc.name || "") + "》的标题，还差一步读取表格内容的权限") : "暂时没能拉取到表"
    ),
    React.createElement("div", { style: { fontSize: "12.5px", color: "var(--dsw-alias-label-secondary)", marginTop: "6px", lineHeight: 1.6 } },
      errIsLark ? "当前飞书工具还没有电子表格 / 多维表格的读取权限（或应用后台未勾选表格权限）。用你自己的飞书身份授权一次，即可读取你有权限的所有 sheet 与数据表；以后一个链接里有几张表就会列出几张。" : probeErr.message
    ),
    fs && fs.status === "authorizing" ? React.createElement("div", { style: { display: "flex", gap: "16px", alignItems: "center", marginTop: "14px", padding: "12px", borderRadius: "12px", background: "var(--dsw-alias-bg-base, #fff)" } },
      renderQr(fs.qrDataUrl),
      React.createElement("div", null,
        React.createElement("div", { style: { fontSize: "13px", fontWeight: 600 } }, fs.qrDataUrl ? fs.message : "正在生成二维码…"),
        fs.verificationUrl ? React.createElement("div", { style: { marginTop: "10px" } }, primaryLink(fs.verificationUrl, "在浏览器中授权")) : null,
        React.createElement("div", { style: { ...small, marginTop: "8px" } }, "授权成功后本页会自动拉取全部表并显示，无需手动刷新")
      )
    ) : null,
    React.createElement("div", { style: { display: "flex", gap: "10px", alignItems: "center", marginTop: "14px", flexWrap: "wrap" } },
      !(fs && fs.status === "authorizing") ? React.createElement(Btn, { variant: "primary", onClick: () => runFs("auth", activeSrc.params && activeSrc.params.url ? activeSrc.params.url : "") }, "一键授权飞书并自动拉表") : null,
      errIsLark && scopeApplyUrl ? React.createElement("a", { className: "dv-sub-btn", href: scopeApplyUrl, target: "_blank", rel: "noreferrer", style: { textDecoration: "none", display: "inline-block", fontSize: "12.5px" } }, "去飞书后台勾选表格权限 ↗") : null,
      errIsLark ? React.createElement("button", { type: "button", className: "dv-link-btn", onClick: () => runFs("create-base") }, "＋ 新建一个飞书多维表") : null
    )
  ) : null;

  return React.createElement('div', { className: 'dv-panel-root', style: { padding: '24px 28px', maxWidth: '1080px', height: '100%', overflowY: 'auto', boxSizing: 'border-box' } },
    nativeDirDialog,
    React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '12px' } },
      React.createElement('div', null,
        React.createElement('div', { style: { fontSize: '20px', fontWeight: 600, color: 'var(--dsw-alias-label-primary, #0f172a)', letterSpacing: '-0.01em' } }, '数据源'),
        React.createElement('div', { style: { fontSize: '12.5px', color: 'var(--dsw-alias-label-tertiary, #94a3b8)', marginTop: '3px' } }, '接入本地与在线数据，在输入框用 @ 引用分析'),
      ),
      React.createElement('div', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '10px' } },
        saveState === 'saved' ? React.createElement(TagC, { tone: 'success' }, '已添加 ✓') : null,
        React.createElement(Btn, { variant: 'primary', onClick: () => { setShowForm(!showForm); setFormErr(''); if (!showForm && draft.mode === 'db') setTimeout(runDbScan, 250); }, disabled: !writer }, showForm ? '收起' : '＋ 添加数据源'),
      ),
    ),
    formErr && !showForm ? React.createElement('div', { style: { marginTop: '8px', fontSize: '12px', color: 'var(--dsw-alias-label-error, #ef4444)' } }, formErr) : null,
    formCard,
    sources.length === 0
      ? React.createElement('div', { className: 'dv-clean-card', style: { marginTop: '20px', padding: '36px 20px', textAlign: 'center', borderStyle: 'dashed' } },
          React.createElement('div', { style: { fontSize: '14px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' } }, failed ? '正在加载索引…' : '还没有数据源'),
          React.createElement('div', { style: { ...small, marginTop: '6px' } }, '点击右上角「添加数据源」接入第一个数据'),
        )
      : React.createElement('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(270px, 320px) 1fr', gap: '24px', marginTop: '20px', alignItems: 'start' } },
          React.createElement('div', null, sourceGroup('个人', personal), sourceGroup('团队共享', shared)),
          React.createElement('div', { style: { minWidth: 0 } },
            activeSrc
              ? [
                  React.createElement('div', { key: 'hdr', style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' } },
                    React.createElement('span', { style: { fontSize: '15px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, activeSrc.name || activeSrc.id),
                    React.createElement(TagC, { tone: 'neutral' }, activeTables.length + ' 张表'),
                    React.createElement('div', { style: { marginLeft: 'auto' } },
                      React.createElement(Btn, { variant: 'ghost', size: 'sm', disabled: scanningSrc, onClick: () => refreshSourceNow(activeSrc.id) }, scanningSrc ? '刷新中…' : '↻ 刷新表')),
                  ),
                  React.createElement(React.Fragment, { key: 'body' },
                    probeErrCard
                      ? probeErrCard
                      : activeTables.length > 0
                        ? React.createElement('div', { key: 'list', style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, activeTables.map(tableItem))
                        : React.createElement('div', { key: 'empty', className: 'dv-clean-card', style: { padding: '20px', textAlign: 'center', fontSize: '12.5px', color: 'var(--dsw-alias-label-tertiary)', borderStyle: 'dashed' } },
                            '暂未读到表。可点右上角「↻ 刷新表」重新探测，或确认数据源权限/路径'),
                    profileCard,
                  ),
                  profileCard,
                ]
              : React.createElement('div', { key: 'hint', className: 'dv-clean-card', style: { padding: '40px 20px', textAlign: 'center', borderStyle: 'dashed' } },
                  React.createElement('div', { style: { fontSize: '13.5px', color: 'var(--dsw-alias-label-secondary)' } }, '选择左侧的数据源查看表与字段结构'),
                  React.createElement('div', { style: { ...small, marginTop: '8px' } }, '在会话输入框输入 @ 也可以直接引用这些表'),
                ),
          ),
        ),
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
      async serialize(ref) {
        const clip = dvRefToClip(ref);
        const esc = (s) => String(s).split("&").join("&amp;").split('"').join("&quot;");
        if (typeof ref === "string" && ref.startsWith("tbl:")) {
          const r = ref.slice(4); const i = r.indexOf(":");
          const src = i > 0 ? r.slice(0, i) : r; const tbl = i > 0 ? r.slice(i + 1) : "";
          const label = src + "." + tbl; // 与 onPick 的 insert.label 完全一致
          return "<data_source ref=\"" + esc(clip) + "\" label=\"" + esc(label) + "\" appearance=\"file\" sourceId=\"" + esc(src) + "\" tableId=\"" + esc(tbl) + "\"/>";
        }
        if (typeof ref === "string" && ref.startsWith("src:")) {
          const src = ref.slice(4);
          const idx = await getIndex();
          const s = (Array.isArray(idx.sources) ? idx.sources : []).find((x) => x.id === src);
          const label = s ? (s.name || s.id) : src; // 与输入框里的显示名完全一致
          return "<data_source ref=\"" + esc(clip) + "\" label=\"" + esc(label) + "\" appearance=\"folder\" sourceId=\"" + esc(src) + "\"/>";
        }
        return clip;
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
      '.dv-panel-root{font-family:var(--dsw-font-family-text, inherit)}',
      '.dv-clean-card{background:var(--dsw-alias-bg-layer-1,#ffffff);border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.07));border-radius:14px;box-shadow:0 1px 2px rgba(15,23,42,0.02)}',
      '.dv-src-card{display:flex;gap:11px;align-items:flex-start;padding:13px 14px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.07));background:var(--dsw-alias-bg-layer-1,#ffffff);cursor:pointer;transition:background .15s ease,border-color .15s ease,box-shadow .15s ease;position:relative}',
      '.dv-src-card:hover{background:var(--dsw-alias-bg-layer-2,#f8fafc);border-color:var(--dsw-alias-border-l2,rgba(15,23,42,0.12))}',
      '.dv-src-active,.dv-src-active:hover{border-color:#4f8cff;box-shadow:0 0 0 3px rgba(79,140,255,0.12);background:rgba(79,140,255,0.04)}',
      '.dv-icon-tile{width:34px;height:34px;border-radius:9px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}',
      '.dv-ellipsis{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dv-del-wrap{flex-shrink:0;margin-left:2px;margin-top:-2px}',
      '.dv-icon-btn{width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,#94a3b8);font-size:16px;line-height:20px;cursor:pointer;opacity:0;transition:opacity .15s,background .15s,color .15s}',
      '.dv-src-card:hover .dv-icon-btn{opacity:0.75}',
      '.dv-icon-btn:hover{opacity:1!important;background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,0.06));color:var(--dsw-alias-label-error,#ef4444)}',
      '.dv-mini-danger{font-size:11px;padding:2px 8px;border-radius:6px;border:1px solid rgba(239,68,68,0.35);color:#ef4444;background:rgba(239,68,68,0.06);cursor:pointer;white-space:nowrap}',
      '.dv-tbl-item{display:flex;align-items:center;gap:9px;padding:9px 13px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.06));background:var(--dsw-alias-bg-layer-1,#ffffff);cursor:pointer;transition:background .14s,border-color .14s}',
      '.dv-tbl-item:hover{background:var(--dsw-alias-bg-layer-2,#f8fafc)}',
      '.dv-tbl-active,.dv-tbl-active:hover{border-color:#4f8cff;background:rgba(79,140,255,0.06)}',
      '.dv-schema-table{width:100%;border-collapse:collapse;font-size:12.5px}',
      '.dv-schema-table th{text-align:left;font-weight:500;font-size:12px;color:var(--dsw-alias-label-tertiary,#94a3b8);padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.08));background:var(--dsw-alias-bg-layer-2,rgba(15,23,42,0.025))}',
      '.dv-schema-table td{padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.05));color:var(--dsw-alias-label-primary,#1e293b)}',
      '.dv-sample-cell{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,#64748b)!important;font-size:12px}',
      '.dv-in{width:100%;box-sizing:border-box;padding:8px 11px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.12));background:var(--dsw-alias-bg-base,#ffffff);color:var(--dsw-alias-label-primary,#0f172a);font:inherit;font-size:13px;transition:border-color .15s,box-shadow .15s}',
      '.dv-in::placeholder{color:var(--dsw-alias-label-tertiary,#94a3b8)}',
      '.dv-in:focus{outline:none;border-color:#4f8cff;box-shadow:0 0 0 3px rgba(59,130,246,0.12)}',
      '.dv-track{display:inline-flex;gap:2px;padding:3px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,#f1f5f9)}',
      '.dv-track-btn{padding:6px 15px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#64748b);font:inherit;font-size:13px;cursor:pointer;transition:background .15s,color .15s}',
      '.dv-track-btn:hover{color:var(--dsw-alias-label-primary,#0f172a)}',
      '.dv-track-on{background:var(--dsw-alias-bg-base,#ffffff)!important;color:var(--dsw-alias-label-primary,#0f172a)!important;font-weight:600;box-shadow:0 1px 3px rgba(15,23,42,0.08)}',
      '.dv-db-opt{display:flex;align-items:center;gap:10px;padding:8px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.07));background:var(--dsw-alias-bg-base,#ffffff);cursor:pointer}',
      '.dv-db-opt:hover{background:var(--dsw-alias-bg-layer-2,#f8fafc)}',
      '.dv-db-opt-on,.dv-db-opt-on:hover{border-color:#4f8cff;background:rgba(79,140,255,0.06)}',
      '.dv-link-btn{padding:3px 8px;border:0;border-radius:6px;background:transparent;color:#3b82f6;font:inherit;font-size:12px;cursor:pointer}',
      '.dv-link-btn:hover{background:rgba(59,130,246,0.08)}',
      '.dv-tag-in{width:228px!important;flex:0 0 228px;height:30px;min-height:30px;padding:4px 10px!important;font-size:12px!important;line-height:20px;border-radius:8px}',
      '.dv-tag-add-btn{flex:0 0 54px;width:54px;height:30px;padding:0;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.12));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#64748b);font:inherit;font-size:12px;line-height:28px;text-align:center;white-space:nowrap;cursor:pointer;box-sizing:border-box}',
      '.dv-tag-add-btn:hover{border-color:#93c5fd;color:#2563eb;background:#eff6ff}',
      '.dv-primary-btn{padding:7px 16px;border-radius:9px;border:0;background:#3b82f6;color:#ffffff;font:inherit;font-size:13px;font-weight:500;cursor:pointer;box-shadow:0 1px 2px rgba(59,130,246,0.25);transition:background .15s,opacity .15s;white-space:nowrap}',
      '.dv-primary-btn:hover{background:#2563eb}',
      '.dv-primary-btn:disabled{opacity:0.55;cursor:default}',
      '.dv-sub-btn{padding:7px 14px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.10));background:var(--dsw-alias-bg-layer-1,#ffffff);color:var(--dsw-alias-label-primary,#334155);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap;transition:background .14s,border-color .14s}',
      '.dv-sub-btn:hover{background:var(--dsw-alias-bg-layer-2,#f8fafc)}',
      '.dv-sub-btn:disabled{opacity:0.55;cursor:default}',
      '.dv-sub-sm{padding:4px 11px;font-size:12px;border-radius:8px}',
      '.dv-cap{padding:4px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.10));background:var(--dsw-alias-bg-base,#ffffff);color:var(--dsw-alias-label-secondary,#64748b);font:inherit;font-size:12px;line-height:18px;cursor:pointer;transition:all .14s;white-space:nowrap}',
      '.dv-cap:hover{border-color:#93c5fd;color:#2563eb;background:rgba(59,130,246,0.04)}',
      '.dv-cap-on,.dv-cap-on:hover{border-color:#93c5fd;background:#eff6ff;color:#2563eb;font-weight:500}',
      '.dv-btn{padding:5px 12px;border-radius:8px;border:1px solid rgba(127,127,127,0.3);background:transparent;color:inherit;font:inherit;font-size:13px;cursor:pointer}',
      '.dv-btn-primary{border-color:#3b82f6;color:#3b82f6}',
      '.dv-pill{font-size:11px;padding:1px 7px;border-radius:999px;background:rgba(100,116,139,0.1);color:var(--dsw-alias-label-secondary,#64748b)}',
      '.dv-tag{padding:4px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.12));background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}',
      '.dv-tag-on{border-color:#3b82f6;color:#3b82f6;background:rgba(59,130,246,0.08)}',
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
                if (typeof text !== "string") return undefined;
                const idx = text.indexOf("<data_source ", from);
                if (idx < 0) return undefined;
                const gt = text.indexOf(">", idx);
                if (gt < 0) return undefined;
                let end = gt + 1;
                if (text[gt - 1] !== "/") {
                  const ci = text.indexOf("</data_source>", gt);
                  if (ci < 0) return undefined;
                  end = ci + "</data_source>".length;
                }
                const head = text.slice(idx, gt);
                const attr = (k) => {
                  const m = head.match(new RegExp(k + '="([^"]*)"'));
                  return m ? m[1].split("&quot;").join('"').split("&amp;").join("&") : "";
                };
                const refVal = attr("ref") || attr("sourceId");
                const label = attr("label") || refVal || "@数据源";
                let appearance = attr("appearance");
                if (appearance !== "file" && appearance !== "folder") appearance = attr("tableId") ? "file" : "folder";
                return { id: "dataSource", start: idx, end, data: { label, appearance } };
              },
            }), "data-voice: userText rule");
            scope.effect(() => scope.slots.inject("conversation.user.text.node", () => scope.slots.register({
              name: "conversation.user.text.node", key: "dataSource", priority: 100,
            }, (props) => {
              const nd = (props && props.node && props.node.data) || {};
              const label = nd.label || "@数据源";
              const appearance = (nd.appearance === "file" || nd.appearance === "folder") ? nd.appearance : "folder";
              if (typeof P.ReferenceChip === "function") {
                return React.createElement(P.ReferenceChip, { appearance, label, title: label });
              }
              return React.createElement("span", { style: { color: "#3b82f6", fontWeight: 500 } }, label);
            })), "data-voice: transcript chip slot");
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
