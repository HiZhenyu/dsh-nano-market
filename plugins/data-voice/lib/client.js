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
  formPathLocal: "本地路径（文件夹或 CSV/TSV/JSON/JSONL 文件）",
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
const KIND_LABEL = { demo: "示例", local: "本地", sqlite: "SQLite", bq: "BigQuery", "lark-base": "飞书多维", "lark-sheet": "飞书表格", "gws-sheet": "Google 表格" };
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
function directoryPickerCard({ ctx, currentPath, onPick }) {
  const t = ctx.locale.bind(NS);
  try { window.__DV_PICK_RENDER__ = (window.__DV_PICK_RENDER__ || 0) + 1; } catch { }
  const [pickPath, setPickPath] = React.useState(currentPath || "");
  const [listing, setListing] = React.useState(null);
  const [pickErr, setPickErr] = React.useState("");
  const dp = (() => { try { return (ctx.remote && ctx.remote.directoryPicker) || (typeof ctx.get === "function" ? ctx.get("remote.directoryPicker") : null); } catch { return null; } })();
  const browse = React.useCallback((p) => {
    if (!dp || typeof dp.list !== "function") { setPickErr("宿主目录选择服务不可用"); return; }
    dp.list(p || undefined).then((res) => {
      if (res && res.ok && res.value) setListing(res.value);
      else setPickErr(res && res.error ? String(res.error.message || res.error) : "目录读取失败");
    }).catch((e) => setPickErr(String(e && e.message || e)));
  }, [dp]);
  React.useEffect(() => { browse(pickPath || undefined); }, []);
  const crumbs = (listing && Array.isArray(listing.crumbs)) ? listing.crumbs : [];
  const dirs = (listing && Array.isArray(listing.entries)) ? listing.entries.filter((e) => !e.hidden) : [];
  const row = { padding: "5px 10px", marginBottom: "4px", fontSize: "13px", display: "flex", justifyContent: "space-between", cursor: "pointer" };
  return React.createElement("div", { className: "dv-card", style: { margin: "8px 0 12px", cursor: "default", padding: "12px 14px", maxHeight: "320px", overflowY: "auto" } },
    React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px", flexWrap: "wrap" } },
      crumbs.map((c2, i2) => React.createElement(React.Fragment, { key: c2.path || i2 },
        i2 > 0 ? React.createElement("span", { style: { opacity: 0.4 } }, "›") : null,
        React.createElement("a", { style: { cursor: "pointer", fontSize: "12px" }, onClick: () => browse(c2.path) }, c2.name || c2.path.slice(0, 24)))),
      React.createElement("button", { className: "dv-btn", style: { marginLeft: "auto", padding: "2px 8px", fontSize: "11px" }, onClick: () => browse("") }, "🏠")),
    pickErr ? React.createElement("div", { style: { color: "#ef4444", fontSize: "12px", padding: "4px 0" } }, pickErr) : null,
    React.createElement("div", null, dirs.map((d) => React.createElement("div", {
      key: d.path, className: "dv-card", style: row,
      onClick: () => browse(d.path),
    }, React.createElement("span", null, "📁 " + d.name), React.createElement("span", { className: "dv-btn", style: { fontSize: "11px", padding: "2px 8px" }, onClick: (e) => { e.stopPropagation(); onPick(d.path); } }, "选此目录")))),
    React.createElement("div", { style: { fontSize: "12px", opacity: 0.65, marginTop: "6px", display: "flex", gap: "8px", alignItems: "center" } },
      React.createElement("span", null, "当前:"),
      React.createElement("span", { style: { wordBreak: "break-all" } }, (listing && listing.path) || pickPath || "—"),
      listing && listing.path ? React.createElement("button", { className: "dv-btn dv-btn-primary", style: { marginLeft: "auto", padding: "3px 10px", fontSize: "12px" }, onClick: () => onPick(listing.path) }, "选择此目录") : null),
  );
}

function DataVoicePanel(ctx, writer) {
  const t = ctx.locale.bind(NS);
  const [index, setIndex] = React.useState(null);
  const [failed, setFailed] = React.useState(false);
  const [src, setSrc] = React.useState(null);     // 选中源 id
  const [tbl, setTbl] = React.useState(null);    // 选中表 tableId
  const [showForm, setShowForm] = React.useState(false);
  const [formErr, setFormErr] = React.useState("");
  const [saveState, setSaveState] = React.useState("idle"); // idle | saving | saved
  const [confirmId, setConfirmId] = React.useState(null);
  const [draft, setDraft] = React.useState({ mode: "local", id: "", kind: "local", name: "", autoName: "", visibility: "personal", owner: "current-user", rootPath: "", dbPath: "", url: "", tags: "" });
  const [pickOpen, setPickOpen] = React.useState(false);

  const submitSource = async () => {
    if (!writer) return;
    const id = "src-" + Date.now().toString(36); // 源 ID 自动生成（@引用前缀，面板卡片可见）
    // 基座合并：config.sources 非空用它；为空（文件模式首存）用索引快照里的现有源——
    // 整体写入：现有注册表（索引快照反映）+ 新源 → settings.update 落 config
    const indexSources = (index && Array.isArray(index.sources)) ? index.sources : [];
    const list = indexSources.map((s) => ({
      id: s.id, kind: s.kind, name: s.name, visibility: s.visibility,
      owner: s.owner || "current-user", params: s.params || {}, tags: s.tags || [], createdAt: s.createdAt || "",
    }));
    if (list.some((s) => s.id === id)) { setFormErr(t("dupId")); return; }
    const params = {};
    let kind = draft.mode === "link" ? "lark-base" : draft.mode;
    if (draft.mode === "link" && draft.url.trim()) {
      params.url = draft.url.trim();
      const u = draft.url.toLowerCase();
      if (u.includes("docs.google.com")) kind = "gws-sheet";
      else if (u.includes("/base/")) kind = "lark-base";
      else if (u.includes("/sheets/") || u.includes("/wiki/")) kind = "lark-sheet";
    }
    if (draft.mode === "local" && draft.rootPath.trim()) params.rootPath = draft.rootPath.trim();
    if (draft.mode === "db" && draft.dbPath.trim()) params.dbPath = draft.dbPath.trim();
    const entry = {
      id, kind, name: draft.name.trim() || id, visibility: draft.visibility,
      owner: draft.owner.trim() || "current-user", params,
      tags: draft.tags.split(/[,，]/).map((x) => x.trim()).filter(Boolean),
      createdAt: new Date().toISOString(),
    };
    setSaveState("saving"); setFormErr("");
    try {
      await writer.save(list.concat([entry]));
      setSaveState("saved"); setShowForm(false);
      setDraft({ ...draft, id: "", name: "", rootPath: "", dbPath: "", tags: "" });
      setTimeout(() => refresh(), 1200); setTimeout(() => refresh(), 4000);
      setTimeout(() => setSaveState("idle"), 4000);
    } catch (error) {
      setSaveState("idle");
      setFormErr(t("saveFail") + (error && error.message ? error.message : String(error)));
    }
  };

  const deleteSource = async (id) => {
    if (!writer) return;
    if (confirmId !== id) { setConfirmId(id); return; } // 两击确认，不用 window.confirm
    setConfirmId(null);
    try {
      const next = (Array.isArray(sources) ? sources : []).filter((s) => s.id !== id).map((s) => ({
        id: s.id, kind: s.kind, name: s.name, visibility: s.visibility,
        owner: s.owner || "current-user", params: s.params || {}, tags: s.tags || [], createdAt: s.createdAt || "",
      }));
      await writer.save(next);
      if (src === id) { setSrc(null); setTbl(null); }
      setTimeout(() => refresh(), 1200);
    } catch (error) { setFormErr(t("saveFail") + (error && error.message ? error.message : String(error))); }
  };

  const refresh = React.useCallback(() => {
    let alive = true;
    loadIndex(ctx).then((idx) => {
      if (!alive) return;
      setIndex(idx);
      setFailed(idx === null);
    });
    return () => { alive = false; };
  }, [ctx]);

  React.useEffect(() => {
    const dispose = refresh();
    const timer = setInterval(() => { loadIndex(ctx).then((idx) => { setIndex(idx); setFailed(idx === null); }); }, POLL_MS);
    return () => { dispose(); clearInterval(timer); };
  }, [refresh]);

  const sources = index && Array.isArray(index.sources) ? index.sources : [];
  const tables = index && Array.isArray(index.tables) ? index.tables : [];
  const personal = sources.filter((s) => s.visibility !== "shared");
  const shared = sources.filter((s) => s.visibility === "shared");
  const activeSrc = src ? sources.find((s) => s.id === src) : null;
  const activeTables = activeSrc ? tables.filter((x) => x.sourceId === activeSrc.id) : [];
  const activeTbl = activeSrc && tbl ? activeTables.find((x) => x.tableId === tbl) : null;

  const card = { border: "1px solid rgba(127,127,127,0.25)", borderRadius: "10px", padding: "10px 12px", cursor: "pointer", background: "transparent" };
  const cardActive = { ...card, borderColor: "#3b82f6" };
  const small = { fontSize: "12px", opacity: 0.65 };
  const groupLabel = { fontSize: "12px", fontWeight: 600, opacity: 0.7, margin: "14px 0 6px" };
  const dot = (color) => ({ width: "8px", height: "8px", borderRadius: "50%", background: color, display: "inline-block", flexShrink: 0 });

  const SourceRow = (s) => {
    const count = tables.filter((x) => x.sourceId === s.id).length;
    const dotColor = s.probeOk === false ? "#ef4444" : (count > 0 ? "#22c55e" : "#3b82f6");
    return React.createElement("div", {
      key: s.id, className: "dv-card",
      style: { ...(activeSrc && activeSrc.id === s.id ? cardActive : card), position: "relative" },
      onClick: () => { setSrc(activeSrc && activeSrc.id === s.id ? null : s.id); setTbl(null); },
    },
      React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", paddingRight: "64px" } },
        React.createElement("span", { style: dot(dotColor) }),
        React.createElement("span", { style: { fontWeight: 600 } }, s.name || s.id),
        React.createElement("span", { style: { ...small, border: "1px solid currentColor", borderRadius: "8px", padding: "0 6px", opacity: 0.7 } }, KIND_LABEL[s.kind] || s.kind),
      ),
      s.params && Object.keys(s.params).length > 0 ? React.createElement("div", { style: { ...small, marginTop: "4px", wordBreak: "break-all" } },
        Object.entries(s.params).map(([k, v]) => k + "=" + v).join("  ")) : null,
      React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginTop: "6px" } },
        React.createElement("span", { style: small }, count + " " + t("tablesCount")),
        React.createElement("button", {
          className: "dv-btn dv-btn-danger", style: { marginLeft: "auto" },
          onClick: (e) => { e.stopPropagation(); deleteSource(s.id); },
        }, confirmId === s.id ? t("confirmDelete") : t("deleteSource")),
      ),
    );
  };

  const sourceGroup = (label, list, color) => {
    if (list.length === 0) return null;
    return [React.createElement("div", { key: "g-" + label, style: groupLabel },
      React.createElement("span", { style: { ...dot(color), marginRight: "6px" } }), label),
      list.map(SourceRow)];
  };

  const tableRow = (x) => {
    const active2 = activeTbl && activeTbl.tableId === x.tableId;
    return React.createElement("div", {
      key: x.tableId,
      style: { ...card, ...(active2 ? { borderColor: "#3b82f6" } : {}), padding: "8px 10px", cursor: "pointer" },
      onClick: () => setTbl(active2 ? null : x.tableId),
    },
      React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
        React.createElement("span", { style: { fontWeight: 600 } }, x.displayName || x.tableId),
        (x.tags || []).slice(0, 4).map((tag) => React.createElement("span", { key: tag, style: { fontSize: "11px", border: "1px solid currentColor", borderRadius: "8px", padding: "0 6px", opacity: 0.7 } }, tag)),
      ),
      x.probedAt ? React.createElement("div", { style: small }, x.probedAt) : null,
    );
  };

  const profileView = activeTbl ? React.createElement("div", { style: { marginTop: "10px", ...card, cursor: "default" } },
      React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px" } },
        React.createElement("span", { style: { fontWeight: 700 } }, "@" + activeSrc.id + "." + activeTbl.tableId),
        (activeTbl.tags || []).length > 0 ? React.createElement("span", { style: small }, t("tags") + ": " + activeTbl.tags.join(", ")) : null,
      ),
      activeTbl.columns && activeTbl.columns.length > 0
        ? React.createElement("div", null,
            React.createElement("div", { style: { ...small, marginBottom: "4px" } }, t("schema")),
            React.createElement("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: "12px" } },
              React.createElement("thead", null, React.createElement("tr", null,
                ["列", "类型", "可空", "示例"].map((h) => React.createElement("th", { key: h, style: { textAlign: "left", padding: "3px 8px", borderBottom: "1px solid currentColor", opacity: 0.6, fontWeight: 600 } }, h)),
              )),
              React.createElement("tbody", null, activeTbl.columns.map((c) => React.createElement("tr", { key: c.name },
                React.createElement("td", { style: { padding: "3px 8px", borderBottom: "1px solid rgba(127,127,127,0.15)" } }, c.name),
                React.createElement("td", { style: { padding: "3px 8px", borderBottom: "1px solid rgba(127,127,127,0.15)", opacity: 0.8 } }, c.type),
                React.createElement("td", { style: { padding: "3px 8px", borderBottom: "1px solid rgba(127,127,127,0.15)" } }, c.nullable ? "✓" : ""),
                React.createElement("td", { style: { padding: "3px 8px", borderBottom: "1px solid rgba(127,127,127,0.15)", opacity: 0.6 } }, String(c.sample !== undefined ? c.sample : "")),
              ))),
            ),
            React.createElement("div", { style: { ...small, marginTop: "6px" } }, t("probedAt") + ": " + fmtTime(activeTbl.probedAt)),
          )
        : React.createElement("div", { style: { ...small, padding: "8px 0" } }, t("emptyProfile")),
      activeSrc ? React.createElement("div", { style: { ...small, marginTop: "8px", color: "#3b82f6" } }, "⟳ " + t("refreshHint") + "（sourceId=" + activeSrc.id + ", tableId=" + activeTbl.tableId + "）") : null,
    ) : null;

  // 添加数据源表单（写通道 = configForms；保存后宿主热重载，索引快照随之刷新）
  const input = (label, key, placeholder, onValue) => React.createElement("label", { key, style: { display: "block", marginTop: "8px" } },
    React.createElement("div", { style: { ...small, marginBottom: "3px" } }, label),
    React.createElement("input", {
      className: "dv-input", value: draft[key] || "", placeholder: placeholder || "",
      onChange: (e) => { setDraft({ ...draft, [key]: e.target.value }); if (onValue) onValue(e.target.value); },
    }));
  // 添加表单 v2：入口模式并存切换（segmented）+ 控件区分（切换式优先，下拉只用于长列表）
  const segBtn = (key, label) => React.createElement("button", {
    key, className: "dv-seg" + (draft.mode === key ? " dv-seg-on" : ""),
    onClick: () => setDraft({ ...draft, mode: key, kind: key === "link" ? "lark-base" : key }),
  }, label);
  const formCard = showForm ? React.createElement("div", { className: "dv-card", style: { margin: "12px 0", cursor: "default", padding: "14px 16px" } },
    React.createElement("div", { style: { display: "flex", gap: "6px", marginBottom: "10px" } }, [
      ["local", "📁 文件夹 / 文件"], ["db", "🗄 本地数据库"], ["link", "🔗 链接"],
    ].map(([key, label]) => segBtn(key, label))),
    draft.mode === "link" ? input("🔗 数据源链接（飞书多维表格 / 飞书电子表格 / Google Sheets 链接，粘贴后自动识别类型）", "url", "https://xxx.feishu.cn/base/…") : null,
    draft.mode === "local" ? React.createElement("div", { style: { display: "flex", gap: "6px", alignItems: "flex-end" } },
      React.createElement("div", { style: { flex: 1 } }, input(t("formPathLocal"), "rootPath", "/path/to/folder-or-file.csv", (v) => {
        const base = v.replace(/\/+$/, "").split("/").pop() || "";
        if (base) setDraft({ ...draft, rootPath: v, name: (!draft.name || draft.name === draft.autoName) ? base : draft.name, autoName: base });
      })),
      React.createElement("button", { className: "dv-btn", style: { marginBottom: "2px", flexShrink: 0 }, onClick: () => { window.__DV_PICK_CLICKED__ = true; setPickOpen(true); } }, "📂 选择"),
    ) : null,
    pickOpen && draft.mode === "local" ? React.createElement(directoryPickerCard, { ctx, currentPath: draft.rootPath, onPick: (p) => {
      const base = p.replace(/\/+$/, "").split("/").pop() || "";
      setDraft({ ...draft, rootPath: p, name: (!draft.name || draft.name === draft.autoName) ? base : draft.name, autoName: base });
      setPickOpen(false);
    } }) : null,
    draft.mode === "db" ? input(t("formPathSqlite"), "dbPath", "/path/to/db.sqlite") : null,
    input(t("formName"), "name", "销售本地文件"),
    React.createElement("div", { style: { marginTop: "8px" } },
      React.createElement("div", { style: { ...small, marginBottom: "3px" } }, t("formVisibility")),
      React.createElement("div", { style: { display: "flex", gap: "6px" } },
        [["personal", t("visPersonal")], ["shared", t("visShared")]].map(([v, label]) => React.createElement("button", {
          key: v, className: "dv-seg" + (draft.visibility === v ? " dv-seg-on" : ""),
          onClick: () => setDraft({ ...draft, visibility: v }),
        }, label)))),
    input(t("formOwner"), "owner", "current-user"),
    input(t("formTags"), "tags", "订单, 财务"),
    React.createElement("div", { style: { ...small, marginTop: "2px" } }, t("formTags")),
    formErr ? React.createElement("div", { style: { marginTop: "8px", color: "#ef4444", fontSize: "12px" } }, formErr) : null,
    React.createElement("div", { style: { display: "flex", gap: "8px", marginTop: "12px" } },
      React.createElement("button", { className: "dv-btn dv-btn-primary", onClick: submitSource, disabled: saveState === "saving" },
        saveState === "saving" ? t("saving") : t("submit")),
      React.createElement("button", { className: "dv-btn", onClick: () => { setShowForm(false); setFormErr(""); } }, t("cancel")),
      saveState === "saved" ? React.createElement("span", { style: { ...small, color: "#22c55e", alignSelf: "center" } }, t("saved")) : null,
    ),
  ) : null;

  return React.createElement("div", { className: "dv-panel-root", style: { padding: "20px 24px", maxWidth: "960px", height: "100%", overflowY: "auto" } },
    React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "10px", marginBottom: "4px" } },
      React.createElement("h2", { style: { margin: 0, fontSize: "18px" } }, t("panel")),
      React.createElement("span", { style: small }, t("panelSubtitle")),
      React.createElement("button", {
        className: "dv-btn dv-btn-primary", style: { marginLeft: "auto" },
        onClick: () => { setShowForm(!showForm); setFormErr(""); }, disabled: !writer,
      }, t("addSourceBtn")),
      saveState === "saved" ? React.createElement("span", { style: { ...small, color: "#22c55e" } }, t("saved")) : null,
    ),
    formCard,
    failed
      ? React.createElement("div", { style: { ...card, borderStyle: "dashed", margin: "12px 0" } },
          React.createElement("div", null, t("noIndex")),
          React.createElement("div", { style: small }, t("noIndexHint")),
        )
      : sources.length === 0
        ? React.createElement("div", { style: { ...card, borderStyle: "dashed", margin: "12px 0" } },
            React.createElement("div", null, t("noSources")),
            React.createElement("div", { style: small }, t("noSourcesHint")),
          )
        : [
            React.createElement("div", { key: "layout", style: { display: "grid", gridTemplateColumns: "minmax(260px, 340px) 1fr", gap: "16px", marginTop: "8px" } },
              // 左列：源清单（个人/公共分组）
              React.createElement("div", null,
                sourceGroup(t("personalGroup"), personal, "#3b82f6"),
                sourceGroup(t("sharedGroup"), shared, "#22c55e"),
              ),
              // 右列：表清单 + 档案
              React.createElement("div", null,
                activeSrc
                  ? [
                      React.createElement("div", { key: "tables-label", style: groupLabel }, (activeSrc.name || activeSrc.id) + " · " + activeTables.length + " " + t("tablesCount")),
                      activeTables.length > 0 ? activeTables.map(tableRow) : React.createElement("div", { key: "no-tbl", style: { ...card, borderStyle: "dashed" } }, t("emptyProfile")),
                      profileView,
                    ]
                  : React.createElement("div", { key: "idle-hint", style: { ...small, padding: "12px 4px" } }, "←"),
              ),
            ),
            React.createElement("div", { key: "agent", style: { ...small, marginTop: "18px", padding: "8px 10px", border: "1px dashed rgba(127,127,127,0.3)", borderRadius: "8px" } }, t("agentHint")),
          ],
  );
}

// ---- @ 引用浮层（composer input.overlay；session 级标准注入 useInput/inputActions）----
function detectAtToken(draft) {
  if (typeof draft !== "string") return null;
  const m = draft.match(/(^|\s)@([A-Za-z0-9_.-]*)$/u);
  if (!m) return null;
  return { word: m[2], start: draft.length - m[2].length - 1 };
}

function score(entry, word) {
  if (!word) return 1;
  const w = word.toLowerCase();
  const hay = (entry.displayName + " " + entry.tableId + " " + entry.sourceId + " " + (entry.tags || []).join(" ")).toLowerCase();
  if (entry.displayName && entry.displayName.toLowerCase().startsWith(w)) return 3;
  if (entry.tableId.toLowerCase().startsWith(w)) return 3;
  if (hay.includes(w)) return 2;
  return 0;
}

function buildCandidates(index, word) {
  const tables = (index && Array.isArray(index.tables)) ? index.tables : [];
  const sources = (index && Array.isArray(index.sources)) ? index.sources : [];
  const tableEntries = tables
    .map((x) => ({ ...x, insert: "@" + x.sourceId + "." + x.tableId + " ", kind: "table" }))
    .map((x) => ({ ...x, s: score(x, word) }))
    .filter((x) => x.s > 0);
  const matchedSourceIds = new Set(tableEntries.map((x) => x.sourceId));
  const sourceEntries = sources
    .filter((s) => !matchedSourceIds.has(s.id))
    .map((s) => ({ ...s, displayName: s.name, tableId: "", tags: [], insert: "@" + s.id + ".", kind: "source" }))
    .map((x) => ({ ...x, s: score(x, word) }))
    .filter((x) => x.s > 0);
  const all = tableEntries.concat(sourceEntries).sort((a, b) => b.s - a.s);
  const cap = 20;
  return { personal: all.filter((x) => x.visibility !== "shared").slice(0, cap), shared: all.filter((x) => x.visibility === "shared").slice(0, cap) };
}

function DataVoicePopup(props, ctx) {
  try { window.__DV_POPUP_DEBUG__ = { called: true, propKeys: props ? Object.keys(props).slice(0, 20) : null, hasUseInput: !!(props && typeof props.useInput === 'function'), hasInputActions: !!(props && props.inputActions) }; } catch (e) { try { window.__DV_POPUP_DEBUG__ = { err: String(e) }; } catch { } }
  const t = ctx.locale.bind(NS);
  const [open, setOpen] = React.useState(false);
  const [index, setIndex] = React.useState(null);
  const [failed, setFailed] = React.useState(false);
  const useInput = props && typeof props.useInput === "function" ? props.useInput : null;
  const inputActions = props && props.inputActions;
  const draftVal = useInput ? useInput((s) => (s && typeof s.draft === "string" ? s.draft : "")) : "";

  React.useEffect(() => {
    let alive = true;
    const load = () => loadIndex(ctx).then((idx) => { if (alive) { setIndex(idx); setFailed(idx === null); } });
    load();
    const timer = setInterval(load, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [ctx]);

  React.useEffect(() => { setOpen(detectAtToken(draftVal) !== null); }, [draftVal]);
  React.useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open) return null;
  const token = detectAtToken(draftVal);
  if (!token) return null;
  const { personal, shared } = buildCandidates(index, token.word);

  const pick = (entry) => {
    try {
      if (inputActions && typeof inputActions.setDraft === "function") {
        inputActions.setDraft(draftVal.slice(0, token.start) + entry.insert);
      }
    } catch { /* 提交锁定等场景：保持原状 */ }
    setOpen(false);
  };

  const row = (entry, color) => React.createElement("div", {
    key: entry.kind + ":" + entry.sourceId + ":" + entry.tableId,
    style: { display: "flex", alignItems: "center", gap: "8px", padding: "6px 10px", cursor: "pointer", borderRadius: "6px", fontSize: "13px" },
    onMouseDown: (e) => { e.preventDefault(); pick(entry); },
    title: t("insertHint"),
  },
    React.createElement("span", { style: { width: "8px", height: "8px", borderRadius: "50%", background: color, flexShrink: 0 } }),
    React.createElement("span", { style: { fontWeight: 500 } }, entry.displayName || entry.tableId || entry.sourceId),
    React.createElement("span", { style: { opacity: 0.55, fontSize: "12px" } }, entry.kind === "table" ? "@" + entry.sourceId + "." + entry.tableId : "@" + entry.sourceId + ".…"),
    (entry.tags || []).slice(0, 3).map((tag) => React.createElement("span", { key: tag, style: { fontSize: "11px", border: "1px solid currentColor", borderRadius: "8px", padding: "0 6px", opacity: 0.7 } }, tag)),
  );

  const rows = [];
  if (personal.length > 0) {
    rows.push(React.createElement("div", { key: "gp", style: { fontSize: "11px", opacity: 0.6, padding: "6px 10px 2px" } }, t("personalGroup")));
    personal.forEach((x) => rows.push(row(x, "#3b82f6")));
  }
  if (shared.length > 0) {
    rows.push(React.createElement("div", { key: "gs", style: { fontSize: "11px", opacity: 0.6, padding: "6px 10px 2px" } }, t("sharedGroup")));
    shared.forEach((x) => rows.push(row(x, "#22c55e")));
  }
  const body = rows.length > 0 ? rows : [React.createElement("div", { key: "none", style: { padding: "8px 10px", fontSize: "12px", opacity: 0.7 } }, failed || !index ? t("loadFail") : t("noMatch"))];

  return React.createElement("div", {
    style: {
      position: "fixed", bottom: "140px", left: "50%", transform: "translateX(-50%)",
      minWidth: "320px", maxWidth: "520px", maxHeight: "280px", overflowY: "auto",
      background: "var(--dsh-bg, #ffffff)", color: "inherit",
      border: "1px solid rgba(127,127,127,0.35)", borderRadius: "10px",
      boxShadow: "0 8px 24px rgba(0,0,0,0.18)", padding: "6px", zIndex: 1000,
    },
    onMouseDown: (e) => e.preventDefault(),
  },
    React.createElement("div", { style: { fontSize: "11px", opacity: 0.6, padding: "4px 10px 0" } }, t("panelTitle") + " · " + PACKAGE),
    body,
  );
}

// ---- 原生 @ 引用源（宿主 ctx.inputTriggers.registerSource；复用 DSH 菜单与 chip 渲染）----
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
    name: 'data-voice',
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
        if (typeof ref !== 'string') return String(ref || '');
        if (ref.startsWith('src:')) return '@' + ref.slice(4);
        if (ref.startsWith('tbl:')) { const r = ref.slice(4); const i = r.indexOf(':'); return i > 0 ? '@' + r.slice(0, i) + '.' + r.slice(i + 1) : '@' + r; }
        return ref;
      },
      serialize(ref) {
        const clip = this.clipboardText(ref);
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
  }), (props) => DataVoicePanel(ctx, writer));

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
