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
const PANEL_ID = "dataVoice";
const ENTRY = "data-voice"; // cordis.patch.yml 的 entry id（configForms 写通道定位用）

const zh = {
  panel: "数据源",
  saveFail: "保存失败：",
};

const en = {
  panel: "Data sources",
  saveFail: "Save failed: ",
};

// 模块级快照与位置缓存（含 sessionStorage 持久化）：刷新页面后再进面板第一帧即渲染，绝不闪骨架黑框
let __dvLastIndexLoc = null;
let __dvLastSnapshot = null;
try {
  const rawL = window.sessionStorage.getItem("datavoice:loc:v1");
  if (rawL) { const l = JSON.parse(rawL); if (l && l.sessionId && l.abs) __dvLastIndexLoc = l; }
  const rawS = window.sessionStorage.getItem("datavoice:snap:v1");
  if (rawS) { const s = JSON.parse(rawS); if (s && Array.isArray(s.sources)) __dvLastSnapshot = s; }
} catch { }
function saveIndexCache() {
  try {
    if (__dvLastIndexLoc) window.sessionStorage.setItem("datavoice:loc:v1", JSON.stringify(__dvLastIndexLoc));
    if (__dvLastSnapshot) window.sessionStorage.setItem("datavoice:snap:v1", JSON.stringify(__dvLastSnapshot));
  } catch { }
}

async function loadIndex(ctx) {
  try {
    const sess = typeof ctx.get === "function" ? ctx.get("remote.session") : (ctx.remote && ctx.remote.session);
    const wf = typeof ctx.get === "function" ? ctx.get("remote.workspaceFiles") : (ctx.remote && ctx.remote.workspaceFiles);
    if (!wf || typeof wf.read !== "function") return __dvLastSnapshot || null;
    const parseOk = (res) => {
      if (res && res.ok && res.value && res.value.eof !== false && typeof res.value.text === "string" && res.value.text.trim()) {
        try {
          const j = JSON.parse(res.value.text);
          if (j && Array.isArray(j.sources)) return j;
        } catch { }
      }
      return null;
    };
    if (__dvLastIndexLoc) {
      try {
        const hit = parseOk(await wf.read(__dvLastIndexLoc.sessionId, __dvLastIndexLoc.abs, {}));
        if (hit) { __dvLastSnapshot = hit; saveIndexCache(); return hit; }
      } catch { }
      __dvLastIndexLoc = null;
    }
    if (!sess || typeof sess.list !== "function") return __dvLastSnapshot || null;
    const listed = await sess.list({});
    if (!listed || !listed.ok || !Array.isArray(listed.value && listed.value.items)) return __dvLastSnapshot || null;
    const items = listed.value.items.filter((s) => s && s.sessionId && typeof s.cwd === "string" && s.cwd);
    if (items.length === 0) return __dvLastSnapshot || null;
    items.sort((a, b) => ((b.agentAvailable ? 1 : 0) - (a.agentAvailable ? 1 : 0)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
    const seenCwd = new Set();
    const probes = [];
    for (const s of items) {
      const cwdKey = s.cwd.replace(/\/+$/, "");
      if (seenCwd.has(cwdKey)) continue;
      seenCwd.add(cwdKey);
      const abs = cwdKey + "/.datavoice/index.json";
      probes.push(wf.read(s.sessionId, abs, {}).then((res) => ({ s, abs, data: parseOk(res) })).catch(() => null));
      if (probes.length >= 8) break;
    }
    const results = (await Promise.all(probes)).filter((r) => r && r.data);
    if (!results.length) return __dvLastSnapshot || null;
    results.sort((a, b) => String(b.data.generatedAt || "").localeCompare(String(a.data.generatedAt || "")));
    __dvLastIndexLoc = { sessionId: results[0].s.sessionId, abs: results[0].abs };
    __dvLastSnapshot = results[0].data;
    saveIndexCache();
    return __dvLastSnapshot;
  } catch { return __dvLastSnapshot || null; }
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
const KIND_LABEL = { demo: "示例", local: "本地文件", sqlite: "SQLite", pg: "PostgreSQL", mysql: "MySQL", clickhouse: "ClickHouse", bq: "BigQuery", "lark-base": "飞书多维表格", "lark-sheet": "飞书电子表格", "gws-sheet": "Google 表格" };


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
    async profileAction(payload) {
      await settings.update("data-voice", { profileAction: JSON.stringify(payload), profileNonce: Date.now() }, undefined);
    },
    async probeTest(sourceId) {
      await settings.update("data-voice", { probeSourceId: sourceId, probeTableKey: "probe-test", probeNonce: Date.now() }, undefined);
    },
    async probeTables(sourceId) {
      const res = await settings.update("data-voice", { probeSourceId: sourceId, probeTableKey: "", probeNonce: Date.now() }, undefined);
      try { window.__DV_LAST_WR__ = { res, at: Date.now() }; } catch { }
      if (res && res.ok === false) throw new Error((res.error && res.error.message) || "probe settings.update 被拒绝");
      return res;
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
    async credAction(payload) {
      const nonce = Date.now();
      const res = await settings.update("data-voice", { credAction: JSON.stringify(payload || {}), credNonce: nonce }, undefined);
      if (res && res.ok === false) throw new Error((res.error && res.error.message) || "凭据设置请求失败");
      return nonce;
    },
    async previewCandidate(kind, params) {
      const res = await settings.update("data-voice", { previewCandidate: JSON.stringify({ kind, params }), previewNonce: Date.now() }, undefined);
      if (res && res.ok === false) throw new Error((res.error && res.error.message) || "preview settings.update 失败");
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
  if (kind === 'mysql') return { background: 'rgba(14,165,233,0.12)', color: '#0284c7' };
  if (kind === 'clickhouse') return { background: 'rgba(234,179,8,0.14)', color: '#a16207' };
  if (kind === 'demo') return { background: 'rgba(245,158,11,0.14)', color: '#d97706' };
  if (kind === 'lark-base' || kind === 'lark-sheet') return { background: 'rgba(14,165,233,0.12)', color: '#0284c7' };
  if (kind === 'gws-sheet') return { background: 'rgba(34,197,94,0.12)', color: '#16a34a' };
  return { background: 'rgba(100,116,139,0.12)', color: '#64748b' };
}

function BqSelect(props) {
  const [open, setOpen] = React.useState(false);
  const [kw, setKw] = React.useState("");
  const ref = React.useRef(null);
  const opts = Array.isArray(props.options) ? props.options : [];
  const val = String(props.value || "");
  React.useEffect(() => {
    if (!open) return undefined;
    const h = (e) => { if (ref.current && !ref.current.contains(e.target)) { setOpen(false); if (kw.trim() && props.onChange) props.onChange(kw.trim()); setKw(""); } };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open, kw]);
  const hit = opts.find((o) => String(o.value) === val);
  const disp = hit ? hit.label : (val || "");
  const list = kw.trim() ? opts.filter((o) => String(o.label + " " + o.value).toLowerCase().includes(kw.trim().toLowerCase())) : opts;
  return React.createElement("div", { ref, style: { position: "relative", width: "100%", marginBottom: props.mb || "8px" } },
    React.createElement("div", { style: { position: "relative", display: "flex", alignItems: "center" } },
      React.createElement("input", {
        className: "dv-in",
        value: open ? kw : disp,
        placeholder: open ? (disp || props.placeholder || "请选择或输入…") : (props.placeholder || "请选择或输入…"),
        style: { fontSize: "12px", height: "33px", paddingRight: "28px", boxSizing: "border-box" },
        onFocus: () => { setKw(""); setOpen(true); },
        onClick: () => { if (!open) { setKw(""); setOpen(true); } },
        onChange: (e) => { const v = e.target.value; setKw(v); if (props.onType) props.onType(v); },
        onKeyDown: (e) => { if (e.key === "Enter") { e.preventDefault(); const v = kw.trim(); if (v) props.onChange(v); setOpen(false); setKw(""); } },
      }),
      React.createElement("button", {
        type: "button", title: "展开下拉列表",
        onMouseDown: (e) => e.preventDefault(),
        onClick: (e) => { e.stopPropagation(); setKw(""); setOpen((o) => !o); },
        style: { position: "absolute", right: "4px", top: "4px", width: "25px", height: "25px", border: 0, background: "transparent", color: "var(--dsw-alias-label-tertiary, #64748b)", fontSize: "12px", cursor: "pointer", borderRadius: "5px" },
      }, open ? "▴" : "▾"),
    ),
    open ? React.createElement("div", { style: { position: "absolute", top: "36px", left: 0, right: 0, maxHeight: "220px", overflowY: "auto", background: "var(--dsw-alias-bg-base, #fff)", border: "1px solid rgba(15,23,42,0.14)", borderRadius: "10px", boxShadow: "0 10px 28px rgba(15,23,42,0.16)", zIndex: 300, padding: "4px" } },
      list.length ? list.slice(0, 200).map((o) => React.createElement("div", {
        key: String(o.value),
        onMouseDown: (e) => e.preventDefault(),
        onClick: () => { props.onChange(o.value); setOpen(false); setKw(""); },
        className: "dv-bq-opt" + (String(o.value) === val ? " dv-bq-opt-on" : ""),
        style: { padding: "7px 10px", borderRadius: "7px", fontSize: "12px", cursor: "pointer", color: "var(--dsw-alias-label-primary, #0f172a)", lineHeight: 1.4, wordBreak: "break-all" },
      }, o.label)) : React.createElement("div", { style: { padding: "10px", fontSize: "12px", color: "var(--dsw-alias-label-tertiary)" } }, props.emptyHint || "暂无匹配项，可直接输入"),
    ) : null,
  );
}
const PROFILE_UI_BUCKETS = [
  { key: "ask_users", name: "反问规则", full: "反问用户规则", hint: "AI 在跑数前需要先向你确认的问题" },
  { key: "business_rules", name: "业务规则", full: "业务与书写规则", hint: "每次查询必须遵守的过滤、约束与书写规范" },
  { key: "metrics", name: "计算公式", full: "指标计算公式", hint: "指标怎么算、分子分母与过滤条件" },
  { key: "enum_scenarios", name: "枚举场景", full: "枚举值使用场景", hint: "不同场景下应该使用哪一组枚举值子集" },
  { key: "join_rules", name: "连表规则", full: "连表规则", hint: "关联键、大小写处理与等值/区间比较符" },
  { key: "example_sql", name: "示例 SQL", full: "典型示例 SQL", hint: "含维度、指标、枚举与谓词条件的经典模板" },
];
function profileBucketLabel(b) {
  const hit = PROFILE_UI_BUCKETS.find((x) => x.key === b);
  return hit ? hit.name : String(b || "");
}
function proposalTargetText(p) {
  if (!p) return "";
  if (p.action === "update_overview") return "写入位置：更新「数据档案概述」（第一部分）";
  const b = profileBucketLabel(p.bucket);
  if (p.action === "update_rule") return "写入位置：修改「" + b + "」中已有规则 #" + p.target_id + "（保留原编号）";
  return "写入位置：新增到「" + b + "」（批准后自动分配新编号）";
}
function DataProfileView(props) {
  const h = React.createElement;
  const profile = props.profile;
  const [editOv, setEditOv] = React.useState(false);
  const [ovForm, setOvForm] = React.useState({ summary: "", when_to_use: "", when_not_to_use: "", grain: "", keywordsText: "" });
  const [showAdd, setShowAdd] = React.useState(false);
  const [addForm, setAddForm] = React.useState({ bucket: "business_rules", rules_name: "", content: "", sql: "", casesText: "", origin: "business" });
  const [localErr, setLocalErr] = React.useState("");

  const pKey = profile ? (profile.source_id + ":" + (props.tableId || "") + ":" + profile.updatedAt) : "";
  React.useEffect(() => {
    const ov = (profile && profile.overview) || {};
    setOvForm({
      summary: ov.summary || "", when_to_use: ov.when_to_use || "",
      when_not_to_use: ov.when_not_to_use || "", grain: ov.grain || "",
      keywordsText: Array.isArray(ov.keywords) ? ov.keywords.join("、") : "",
    });
    setLocalErr("");
  }, [pKey]);

  const small = { fontSize: "12px", color: "var(--dsw-alias-label-tertiary, #94a3b8)" };
  const cardStyle = { border: "1px solid var(--dsw-alias-border-l1, rgba(15,23,42,0.08))", borderRadius: "12px", padding: "14px 16px", marginBottom: "12px", background: "var(--dsw-alias-bg-container, #fff)" };
  const btnSub = { border: "1px solid var(--dsw-alias-border-l1, rgba(15,23,42,0.14))", background: "transparent", borderRadius: "7px", padding: "4px 10px", fontSize: "12px", cursor: "pointer", color: "var(--dsw-alias-label-primary)" };
  const btnPri = { border: "1px solid #3b82f6", background: "#3b82f6", color: "#fff", borderRadius: "7px", padding: "5px 12px", fontSize: "12px", cursor: "pointer" };
  const inputStyle = { width: "100%", boxSizing: "border-box", border: "1px solid var(--dsw-alias-border-l1, rgba(15,23,42,0.15))", borderRadius: "6px", padding: "6px 8px", fontSize: "12.5px", marginBottom: "8px", background: "transparent", color: "var(--dsw-alias-label-primary)" };
  const pill = (txt, bg) => h("span", { key: txt, style: { display: "inline-block", fontSize: "11px", padding: "1px 7px", borderRadius: "999px", background: bg || "rgba(100,116,139,0.1)", color: "var(--dsw-alias-label-secondary, #475569)", marginRight: "4px" } }, txt);

  if (!profile) {
    const isTable = props.scope !== "source";
    return h("div", { style: cardStyle },
      h("div", { style: { fontWeight: 600, fontSize: "14px", marginBottom: "6px" } }, (isTable ? "该表" : "源") + "数据档案（Data Profile）尚未同步或创建"),
      h("div", { style: { ...small, marginBottom: "12px" } }, isTable ? "点击下方按钮探查表结构并生成数据档案，随后即可查看和审批规则。" : "创建后可记录该数据源整体的适用场景概述与通用规则，供 AI 找表时使用。"),
      h("button", { type: "button", disabled: props.busy, style: btnPri, onClick: () => {
        if (isTable && typeof props.onLoadTableProfile === "function") props.onLoadTableProfile();
        else props.onAction({ action: "save_overview", overview: { summary: props.sourceName || props.sourceId, when_to_use: "（请补充该数据源适合回答什么业务问题）", keywords: [] } });
      } }, isTable ? "加载 / 刷新数据档案" : "创建源数据档案"),
    );
  }

  const pending = Array.isArray(profile.pending) ? profile.pending : [];
  const rules = profile.rules || {};
  const totalRules = PROFILE_UI_BUCKETS.reduce((acc, b) => acc + (Array.isArray(rules[b.key]) ? rules[b.key].length : 0), 0);

  const startEdit = () => {
    const ov = profile.overview || {};
    setOvForm({
      summary: ov.summary || "", when_to_use: ov.when_to_use || "",
      when_not_to_use: ov.when_not_to_use || "", grain: ov.grain || "",
      keywordsText: Array.isArray(ov.keywords) ? ov.keywords.join("、") : "",
    });
    setEditOv(true); setShowAdd(false); setLocalErr("");
  };
  const submitOv = () => {
    if (!ovForm.summary.trim() || !ovForm.when_to_use.trim()) { setLocalErr("「一句话介绍」和「什么时候使用」为必填项"); return; }
    setLocalErr("");
    props.onAction({ action: "save_overview", overview: {
      summary: ovForm.summary.trim(), when_to_use: ovForm.when_to_use.trim(),
      ...(ovForm.when_not_to_use.trim() ? { when_not_to_use: ovForm.when_not_to_use.trim() } : {}),
      ...(ovForm.grain.trim() ? { grain: ovForm.grain.trim() } : {}),
      keywords: ovForm.keywordsText.split(/[,，、\s]+/).filter(Boolean),
    } });
    setEditOv(false);
  };
  const submitAdd = () => {
    if (!addForm.rules_name.trim() || !addForm.content.trim()) { setLocalErr("规则名称与规则说明均不能为空"); return; }
    const cmd = { action: "add_rule", bucket: addForm.bucket, rules_name: addForm.rules_name.trim(), content: addForm.content.trim(), origin: addForm.origin };
    if (addForm.bucket === "example_sql") {
      if (!addForm.sql.trim()) { setLocalErr("示例 SQL 桶必须填写 SQL 代码"); return; }
      cmd.sql = addForm.sql.trim();
    }
    if (addForm.bucket === "enum_scenarios") {
      const cases = addForm.casesText.split("\n").map((ln) => ln.trim()).filter(Boolean).map((ln) => {
        const idx = ln.indexOf(":");
        const idx2 = idx < 0 ? ln.indexOf("：") : idx;
        if (idx2 < 0) return { scene: ln, values: [] };
        const scene = ln.slice(0, idx2).trim();
        const values = ln.slice(idx2 + 1).split(/[,，、]/).map((v) => v.trim()).filter(Boolean);
        return { scene, values };
      }).filter((c) => c.scene && c.values.length);
      if (!cases.length) { setLocalErr("枚举场景请按「场景: 值1, 值2」每行一组填写"); return; }
      cmd.cases = cases;
    }
    setLocalErr("");
    props.onAction(cmd);
    setAddForm({ bucket: addForm.bucket, rules_name: "", content: "", sql: "", casesText: "", origin: "business" });
    setShowAdd(false);
  };

  return h("div", { style: { minWidth: 0 } },
    h("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px", flexWrap: "wrap" } },
      h("span", { style: { fontSize: "15px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, props.scope === "source" ? "源数据档案" : "数据档案"),
      pill("Data Profile"),
      profile.overview_status === "ready" ? pill("概述已完善", "rgba(34,197,94,0.12)") : pill("概述草稿·待完善", "rgba(245,158,11,0.14)"),
      h("span", { style: small }, totalRules + " 条正式规则"),
      h("div", { style: { marginLeft: "auto", display: "flex", gap: "8px" } },
        h("button", { type: "button", style: btnSub, onClick: () => (editOv ? setEditOv(false) : startEdit()) }, editOv ? "收起编辑" : "编辑概述"),
        h("button", { type: "button", style: btnSub, onClick: () => { setShowAdd(!showAdd); setEditOv(false); setLocalErr(""); } }, showAdd ? "收起新增" : "＋ 新增规则"),
      ),
    ),
    localErr ? h("div", { style: { marginBottom: "10px", fontSize: "12px", color: "#dc2626" } }, localErr) : null,

    // 待审批提案（置顶醒目）
    pending.length > 0
      ? h("div", { style: { ...cardStyle, borderColor: "rgba(245,158,11,0.45)", background: "rgba(245,158,11,0.04)" } },
          h("div", { style: { fontWeight: 600, fontSize: "13px", marginBottom: "10px", color: "#b45309" } }, "⏳ 待审批提案（" + pending.length + " 条）— 只有你批准后才写入正式档案并分配编号"),
          pending.map((item) => h("div", { key: item.pending_id, style: { padding: "10px 12px", borderRadius: "8px", background: "var(--dsw-alias-bg-container, #fff)", border: "1px solid rgba(15,23,42,0.07)", marginBottom: "8px" } },
            h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginBottom: "4px" } },
              h("strong", { style: { fontSize: "13px" } }, item.rules_name || (item.action === "update_overview" ? "概述更新" : "规则提案")),
              pill(item.origin === "engineer" ? "工程师规范" : "业务经验"),
            ),
            h("div", { style: { fontSize: "12px", color: "#b45309", marginBottom: "4px" } }, proposalTargetText(item)),
            item.content ? h("div", { style: { fontSize: "12.5px", marginBottom: "4px", lineHeight: 1.5 } }, item.content) : null,
            item.overview ? h("pre", { style: { fontSize: "11.5px", whiteSpace: "pre-wrap", margin: "4px 0", background: "rgba(0,0,0,0.03)", padding: "6px", borderRadius: "6px" } }, JSON.stringify(item.overview, null, 2)) : null,
            item.sql ? h("pre", { style: { fontSize: "11.5px", whiteSpace: "pre-wrap", margin: "4px 0", background: "rgba(0,0,0,0.04)", padding: "6px", borderRadius: "6px" } }, item.sql) : null,
            Array.isArray(item.cases) ? item.cases.map((c, i) => h("div", { key: i, style: { fontSize: "12px", marginBottom: "2px" } }, "· " + c.scene + "：" + (c.values || []).join("、"))) : null,
            item.rationale ? h("div", { style: { ...small, fontSize: "11px", marginBottom: "8px" } }, "提案理由：" + item.rationale) : null,
            h("div", { style: { display: "flex", gap: "8px" } },
              h("button", { type: "button", disabled: props.busy, style: btnPri, onClick: () => props.onAction({ action: "approve", pendingId: item.pending_id }) }, "批准写入"),
              h("button", { type: "button", disabled: props.busy, style: btnSub, onClick: () => props.onAction({ action: "reject", pendingId: item.pending_id }) }, "驳回"),
            ),
          )),
        )
      : null,

    // 概述编辑表单
    editOv
      ? h("div", { style: cardStyle },
          h("div", { style: { fontWeight: 600, fontSize: "13px", marginBottom: "8px" } }, "编辑第一部分：概述（AI 找表时的核心依据）"),
          h("div", { style: small }, "一句话介绍（必填）"), h("input", { value: ovForm.summary, placeholder: "一句话概述（例：线上零售订单主表）", style: inputStyle, onChange: (e) => setOvForm({ ...ovForm, summary: e.target.value }) }),
          h("div", { style: small }, "什么时候使用这张表/源（必填）"), h("textarea", { rows: 2, placeholder: "什么时候使用（例：查订单成交额、渠道转化时）", value: ovForm.when_to_use, style: inputStyle, onChange: (e) => setOvForm({ ...ovForm, when_to_use: e.target.value }) }),
          h("div", { style: small }, "什么时候不要使用（选配）"), h("input", { value: ovForm.when_not_to_use, style: inputStyle, onChange: (e) => setOvForm({ ...ovForm, when_not_to_use: e.target.value }) }),
          h("div", { style: small }, "数据粒度（选配，如「一行=一笔订单」）"), h("input", { value: ovForm.grain, style: inputStyle, onChange: (e) => setOvForm({ ...ovForm, grain: e.target.value }) }),
          h("div", { style: small }, "检索关键词（选配，用逗号或顿号分隔）"), h("input", { value: ovForm.keywordsText, placeholder: "关键词（用逗号分隔）", style: inputStyle, onChange: (e) => setOvForm({ ...ovForm, keywordsText: e.target.value }) }),
          h("div", { style: { display: "flex", gap: "8px" } },
            h("button", { type: "button", disabled: props.busy, style: btnPri, onClick: submitOv }, "保存概述"),
            h("button", { type: "button", style: btnSub, onClick: () => setEditOv(false) }, "取消"),
          ),
        )
      : null,

    // 新增规则表单
    showAdd
      ? h("div", { style: cardStyle },
          h("div", { style: { fontWeight: 600, fontSize: "13px", marginBottom: "8px" } }, "手动新增正式规则（本人操作直接入库发号）"),
          h("div", { style: small }, "规则分类桶"), h("select", { value: addForm.bucket, style: inputStyle, onChange: (e) => setAddForm({ ...addForm, bucket: e.target.value }) },
            PROFILE_UI_BUCKETS.map((b) => h("option", { key: b.key, value: b.key }, b.full)),
          ),
          h("div", { style: small }, "规则名称"), h("input", { value: addForm.rules_name, placeholder: "如：剔除测试数据 / 利润口径", style: inputStyle, onChange: (e) => setAddForm({ ...addForm, rules_name: e.target.value }) }),
          h("div", { style: small }, "规则说明"), h("textarea", { rows: 2, value: addForm.content, placeholder: addForm.bucket === "example_sql" ? "说明这个 SQL 模板适用什么场景" : "写清口径、约束或规则内容", style: inputStyle, onChange: (e) => setAddForm({ ...addForm, content: e.target.value }) }),
          addForm.bucket === "example_sql" ? h("div", null, h("div", { style: small }, "SQL 代码（须为只读查询，且含 WHERE / GROUP BY / JOIN 之一）"), h("textarea", { rows: 4, value: addForm.sql, style: inputStyle, onChange: (e) => setAddForm({ ...addForm, sql: e.target.value }) })) : null,
          addForm.bucket === "enum_scenarios" ? h("div", null, h("div", { style: small }, "场景与枚举子集（每行一组：场景: 值1, 值2）"), h("textarea", { rows: 3, value: addForm.casesText, placeholder: "算成交单量: paid, shipped, done" + String.fromCharCode(10) + "算净成交（剔除退款）: shipped, done", style: inputStyle, onChange: (e) => setAddForm({ ...addForm, casesText: e.target.value }) })) : null,
          h("div", { style: small }, "来源"),
          h("select", { value: addForm.origin, style: inputStyle, onChange: (e) => setAddForm({ ...addForm, origin: e.target.value }) },
            h("option", { value: "business" }, "业务使用经验"),
            h("option", { value: "engineer" }, "数据工程师规范"),
          ),
          h("div", { style: { display: "flex", gap: "8px" } },
            h("button", { type: "button", disabled: props.busy, style: btnPri, onClick: submitAdd }, "确认新增"),
            h("button", { type: "button", style: btnSub, onClick: () => setShowAdd(false) }, "取消"),
          ),
        )
      : null,

    // 第一部分展示
    !editOv
      ? h("div", { style: cardStyle },
          h("div", { style: { fontWeight: 600, fontSize: "13px", marginBottom: "8px" } }, "第一部分 · 什么时候用这张表（概述）"),
          h("div", { style: { fontSize: "13px", fontWeight: 500, marginBottom: "6px" } }, (profile.overview && profile.overview.summary) || "—"),
          h("div", { style: { fontSize: "12.5px", marginBottom: "4px" } }, "适用场景：", (profile.overview && profile.overview.when_to_use) || "—"),
          profile.overview && profile.overview.when_not_to_use ? h("div", { style: { fontSize: "12.5px", marginBottom: "4px", color: "#b45309" } }, "不适用：", profile.overview.when_not_to_use) : null,
          profile.overview && profile.overview.grain ? h("div", { style: { ...small, marginBottom: "4px" } }, "数据粒度：" + profile.overview.grain) : null,
          profile.overview && Array.isArray(profile.overview.keywords) && profile.overview.keywords.length ? h("div", { style: { marginTop: "6px" } }, profile.overview.keywords.map((k) => pill(k))) : null,
        )
      : null,

    // 第二部分规则桶展示
    h("div", { style: cardStyle },
      h("div", { style: { fontWeight: 600, fontSize: "13px", marginBottom: "10px" } }, "第二部分 · 规则集合（" + totalRules + " 条已批准规则）"),
      PROFILE_UI_BUCKETS.map((b) => {
        const list = Array.isArray(rules[b.key]) ? rules[b.key] : [];
        if (list.length === 0) return h("div", { key: b.key, style: { padding: "6px 0", borderBottom: "1px dashed rgba(15,23,42,0.06)" } }, h("span", { style: small }, b.name + "（暂无）— " + b.hint));
        return h("div", { key: b.key, style: { marginBottom: "12px" } },
          h("div", { style: { fontSize: "12.5px", fontWeight: 600, marginBottom: "6px", color: "var(--dsw-alias-label-primary)" } }, b.full + "（" + list.length + "）"),
          list.map((r) => h("div", { key: r.rules_id, style: { padding: "8px 10px", borderRadius: "8px", background: "rgba(15,23,42,0.025)", marginBottom: "6px" } },
            h("div", { style: { display: "flex", alignItems: "center", gap: "6px", marginBottom: "3px" } },
              h("span", { style: { fontSize: "11.5px", fontWeight: 600, color: "#3b82f6" } }, "#" + r.rules_id),
              h("strong", { style: { fontSize: "12.5px" } }, r.rules_name),
              pill(r.origin === "engineer" ? "工程师规范" : "业务经验"),
              h("button", { type: "button", title: "删除该规则", disabled: props.busy, style: { marginLeft: "auto", border: 0, background: "transparent", color: "#ef4444", fontSize: "11px", cursor: "pointer" }, onClick: () => props.onAction({ action: "delete_rule", bucket: b.key, rulesId: r.rules_id }) }, "删除"),
            ),
            h("div", { style: { fontSize: "12.5px", lineHeight: 1.5 } }, r.content),
            r.sql ? h("pre", { style: { fontSize: "11.5px", whiteSpace: "pre-wrap", margin: "6px 0 0", background: "rgba(15,23,42,0.05)", padding: "8px", borderRadius: "6px" } }, r.sql) : null,
            Array.isArray(r.cases) ? h("div", { style: { marginTop: "4px" } }, r.cases.map((c, i) => h("div", { key: i, style: { fontSize: "12px", marginBottom: "2px" } }, "· " + c.scene + " → " + (c.values || []).join(" / ")))) : null,
          )),
        );
      }),
    ),
  );
}

function DataVoicePanel(ctx, writer, renderFactorySlot) {
  const t = ctx.locale.bind(NS);
  const Btn = (props) => React.createElement("button", { type: "button", className: props.variant === "primary" ? "dv-primary-btn" : ("dv-sub-btn" + (props.size === "sm" ? " dv-sub-sm" : "")), onClick: props.onClick, disabled: props.disabled, style: props.style, title: props.title }, props.children);
  const TagC = (typeof P !== "undefined" && P && typeof P.Tag === "function") ? P.Tag : ((props) => React.createElement("span", { className: "dv-pill" }, props.children));
  const PillC = (props) => React.createElement("button", { type: "button", className: "dv-cap" + (props.active ? " dv-cap-on" : ""), onClick: props.onClick }, props.children);

  const blankDraft = () => ({
    mode: "local", kind: "local", name: "", autoName: "", visibility: "personal", owner: "current-user",
    rootPath: "", dbSubKind: "sqlite", dbPath: "", pgHost: "127.0.0.1", pgPort: "5432", pgUser: "", pgDatabase: "",
    selectedDbId: "", dbSource: "auto", srvKind: "pg", pgPassword: "", url: "", bqProject: "", bqDataset: "", tags: [],
  });

  const [index, setIndex] = React.useState(() => __dvLastSnapshot || null);
  const [loaded, setLoaded] = React.useState(() => __dvLastSnapshot !== null);
  const [src, setSrc] = React.useState(null);
  const [tbl, setTbl] = React.useState(null);
  const [showForm, setShowForm] = React.useState(false);
  const [showSettings, setShowSettings] = React.useState(false);
  const [credBusy, setCredBusy] = React.useState(false);
  const [cf, setCf] = React.useState({
    fLabel: "", fAppId: "", fAppSecret: "", fBrand: "feishu", showFManual: false,
    gKind: "access-token", gToken: "", gKey: "", gCid: "", gSecret: "", gRefresh: "", showGToken: false,
    impOpen: false, impPlatform: "google", impPath: "", impMode: "import", impLabel: "", showKm: false, kmA: "", kmB: "", kmC: "", kmD: "",
    oCid: "", oSecret: "", showOClient: false,
  });
  const updCf = (patch) => setCf((prev) => Object.assign({}, prev, patch));
  const cs = index && index.credentials ? index.credentials : null;
  const settingsTriedRef = React.useRef(false);
  const pollTimersRef = React.useRef(new Set());
  React.useEffect(() => {
    const timers = pollTimersRef.current;
    return () => { for (const t of timers) clearTimeout(t); timers.clear(); if (linkTimerRef.current) clearTimeout(linkTimerRef.current); };
  }, []);
  // 延迟执行器：组件卸载时统一清理，杜绝卸载后 setState
  const uiLater = (fn, ms) => {
    const t = setTimeout(() => { pollTimersRef.current.delete(t); fn(); }, ms);
    pollTimersRef.current.add(t);
    return t;
  };
  // 统一的快照轮询刷新：在指定延迟点读取 index.json 并更新 UI，组件卸载时统一清理（消除 8 处散落的裸 setTimeout 与硬编码数组）
  const scheduleIndexRefresh = (delays = [900, 2200, 4500, 8000]) => {
    for (const ms of delays) {
      uiLater(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }).catch(() => {}); }, ms);
      pollTimersRef.current.add(t);
    }
  };
  const [bqPickedTables, setBqPickedTables] = React.useState(null);
  const [dsCache, setDsCache] = React.useState({});
  React.useEffect(() => {
    const dp = cs && cs.bq && cs.bq.defaultProject ? cs.bq.defaultProject : "";
    if (dp) setDraft((prev) => (prev.bqProject ? prev : Object.assign({}, prev, { bqProject: dp })));
  }, [cs && cs.bq && cs.bq.defaultProject]);
  // bqDefaultPrefill 标记
  React.useEffect(() => {
    if (!cs || !cs.oauthFlow || cs.oauthFlow.status !== "authorizing") return undefined;
    const t = setInterval(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, 1200);
    return () => clearInterval(t);
  }, [cs && cs.oauthFlow && cs.oauthFlow.status, ctx]);
  const [formErr, setFormErr] = React.useState("");
  const [saveState, setSaveState] = React.useState("idle");
  const [confirmId, setConfirmId] = React.useState(null);
  const [scanningSrc, setScanningSrc] = React.useState(false);
  const [refreshingTbl, setRefreshingTbl] = React.useState(false);
  const [draft, setDraft] = React.useState(blankDraft);
  const [pickOpen, setPickOpen] = React.useState(false);
  const [tagInput, setTagInput] = React.useState("");
  const [scanning, setScanning] = React.useState(false);
  const [linkMeta, setLinkMeta] = React.useState(null);
  const [linkResolving, setLinkResolving] = React.useState(false);
  const [linkExpectNonce, setLinkExpectNonce] = React.useState(0);
  const [fsBusy, setFsBusy] = React.useState(false);
  const [groupMode, setGroupMode] = React.useState("vis");
  const [query, setQuery] = React.useState("");
  const lastLinkKeyRef = React.useRef("");
  const linkTimerRef = React.useRef(null);
  const recentAddedRef = React.useRef({});

  const PRESET_TAGS = ["订单", "客户", "财务", "商品", "营销", "供应链", "运营", "用户", "人力", "风控"];
  const selectedTags = Array.isArray(draft.tags) ? draft.tags : [];
  const allTagChips = PRESET_TAGS.concat(selectedTags.filter((x) => !PRESET_TAGS.includes(x)));

  React.useEffect(() => {
    let alive = true;
    const pull = () => loadIndex(ctx).then((idx) => {
      if (!alive) return;
      if (idx) setIndex(idx);
      setLoaded(true);
    });
    pull();
    const timer = setInterval(pull, 4000);
    return () => { alive = false; clearInterval(timer); };
  }, [ctx]);

  React.useEffect(() => {
    const res = index && index.linkResolution;
    if (!res || !res.url) return;
    const k = res.nonce + ":" + res.url + ":" + (res.ok ? "1" : "0");
    if (lastLinkKeyRef.current === k) return;
    if (draft.mode !== "link" || draft.url.trim() !== res.url.trim()) return;
    lastLinkKeyRef.current = k;
    setLinkResolving(false);
    setLinkMeta(res);
    if (res.ok) setDraft((prev) => ({ ...prev, kind: res.kind || prev.kind, ...fillName(res.title || prev.name || "数据源", prev) }));
  }, [index && index.linkResolution, draft.mode, draft.url]);

  const fs = index && index.feishuSetup ? index.feishuSetup : null;
  React.useEffect(() => {
    if (!fs || fs.status !== "authorizing") return undefined;
    const timer = setInterval(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, 1400);
    return () => clearInterval(timer);
  }, [fs && fs.status, ctx]);

  const sources = index && Array.isArray(index.sources) ? index.sources : [];
  const tables = index && Array.isArray(index.tables) ? index.tables : [];
  const dbCandidates = index && Array.isArray(index.dbCandidates) ? index.dbCandidates : [];
  const activeSrc = src ? sources.find((s) => s.id === src) || null : null;
  const effSrc = activeSrc || (sources.length > 0 ? sources[0] : null);
  const activeTablesAll = effSrc ? tables.filter((x) => x.sourceId === effSrc.id) : [];
  const q = query.trim().toLowerCase();
  const activeTables = q
    ? activeTablesAll.filter((x) => String(x.displayName || "").toLowerCase().includes(q) || String(x.tableId || "").toLowerCase().includes(q) || (x.tags || []).some((tg) => String(tg).toLowerCase().includes(q)))
    : activeTablesAll;

  const basename = (p) => { let s = String(p || ""); while (s.endsWith("/")) s = s.slice(0, -1); return s.split("/").pop() || s; };
  const homePrefix = (() => {
    for (const s of sources) {
      const p = s.params || {};
      const v = String(p.rootPath || p.dbPath || "");
      if (v.indexOf("/Users/") === 0) { const parts = v.split("/"); return "/" + parts[1] + "/" + parts[2]; }
    }
    return "/Users/rocky";
  })();
  const normPath = (p) => {
    let s = String(p || "").trim();
    if (s.indexOf("~/") === 0) s = homePrefix + "/" + s.slice(2);
    while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
    return s;
  };
  const shortenPath = (p) => {
    const s0 = String(p || "");
    const m = s0.indexOf("/Users/") === 0 && s0.split("/").length > 3 ? ("/Users/" + s0.split("/")[2] + "/") : "";
    const s = m ? ("~/" + s0.slice(m.length)) : s0;
    return s.length > 34 ? s.slice(0, 14) + "…" + s.slice(-18) : s;
  };
  const metaSub = (s) => {
    const p = s.params || {};
    if (s.kind === "demo") return "内置演示数据集";
    if (s.kind === "local") return shortenPath(p.rootPath || "");
    if (s.kind === "sqlite") return "SQLite · " + basename(p.dbPath || "");
    if (s.kind === "pg") return "PostgreSQL · " + String(p.host || "127.0.0.1") + ":" + String(p.port || "5432") + (p.database ? " · " + p.database : "");
    if (s.kind === "mysql") return "MySQL/MariaDB · " + String(p.host || "127.0.0.1") + ":" + String(p.port || "3306") + (p.database ? " · " + p.database : "");
    if (s.kind === "clickhouse") return "ClickHouse · " + String(p.host || "127.0.0.1") + ":" + String(p.port || "8123") + (p.database ? " · " + p.database : "");
    if (s.kind === "gws-sheet") return "Google 表格";
    if (s.kind === "bq") return "BigQuery · " + (p.projectId || "");
    if (s.kind === "lark-base") return "飞书多维表格";
    if (s.kind === "lark-sheet") return "飞书电子表格";
    return s.kind;
  };
  const kindShort = (k) => ({ demo: "示例", local: "本地", sqlite: "SQLite", pg: "PG", mysql: "MySQL", clickhouse: "ClickHouse", bq: "BQ", "lark-base": "多维表", "lark-sheet": "飞书表格", "gws-sheet": "Google 表" })[k] || k;

  const isDigits = (s) => {
    if (!s) return false;
    for (let i = 0; i < s.length; i++) { const code = s.charCodeAt(i); if (code < 48 || code > 57) return false; }
    return true;
  };
  // 防御性过滤已存档案中的空占位列（表头空且没有示例值的 列N）
  const cleanCols = (cols) => (Array.isArray(cols) ? cols : []).filter((c) => {
    const nm = String(c.name || "");
    if (nm.startsWith("列") && isDigits(nm.slice(1)) && (c.sample === undefined || c.sample === null || c.sample === "")) return false;
    return true;
  });

  // 重复接入检测（Requirement 5）
  const findDupLocal = (rootPath) => {
    const rp = normPath(rootPath);
    if (!rp) return null;
    return sources.find((s) => s.kind === "local" && normPath((s.params || {}).rootPath) === rp) || null;
  };
  const defPortOf = (k) => (k === "pg" ? "5432" : (k === "mysql" ? "3306" : (k === "clickhouse" ? "8123" : "")));
  const findDupServer = (kind, host, port, database) => sources.find((s) => {
    if (s.kind !== kind) return false;
    const p = s.params || {};
    return String(p.host || "127.0.0.1") === String(host || "127.0.0.1") && String(p.port || defPortOf(kind)) === String(port || defPortOf(kind)) && String(p.database || "") === String(database || "");
  }) || null;
  const findDupPg = (host, port, database) => findDupServer("pg", host, port, database);
  const findDupSqlite = (dbPath) => {
    const dp = normPath(dbPath);
    if (!dp) return null;
    return sources.find((s) => s.kind === "sqlite" && normPath((s.params || {}).dbPath) === dp) || null;
  };
  const dupForCandidate = (c) => {
    if (c.kind === "pg" || c.kind === "mysql" || c.kind === "clickhouse") return findDupServer(c.kind, c.params && c.params.host, c.params && c.params.port, c.params && c.params.database);
    return findDupSqlite(c.params && c.params.dbPath);
  };
  const draftDbDup = () => {
    if (draft.dbSource === "server") {
      const sk = draft.srvKind || "pg";
      if (sk === "pg" && !(draft.pgDatabase || "").trim()) return null;
      return findDupServer(sk, draft.pgHost, draft.pgPort || defPortOf(sk), draft.pgDatabase);
    }
    if (draft.dbSubKind === "pg") return findDupPg(draft.pgHost, draft.pgPort, draft.pgDatabase);
    return findDupSqlite(draft.dbPath);
  };
  const draftUrlDup = () => {
    const u = draft.url.trim();
    if (!u) return null;
    return sources.find((s) => String((s.params || {}).url || "").trim() === u) || null;
  };
  const draftDupSource = () => {
    if (draft.mode === "local") return findDupLocal(draft.rootPath);
    if (draft.mode === "db") return draftDbDup();
    if (draft.mode === "link") return draftUrlDup();
    return null;
  };

  const fillName = (base, cur) => ({ name: (!cur.name || cur.name === cur.autoName) ? base : cur.name, autoName: base });
  const pickDbCandidate = (c) => {
    if (dupForCandidate(c)) return; // 已接入的数据库不可重复选
    setFormErr("");
    if (c.kind === "pg" || c.kind === "mysql" || c.kind === "clickhouse") {
      const sk = c.kind;
      setDraft((prev) => ({ ...prev, ...fillName(c.name.replace(" (MySQL)", "").replace(" (ClickHouse)", ""), prev), mode: "db", dbSource: "auto", dbSubKind: sk, kind: sk, pgHost: c.params.host || "127.0.0.1", pgPort: String(c.params.port || defPortOf(sk)), pgUser: c.params.user || "", pgDatabase: c.params.database || "", dbPath: "", selectedDbId: c.id }));
    } else {
      setDraft((prev) => ({ ...prev, ...fillName(c.name, prev), mode: "db", dbSource: "auto", dbSubKind: "sqlite", kind: "sqlite", dbPath: c.params.dbPath || "", pgDatabase: "", selectedDbId: c.id }));
    }
  };
  const runDbScan = async () => {
    if (!writer || scanning) return;
    setScanning(true);
    try { if (writer.scan) await writer.scan(); } catch (e) { setScanning(false); return; }
    scheduleIndexRefresh([1500, 3500, 6500, 10000]);
    uiLater(() => setScanning(false), 10000);
  };
  const refreshSourceNow = (sourceId) => {
    if (!writer || scanningSrc) return;
    setScanningSrc(true);
    writer.probeTables(sourceId).then(() => {
      scheduleIndexRefresh([1400, 3500, 6500, 10000]);
    }).catch(() => undefined).finally(() => uiLater(() => setScanningSrc(false), 3500));
  };
  const [testingSrc, setTestingSrc] = React.useState("");
  const testConnectionNow = (sourceId) => {
    if (!writer || testingSrc || !writer.probeTest) return;
    setTestingSrc(sourceId);
    writer.probeTest(sourceId).then(() => scheduleIndexRefresh([800, 1800, 3500, 6000])).catch(() => {}).finally(() => uiLater(() => setTestingSrc(""), 4500));
  };
  const [detailTab, setDetailTab] = React.useState("data");
  const [viewSrcArchive, setViewSrcArchive] = React.useState(false);
  const [profileUiBusy, setProfileUiBusy] = React.useState(false);
  const runProfileUiAction = (cmd) => {
    if (!writer || !writer.profileAction || profileUiBusy) return;
    setProfileUiBusy(true);
    writer.profileAction(cmd)
      .then(() => scheduleIndexRefresh([700, 1600, 3000, 5200]))
      .catch((e) => { setFormErr("档案操作失败：" + String((e && e.message) || e)); })
      .finally(() => uiLater(() => setProfileUiBusy(false), 1500));
  };
  const refreshOneTable = (sourceId, tableId) => {
    if (!writer || refreshingTbl || !writer.refreshTable) return;
    setRefreshingTbl(true);
    writer.refreshTable(sourceId, tableId).then(() => {
      scheduleIndexRefresh([1500, 3500, 6000]);
    }).catch(() => undefined).finally(() => uiLater(() => setRefreshingTbl(false), 2500));
  };

  const triggerLinkResolve = async (u) => {
    const url = String(u || "").trim();
    if (!writer || url.indexOf("http") !== 0) return;
    setLinkResolving(true);
    try {
      const nonce = await writer.resolveLink(url);
      setLinkExpectNonce(nonce);
      scheduleIndexRefresh([1800, 4000, 7000]);
    } catch (e) { setLinkResolving(false); }
  };
  const onLinkUrlChange = (v) => {
    setDraft((prev) => ({ ...prev, mode: v.trim() ? "link" : prev.mode, url: v }));
    setLinkMeta(null);
    if (linkTimerRef.current) clearTimeout(linkTimerRef.current);
    if (v.trim().indexOf("http") === 0) linkTimerRef.current = uiLater(() => { triggerLinkResolve(v); }, 450);
    else setLinkResolving(false);
  };

  const runFs = async (action, param) => {
    if (!writer || !writer.fsAction) return;
    try {
      await writer.fsAction(action, param || "");
      if (action === "auth" && param) { setLinkExpectNonce(0); setLinkMeta(null); }
      setFsBusy(true);
      scheduleIndexRefresh([1200, 3000, 6000]);
      uiLater(() => setFsBusy(false), 8000);
    } catch (e) { setFsBusy(false); }
  };

  const addTag = (raw) => {
    const v = String(raw || "").trim().slice(0, 20);
    if (!v) return;
    setDraft((prev) => { const cur = Array.isArray(prev.tags) ? prev.tags : []; return { ...prev, tags: cur.includes(v) ? cur : cur.concat([v]) }; });
    setTagInput("");
  };

  const cleanSourceRow = (s) => ({
    id: s.id, kind: s.kind, name: s.name, visibility: s.visibility,
    owner: s.owner || "current-user", params: s.params || {}, tags: s.tags || [], createdAt: s.createdAt || "",
  });
  const submitSource = async () => {
    if (!writer) return;
    const cand = buildDraftCandidate();
    if (!cand) { setFormErr("请先在三栏中选择或填写一项数据源"); return; }
    const dup = draftDupSource();
    if (dup) { setFormErr("该数据源已接入为「" + (dup.name || dup.id) + "」，无需重复添加"); return; }
    const list = sources.map((s) => ({
      id: s.id, kind: s.kind, name: s.name, visibility: s.visibility,
      owner: s.owner || "current-user", params: s.params || {}, tags: s.tags || [], createdAt: s.createdAt || "",
    }));
    const id = "src-" + Date.now().toString(36);
    const params = Object.assign({}, cand.params);
    const kind = cand.kind;
    if (kind === "bq" && Array.isArray(bqPickedTables)) {
      if (!bqPickedTables.length) { setFormErr("请至少勾选一张要同步的表"); return; }
      params.tables = JSON.stringify(bqPickedTables);
    }
    const autoName = params.database || params.projectId || basename(params.dbPath || params.rootPath || "") || (linkMeta && linkMeta.title) || id;
    const entry = {
      id, kind, name: draft.name.trim() || autoName,
      visibility: draft.visibility, owner: draft.owner.trim() || "current-user", params,
      tags: selectedTags.slice(), createdAt: new Date().toISOString(),
    };
    setSaveState("saving"); setFormErr("");
    try {
      await writer.save(list.concat([entry]));
      recentAddedRef.current[entry.id] = Date.now();
      setSaveState("saved"); setShowForm(false);
      setSrc(entry.id); setTbl(null); setFacet("all");
      setDraft(blankDraft());
      setLinkMeta(null);
      scheduleIndexRefresh([800, 2000, 4000, 7000, 11000]);
      uiLater(() => setSaveState("idle"), 3500);
    } catch (error) {
      setSaveState("idle");
      setFormErr(t("saveFail") + ((error && error.message) ? error.message : String(error)));
    }
  };
  const deleteSource = async (id) => {
    if (!writer) return;
    if (confirmId !== id) { setConfirmId(id); uiLater(() => setConfirmId((c) => (c === id ? null : c)), 3500); return; }
    setConfirmId(null);
    try {
      const next = (Array.isArray(sources) ? sources : []).filter((s) => s.id !== id).map((s) => ({
        id: s.id, kind: s.kind, name: s.name, visibility: s.visibility,
        owner: s.owner || "current-user", params: s.params || {}, tags: s.tags || [], createdAt: s.createdAt || "",
      }));
      await writer.save(next);
      if (src === id) { setSrc(null); setTbl(null); }
      scheduleIndexRefresh([800, 2000, 4000]);
    } catch (error) { setFormErr(t("saveFail") + ((error && error.message) ? error.message : String(error))); }
  };

  const small = { fontSize: "12px", color: "var(--dsw-alias-label-tertiary, #94a3b8)" };
  // 过滤与多维度分组（归属 / 类型 / 标签）
  const [facet, setFacet] = React.useState("all");
  const [pvKey, setPvKey] = React.useState("");
  const [pvBusy, setPvBusy] = React.useState(false);
  const [pvSelTable, setPvSelTable] = React.useState(0);
  const previewAskedRef = React.useRef(new Set());

  const buildFacets = () => {
    const mk = (key, label, match) => ({ key, label, match, count: sources.filter(match).length });
    if (groupMode === "kind") {
      return [
        { key: "all", label: "全部类型", match: () => true, count: sources.length },
        mk("local", "本地文件 / 目录", (s) => s.kind === "local"),
        mk("sqlite", "SQLite", (s) => s.kind === "sqlite"),
        mk("pg", "PostgreSQL", (s) => s.kind === "pg"),
        mk("mysql", "MySQL", (s) => s.kind === "mysql"),
        mk("clickhouse", "ClickHouse", (s) => s.kind === "clickhouse"),
        mk("lark", "飞书表格", (s) => s.kind === "lark-sheet" || s.kind === "lark-base"),
        mk("gws-sheet", "Google 表格", (s) => s.kind === "gws-sheet"),
        mk("demo", "示例数据", (s) => s.kind === "demo"),
      ].filter((d) => d.key === "all" || d.count > 0);
    }
    if (groupMode === "tag") {
      const tags = [];
      for (const s of sources) for (const tg of (s.tags || [])) if (!tags.includes(tg)) tags.push(tg);
      tags.sort();
      const out = [{ key: "all", label: "全部标签", match: () => true, count: sources.length }];
      for (const tg of tags) out.push(mk("tag:" + tg, tg, (s) => (s.tags || []).includes(tg)));
      out.push(mk("__none", "未打标签", (s) => !(s.tags && s.tags.length)));
      return out.filter((d) => d.key === "all" || d.count > 0);
    }
    return [
      { key: "all", label: "全部归属", match: () => true, count: sources.length },
      mk("personal", "个人", (s) => s.visibility !== "shared"),
      mk("shared", "公共", (s) => s.visibility === "shared"),
    ];
  };
  const facetDefs = buildFacets();
  const activeFacet = facetDefs.find((d) => d.key === facet) || facetDefs[0];

  const filteredSources = sources.filter(activeFacet.match).filter((s) => {
    if (!q) return true;
    if (String(s.name || "").toLowerCase().includes(q)) return true;
    if (metaSub(s).toLowerCase().includes(q)) return true;
    if ((s.tags || []).some((tg) => String(tg).toLowerCase().includes(q))) return true;
    return tables.some((x) => x.sourceId === s.id && (String(x.displayName || "").toLowerCase().includes(q) || String(x.tableId || "").toLowerCase().includes(q)));
  });

  const viewSrc = (activeSrc && filteredSources.some((s) => s.id === activeSrc.id)) ? activeSrc : (filteredSources[0] || null);
  const wsTables = viewSrc ? tables.filter((x) => x.sourceId === viewSrc.id) : [];
  const wsTable = viewSrc ? (wsTables.find((x) => x.tableId === tbl) || wsTables[0] || null) : null;

  React.useEffect(() => {
    if (!wsTable || !writer || !writer.refreshTable) return;
    if (Array.isArray(wsTable.previewRows) && wsTable.previewRows.length) return;
    const key = wsTable.sourceId + "::" + wsTable.tableId;
    if (previewAskedRef.current.has(key)) return;
    previewAskedRef.current.add(key);
    writer.refreshTable(wsTable.sourceId, wsTable.tableId).then(() => {
      scheduleIndexRefresh([1500, 3200]);
    }).catch(() => undefined);
  }, [wsTable && wsTable.sourceId, wsTable && wsTable.tableId, wsTable && Array.isArray(wsTable.previewRows) && wsTable.previewRows.length > 0]);

  const matchedTablesAcross = q ? tables.filter((x) => {
    return String(x.displayName || "").toLowerCase().includes(q) || String(x.tableId || "").toLowerCase().includes(q)
      || String(x.sourceName || "").toLowerCase().includes(q) || (x.tags || []).some((tg) => String(tg).toLowerCase().includes(q));
  }) : [];

  // 添加页候选预览：计算当前草稿对应的 { kind, params }
  const candKeyOf = (kind, params) => {
    const keys = Object.keys(params || {}).sort();
    const sorted = {};
    for (const k of keys) sorted[k] = params[k];
    return JSON.stringify({ kind, params: sorted });
  };
  const buildDraftCandidate = () => {
    if (draft.mode === "local") {
      const rp = draft.rootPath.trim();
      return rp ? { kind: "local", params: { rootPath: rp } } : null;
    }
    if (draft.mode === "db") {
      if (draft.dbSource === "server") {
        const sk = draft.srvKind || "pg";
        const dbn = (draft.pgDatabase || "").trim();
        if (sk === "pg" && !dbn) return null;
        const p = { host: (draft.pgHost || "127.0.0.1").trim(), port: String(draft.pgPort || defPortOf(sk)).trim() };
        if (dbn) p.database = dbn;
        if (draft.pgUser && draft.pgUser.trim()) p.user = draft.pgUser.trim();
        if (draft.pgPassword) p.password = String(draft.pgPassword);
        return { kind: sk, params: p };
      }
      if (draft.dbSubKind === "pg") {
        if (!draft.pgDatabase.trim()) return null;
        const p = { host: (draft.pgHost || "127.0.0.1").trim(), port: String(draft.pgPort || "5432").trim(), database: draft.pgDatabase.trim() };
        if (draft.pgUser && draft.pgUser.trim()) p.user = draft.pgUser.trim();
        return { kind: "pg", params: p };
      }
      return draft.dbPath.trim() ? { kind: "sqlite", params: { dbPath: draft.dbPath.trim() } } : null;
    }
    if (draft.mode === "bq") {
      const pj = (draft.bqProject || "").trim();
      const dsF = (draft.bqDataset || "").trim();
      const bqOptId = (draft.bqOptionId || (cs && cs.bq && cs.bq.activeOptionId) || "").trim();
      return pj ? { kind: "bq", params: Object.assign({ projectId: pj, googleOptionId: bqOptId || "gcloud-adc:default" }, dsF ? { dataset: dsF } : {}) } : null;
    }
    if (draft.mode === "link") {
      const u = draft.url.trim();
      if (!u) return null;
      const known = linkMeta && linkMeta.ok && linkMeta.url === u;
      const kind = known ? (linkMeta.kind || "lark-base") : (u.toLowerCase().includes("google") ? "gws-sheet" : "lark-sheet");
      const p = { url: u };
      if (known && linkMeta.spreadsheetToken) p.spreadsheetToken = linkMeta.spreadsheetToken;
      if (known && linkMeta.appToken) p.appToken = linkMeta.appToken;
      return { kind, params: p };
    }
    return null;
  };
  const curCand = buildDraftCandidate();
  const curCandKey = curCand ? candKeyOf(curCand.kind, curCand.params) : "";
  const candSummaryText = () => {
    if (!curCand) return "尚未选择预览对象";
    if (curCand.kind === "local") return "本地文件 · " + shortenPath(curCand.params.rootPath);
    if (curCand.kind === "sqlite") return "SQLite · " + basename(curCand.params.dbPath);
    if (curCand.kind === "mysql") return "MySQL · " + curCand.params.host + ":" + curCand.params.port + (curCand.params.database ? " · " + curCand.params.database : "");
    if (curCand.kind === "clickhouse") return "ClickHouse · " + curCand.params.host + ":" + curCand.params.port + (curCand.params.database ? " · " + curCand.params.database : "");
    if (curCand.kind === "bq") return "BigQuery · " + curCand.params.projectId;
    if (curCand.kind === "pg") return "PostgreSQL · " + curCand.params.database;
    return (curCand.kind === "gws-sheet" ? "Google 表格 · " : "飞书 · ") + draft.name.trim();
  };

  React.useEffect(() => {
    const cp = index && index.candidatePreview;
    if (cp && cp.key === pvKey && pvBusy) setPvBusy(false);
  }, [index && index.candidatePreview, pvKey, pvBusy]);

  const autoPrevRef = React.useRef({ key: "" });
  const runCandidatePreview = async (candArg, force) => {
    if (!writer || !writer.previewCandidate) return;
    const c = candArg || curCand;
    if (!c) return;
    if (draftDupSource() && !force) return;
    if (!candArg) setFormErr("");
    const k = candKeyOf(c.kind, c.params);
    setPvKey(k); setPvSelTable(0); setPvBusy(true);
    try {
      await writer.previewCandidate(c.kind, c.params);
      scheduleIndexRefresh([1200, 2500, 4200, 6500, 9500]);
      uiLater(() => setPvBusy(false), 16000);
    } catch (e) { setPvBusy(false); if (!candArg) setFormErr(String((e && e.message) || e)); }
  };

  // 选中/填写后自动预览（无需点按钮）：参数指纹变化后防抖 350ms 自动拉取；链接模式等标题识别成功后自动拉预览
  React.useEffect(() => {
    if (!showForm) return undefined;
    if (!curCand || !curCandKey || draftDupSource()) return undefined;
    if (draft.mode === "link" && !(linkMeta && linkMeta.ok && linkMeta.url === draft.url.trim())) return undefined;
    if (autoPrevRef.current.key === curCandKey) return undefined;
    const timer = setTimeout(() => { autoPrevRef.current.key = curCandKey; void runCandidatePreview(curCand, false); }, 350);
    return () => clearTimeout(timer);
  }, [curCandKey, showForm, draft.mode, linkMeta && linkMeta.ok, linkMeta && linkMeta.url]);
  React.useEffect(() => {
    if (!showForm || draft.mode !== "bq") return undefined;
    const pj = (draft.bqProject || "").trim();
    if (!pj || !/^[A-Za-z0-9:-]+$/.test(pj)) return undefined;
    if (dsCache[pj]) return undefined;
    const timer = uiLater(() => { void runCred({ action: "bq-list-datasets", projectId: pj }); }, 450);
    return () => clearTimeout(timer);
  }, [showForm, draft.mode, draft.bqProject, Object.keys(dsCache).length]);
  React.useEffect(() => {
    const bd = cs && cs.bqDatasets;
    if (!bd || !bd.projectId) return;
    setDsCache((prev) => (prev[bd.projectId] && prev[bd.projectId].join("|") === (bd.datasets || []).join("|")) ? prev : Object.assign({}, prev, { [bd.projectId]: bd.datasets || [] }));
  }, [cs && cs.bqDatasets && cs.bqDatasets.updatedAt]);
  const SourceRow = (s) => {
    const count = tables.filter((x) => x.sourceId === s.id).length;
    const on = viewSrc && viewSrc.id === s.id;
    return React.createElement("div", {
      key: s.id,
      className: "dv-src-row" + (on ? " dv-src-row-on" : ""),
      title: (s.name || s.id) + ((s.tags && s.tags.length) ? " · " + s.tags.join(" / ") : ""),
      onClick: () => { setSrc(s.id); setTbl(null); setConfirmId(null); setViewSrcArchive(false); },
    },
      (() => {
        const pErr = (index && index.probeErrors && index.probeErrors[s.id]) || null;
        const hasProbeInfo = !pErr && s.probeOk !== undefined;
        const color = pErr ? "#ef4444" : (hasProbeInfo || count > 0 ? "#22c55e" : "#94a3b8");
        return React.createElement("span", { title: pErr ? ("连接异常：" + String(pErr.message || "").slice(0, 80)) : (hasProbeInfo ? "连接正常" : "可用"), style: { width: "6px", height: "6px", borderRadius: "50%", background: color, flexShrink: 0 } });
      })(),
      React.createElement("div", { className: "dv-icon-tile", style: { width: "30px", height: "30px", borderRadius: "8px", ...dvKindTint(s.kind) } }, dvKindIcon(s.kind, 15)),
      React.createElement("div", { style: { flex: 1, minWidth: 0 } },
        React.createElement("div", { className: "dv-ellipsis", style: { fontSize: "13px", fontWeight: 600, color: "var(--dsw-alias-label-primary, #0f172a)" } }, s.name || s.id),
        React.createElement("div", { className: "dv-ellipsis", style: { ...small, fontSize: "11px", marginTop: "2px" } }, metaSub(s)),
      ),
      React.createElement("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary, #94a3b8)", flexShrink: 0 } }, count + " 表"),
      React.createElement("div", { className: "dv-del-wrap", onClick: (e) => e.stopPropagation() },
        confirmId === s.id
          ? React.createElement("button", { className: "dv-mini-danger", onClick: () => deleteSource(s.id) }, "确认删除")
          : React.createElement("button", { className: "dv-icon-btn dv-src-del-btn", title: "移除数据源", onClick: () => deleteSource(s.id) }, "×"),
      ),
    );
  };

  const submitReady = () => !!buildDraftCandidate() && !draftDupSource() && !(draft.mode === "bq" && Array.isArray(bqPickedTables) && bqPickedTables.length === 0);
  const dupNotice = (dup) => dup ? React.createElement("div", { style: { marginTop: "6px", fontSize: "12px", color: "#0284c7", background: "rgba(14,165,233,0.08)", padding: "5px 9px", borderRadius: "7px", fontSize: "11.5px" } },
    "已接入为「" + (dup.name || dup.id) + "」，无需重复添加") : null;
  const renderQr = (dataUrl) => dataUrl ? React.createElement("img", { src: dataUrl, alt: "飞书授权二维码", style: { width: 112, height: 112, borderRadius: 8, border: "1px solid var(--dsw-alias-border-l1)", flexShrink: 0 } }) : null;
  const primaryLink = (href, label) => React.createElement("a", { className: "dv-primary-btn", href, target: "_blank", rel: "noreferrer", style: { display: "inline-block", textDecoration: "none", fontSize: "12px", padding: "5px 10px" } }, label);
  const scopeApplyUrl = (fs && fs.scopeApplyUrl) || "";

  const uLower = draft.url.trim().toLowerCase();
  const isFeishuLink = uLower.indexOf("feishu") >= 0 || uLower.indexOf("larksuite") >= 0;
  const isGoogleLink = uLower.indexOf("docs.google.com") >= 0;
  const feishuLinkFailed = !!(isFeishuLink && linkMeta && linkMeta.url === draft.url.trim() && !linkMeta.ok);
  const fsAuthorizing = !!(fs && fs.status === "authorizing");
  const fsInstalling = !!(fs && fs.status === "installing-cli");
  const showFsCard = isFeishuLink && (feishuLinkFailed || fsAuthorizing || fsInstalling);

  const linkStatusView = draft.url.trim() ? (
    linkResolving && !linkMeta
      ? React.createElement("div", { style: { marginTop: "8px", fontSize: "12px", color: "#3b82f6" } }, "正在识别链接标题…")
      : linkMeta && linkMeta.ok
        ? React.createElement("div", { style: { marginTop: "8px", padding: "8px 10px", borderRadius: "9px", background: "rgba(34,197,94,0.08)", fontSize: "11.5px", lineHeight: 1.5 } },
            React.createElement("div", { style: { fontWeight: 600, color: "#16a34a" } }, "✓ " + (linkMeta.typeLabel || "") + " · " + (linkMeta.title || "")),
            linkMeta.tableCount !== undefined ? React.createElement("div", { style: { color: "var(--dsw-alias-label-secondary)", marginTop: "2px" } }, "共 " + linkMeta.tableCount + " 张表") : null)
        : linkMeta && !linkMeta.ok && isGoogleLink
          ? null
          : null
  ) : null;

  const feishuCard = showFsCard ? React.createElement("div", { style: { marginTop: "8px", padding: "10px 12px", background: "var(--dsw-alias-bg-layer-2, #f8fafc)", borderRadius: "10px", fontSize: "12px" } },
    fsAuthorizing
      ? React.createElement("div", { style: { display: "flex", gap: "10px", alignItems: "center" } },
          renderQr(fs.qrDataUrl),
          React.createElement("div", null,
            React.createElement("div", { style: { fontWeight: 600 } }, fs.qrDataUrl ? "扫码或浏览器授权后自动拉表" : "生成二维码中…"),
            fs.verificationUrl ? React.createElement("div", { style: { marginTop: "6px" } }, primaryLink(fs.verificationUrl, "在浏览器授权")) : null))
      : fsInstalling
        ? React.createElement("div", { style: { color: "#3b82f6" } }, "正在安装 lark-cli…")
        : React.createElement("div", null,
            React.createElement("div", { style: { color: "var(--dsw-alias-label-secondary)" } }, "缺飞书表格权限，授权后自动拉取所有 sheet"),
            React.createElement("div", { style: { marginTop: "8px" } }, React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => runFs("auth", draft.url.trim()) }, "一键授权飞书"))
          )
  ) : null;

  // 并列三栏中的卡片头（点标题/圆点也可切换当前要添加的类型）
  const addCardHead = (mode, iconKind, title, rightNode) => React.createElement("div", {
    style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px", cursor: "pointer" },
    onClick: () => { setDraft((prev) => ({ ...prev, mode })); setFormErr(""); },
  },
    React.createElement("span", { className: "dv-radio-dot" + (draft.mode === mode ? " dv-radio-on" : "") }),
    React.createElement("span", { style: { fontSize: "13.5px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, title),
    rightNode ? React.createElement("div", { style: { marginLeft: "auto" }, onClick: (e) => e.stopPropagation() }, rightNode) : null,
  );

  const addColLocal = React.createElement("div", { className: "dv-clean-card dv-add-card" + (draft.mode === "local" ? " dv-add-card-on" : "") },
    addCardHead("local", "local", "本地文件夹 / 文件", null),
    React.createElement("div", { style: { ...small, fontSize: "11.5px", marginBottom: "5px" } }, "选择目录或单个数据文件（CSV / Excel / TSV / JSON）"),
    React.createElement("div", { style: { display: "flex", gap: "6px" } },
      React.createElement("input", {
        className: "dv-in", value: draft.rootPath, placeholder: "路径或点击右侧选择…", style: { fontSize: "12px", height: "34px" },
        onChange: (e) => { const v = e.target.value; setDraft((prev) => ({ ...prev, mode: "local", rootPath: v, ...fillName(basename(v), prev) })); setFormErr(""); },
      }),
      React.createElement(Btn, { variant: "outline", style: { height: "34px", padding: "0 11px", flexShrink: 0, fontSize: "12px" }, onClick: () => { setDraft((p) => ({ ...p, mode: "local" })); setPickOpen(true); } }, "选择…"),
    ),
    draft.rootPath ? React.createElement("div", { style: { ...small, fontSize: "11px", marginTop: "6px" } }, "已选：" + shortenPath(draft.rootPath)) : React.createElement("div", { style: { ...small, fontSize: "11px", marginTop: "6px" } }, "选好文件夹后，下方会自动显示里面的表与样本"),
    dupNotice(findDupLocal(draft.rootPath)),
  );

  const srvKinds = [["pg", "PostgreSQL"], ["mysql", "MySQL / MariaDB"], ["clickhouse", "ClickHouse"]];
  const srvLabelOf = (k) => k === "pg" ? "PostgreSQL" : (k === "mysql" ? "MySQL" : (k === "clickhouse" ? "ClickHouse" : "SQLite"));
  const setSrvKind = (sk) => setDraft((prev) => Object.assign({}, prev, { mode: "db", dbSource: "server", srvKind: sk, pgPort: (!prev.pgPort || ["5432", "3306", "8123"].includes(String(prev.pgPort))) ? defPortOf(sk) : prev.pgPort, selectedDbId: "" }));
  const updSrv = (patch) => setDraft((p) => Object.assign({}, p, { mode: "db", dbSource: "server" }, patch));
  const srvHostRow = React.createElement("div", { style: { display: "flex", gap: "6px", marginBottom: "6px" } },
    React.createElement("input", { className: "dv-in", value: draft.pgHost || "", placeholder: "服务器地址（IP 或域名）", style: { fontSize: "11.5px", height: "31px", flex: 2, minWidth: 0 }, onChange: (e) => updSrv({ pgHost: e.target.value }) }),
    React.createElement("input", { className: "dv-in", value: draft.pgPort || "", placeholder: "端口", style: { fontSize: "11.5px", height: "31px", flex: 1, minWidth: 0 }, onChange: (e) => updSrv({ pgPort: String(e.target.value || "").replace(/[^0-9]/g, "") }) })
  );
  const srvAuthRow = React.createElement("div", { style: { display: "flex", gap: "6px", marginBottom: "6px" } },
    React.createElement("input", { className: "dv-in", value: draft.pgUser || "", placeholder: draft.srvKind === "clickhouse" ? "用户名（默认 default）" : "用户名（默认 root）", style: { fontSize: "11.5px", height: "31px", flex: 1, minWidth: 0 }, onChange: (e) => updSrv({ pgUser: e.target.value }) }),
    React.createElement("input", { type: "password", className: "dv-in", value: draft.pgPassword || "", placeholder: "密码（留空则无密码）", style: { fontSize: "11.5px", height: "31px", flex: 1.3, minWidth: 0 }, onChange: (e) => updSrv({ pgPassword: e.target.value }) })
  );
  const srvDbInput = React.createElement("input", {
    className: "dv-in", value: draft.pgDatabase || "",
    placeholder: draft.srvKind === "pg" ? "数据库名（PostgreSQL 必填）" : "数据库名（可选，留空自动列出非系统库）",
    style: { fontSize: "11.5px", height: "31px", width: "100%", boxSizing: "border-box", marginBottom: "6px" },
    onChange: (e) => { const v = e.target.value; updSrv(Object.assign({ pgDatabase: v }, fillName(v.trim(), draft))); },
  });
  const srvTabs = srvKinds.map(([k, label]) => React.createElement("button", { key: k, type: "button", className: "dv-cap" + ((draft.srvKind || "pg") === k ? " dv-cap-on" : ""), style: { fontSize: "11.5px", padding: "3px 9px" }, onClick: () => setSrvKind(k) }, label));
  const srvDbFields = React.createElement("div", { style: { marginTop: "8px" } },
    React.createElement("div", { style: { ...small, fontSize: "11px", marginBottom: "6px" } }, "服务器类型（支持 PostgreSQL / MySQL / MariaDB / ClickHouse）"),
    React.createElement("div", { style: { display: "flex", gap: "5px", flexWrap: "wrap", marginBottom: "8px" } }, srvTabs),
    srvHostRow,
    srvAuthRow,
    srvDbInput,
    React.createElement("div", { style: { ...small, fontSize: "10.5px", lineHeight: 1.5 } }, "只读连接（服务端强制只读），密码只存宿主配置、不写入快照；填好后下方自动预览表与样本"),
    dupNotice(draftDbDup())
  );
  const dbModeTabs = React.createElement("div", { style: { display: "flex", gap: "4px", padding: "2px", borderRadius: "8px", background: "var(--dsw-alias-bg-layer-2, #f1f5f9)", marginBottom: "8px" } }, [["auto", "本机自动发现"], ["server", "连接服务器库"]].map(([k, label]) => { const on = (draft.dbSource || "auto") === k; return React.createElement("button", { key: k, type: "button", style: { flex: 1, height: "25px", border: 0, borderRadius: "6px", font: "inherit", fontSize: "11.5px", cursor: "pointer", background: on ? "#fff" : "transparent", color: on ? "#2563eb" : "var(--dsw-alias-label-secondary)", fontWeight: on ? 600 : 400 }, onClick: () => { updSrv({ dbSource: k, pgHost: draft.pgHost || "127.0.0.1", pgPort: draft.pgPort || defPortOf(draft.srvKind || "pg") }); setFormErr(""); } }, label); })); 
  const autoDbList = React.createElement("div", { style: { maxHeight: "196px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "5px" } }, dbCandidates.length > 0 ? dbCandidates.map((c) => { const isAdded = !!dupForCandidate(c); const on = !isAdded && draft.mode === "db" && (draft.dbSource || "auto") === "auto" && draft.selectedDbId === c.id; const ck = (c.kind === "pg" || c.kind === "mysql" || c.kind === "clickhouse") ? c.kind : "sqlite"; return React.createElement("div", { key: c.id, className: "dv-db-opt" + (on ? " dv-db-opt-on" : "") + (isAdded ? " dv-db-opt-added" : ""), style: { padding: "7px 9px" }, onClick: () => { if (!isAdded) pickDbCandidate(c); } }, React.createElement("div", { className: "dv-icon-tile", style: { width: "26px", height: "26px", borderRadius: "7px", ...dvKindTint(ck) } }, dvKindIcon(ck, 13)), React.createElement("div", { style: { flex: 1, minWidth: 0 } }, React.createElement("div", { className: "dv-ellipsis", style: { fontSize: "12px", fontWeight: 600 } }, c.name), React.createElement("div", { className: "dv-ellipsis", style: { ...small, fontSize: "10.5px" } }, ck === "sqlite" ? shortenPath(c.sub || "") : (srvLabelOf(ck) + " · " + (c.params && c.params.port)))), isAdded ? React.createElement(TagC, { tone: "quiet" }, "已接入") : (on ? React.createElement("span", { style: { color: "#3b82f6", fontWeight: 700, fontSize: "13px" } }, "✓") : null)); }) : React.createElement("div", { style: { ...small, padding: "12px", textAlign: "center", fontSize: "11.5px" } }, scanning ? "扫描中…" : "暂未发现本机库，切「连接服务器库」填写服务器地址")); 
  const autoDbView = React.createElement("div", null, React.createElement("div", { style: { ...small, fontSize: "11px", marginBottom: "6px" } }, "本机检测到 " + dbCandidates.length + " 个库（SQLite / PG / MySQL / ClickHouse）"), autoDbList); 
  const addColDb = React.createElement("div", { className: "dv-clean-card dv-add-card" + (draft.mode === "db" ? " dv-add-card-on" : "") },
    addCardHead("db", "sqlite", "数据库（本地 / 服务器）", (draft.dbSource || "auto") === "auto" ? React.createElement("button", { type: "button", className: "dv-link-btn", disabled: scanning, onClick: runDbScan, style: { fontSize: "11.5px" } }, scanning ? "扫描中…" : "重新扫描") : null),
    dbModeTabs,
    (draft.dbSource || "auto") === "server" ? srvDbFields : autoDbView); 

  const gsAuthorizing = !!(cs && cs.oauthFlow && cs.oauthFlow.status === "authorizing" && cs.oauthFlow.verificationUrl && cs.oauthFlow.purpose !== "bigquery");
  const googleAuthInline = isGoogleLink && (googleLinkFailed || gsAuthorizing) ? React.createElement("div", { className: "dv-clean-card", style: { marginTop: "10px", padding: "12px 13px", background: "var(--dsw-alias-bg-layer-2, #f8fafc)", borderRadius: "10px", border: "1px solid rgba(59,130,246,0.2)" } },
    gsAuthorizing
      ? React.createElement("div", null,
          React.createElement("div", { style: { display: "flex", gap: "12px", alignItems: "center" } },
            renderQr(cs.oauthFlow.qrDataUrl),
            React.createElement("div", { style: { minWidth: 0 } },
              React.createElement("div", { style: { fontSize: "12.5px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, "请在刚打开的 Google 页面里登录授权"),
              React.createElement("div", { style: { marginTop: "8px" } },
                React.createElement("a", { className: "dv-primary-btn", href: cs.oauthFlow.verificationUrl, target: "_blank", rel: "noreferrer", style: { display: "inline-block", textDecoration: "none", fontSize: "12px", padding: "6px 12px" } }, "在浏览器中授权 Google Sheets")),
              React.createElement("div", { style: { ...small, fontSize: "11px", marginTop: "6px" } }, "也可扫码；授权成功后这里自动填入标题"))
          ),
          React.createElement("div", { style: { marginTop: "8px", fontSize: "10.5px", color: "var(--dsw-alias-label-tertiary)", display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" } },
            React.createElement("span", null, "回调地址：" + oauthRedirectUri),
            React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "10.5px", padding: "1px 4px" }, onClick: () => { try { navigator.clipboard.writeText(oauthRedirectUri); } catch { } } }, "复制"))
        )
      : React.createElement("div", null,
          React.createElement("div", { style: { fontSize: "12.5px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, "这个 Google 表格需要账号授权才能读取"),
          React.createElement("div", { style: { ...small, fontSize: "11.5px", marginTop: "4px" } }, "点一下自动打开 Google 登录页，授权后这里自动拉出所有 sheet"),
          React.createElement("div", { style: { display: "flex", gap: "8px", alignItems: "center", marginTop: "10px", flexWrap: "wrap" } },
            React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => startInlineGoogleAuth(draft.url) }, "一键授权 Google Sheets"),
            React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" }, onClick: () => setShowSettings(true) }, "手动粘贴 Token")),
          React.createElement("div", { style: { display: "flex", gap: "12px", marginTop: "6px", flexWrap: "wrap" } },
            React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11.5px", padding: "1px 0", color: noGoogleOAuthClient ? "#2563eb" : undefined, fontWeight: noGoogleOAuthClient ? 600 : 400 }, onClick: () => updCf({ gWizardOpen: !(cf.gWizardOpen !== undefined ? cf.gWizardOpen : noGoogleOAuthClient) }) },
              ((cf.gWizardOpen !== undefined ? cf.gWizardOpen : noGoogleOAuthClient) ? "收起客户端创建指引 ▲" : (noGoogleOAuthClient ? "当前环境无 OAuth 客户端？查看 3 步创建指引 ▼" : "没有 OAuth 客户端？查看 3 步创建指引 ▼"))),
            React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11.5px", padding: "1px 0", color: "var(--dsw-alias-label-secondary)" }, onClick: () => updCf({ saOpen: !cf.saOpen }) }, "服务账号 JSON？")),
          (cf.gWizardOpen !== undefined ? cf.gWizardOpen : noGoogleOAuthClient) ? googleWizardBlock : null,
          cf.saOpen ? googleSaBlock : null,
          cs && cs.oauthFlow && cs.oauthFlow.status === "error" && cs.oauthFlow.message ? React.createElement("div", { style: { marginTop: "6px", fontSize: "11.5px", color: "#d97706" } }, cs.oauthFlow.message) : null
        )
  ) : null;



  const googleLinkFailed = !!(isGoogleLink && linkMeta && linkMeta.url === draft.url.trim() && !linkMeta.ok);
  const noGoogleOAuthClient = !!(cs && cs.google && cs.google.hasClientForOAuth === false);
  const oauthRedirectUri = (() => {
    if (!gsAuthorizing) return "http://127.0.0.1:19876/oauth2callback";
    try { return new URL(cs.oauthFlow.verificationUrl).searchParams.get("redirect_uri") || "http://127.0.0.1:19876/oauth2callback"; } catch { return "http://127.0.0.1:19876/oauth2callback"; }
  })();
  async function startInlineGoogleAuth(urlForLink) {
    setLinkMeta(null); setFormErr("");
    await runCred({ action: "start-google-oauth", purpose: "sheets", urlToResolve: String(urlForLink || "").trim() || undefined });
  }
  const extLink = (href, label) => React.createElement("a", { href, target: "_blank", rel: "noreferrer", style: { color: "#2563eb", textDecoration: "none", borderBottom: "1px solid rgba(37,99,235,0.35)" } }, label);

  const googleWizardBlock = React.createElement("div", { style: { marginTop: "10px", padding: "11px 12px", borderRadius: "9px", background: "var(--dsw-alias-bg-base, #fff)", border: "1px solid var(--dsw-alias-border-l1, rgba(15,23,42,0.08))", fontSize: "12px" } },
    React.createElement("div", { style: { fontWeight: 600, marginBottom: "6px", color: "var(--dsw-alias-label-primary)" } }, "没有现成 OAuth 客户端？按下面 3 步创建一个（约 1 分钟）"),
    React.createElement("div", { style: { lineHeight: 1.75, color: "var(--dsw-alias-label-secondary)", fontSize: "11.5px" } },
      React.createElement("div", null, "1. ", extLink("https://console.cloud.google.com/apis/library/sheets.googleapis.com", "去启用 Google Sheets API ↗"), "（先在页面顶部选中或新建一个项目）"),
      React.createElement("div", null, "2. ", extLink("https://console.cloud.google.com/auth/overview", "去配置 OAuth 同意屏幕 ↗"), "（选外部/External；测试模式下把自己的 Google 邮箱加入「测试用户」）"),
      React.createElement("div", null, "3. ", extLink("https://console.cloud.google.com/apis/credentials", "去创建 OAuth 客户端 ID ↗"), "（创建凭据 → OAuth 客户端 ID → 应用类型选「桌面应用 Desktop app」→ 下载 JSON）"),
    ),
    React.createElement("div", { style: { display: "flex", gap: "6px", marginTop: "9px" } },
      React.createElement("input", {
        className: "dv-in", value: cf.gWizardPath || "", placeholder: "粘贴刚下载的 client_secret_…json 文件路径（也可拖入）",
        style: { fontSize: "11.5px", height: "31px" },
        onChange: (e) => updCf({ gWizardPath: e.target.value }),
        onDrop: (e) => { e.preventDefault(); const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) updCf({ gWizardPath: f.path || f.name || "" }); },
        onDragOver: (e) => e.preventDefault(),
      }),
      React.createElement(Btn, { variant: "primary", size: "sm", style: { flexShrink: 0, height: "31px", fontSize: "11.5px" }, disabled: !(cf.gWizardPath || "").trim(), onClick: () => {
        runCred({ action: "import-file", platform: "google", filePath: cf.gWizardPath, mode: "import", label: "自建 OAuth 客户端", urlToResolve: draft.url.trim() });
        updCf({ gWizardPath: "" });
      } }, "导入 JSON 并授权"),
    ),
    React.createElement("div", { style: { ...small, fontSize: "11px", marginTop: "7px" } }, "导入后自动打开浏览器完成授权，凭据只保存在插件隐藏目录。若控制台要求填回调地址，可用：http://127.0.0.1:19876/oauth2callback"),
    React.createElement("div", { style: { marginTop: "7px", display: "flex", gap: "6px", flexWrap: "wrap" } },
      React.createElement("input", { className: "dv-in", value: cf.oCid, placeholder: "或手填 client_id", style: { fontSize: "11px", height: "29px", flex: 1, minWidth: "120px" }, onChange: (e) => updCf({ oCid: e.target.value }) }),
      React.createElement("input", { type: "password", className: "dv-in", value: cf.oSecret, placeholder: "client_secret", style: { fontSize: "11px", height: "29px", flex: 1, minWidth: "110px" }, onChange: (e) => updCf({ oSecret: e.target.value }) }),
      React.createElement(Btn, { variant: "outline", size: "sm", style: { height: "29px", fontSize: "11px" }, disabled: !cf.oCid.trim() || !cf.oSecret.trim(), onClick: () => {
        runCred({ action: "start-google-oauth", clientId: cf.oCid.trim(), clientSecret: cf.oSecret.trim(), urlToResolve: draft.url.trim() });
      } }, "用此客户端授权"),
    ),
  );

  const googleSaBlock = React.createElement("div", { style: { marginTop: "8px", padding: "10px 12px", borderRadius: "9px", background: "var(--dsw-alias-bg-base, #fff)", border: "1px solid var(--dsw-alias-border-l1, rgba(15,23,42,0.08))", fontSize: "11.5px" } },
    React.createElement("div", { style: { ...small, fontSize: "11px", marginBottom: "6px" } }, "适合公司/服务账号方式：导入 service_account.json 后，把目标表格的「共享」权限开给服务账号邮箱即可。"),
    React.createElement("div", { style: { display: "flex", gap: "6px" } },
      React.createElement("input", { className: "dv-in", value: cf.saPath || "", placeholder: "service_account.json 路径", style: { fontSize: "11.5px", height: "30px" }, onChange: (e) => updCf({ saPath: e.target.value }) }),
      React.createElement(Btn, { variant: "outline", size: "sm", style: { height: "30px", fontSize: "11.5px", flexShrink: 0 }, disabled: !(cf.saPath || "").trim(), onClick: () => {
        runCred({ action: "import-file", platform: "google", filePath: cf.saPath, mode: "import", label: "服务账号", urlToResolve: draft.url.trim() });
        updCf({ saPath: "" });
      } }, "导入服务账号"),
    ),
  );

  const addColLink = React.createElement("div", { className: "dv-clean-card dv-add-card" + (draft.mode === "link" ? " dv-add-card-on" : "") },
    addCardHead("link", "sheet", "在线表格链接", null),
    React.createElement("div", { style: { ...small, fontSize: "11.5px", marginBottom: "5px" } }, "粘贴飞书 wiki / base / sheets 或 Google Sheets 链接"),
    React.createElement("input", {
      className: "dv-in", value: draft.url, placeholder: "https://…", style: { fontSize: "12px", height: "34px" },
      onChange: (e) => { onLinkUrlChange(e.target.value); setFormErr(""); },
      onFocus: () => { if (draft.url.trim()) setDraft((p) => ({ ...p, mode: "link" })); },
    }),
    linkStatusView,
    googleAuthInline,
    feishuCard,
    !linkStatusView && !feishuCard && !googleAuthInline ? React.createElement("div", { style: { ...small, fontSize: "11px", marginTop: "6px" } }, "粘贴后自动识别标题，并自动拉取表数据预览") : null,
    dupNotice(draftUrlDup()),
  );

  // 底部预览区结果
  const cp = (index && index.candidatePreview && curCand && index.candidatePreview.key === curCandKey) ? index.candidatePreview : null;
  const previewBody = pvBusy
    ? React.createElement("div", { style: { padding: "22px 10px", textAlign: "center", color: "#3b82f6", fontSize: "12.5px" } }, "正在连接数据源，读取表清单与样本数据…")
    : cp && !cp.ok
      ? React.createElement("div", { style: { padding: "12px 14px", borderRadius: "10px", background: "rgba(245,158,11,0.08)", fontSize: "12px", lineHeight: 1.6, color: "var(--dsw-alias-label-primary)" } },
          React.createElement("div", { style: { fontWeight: 600 } }, "暂时读不到预览内容"),
          React.createElement("div", { style: { color: "var(--dsw-alias-label-secondary)", marginTop: "3px", wordBreak: "break-word" } }, cp.error || "请检查路径、权限或链接分享设置"),
          isFeishuLink ? React.createElement("div", { style: { marginTop: "8px" } }, React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => runFs("auth", draft.url.trim()) }, "一键授权飞书")) : null,
        )
      : cp && cp.ok
        ? React.createElement("div", null,
            React.createElement("div", { style: { fontSize: "12px", color: "#16a34a", fontWeight: 500, marginBottom: "10px" } },
              "✓ 共找到 " + cp.totalTables + " 张表" + (cp.truncated ? "（下方展示前 6 张）" : "") + " · " + cp.typeLabel),
            cp.tables.length > 0 ? React.createElement("div", { className: "dv-ws-split" },
              React.createElement("div", { className: "dv-ws-tables", style: { maxHeight: "260px", overflowY: "auto" } },
                draft.mode === "bq" ? React.createElement("div", { style: { padding: "2px 6px 8px", borderBottom: "1px dashed rgba(100,116,139,0.18)", marginBottom: "6px" } },
                  React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "11.5px", flexWrap: "wrap" } },
                    React.createElement("span", { style: { fontWeight: 600 } }, Array.isArray(bqPickedTables) ? ("只同步已选 " + bqPickedTables.length + " 张") : "默认同步全部表"),
                    React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11px", padding: 0 }, onClick: () => setBqPickedTables(cp.tables.map((x) => x.tableId)) }, "全选"),
                    React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11px", padding: 0 }, onClick: () => setBqPickedTables([]) }, "清空")),
                  React.createElement("div", { style: { ...small, fontSize: "10.5px", marginTop: "3px" } }, "默认接入该范围全部表；取消勾选后仅同步勾选的表")
                ) : null,
                cp.tables.map((t, i) => {
                  const isPicked = !Array.isArray(bqPickedTables) || bqPickedTables.includes(t.tableId);
                  return React.createElement("div", {
                    key: t.tableId, className: "dv-ws-tbl-row" + (i === Math.min(pvSelTable, cp.tables.length - 1) ? " dv-ws-tbl-row-on" : ""),
                    title: t.displayName, onClick: () => setPvSelTable(i),
                  },
                    draft.mode === "bq" ? React.createElement("input", {
                      type: "checkbox", checked: isPicked, style: { flexShrink: 0, margin: 0 },
                      onClick: (e) => e.stopPropagation(),
                      onChange: () => {
                        setBqPickedTables((prev) => {
                          const cur = Array.isArray(prev) ? prev.slice() : cp.tables.map((x) => x.tableId);
                          return cur.includes(t.tableId) ? cur.filter((id) => id !== t.tableId) : cur.concat([t.tableId]);
                        });
                      },
                    }) : null,
                    React.createElement("span", { className: "dv-ellipsis", style: { flex: 1, minWidth: 0, opacity: isPicked ? 1 : 0.5 } }, t.displayName || t.tableId),
                    React.createElement("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" } }, t.columns.length + " 列"),
                  );
                }),
              ),
              (() => {
                const pt = cp.tables[Math.min(pvSelTable, cp.tables.length - 1)];
                if (!pt) return null;
                const rows = pt.sampleRows || [];
                const hdrs = (() => {
                  const keys = [];
                  for (const r of rows) for (const k of Object.keys(r || {})) if (!keys.includes(k)) keys.push(k);
                  return keys;
                })();
                return React.createElement("div", { style: { minWidth: 0 } },
                  React.createElement("div", { style: { fontSize: "12.5px", fontWeight: 600, marginBottom: "6px" } }, pt.displayName || pt.tableId, React.createElement("span", { style: { ...small, fontWeight: 400, marginLeft: "8px" } }, pt.columns.length + " 个字段")),
                  pt.columns.length > 0 ? React.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: "4px", marginBottom: "8px" } },
                    pt.columns.slice(0, 20).map((cn) => React.createElement(TagC, { key: cn, tone: "neutral" }, cn)),
                    pt.columns.length > 20 ? React.createElement("span", { style: small }, "+" + (pt.columns.length - 20)) : null) : null,
                  rows.length > 0 && hdrs.length > 0
                    ? React.createElement("div", { className: "dv-preview-scroll", style: { overflowX: "auto", overflowY: "auto", maxHeight: "270px", borderRadius: "8px", border: "1px solid var(--dsw-alias-border-l1, rgba(15,23,42,0.07))" } },
                        React.createElement("table", { className: "dv-preview-table" },
                          React.createElement("thead", null, React.createElement("tr", null, hdrs.map((h) => React.createElement("th", { key: h, title: h }, h)))),
                          React.createElement("tbody", null, rows.map((row, ri) => React.createElement("tr", { key: ri },
                            hdrs.map((h) => { const v = row ? row[h] : undefined; const empty = v === undefined || v === null || v === ""; return React.createElement("td", { key: h, title: empty ? "" : String(v) }, empty ? React.createElement("span", { style: { color: "#94a3b8" } }, "NULL") : String(v)); }),
                          ))),
                        )
                      )
                    : React.createElement("div", { style: small }, "该表暂无样本行"),
                );
              })(),
            ) : React.createElement("div", { style: small }, "该源内暂未发现表格"),
          )
        : React.createElement("div", { style: { padding: "18px 12px", textAlign: "center", fontSize: "12px", color: "var(--dsw-alias-label-tertiary)" } },
            pvBusy ? ("正在为「" + candSummaryText() + "」自动拉取预览，稍候…") : (draft.mode === "link" && linkMeta && linkMeta.url === draft.url.trim() && !linkMeta.ok ? "链接读取需要权限或未能识别（按上方提示处理，识别通过后会自动显示预览）" : (curCand ? ("点击上方「刷新预览」或重新选择，立即拉取「" + candSummaryText() + "」的表与样本") : "在上方任选一栏选择文件、数据库或粘贴链接，预览会自动出现在这里")));

  const nativeDirDialog = (() => {
    try {
      if (typeof renderFactorySlot !== "function") return null;
      return renderFactorySlot("directory.browser.web", {
        open: pickOpen,
        busy: false,
        onPicked: (p) => { setDraft((prev) => ({ ...prev, mode: "local", rootPath: p, ...fillName(basename(p), prev) })); setPickOpen(false); setFormErr(""); },
        onCancel: () => setPickOpen(false),
        onError: (msg) => { setPickOpen(false); setFormErr("目录选择失败：" + (msg || "")); },
      });
    } catch { return null; }
  })();

  // 新建数据源视图：三种类型并列 + 公共设置带 + 底部预览与操作栏
  const runCred = async (payload) => {
    if (!writer || !writer.credAction) { setFormErr("凭据通道未就绪，请刷新页面"); return; }
    setCredBusy(true);
    try {
      await writer.credAction(payload);
      scheduleIndexRefresh([700, 1600, 3000, 5200, 8500]);
      uiLater(() => setCredBusy(false), 6000);
    } catch (e) {
      setCredBusy(false);
      setFormErr("操作失败：" + String((e && e.message) || e));
      uiLater(() => setFormErr(""), 5000);
    }
  };

  React.useEffect(() => {
    if (!showSettings) return undefined;
    if (!cs && !settingsTriedRef.current) { settingsTriedRef.current = true; runCred({ action: "refresh" }); }
    const timer = setInterval(() => { loadIndex(ctx).then((idx) => { if (idx) setIndex(idx); }); }, cs && cs.oauthFlow && cs.oauthFlow.status === "authorizing" ? 1400 : 4000);
    return () => clearInterval(timer);
  }, [showSettings, !!cs, cs && cs.oauthFlow && cs.oauthFlow.status]);

  const buildKeyMap = () => {
    const isF = cf.impPlatform === "feishu";
    const km = {};
    if (cf.kmA.trim()) km[isF ? "appId" : "clientId"] = cf.kmA.trim();
    if (cf.kmB.trim()) km[isF ? "appSecret" : "clientSecret"] = cf.kmB.trim();
    if (!isF && cf.kmC.trim()) km.refreshToken = cf.kmC.trim();
    if (!isF && cf.kmD.trim()) km.accessToken = cf.kmD.trim();
    return Object.keys(km).length ? km : undefined;
  };

  const credOptionRow = (platform, o, activeId) => {
    const on = o.id === activeId;
    const t = o.test;
    return React.createElement("div", {
      key: o.id, className: "dv-cred-row" + (on ? " dv-cred-row-on" : ""),
      onClick: () => { if (!on) runCred({ action: "select", platform, optionId: o.id }); },
    },
      React.createElement("span", { className: "dv-radio-dot" + (on ? " dv-radio-on" : ""), style: { marginTop: "3px" } }),
      React.createElement("div", { style: { flex: 1, minWidth: 0 } },
        React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
          React.createElement("span", { style: { fontSize: "13px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, o.label),
          React.createElement(TagC, { tone: "quiet" }, o.categoryLabel),
          platform === "google" && o.hasSheetsScope === true ? React.createElement(TagC, { tone: "success" }, "含表格权限") : null,
          platform === "google" && o.hasSheetsScope === false ? React.createElement(TagC, { tone: "warning" }, "缺表格权限") : null,
        ),
        o.maskedAppId ? React.createElement("div", { style: { ...small, fontSize: "11.5px", marginTop: "3px" } }, "AppID：" + o.maskedAppId + (o.sourceDetail ? "  ·  " + o.sourceDetail : "")) : React.createElement("div", { className: "dv-ellipsis", style: { ...small, fontSize: "11.5px", marginTop: "3px" } }, o.sourceDetail || ""),
        t ? React.createElement("div", { style: { fontSize: "11.5px", marginTop: "4px", lineHeight: 1.5, color: t.ok ? "#16a34a" : "#d97706" } }, t.message) : null,
        platform === "google" && o.clientEmail ? React.createElement("div", { style: { fontSize: "11.5px", marginTop: "4px", color: "var(--dsw-alias-label-secondary)" } }, "服务账号邮箱：" + o.clientEmail,
          React.createElement("button", { type: "button", className: "dv-link-btn", style: { marginLeft: "4px", fontSize: "11px" }, onClick: (e) => { e.stopPropagation(); try { navigator.clipboard.writeText(o.clientEmail); } catch { } } }, "复制邮箱")) : null,
      ),
      React.createElement("div", { style: { display: "flex", gap: "4px", flexShrink: 0, alignItems: "center" }, onClick: (e) => e.stopPropagation() },
        React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11.5px" }, onClick: () => runCred({ action: "test", platform, optionId: o.id }) }, "测试"),
        on ? React.createElement("span", { style: { fontSize: "11.5px", color: "#2563eb", fontWeight: 600, padding: "3px 6px" } }, "生效中 ✓") : React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11.5px" }, onClick: () => runCred({ action: "select", platform, optionId: o.id }) }, "选用"),
      ),
    );
  };

  const settingsView = React.createElement("div", { className: "dv-panel-root", style: { padding: "22px 28px", width: "100%", maxWidth: "none", flex: "1 1 0%", minWidth: 0, height: "100%", overflowY: "auto", boxSizing: "border-box" } },
    React.createElement("div", { style: { maxWidth: "1060px", margin: "0 auto" } },
      React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "12px", marginBottom: "6px" } },
        React.createElement("button", { type: "button", className: "dv-back-btn", style: { marginLeft: "-10px" }, onClick: () => { setShowSettings(false); setFormErr(""); } }, "← 返回数据源"),
        React.createElement("span", { style: { fontSize: "18px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, "凭据与授权设置"),
        credBusy ? React.createElement("span", { style: { fontSize: "12px", color: "#3b82f6" } }, "⟳ 处理中…") : null,
        React.createElement("div", { style: { marginLeft: "auto", display: "flex", gap: "8px" } },
          React.createElement(Btn, { variant: "outline", size: "sm", onClick: () => runCred({ action: "refresh" }) }, "重新扫描环境凭据"),
          React.createElement(Btn, { variant: "outline", size: "sm", onClick: () => runCred({ action: "test-all" }) }, "测试当前选中凭据"),
        ),
      ),
      React.createElement("div", { style: { ...small, fontSize: "12px", marginBottom: "14px" } }, "管理飞书 AppID / App Secret 与 Google 表格读取凭据；自动识别环境中已有的配置供一键选用，也可手动保存或指定文件。"),

      // 读取链路说明卡
      React.createElement("div", { className: "dv-clean-card", style: { padding: "13px 16px", marginBottom: "14px", background: "rgba(59,130,246,0.04)", borderColor: "rgba(59,130,246,0.16)" } },
        React.createElement("div", { style: { fontSize: "12.5px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, "凭据读取链路（按优先级自动读取，你不用逐项手填）"),
        React.createElement("div", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)", marginTop: "5px", lineHeight: 1.7 } },
          "① 插件隐藏目录（手动保存 / 导入 / 一键授权写入，权限 0700·0600）  →  ② 你指定引用的外部文件（可指定键名提取）  →  ③ 工具已有配置（lark-cli profile / gws 授权文件）  →  ④ 环境变量与 ~/.zshrc、~/.bashrc（纯文本解析 export，不执行脚本）"),
        cs ? React.createElement("div", { style: { fontSize: "11.5px", marginTop: "6px", color: "var(--dsw-alias-label-secondary)", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
          React.createElement("span", null, "隐藏目录：" + cs.hiddenDir),
          React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11px" }, onClick: () => { try { navigator.clipboard.writeText(cs.hiddenDir); } catch { } } }, "复制路径")) : null,
      ),

      // 飞书凭据区
      React.createElement("div", { className: "dv-clean-card", style: { padding: "16px 18px", marginBottom: "14px" } },
        React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px", flexWrap: "wrap" } },
          React.createElement("span", { style: { fontSize: "14.5px", fontWeight: 600 } }, "飞书凭据"),
          React.createElement("span", { style: small }, cs ? ("候选 " + cs.feishu.options.length + " 个 · 点选即切换当前生效 AppID") : "正在扫描…"),
          React.createElement("div", { style: { marginLeft: "auto", display: "flex", gap: "8px", flexWrap: "wrap" } },
            React.createElement(Btn, { variant: "outline", size: "sm", onClick: () => updCf({ showFManual: !cf.showFManual }) }, cf.showFManual ? "收起手动填写" : "＋ 手动填 AppID / Secret"),
            React.createElement(Btn, { variant: "outline", size: "sm", onClick: () => updCf({ impOpen: true, impPlatform: "feishu" }) }, "从文件导入 / 引用"),
          ),
        ),
        cs && cs.feishu.options.length > 0
          ? React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "7px" } },
              cs.feishu.options.map((o) => credOptionRow("feishu", o, cs.feishu.activeOptionId)))
          : React.createElement("div", { style: small }, "正在发现环境中的飞书配置…"),
        cf.showFManual ? React.createElement("div", { style: { marginTop: "12px", padding: "12px 14px", borderRadius: "10px", background: "var(--dsw-alias-bg-layer-2, #f8fafc)" } },
          React.createElement("div", { style: { display: "grid", gridTemplateColumns: "1fr 1.2fr 1.4fr 0.8fr", gap: "8px" } },
            React.createElement("input", { className: "dv-in", value: cf.fLabel, placeholder: "备注名（可选）", style: { fontSize: "12px", height: "32px" }, onChange: (e) => updCf({ fLabel: e.target.value }) }),
            React.createElement("input", { className: "dv-in", value: cf.fAppId, placeholder: "AppID（cli_…）", style: { fontSize: "12px", height: "32px" }, onChange: (e) => updCf({ fAppId: e.target.value }) }),
            React.createElement("input", { type: "password", className: "dv-in", value: cf.fAppSecret, placeholder: "App Secret（输入不可见）", style: { fontSize: "12px", height: "32px" }, onChange: (e) => updCf({ fAppSecret: e.target.value }) }),
            React.createElement("select", { className: "dv-in", value: cf.fBrand, style: { fontSize: "12px", height: "32px" }, onChange: (e) => updCf({ fBrand: e.target.value }) },
              React.createElement("option", { value: "feishu" }, "飞书"),
              React.createElement("option", { value: "lark" }, "Lark 海外")),
          ),
          React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "10px", marginTop: "10px" } },
            React.createElement(Btn, { variant: "primary", size: "sm", disabled: !cf.fAppId.trim() || !cf.fAppSecret.trim(), onClick: () => { runCred({ action: "save-feishu-app", label: cf.fLabel, appId: cf.fAppId, appSecret: cf.fAppSecret, brand: cf.fBrand }); updCf({ fAppSecret: "", showFManual: false }); } }, "保存到隐藏目录并使用"),
            React.createElement("span", { style: small }, "保存后用该 AppID 直连飞书 API（不依赖 lark-cli，也不改你全局 lark-cli 配置）"),
          ),
        ) : null,
      ),

      // Google 凭据区
      React.createElement("div", { className: "dv-clean-card", style: { padding: "16px 18px", marginBottom: "14px" } },
        React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px", flexWrap: "wrap" } },
          React.createElement("span", { style: { fontSize: "14.5px", fontWeight: 600 } }, "Google 表格凭据"),
          React.createElement("span", { style: small }, cs ? ("候选 " + cs.google.options.length + " 个") : "正在扫描…"),
          React.createElement("div", { style: { marginLeft: "auto", display: "flex", gap: "8px", flexWrap: "wrap" } },
            React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => runCred({ action: "start-google-oauth", clientId: cf.oCid || undefined, clientSecret: cf.oSecret || undefined }) }, "一键授权 Google Sheets"),
            React.createElement(Btn, { variant: "outline", size: "sm", onClick: () => updCf({ showGToken: !cf.showGToken }) }, "粘贴 Token / Key"),
            React.createElement(Btn, { variant: "outline", size: "sm", onClick: () => updCf({ impOpen: true, impPlatform: "google" }) }, "导入 / 引用凭据文件"),
          ),
        ),
        React.createElement("div", { style: { fontSize: "11.5px", color: "var(--dsw-alias-label-secondary)", marginBottom: "10px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
          React.createElement("span", null, "授权使用的 OAuth 客户端：" + (cs ? cs.google.oauthClientInfo : "")),
          React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11px" }, onClick: () => updCf({ showOClient: !cf.showOClient }) }, cf.showOClient ? "收起自定义" : "指定其他 client_id/secret"),
        ),
        cf.showOClient ? React.createElement("div", { style: { display: "flex", gap: "8px", marginBottom: "10px" } },
          React.createElement("input", { className: "dv-in", value: cf.oCid, placeholder: "OAuth client_id（留空自动发现）", style: { fontSize: "12px", height: "30px" }, onChange: (e) => updCf({ oCid: e.target.value }) }),
          React.createElement("input", { type: "password", className: "dv-in", value: cf.oSecret, placeholder: "OAuth client_secret", style: { fontSize: "12px", height: "30px" }, onChange: (e) => updCf({ oSecret: e.target.value }) }),
        ) : null,

        cs && cs.oauthFlow && cs.oauthFlow.status !== "idle" ? React.createElement("div", { style: { marginBottom: "12px", padding: "12px 14px", borderRadius: "10px", background: cs.oauthFlow.status === "success" ? "rgba(34,197,94,0.08)" : (cs.oauthFlow.status === "authorizing" ? "rgba(59,130,246,0.07)" : "rgba(245,158,11,0.09)"), borderRadius: "10px" } },
          cs.oauthFlow.status === "authorizing"
            ? React.createElement("div", { style: { display: "flex", gap: "14px", alignItems: "center" } },
                renderQr(cs.oauthFlow.qrDataUrl),
                React.createElement("div", null,
                  React.createElement("div", { style: { fontSize: "12.5px", fontWeight: 600 } }, cs.oauthFlow.message),
                  cs.oauthFlow.verificationUrl ? React.createElement("div", { style: { marginTop: "8px" } }, primaryLink(cs.oauthFlow.verificationUrl, "打开 Google 授权页（浏览器登录）")) : null,
                  React.createElement("div", { style: { ...small, fontSize: "11px", marginTop: "6px" } }, "完成后 token 自动写入插件隐藏目录并选中，本页会自动刷新"))
              )
            : React.createElement("div", { style: { fontSize: "12.5px", fontWeight: 500, color: cs.oauthFlow.status === "success" ? "#16a34a" : "#d97706" } }, cs.oauthFlow.message),
        ) : null,

        cs && cs.google.options.length > 0
          ? React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "7px" } },
              cs.google.options.map((o) => credOptionRow("google", o, cs.google.activeOptionId)))
          : React.createElement("div", { style: small }, "暂未发现现成 Google token 文件——点击上方「一键授权 Google Sheets」即可自动获取并保存"),

        cf.showGToken ? React.createElement("div", { style: { marginTop: "12px", padding: "12px 14px", borderRadius: "10px", background: "var(--dsw-alias-bg-layer-2, #f8fafc)" } },
          React.createElement("div", { style: { display: "flex", gap: "6px", marginBottom: "8px" } },
            [["access-token", "Access Token（临时）"], ["api-key", "API Key"], ["oauth", "Refresh Token 组合"]].map(([k, label]) => React.createElement(PillC, { key: k, active: cf.gKind === k, onClick: () => updCf({ gKind: k }) }, label))),
          cf.gKind === "access-token" ? React.createElement("input", { type: "password", className: "dv-in", value: cf.gToken, placeholder: "粘贴 ya29.… 开头的 Access Token（有效期约 1 小时）", style: { fontSize: "12px", height: "32px" }, onChange: (e) => updCf({ gToken: e.target.value }) }) : null,
          cf.gKind === "api-key" ? React.createElement("input", { type: "password", className: "dv-in", value: cf.gKey, placeholder: "粘贴 Google API Key（需所在项目已启用 Google Sheets API）", style: { fontSize: "12px", height: "32px" }, onChange: (e) => updCf({ gKey: e.target.value }) }) : null,
          cf.gKind === "oauth" ? React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
            React.createElement("input", { className: "dv-in", value: cf.gCid, placeholder: "client_id", style: { fontSize: "12px", height: "30px" }, onChange: (e) => updCf({ gCid: e.target.value }) }),
            React.createElement("input", { type: "password", className: "dv-in", value: cf.gSecret, placeholder: "client_secret", style: { fontSize: "12px", height: "30px" }, onChange: (e) => updCf({ gSecret: e.target.value }) }),
            React.createElement("input", { type: "password", className: "dv-in", value: cf.gRefresh, placeholder: "refresh_token", style: { fontSize: "12px", height: "30px" }, onChange: (e) => updCf({ gRefresh: e.target.value }) }),
          ) : null,
          React.createElement("div", { style: { marginTop: "8px" } },
            React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => {
              const payload = { action: "save-google-token", kind: cf.gKind };
              if (cf.gKind === "access-token") payload.accessToken = cf.gToken;
              else if (cf.gKind === "api-key") payload.apiKey = cf.gKey;
              else { payload.clientId = cf.gCid; payload.clientSecret = cf.gSecret; payload.refreshToken = cf.gRefresh; }
              runCred(payload); updCf({ gToken: "", gKey: "", gRefresh: "", showGToken: false });
            } }, "保存到隐藏目录并使用")),
        ) : null,
      ),

      // 从指定文件导入或引用（支持键名提取）
      cf.impOpen ? React.createElement("div", { className: "dv-clean-card", style: { padding: "16px 18px", marginBottom: "14px" } },
        React.createElement("div", { style: { display: "flex", alignItems: "center", marginBottom: "10px" } },
          React.createElement("span", { style: { fontSize: "14px", fontWeight: 600 } }, "从指定凭据文件导入 / 引用"),
          React.createElement("button", { type: "button", className: "dv-link-btn", style: { marginLeft: "auto" }, onClick: () => updCf({ impOpen: false }) }, "收起"),
        ),
        React.createElement("div", { style: { display: "flex", gap: "6px", marginBottom: "10px", flexWrap: "wrap" } },
          React.createElement(PillC, { active: cf.impPlatform === "feishu", onClick: () => updCf({ impPlatform: "feishu" }) }, "飞书凭据文件"),
          React.createElement(PillC, { active: cf.impPlatform === "google", onClick: () => updCf({ impPlatform: "google" }) }, "Google 凭据文件")),
        React.createElement("input", {
          className: "dv-in", value: cf.impPath, placeholder: "输入或拖入文件绝对路径（支持 JSON、service_account.json、credentials.json、client_secret.json 或 .env 文件）",
          style: { fontSize: "12px", height: "34px", marginBottom: "8px" },
          onChange: (e) => updCf({ impPath: e.target.value }),
          onDrop: (e) => { e.preventDefault(); const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f && f.path) updCf({ impPath: f.path }); else if (f && f.name) updCf({ impPath: f.name }); },
          onDragOver: (e) => e.preventDefault(),
        }),
        React.createElement("div", { style: { display: "flex", gap: "14px", alignItems: "center", marginBottom: "10px", flexWrap: "wrap" } },
          React.createElement("label", { style: { fontSize: "12px", cursor: "pointer" } }, React.createElement("input", { type: "radio", checked: cf.impMode === "import", onChange: () => updCf({ impMode: "import" }) }), " 导入副本到隐藏目录（推荐）"),
          React.createElement("label", { style: { fontSize: "12px", cursor: "pointer" } }, React.createElement("input", { type: "radio", checked: cf.impMode === "reference", onChange: () => updCf({ impMode: "reference" }) }), " 直接引用原文件（每次实时读取，外部更新自动生效）")),
        React.createElement("div", { style: { marginBottom: "8px" } },
          React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11.5px", paddingLeft: 0 }, onClick: () => updCf({ showKm: !cf.showKm }) }, cf.showKm ? "收起键名映射 ▲" : "指定键名提取（文件结构非标准时展开填写）▼")),
        cf.showKm ? React.createElement("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", marginBottom: "10px" } },
          React.createElement("input", { className: "dv-in", value: cf.kmA, placeholder: cf.impPlatform === "feishu" ? "AppID 键路径（如 auth.app_id）" : "client_id 键路径", style: { fontSize: "12px", height: "30px" }, onChange: (e) => updCf({ kmA: e.target.value }) }),
          React.createElement("input", { className: "dv-in", value: cf.kmB, placeholder: cf.impPlatform === "feishu" ? "AppSecret 键路径（如 auth.app_secret）" : "client_secret 键路径", style: { fontSize: "12px", height: "30px" }, onChange: (e) => updCf({ kmB: e.target.value }) }),
          cf.impPlatform === "google" ? React.createElement("input", { className: "dv-in", value: cf.kmC, placeholder: "refresh_token 键路径（可选）", style: { fontSize: "12px", height: "30px" }, onChange: (e) => updCf({ kmC: e.target.value }) }) : null,
          cf.impPlatform === "google" ? React.createElement("input", { className: "dv-in", value: cf.kmD, placeholder: "access_token 键路径（可选）", style: { fontSize: "12px", height: "30px" }, onChange: (e) => updCf({ kmD: e.target.value }) }) : null,
        ) : null,
        React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "10px" } },
          React.createElement(Btn, { variant: "primary", size: "sm", disabled: !cf.impPath.trim(), onClick: () => { runCred({ action: "import-file", platform: cf.impPlatform, filePath: cf.impPath, mode: cf.impMode, label: cf.impLabel || undefined, keyMap: buildKeyMap() }); updCf({ impOpen: false, impPath: "", kmA: "", kmB: "", kmC: "", kmD: "" }); } }, cf.impMode === "import" ? "导入到隐藏目录并使用" : "引用该文件并使用"),
          React.createElement("span", { style: small }, "原文永不写入 index.json 快照，只下发脱敏摘要"),
        ),
      ) : React.createElement("div", { style: { textAlign: "center" } },
        React.createElement("button", { type: "button", className: "dv-link-btn", onClick: () => updCf({ impOpen: true }) }, "＋ 或从你的固定文件路径导入 / 引用凭据文件（支持指定键名提取）")),
    ),
  );

  if (showSettings) return settingsView;

  // 第 4 张并列卡片：BigQuery（账号选择/新增 + 项目下拉 + 数据集下拉 + 表勾选）
  const bqAuthorizing = !!(cs && cs.oauthFlow && cs.oauthFlow.status === "authorizing" && cs.oauthFlow.purpose === "bigquery");
  const bqInfo = cs && cs.bq ? cs.bq : null;
  const curBqOpt = draft.bqOptionId || (bqInfo && bqInfo.activeOptionId) || "gcloud-adc:default";
  const bqAccounts = bqInfo && Array.isArray(bqInfo.accounts) ? bqInfo.accounts : [];
  const bqAccOptions = bqAccounts.map((a) => ({ value: a.id, label: a.label }));
  if (curBqOpt && !bqAccOptions.some((o) => o.value === curBqOpt)) bqAccOptions.push({ value: curBqOpt, label: curBqOpt === "gcloud-adc:default" ? "本机 gcloud 登录态" : curBqOpt });
  const bqProjects = bqInfo && Array.isArray(bqInfo.projects) ? bqInfo.projects : [];
  const bqProjOptions = bqProjects.map((p) => {
    if (typeof p === "string") return { value: p, label: p };
    const pid = String(p.projectId || ""); const nm = String(p.name || "");
    return { value: pid, label: nm && nm !== pid ? (nm + "（" + pid + "）") : pid };
  }).filter((o) => o.value);
  const dsList = (draft.bqProject && dsCache[draft.bqProject]) ? dsCache[draft.bqProject] : [];
  const bqDsOptions = [{ value: "", label: "全部数据集（项目下所有表）" }].concat(dsList.map((d) => ({ value: d, label: d })));
  const curAccBqReady = !!(bqInfo && bqInfo.readyNow && (bqInfo.activeOptionId === curBqOpt || curBqOpt === "gcloud-adc:default"));
  const pickBqOpt = (val) => {
    void runCred({ action: "bq-select-account", optionId: val });
    setBqPickedTables(null);
    autoPrevRef.current.key = "";
    setDraft((prev) => Object.assign({}, prev, { mode: "bq", bqOptionId: val, bqDataset: "" }));
  };
  const pickBqProj = (val) => {
    const v = String(val || "").trim();
    setBqPickedTables(null);
    setDraft((prev) => Object.assign({}, prev, { mode: "bq", bqProject: v, bqDataset: "", ...fillName(v ? ("BQ-" + v) : "", prev) }));
  };
  const pickBqDs = (val) => {
    const v = String(val || "").trim();
    setBqPickedTables(null);
    setDraft((prev) => Object.assign({}, prev, { mode: "bq", bqDataset: v }));
  };
  const addBqAccount = () => { setFormErr(""); void runCred({ action: "start-google-oauth", purpose: "bigquery", newAccount: true }); };

  const bqStatusView = bqAuthorizing
    ? React.createElement("div", { style: { marginBottom: "8px", padding: "9px 10px", borderRadius: "9px", background: "rgba(59,130,246,0.06)" } },
        React.createElement("div", { style: { display: "flex", gap: "10px", alignItems: "center" } },
          renderQr(cs.oauthFlow.qrDataUrl),
          React.createElement("div", null,
            React.createElement("div", { style: { fontWeight: 600, fontSize: "11.5px" } }, "请在浏览器完成 Google 账号授权…"),
            React.createElement("div", { style: { marginTop: "5px", fontSize: "11px" } }, primaryLink(cs.oauthFlow.verificationUrl, "打开授权页")),
            React.createElement("div", { style: { ...small, fontSize: "10.5px", marginTop: "4px" } }, "只授权 BigQuery 只读权限，不影响其他账号"))))
    : curAccBqReady
      ? React.createElement("div", { style: { marginBottom: "8px", padding: "7px 9px", borderRadius: "8px", background: "rgba(34,197,94,0.07)", fontSize: "11px", color: "#15803d", lineHeight: 1.45 } },
          "✓ 当前账号即可读取 BigQuery（免重复认证）",
          bqInfo && bqInfo.projects && bqInfo.projects.length ? React.createElement("div", { style: { color: "var(--dsw-alias-label-secondary)", fontSize: "10.5px" } }, "已自动发现 " + bqInfo.projects.length + " 个可访问项目") : null)
      : React.createElement("div", { style: { marginBottom: "8px", padding: "9px 10px", borderRadius: "9px", background: "rgba(245,158,11,0.08)", fontSize: "11px", lineHeight: 1.5 } },
          React.createElement("div", { style: { fontWeight: 600 } }, "当前所选账号还缺 BigQuery 读取权限"),
          React.createElement("div", { style: { ...small, fontSize: "10.5px", margin: "3px 0 6px" } }, "增量授权只给这个账号加上 BigQuery 只读权限，原有其他权限保留"),
          React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => runCred({ action: "start-google-oauth", purpose: "bigquery", keepExistingScopes: true }) }, "一键授权 BigQuery"));

  const addColBq = React.createElement("div", { className: "dv-clean-card dv-add-card" + (draft.mode === "bq" ? " dv-add-card-on" : "") },
    React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px", cursor: "pointer" }, onClick: () => { setDraft((prev) => ({ ...prev, mode: "bq" })); setFormErr(""); } },
      React.createElement("span", { className: "dv-radio-dot" + (draft.mode === "bq" ? " dv-radio-on" : "") }),
      React.createElement("span", { style: { fontSize: "13.5px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, "BigQuery"),
      React.createElement(TagC, { tone: "quiet" }, "数据仓库"),
    ),
    React.createElement("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "3px" } },
      React.createElement("span", { style: { ...small, fontSize: "11px" } }, "BQ 账号（Google 身份）"),
      React.createElement("button", { type: "button", className: "dv-link-btn", style: { fontSize: "11px", padding: 0 }, onClick: addBqAccount }, "＋ 新增 BQ 账号")),
    React.createElement(BqSelect, { value: curBqOpt, placeholder: "选择 BQ 账号", options: bqAccOptions, mb: "2px", onChange: (v) => pickBqOpt(v) }),
    bqStatusView,
    React.createElement("div", { style: { ...small, fontSize: "11px", marginBottom: "3px" } }, "项目（点 ▼ 选择，也可手输项目 ID）"),
    React.createElement(BqSelect, {
      value: draft.bqProject || "", placeholder: "选择或输入 GCP 项目", options: bqProjOptions, emptyHint: "项目列表加载中…（也可直接输入项目 ID）",
      onType: (txt) => { setBqPickedTables(null); setDraft((p) => Object.assign({}, p, { mode: "bq", bqProject: txt })); },
      onChange: (v) => pickBqProj(v),
    }),
    React.createElement("div", { style: { ...small, fontSize: "11px", marginBottom: "3px" } }, "数据集（默认全部，也可只选某一个）"),
    React.createElement(BqSelect, {
      value: draft.bqDataset || "", placeholder: "全部数据集（不限制）", options: bqDsOptions, emptyHint: dsList.length ? "无匹配" : "正在读取数据集列表…（也可手输）",
      onType: (txt) => { setBqPickedTables(null); setDraft((p) => Object.assign({}, p, { mode: "bq", bqDataset: txt })); },
      onChange: (v) => pickBqDs(v),
    }),
    React.createElement("div", { style: { ...small, fontSize: "10.5px", lineHeight: 1.5, color: "var(--dsw-alias-label-tertiary)" } }, "选好项目和数据集后自动预览表；在下方预览列表可勾选只同步其中部分表。"),
  );
  if (showForm) {
    return React.createElement("div", { className: "dv-panel-root", style: { padding: "20px 26px", width: "100%", maxWidth: "none", flex: "1 1 0%", minWidth: 0, height: "100%", overflowY: "auto", boxSizing: "border-box" } },
      nativeDirDialog,
      React.createElement("div", { style: { maxWidth: "1420px", margin: "0 auto" } },
        React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "12px", marginBottom: "14px" } },
          React.createElement("button", { type: "button", className: "dv-back-btn", style: { marginLeft: "-10px" }, onClick: () => { setShowForm(false); setFormErr(""); } }, "← 返回数据源"),
          React.createElement("span", { style: { fontSize: "17px", fontWeight: 600, color: "var(--dsw-alias-label-primary, #0f172a)" } }, "添加数据源"),
          React.createElement("span", { style: { ...small, fontSize: "12px" } }, "四种方式并列（本地文件 / 数据库（本地或服务器） / 在线表格 / BigQuery），在任意一栏操作即选中"),
        ),
        React.createElement("div", { className: "dv-add-cols" }, addColLocal, addColDb, addColLink, addColBq),
        // 公共设置横排带
        React.createElement("div", { className: "dv-clean-card", style: { marginTop: "14px", padding: "13px 16px" } },
          React.createElement("div", { className: "dv-form-band" },
            React.createElement("div", null,
              React.createElement("div", { style: { ...small, fontSize: "11.5px", marginBottom: "5px" } }, "显示名"),
              React.createElement("input", { className: "dv-in", value: draft.name, placeholder: "自动使用名称，可修改", style: { height: "32px", fontSize: "12.5px" }, onChange: (e) => setDraft((prev) => ({ ...prev, name: e.target.value })) }),
            ),
            React.createElement("div", null,
              React.createElement("div", { style: { ...small, fontSize: "11.5px", marginBottom: "5px" } }, "归属"),
              React.createElement("div", { style: { display: "flex", gap: "6px", height: "32px", alignItems: "center" } },
                [["personal", "个人（仅自己）"], ["shared", "公共（共享）"]].map(([v, label]) => React.createElement(PillC, { key: v, active: draft.visibility === v, onClick: () => setDraft((prev) => ({ ...prev, visibility: v })) }, label))),
            ),
            React.createElement("div", null,
              React.createElement("div", { style: { ...small, fontSize: "11.5px", marginBottom: "5px" } }, "业务标签（可选）"),
              React.createElement("div", { style: { display: "flex", gap: "5px", flexWrap: "wrap", alignItems: "center" } },
                allTagChips.slice(0, 10).map((tag) => React.createElement(PillC, {
                  key: tag, active: selectedTags.includes(tag),
                  onClick: () => setDraft((prev) => { const cur = Array.isArray(prev.tags) ? prev.tags : []; return { ...prev, tags: cur.includes(tag) ? cur.filter((x) => x !== tag) : cur.concat([tag]) }; }),
                }, tag))),
            ),
          ),
        ),
        // 预览区（操作按钮固定在最上方，位置不随下方表行数变化）
        React.createElement("div", { className: "dv-clean-card", style: { marginTop: "14px", padding: "14px 18px 16px" } },
          React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", paddingBottom: "12px", borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(15,23,42,0.08))" } },
            React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", minWidth: 0 } },
              React.createElement("span", { style: { fontSize: "13.5px", fontWeight: 600 } }, "预览"),
              React.createElement("span", { style: { ...small, fontSize: "12px" } }, "当前对象：" + candSummaryText()),
            ),
            React.createElement("div", { style: { marginLeft: "auto", display: "flex", gap: "10px", alignItems: "center" } },
              curCand && !draftDupSource() ? React.createElement("button", { type: "button", className: "dv-link-btn", disabled: pvBusy, onClick: () => runCandidatePreview(curCand, true), style: { fontSize: "12px", padding: "4px 6px" } }, pvBusy ? "拉取中…" : "刷新预览") : null,
              React.createElement(Btn, { variant: "primary", onClick: submitSource, disabled: saveState === "saving" || !submitReady() }, saveState === "saving" ? "正在保存…" : (draftDupSource() ? "已保存" : "保存数据源")),
            ),
          ),
          React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", padding: "8px 0 10px", flexWrap: "wrap" } },
            formErr
              ? React.createElement("span", { style: { fontSize: "12px", color: "#ef4444" } }, formErr)
              : React.createElement("span", { style: small }, draftDupSource() ? "该源已接入，无需重复保存" : pvBusy ? "正在自动拉取表结构与样本预览…" : (submitReady() ? "预览确认无误后，点右上角「保存数据源」" : "在上方任选一栏选择或输入，预览会自动出现在这里")),
            React.createElement("span", { style: { ...small, fontSize: "11px", marginLeft: "auto" } }, "只读拉取表结构与样本，不会写入或修改源数据"),
          ),
          previewBody,
        ),
      ),
    );
  }

  const probeErr = viewSrc ? (index && index.probeErrors && index.probeErrors[viewSrc.id]) : null;
  const errIsLark = probeErr && (probeErr.code === "lark-permission" || probeErr.code === "lark-auth" || probeErr.code === "lark-missing" || (viewSrc && (viewSrc.kind === "lark-base" || viewSrc.kind === "lark-sheet")));
  const probeErrCard = probeErr && !q ? React.createElement("div", { className: "dv-clean-card", style: { padding: "16px 18px", borderRadius: "12px", border: "1px solid rgba(245,158,11,0.3)", background: "rgba(245,158,11,0.04)" } },
    React.createElement("div", { style: { fontSize: "13.5px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } },
      errIsLark ? ("已读到《" + (viewSrc.name || "") + "》的标题，还差读取表格内容的权限") : "暂时没能拉取到表"),
    React.createElement("div", { style: { fontSize: "12.5px", color: "var(--dsw-alias-label-secondary)", marginTop: "5px", lineHeight: 1.6 } },
      errIsLark ? "授权飞书个人身份（或给应用勾选表格权限）后，会把里面的所有 sheet / 数据表自动全部拉回来。" : probeErr.message),
    gsAuthorizing && viewSrc && viewSrc.kind === "gws-sheet" ? React.createElement("div", { key: "gwsQrBlockProbe", style: { display: "flex", gap: "12px", alignItems: "center", marginTop: "12px", padding: "10px", borderRadius: "10px", background: "#fff" } }, renderQr(cs.oauthFlow.qrDataUrl), React.createElement("a", { className: "dv-primary-btn", href: cs.oauthFlow.verificationUrl, target: "_blank", rel: "noreferrer", style: { display: "inline-block", textDecoration: "none", fontSize: "12px", padding: "6px 12px" } }, "在浏览器中授权 Google Sheets")) : null,
    React.createElement("div", { style: { display: "flex", gap: "10px", alignItems: "center", marginTop: "12px", flexWrap: "wrap" } },
      viewSrc && viewSrc.kind === "gws-sheet" ? (!gsAuthorizing ? React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => startInlineGoogleAuth("") }, "一键授权 Google Sheets") : React.createElement("span", { style: { fontSize: "12px", color: "#3b82f6" } }, "正在等待 Google 授权完成…（二维码/链接见上方或已打开的浏览器页）")) : (!fsAuthorizing ? React.createElement(Btn, { variant: "primary", size: "sm", onClick: () => runFs("auth", (viewSrc.params && viewSrc.params.url) ? viewSrc.params.url : "") }, "一键授权飞书并自动拉表") : null),
      errIsLark && scopeApplyUrl ? React.createElement("a", { className: "dv-sub-btn", href: scopeApplyUrl, target: "_blank", rel: "noreferrer", style: { textDecoration: "none", display: "inline-block", fontSize: "12.5px" } }, "去飞书后台勾选表格权限 ↗") : null
    )
  ) : null;

  const detailPane = (() => {
    if (!wsTable) return null;
    const cols = cleanCols(wsTable.columns);
    const pv = Array.isArray(wsTable.previewRows) ? wsTable.previewRows : [];
    const pvHeaders = (() => {
      const keys = [];
      if (cols.length) for (const c of cols) if (pv.some((r) => r && Object.prototype.hasOwnProperty.call(r, c.name))) keys.push(c.name);
      for (const r of pv) if (r) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
      return keys;
    })();
    if (detailTab === "profile") {
      const tProf = wsTable.profile || null;
      return React.createElement("div", { style: { minWidth: 0 } },
        React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px" } },
          React.createElement("button", { type: "button", className: "dv-sub-btn", style: detailTab === "data" ? { fontWeight: 600, borderColor: "#3b82f6" } : {}, onClick: () => setDetailTab("data") }, "数据预览"),
          React.createElement("button", { type: "button", className: "dv-sub-btn", style: { fontWeight: 600, borderColor: "#3b82f6" }, onClick: () => setDetailTab("profile") }, "数据档案" + (tProf && tProf.pending && tProf.pending.length ? "（待批 " + tProf.pending.length + "）" : "")),
          React.createElement("span", { style: { ...small, marginLeft: "auto" } }, wsTable.displayName || wsTable.tableId),
        ),
        React.createElement(DataProfileView, { profile: tProf, scope: "table", sourceId: wsTable.sourceId, tableId: wsTable.tableId, sourceName: viewSrc ? viewSrc.name : "", busy: profileUiBusy, onLoadTableProfile: () => refreshOneTable(wsTable.sourceId, wsTable.tableId), onAction: (cmd) => runProfileUiAction(Object.assign({}, cmd, { sourceId: wsTable.sourceId, tableId: wsTable.tableId })) }),
      );
    }
    return React.createElement("div", { style: { minWidth: 0 } },
      React.createElement("div", { className: "dv-clean-card", style: { padding: "15px 18px", minWidth: 0 } },
        React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px" } },
          React.createElement("button", { type: "button", className: "dv-sub-btn", style: { fontWeight: 600, borderColor: "#3b82f6" }, onClick: () => setDetailTab("data") }, "数据预览"),
          React.createElement("button", { type: "button", className: "dv-sub-btn", onClick: () => setDetailTab("profile") }, "数据档案" + (wsTable.profile && wsTable.profile.pending && wsTable.profile.pending.length ? "（待批 " + wsTable.profile.pending.length + "）" : "")),
          React.createElement("span", { style: { ...small, marginLeft: "auto" } }, wsTable.displayName || wsTable.tableId),
        ),
        React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px", flexWrap: "wrap" } },
          React.createElement("span", { style: { fontSize: "14px", fontWeight: 600, color: "var(--dsw-alias-label-primary, #0f172a)" } }, wsTable.displayName || wsTable.tableId),
          React.createElement("span", { style: small }, cols.length + " 个字段"),
          (wsTable.tags || []).map((tg) => React.createElement(TagC, { key: tg, tone: "quiet" }, tg)),
          React.createElement("div", { style: { marginLeft: "auto" } },
            React.createElement(Btn, { variant: "outline", size: "sm", disabled: refreshingTbl, onClick: () => refreshOneTable(wsTable.sourceId, wsTable.tableId) }, refreshingTbl ? "刷新中…" : "↻ 刷新 schema")),
        ),
        cols.length > 0
          ? React.createElement("div", { style: { overflowX: "auto" } },
              React.createElement("table", { className: "dv-schema-table dv-detail-schema", style: { tableLayout: "fixed" } },
                React.createElement("colgroup", null,
                  React.createElement("col", { style: { width: "26%" } }),
                  React.createElement("col", { style: { width: "16%" } }),
                  React.createElement("col", { style: { width: "11%" } }),
                  React.createElement("col", { style: { width: "47%" } })),
                React.createElement("thead", null, React.createElement("tr", null, ["列名", "类型", "可空", "示例"].map((h) => React.createElement("th", { key: h }, h)))),
                React.createElement("tbody", null, cols.map((c) => React.createElement("tr", { key: c.name },
                  React.createElement("td", { className: "dv-ellipsis", title: c.name, style: { fontWeight: 500 } }, c.name),
                  React.createElement("td", { className: "dv-ellipsis" }, React.createElement(TagC, { tone: "neutral" }, c.type)),
                  React.createElement("td", { style: { color: "var(--dsw-alias-label-tertiary)" } }, c.nullable ? "✓" : "—"),
                  React.createElement("td", { className: "dv-ellipsis", title: String(c.sample !== undefined && c.sample !== null ? c.sample : "") }, String(c.sample !== undefined && c.sample !== null ? c.sample : "")),
                )))),
          )
          : React.createElement("div", { style: { ...small, padding: "8px 0" } }, "暂无字段信息，点右上角「刷新 schema」获取"),
        React.createElement("div", { style: { marginTop: "16px", paddingTop: "14px", borderTop: "1px solid var(--dsw-alias-border-l1, rgba(15,23,42,0.07))" } },
          React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px" } },
            React.createElement("span", { style: { fontSize: "13px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, "数据预览"),
            React.createElement("span", { style: small }, pv.length ? ("前 " + pv.length + " 行真实样本") : "正在读取样本"),
            viewSrc ? React.createElement("span", { style: { ...small, marginLeft: "auto" } }, "在输入框 @ 引用「" + (viewSrc.name || "") + "」可直接提问分析") : null,
          ),
          pv.length > 0 && pvHeaders.length > 0
            ? React.createElement("div", { style: { overflowX: "auto", borderRadius: "8px", border: "1px solid var(--dsw-alias-border-l1, rgba(15,23,42,0.07))" } },
                React.createElement("table", { className: "dv-preview-table" },
                  React.createElement("thead", null, React.createElement("tr", null, pvHeaders.map((h) => React.createElement("th", { key: h, title: h }, h)))),
                  React.createElement("tbody", null, pv.map((row, ri) => React.createElement("tr", { key: ri },
                    pvHeaders.map((h) => {
                      const v = row ? row[h] : undefined;
                      const empty = v === undefined || v === null || v === "";
                      return React.createElement("td", { key: h, title: empty ? "" : String(v) },
                        empty ? React.createElement("span", { style: { color: "var(--dsw-alias-label-tertiary, #94a3b8)" } }, v === "" ? "" : "NULL") : String(v));
                    }),
                  ))),
                )
              )
            : React.createElement("div", { style: { ...small, padding: "8px 0" } }, "样本数据拉取中，几秒后自动显示（或点上方「刷新 schema」重试）"),
          React.createElement("div", { style: { ...small, fontSize: "11px", marginTop: "10px" } }, "最后探查：" + fmtTime(wsTable.probedAt)),
        ),
      ),
    );
  })();

  const skeletonView = React.createElement("div", { className: "dv-browse-grid", style: { border: 0 } },
    React.createElement("div", { className: "dv-skel", style: { height: "220px", border: 0 } }),
    React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } },
      [1, 2, 3, 4].map((n) => React.createElement("div", { key: n, className: "dv-skel", style: { height: "50px", borderRadius: "11px", border: 0 } }))),
    React.createElement("div", { className: "dv-skel", style: { height: "280px", borderRadius: "14px", border: 0 } }),
  );

  return React.createElement("div", { className: "dv-panel-root", style: { padding: "22px 26px", width: "100%", maxWidth: "none", flex: "1 1 0%", minWidth: 0, height: "100%", overflowY: "auto", boxSizing: "border-box" } },
    React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "12px" } },
      React.createElement("div", null,
        React.createElement("div", { style: { fontSize: "20px", fontWeight: 600, color: "var(--dsw-alias-label-primary, #0f172a)", letterSpacing: "-0.01em" } }, "数据源"),
        React.createElement("div", { style: { fontSize: "12.5px", color: "var(--dsw-alias-label-tertiary, #94a3b8)", marginTop: "3px" } }, "接入本地与在线数据，在输入框用 @ 引用分析"),
      ),
      React.createElement("div", { style: { marginLeft: "auto", display: "flex", alignItems: "center", gap: "10px" } },
        saveState === "saved" ? React.createElement(TagC, { tone: "success" }, "已保存 ✓") : null,
        React.createElement(Btn, { variant: "outline", size: "sm", onClick: () => { setShowSettings(true); setFormErr(""); } }, "⚙ 凭据设置"),
      ),
    ),

    !loaded && sources.length === 0
      ? skeletonView
      : sources.length === 0
        ? React.createElement("div", { className: "dv-clean-card", style: { marginTop: "20px", padding: "24px 20px", borderRadius: "14px" } },
            React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "16px", justifyContent: "space-between", flexWrap: "wrap" } },
              React.createElement("div", null,
                React.createElement("div", { style: { fontSize: "14px", fontWeight: 500, color: "var(--dsw-alias-label-primary)" } }, loaded ? "还没有数据源，从下面任意一种方式添加第一个" : "正在读取数据源…"),
                React.createElement("div", { style: { ...small, marginTop: "5px" } }, "四种方式并列：本地文件夹 / 本地数据库 / 在线表格链接 / BigQuery，选好后自动预览再保存"),
              ),
              React.createElement(Btn, { variant: "primary", onClick: () => { setShowForm(true); setFormErr(""); } }, "＋ 添加数据源"),
            ),
          )
        : React.createElement("div", { className: "dv-browse-grid" },
            React.createElement("div", { className: "dv-facet-col", style: { minWidth: 0 } },
              React.createElement("div", { style: { ...small, fontSize: "11.5px", marginBottom: "7px", paddingLeft: "2px" } }, "分组方式"),
              React.createElement("div", { className: "dv-track", style: { display: "flex", width: "100%" } },
                [["vis", "归属"], ["kind", "类型"], ["tag", "标签"]].map(([k, label]) => React.createElement("button", {
                  key: k, type: "button", className: "dv-track-btn" + (groupMode === k ? " dv-track-on" : ""),
                  style: { flex: 1, padding: "4px 4px", fontSize: "12px" },
                  onClick: () => { setGroupMode(k); setFacet("all"); },
                }, label))),
              React.createElement("div", { style: { ...small, fontSize: "11.5px", marginTop: "14px", marginBottom: "6px", paddingLeft: "2px" } }, "分类筛选"),
              React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "2px" } },
                facetDefs.map((d) => React.createElement("button", {
                  key: d.key, type: "button",
                  className: "dv-facet-item" + (activeFacet.key === d.key ? " dv-facet-item-on" : ""),
                  onClick: () => { setFacet(d.key); setTbl(null); },
                },
                  React.createElement("span", { className: "dv-ellipsis", title: d.label }, d.label),
                  React.createElement("span", { className: "dv-facet-count" }, d.count),
                )),
              ),
            ),
            // 第 2 栏：源列表——「＋ 添加数据源」入口放在这里（源列表正上方，不用再跑到右上角）
            React.createElement("div", { style: { minWidth: 0 } },
              React.createElement("button", { type: "button", className: "dv-add-entry-btn", disabled: !writer, onClick: () => { setShowForm(true); setFormErr(""); if (dbCandidates.length === 0) uiLater(runDbScan, 150); } }, "＋ 添加数据源"),
              React.createElement("div", { style: { position: "relative", marginTop: "8px", marginBottom: "8px" } },
                React.createElement("input", {
                  className: "dv-in dv-search-in", value: query, placeholder: "搜索源 / 标签 / 表名…",
                  onChange: (e) => setQuery(e.target.value),
                }),
                query ? React.createElement("button", { type: "button", onClick: () => setQuery(""), style: { position: "absolute", right: "7px", top: "6px", width: "20px", height: "20px", border: 0, borderRadius: "50%", background: "rgba(100,116,139,0.15)", color: "var(--dsw-alias-label-secondary)", cursor: "pointer", fontSize: "12px", lineHeight: "20px", padding: 0 } }, "×") : null,
              ),
              React.createElement("div", { className: "dv-facet-select-wrap" },
                React.createElement("select", { className: "dv-facet-select", value: groupMode, onChange: (e) => { setGroupMode(e.target.value); setFacet("all"); } },
                  React.createElement("option", { value: "vis" }, "按归属"),
                  React.createElement("option", { value: "kind" }, "按类型"),
                  React.createElement("option", { value: "tag" }, "按标签")),
                React.createElement("select", { className: "dv-facet-select", value: activeFacet.key, onChange: (e) => setFacet(e.target.value) },
                  facetDefs.map((d) => React.createElement("option", { key: d.key, value: d.key }, d.label + "（" + d.count + "）"))),
              ),
              filteredSources.length > 0
                ? React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } }, filteredSources.map(SourceRow))
                : React.createElement("div", { style: { ...small, padding: "14px 4px" } }, "没有匹配的源"),
            ),
            React.createElement("div", { style: { minWidth: 0 } },
              q ? React.createElement("div", null,
                  React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px" } },
                    React.createElement("span", { style: { fontSize: "14px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, "搜索「" + query + "」"),
                    React.createElement(TagC, { tone: "neutral" }, "匹配 " + matchedTablesAcross.length + " 张表"),
                    React.createElement("button", { type: "button", className: "dv-link-btn", style: { marginLeft: "auto" }, onClick: () => setQuery("") }, "清除搜索"),
                  ),
                  matchedTablesAcross.length > 0
                    ? React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
                        matchedTablesAcross.slice(0, 30).map((x) => React.createElement("div", {
                          key: x.sourceId + ":" + x.tableId, className: "dv-tbl-item",
                          onClick: () => { setFacet("all"); setSrc(x.sourceId); setTbl(x.tableId); setQuery(""); },
                        },
                          React.createElement("span", { className: "dv-ellipsis", style: { flex: 1, fontSize: "13px", fontWeight: 500 } }, x.displayName || x.tableId),
                          React.createElement(TagC, { tone: "quiet" }, x.sourceName || x.sourceId),
                          React.createElement("span", { style: small }, (x.columns ? x.columns.length : 0) + " 列 ›"),
                        )))
                    : React.createElement("div", { className: "dv-clean-card", style: { padding: "20px", textAlign: "center", fontSize: "12.5px", color: "var(--dsw-alias-label-tertiary)" } }, "没有找到匹配表名、源名或标签的表"),
                )
                : viewSrc ? React.createElement("div", { style: { minWidth: 0 } },
                    React.createElement("div", { style: { display: "flex", alignItems: "center", gap: "7px", marginBottom: "12px", flexWrap: "wrap" } },
                      React.createElement("span", { style: { fontSize: "15px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, viewSrc.name || viewSrc.id),
                      React.createElement(TagC, { tone: "neutral" }, kindShort(viewSrc.kind)),
                      (viewSrc.tags || []).map((tg) => React.createElement(TagC, { key: tg, tone: "quiet" }, tg)),
                      React.createElement("div", { style: { marginLeft: "auto" } },
                        React.createElement(Btn, { variant: "ghost", size: "sm", onClick: () => setViewSrcArchive(!viewSrcArchive) }, viewSrcArchive ? "返回表详情" : "源数据档案" + (viewSrc.profile && viewSrc.profile.pending && viewSrc.profile.pending.length ? "（待批 " + viewSrc.profile.pending.length + "）" : "")),
                        React.createElement(Btn, { variant: "ghost", size: "sm", disabled: testingSrc === viewSrc.id, onClick: () => testConnectionNow(viewSrc.id) }, testingSrc === viewSrc.id ? "测试中…" : "测试连接"),
                        React.createElement(Btn, { variant: "ghost", size: "sm", disabled: scanningSrc, onClick: () => refreshSourceNow(viewSrc.id) }, scanningSrc ? "刷新中…" : "↻ 刷新表")),
                    ),
                    (index && index.probeChecks && index.probeChecks[viewSrc.id] && (testingSrc === viewSrc.id || Date.now() - new Date(index.probeChecks[viewSrc.id].checkedAt || 0).getTime() < 20000))
                      ? React.createElement("div", { style: { marginBottom: "8px", padding: "8px 12px", borderRadius: "8px", fontSize: "12px", background: index.probeChecks[viewSrc.id].ok ? "rgba(34,197,94,0.08)" : "rgba(239,68,68,0.08)", color: "var(--dsw-alias-label-primary)" } },
                          (index.probeChecks[viewSrc.id].ok ? "✓ 测试连接通过：" : "✗ 测试连接未通过：") + index.probeChecks[viewSrc.id].detail,
                          (index.probeChecks[viewSrc.id].prereqs || []).filter((p) => !p.installed).map((p) => React.createElement("div", { key: p.name, style: { fontSize: "11px", marginTop: "3px", color: "var(--dsw-alias-label-secondary)" } }, "CLI 依赖 " + p.name + (p.optional ? "（可选，未安装不影响直连使用）" : "（未安装）") + "：" + p.guide)),
                        )
                      : null,
                    viewSrcArchive
                      ? React.createElement(DataProfileView, { profile: (viewSrc && viewSrc.profile) || null, scope: "source", sourceId: viewSrc.id, tableId: undefined, sourceName: viewSrc.name, busy: profileUiBusy, onAction: (cmd) => runProfileUiAction(Object.assign({}, cmd, { sourceId: viewSrc.id, tableId: undefined })) })
                      : probeErrCard
                      ? probeErrCard
                      : wsTables.length > 0
                        ? React.createElement("div", { className: "dv-ws-split" },
                            React.createElement("div", { className: "dv-ws-tables", style: { maxHeight: "calc(100vh - 220px)", overflowY: "auto" } },
                              React.createElement("div", { style: { ...small, fontSize: "11px", padding: "4px 8px 8px" } }, "共 " + wsTables.length + " 张表"),
                              wsTables.map((x) => {
                                const on = wsTable && wsTable.tableId === x.tableId;
                                const colN = cleanCols(x.columns).length || (x.columns ? x.columns.length : 0);
                                return React.createElement("div", {
                                  key: x.tableId, className: "dv-ws-tbl-row" + (on ? " dv-ws-tbl-row-on" : ""),
                                  title: x.displayName || x.tableId,
                                  onClick: () => { setTbl(x.tableId); setViewSrcArchive(false); setDetailTab("data"); },
                                },
                                  React.createElement("span", { style: { color: "var(--dsw-alias-label-tertiary, #94a3b8)", display: "inline-flex", flexShrink: 0 } }, dvKindIcon("sheet", 14)),
                                  React.createElement("span", { className: "dv-ellipsis", style: { flex: 1, minWidth: 0 } }, x.displayName || x.tableId),
                                  (x.profile && x.profile.pending && x.profile.pending.length ? React.createElement("span", { style: { fontSize: "10px", color: "#b45309", background: "rgba(245,158,11,0.14)", borderRadius: "6px", padding: "1px 5px", flexShrink: 0 }, title: "有待审批的数据档案规则" }, "待批" + x.profile.pending.length) : null),
                                  colN ? React.createElement("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary, #94a3b8)", flexShrink: 0 } }, colN + " 列") : null,
                                );
                              }),
                            ),
                            detailPane,
                          )
                        : React.createElement("div", { className: "dv-clean-card", style: { padding: "22px 20px", textAlign: "center", fontSize: "12.5px", color: "var(--dsw-alias-label-tertiary)" } },
                            React.createElement("div", null, "暂未读到表（新接入的源后台会自动探测）"),
                            React.createElement("div", { style: { marginTop: "8px" } }, React.createElement("button", { type: "button", className: "dv-link-btn", onClick: () => refreshSourceNow(viewSrc.id) }, "立即重新探测")),
                          ),
                  )
                  : null,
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
        const idx = await getIndex().catch(() => ({ sources: [] }));
        const sources = Array.isArray(idx.sources) ? idx.sources : [];
        const esc = (s) => String(s == null ? "" : s).split("&").join("&amp;").split(String.fromCharCode(34)).join("&quot;");
        if (typeof ref === "string" && ref.startsWith("tbl:")) {
          const r = ref.slice(4); const i = r.indexOf(":");
          const src = i > 0 ? r.slice(0, i) : r; const tbl = i > 0 ? r.slice(i + 1) : "";
          const s = sources.find((x) => x.id === src);
          const label = src + "." + tbl;
          return "<data_source ref=\"src:" + esc(src) + "\" kind=\"" + esc((s && s.kind) || "") + "\" label=\"" + esc(label) + "\" appearance=\"file\" sourceId=\"" + esc(src) + "\" tableId=\"" + esc(tbl) + "\"/>";
        }
        if (typeof ref === "string" && ref.startsWith("src:")) {
          const src = ref.slice(4);
          const s = sources.find((x) => x.id === src);
          const label = (s && (s.name || s.id)) || src;
          return "<data_source ref=\"src:" + esc(src) + "\" kind=\"" + esc((s && s.kind) || "") + "\" label=\"" + esc(label) + "\" appearance=\"folder\" sourceId=\"" + esc(src) + "\"/>";
        }
        return String(ref || "");
      },
    },
    openReference() { return false; },
  };
}

function apply(ctx) {
  try { window.__DV_APPLY__ = (window.__DV_APPLY__ || 0) + 1; } catch { }
  try {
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
      '.dv-icon-tile{width:34px;height:34px;border-radius:9px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}',
      '.dv-ellipsis{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dv-icon-btn{width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,#94a3b8);font-size:16px;line-height:20px;cursor:pointer;opacity:0;transition:opacity .15s,background .15s,color .15s}',
      '.dv-src-card:hover .dv-icon-btn{opacity:0.75}',
      '.dv-icon-btn:hover{opacity:1!important;background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,0.06));color:var(--dsw-alias-label-error,#ef4444)}',
      '.dv-tbl-item{display:flex;align-items:center;gap:9px;padding:9px 13px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.06));background:var(--dsw-alias-bg-layer-1,#ffffff);cursor:pointer;transition:background .14s,border-color .14s}',
      '.dv-tbl-item:hover{background:var(--dsw-alias-bg-layer-2,#f8fafc)}',
      '.dv-schema-table{width:100%;border-collapse:collapse;font-size:12.5px}',
      '.dv-schema-table th{text-align:left;font-weight:500;font-size:12px;color:var(--dsw-alias-label-tertiary,#94a3b8);padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.08));background:var(--dsw-alias-bg-layer-2,rgba(15,23,42,0.025))}',
      '.dv-schema-table td{padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.05));color:var(--dsw-alias-label-primary,#1e293b)}',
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
      '.dv-db-opt-added,.dv-db-opt-added:hover{cursor:default;background:var(--dsw-alias-bg-layer-2,#f8fafc);border-color:var(--dsw-alias-border-l1,rgba(15,23,42,0.05));opacity:0.68}',
      '.dv-back-btn{padding:5px 10px;border:0;border-radius:8px;background:transparent;color:#3b82f6;font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}',
      '.dv-back-btn:hover{background:rgba(59,130,246,0.08)}',
      '.dv-search-in{height:32px!important;padding:5px 28px 5px 12px!important;font-size:12.5px!important;border-radius:8px!important}',
      '@keyframes dvSkel{0%,100%{opacity:.55}50%{opacity:1}}',
      '.dv-skel{background:var(--dsw-alias-bg-layer-2,#f1f5f9)!important;border:0!important;animation:dvSkel 1.4s ease-in-out infinite}',
      '.dv-browse-grid{display:grid;grid-template-columns:164px 252px minmax(0,1fr);gap:18px;margin-top:18px;align-items:start}',
      '.dv-facet-item{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 9px;border-radius:8px;font-family:inherit;font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-secondary,#64748b);cursor:pointer;border:0;background:transparent;width:100%;text-align:left;transition:background .14s,color .14s}',
      '.dv-facet-item:hover{background:var(--dsw-alias-bg-layer-2,#f8fafc)}',
      '.dv-facet-item-on,.dv-facet-item-on:hover{background:rgba(79,140,255,0.10);color:#2563eb;font-weight:600}',
      '.dv-facet-count{font-size:11px;color:var(--dsw-alias-label-tertiary,#94a3b8);font-weight:400;flex-shrink:0}',
      '.dv-facet-item-on .dv-facet-count{color:#2563eb}',
      '.dv-src-row{display:flex;align-items:center;gap:10px;padding:9px 11px;border-radius:11px;border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.07));background:var(--dsw-alias-bg-layer-1,#ffffff);cursor:pointer;position:relative;transition:background .14s,border-color .14s,box-shadow .14s}',
      '.dv-src-row:hover{background:var(--dsw-alias-bg-layer-2,#f8fafc)}',
      '.dv-src-row-on,.dv-src-row-on:hover{border-color:#4f8cff;background:rgba(79,140,255,0.06);box-shadow:0 0 0 2px rgba(79,140,255,0.08)}',
      '.dv-src-del-btn{position:absolute;right:8px;top:50%;transform:translateY(-50%);background:var(--dsw-alias-bg-layer-1,#fff)!important;border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.1))!important;border-radius:6px;box-shadow:0 1px 3px rgba(15,23,42,0.08)}',
      '.dv-src-row:hover .dv-src-del-btn{opacity:0.85}',
      '.dv-facet-select-wrap{display:none;flex-direction:column;gap:6px;margin-bottom:8px}',
      '.dv-facet-select{height:30px;padding:3px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,0.12));background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}',
      '.dv-ws-split{display:grid;grid-template-columns:220px minmax(0,1fr);gap:16px;align-items:start}',
      '.dv-ws-tables{background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.07));border-radius:12px;padding:7px}',
      '.dv-ws-tbl-row{display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:8px;cursor:pointer;font-size:13px;color:var(--dsw-alias-label-primary,#1e293b);transition:background .14s,color .14s}',
      '.dv-ws-tbl-row:hover{background:var(--dsw-alias-bg-layer-2,#f8fafc)}',
      '.dv-ws-tbl-row-on,.dv-ws-tbl-row-on:hover{background:rgba(79,140,255,0.11);color:#2563eb;font-weight:600}',
      '.dv-preview-table{border-collapse:collapse;font-size:12px;min-width:100%}',
      '.dv-preview-table th{text-align:left;font-weight:500;font-size:11.5px;color:var(--dsw-alias-label-secondary,#64748b);padding:6px 10px;background:var(--dsw-alias-bg-layer-2,#f8fafc);border-bottom:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.08));white-space:nowrap}',
      '.dv-preview-table td{padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.05));color:var(--dsw-alias-label-primary,#1e293b);white-space:nowrap;max-width:240px;overflow:hidden;text-overflow:ellipsis}',
      '.dv-detail-schema th{white-space:nowrap;padding:6px 8px}',
      '.dv-detail-schema td{padding:6px 8px}',
      '@media (max-width:1580px){.dv-browse-grid{grid-template-columns:148px 238px minmax(0,1fr)}.dv-ws-split{grid-template-columns:200px minmax(0,1fr)}}',
      '@media (max-width:1180px){.dv-browse-grid{grid-template-columns:244px minmax(0,1fr)}.dv-facet-col{display:none}.dv-facet-select-wrap{display:flex}}',
      '@media (max-width:960px){.dv-ws-split{grid-template-columns:1fr}.dv-ws-tables{max-height:210px!important}}',
      '.dv-add-cols{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;align-items:stretch}',
      '.dv-add-card{padding:15px 16px;border:1.5px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.08));transition:border-color .15s,box-shadow .15s}',
      '.dv-add-card-on{border-color:#4f8cff!important;box-shadow:0 0 0 3px rgba(79,140,255,0.10)}',
      '.dv-radio-dot{width:14px;height:14px;border-radius:50%;border:1.5px solid #cbd5e1;background:#fff;flex-shrink:0;box-sizing:border-box}',
      '.dv-radio-on{border-color:#3b82f6!important;background:#3b82f6;box-shadow:inset 0 0 0 3px #fff}',
      '.dv-add-entry-btn{width:100%;height:33px;border-radius:9px;border:1px solid rgba(59,130,246,0.28);background:rgba(59,130,246,0.06);color:#2563eb;font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;transition:background .14s,border-color .14s}',
      '.dv-add-entry-btn:hover{background:rgba(59,130,246,0.12);border-color:rgba(59,130,246,0.45)}',
      '.dv-form-band{display:grid;grid-template-columns:minmax(180px,1.05fr) minmax(180px,0.85fr) minmax(280px,1.7fr);gap:16px;align-items:start}',
      '@media (max-width:1600px){.dv-add-cols{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '@media (max-width:960px){.dv-add-cols{grid-template-columns:1fr}.dv-form-band{grid-template-columns:1fr}}',
      '.dv-preview-scroll thead th{position:sticky;top:0;z-index:1;box-shadow:0 1px 0 rgba(15,23,42,0.06)}',
      '.dv-cred-row{display:flex;gap:10px;align-items:flex-start;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.08));background:var(--dsw-alias-bg-base,#fff);cursor:pointer;transition:border-color .14s,background .14s}',
      '.dv-cred-row:hover{background:var(--dsw-alias-bg-layer-2,#f8fafc)}',
      '.dv-cred-row-on,.dv-cred-row-on:hover{border-color:#4f8cff;background:rgba(79,140,255,0.05)}',
      '.dv-bq-opt:hover{background:rgba(59,130,246,0.09)!important}',
      '.dv-bq-opt-on{background:rgba(59,130,246,0.07)}',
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
      '.dv-pill{font-size:11px;padding:1px 7px;border-radius:999px;background:rgba(100,116,139,0.1);color:var(--dsw-alias-label-secondary,#64748b)}',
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
    name: "sidebar.panellist", id: PANEL_ID, order: 100, label: () => { try { const v = ctx.locale && typeof ctx.locale.bind === "function" ? ctx.locale.bind(NS)("panel") : ""; return v || "数据源"; } catch { return "数据源"; } }, locale: NS,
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
