import { createRequire } from "node:module";
import z from "@deepseek-ai/schemastery";
import { isVolatile } from "@deepseek-ai/cosmokit";
import os, { homedir } from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmod, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import crypto, { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import net from "node:net";
import http from "node:http";
// src/types.ts
/** 领域错误：code 区分失败类型（dup-id / bad-id / bad-table / corrupt…），detail 是人类可读上下文。 */
var DataVoiceError = class extends Error {
	code;
	constructor(code, detail) {
		super(detail ? code + ": " + detail : code);
		this.name = "DataVoiceError";
		this.code = code;
	}
};
// src/sql-util.ts
const SOURCE_KINDS = [
	"demo",
	"local",
	"sqlite",
	"pg",
	"mysql",
	"clickhouse",
	"bq",
	"lark-base",
	"lark-sheet",
	"gws-sheet"
];
const KIND_LABEL = {
	demo: "示例数据",
	local: "本地文件 / 文件夹",
	sqlite: "SQLite 数据库",
	pg: "PostgreSQL 数据库",
	mysql: "MySQL / MariaDB 数据库",
	clickhouse: "ClickHouse 数据库",
	bq: "BigQuery 数据仓库",
	"lark-sheet": "飞书电子表格",
	"lark-base": "飞书多维表格",
	"gws-sheet": "Google 表格"
};
function clampLimit(n, fallback = 50, max = 2e3) {
	if (n === void 0 || n === null || n === "") return fallback;
	const v = Math.trunc(Number(n));
	if (!Number.isFinite(v) || v <= 0) return 0;
	return Math.min(max, v);
}
/** 数据库标识符安全校验（库名/表名单段）：拒绝空值、控制字符、分号及 '..' 逃逸段。 */
function assertIdentPart(name, label = "标识符") {
	const s = String(name ?? "");
	const hasCtrl = Array.from(s).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
	if (!s || s.length > 128 || s === "." || s === ".." || s.includes("..") || s.includes(";") || hasCtrl) throw new DataVoiceError("bad-table", label + " 不合法: " + JSON.stringify(s).slice(0, 80));
	return s;
}
function quoteIdent(name) {
	return "\"" + assertIdentPart(name, "标识符").split("\"").join("\"\"") + "\"";
}
const BT = String.fromCharCode(96);
/** 将数据库列类型归一化为通用逻辑类型（int/float/bool/date/string）。 */
function mapColumnType(rawType, columnType = "") {
	const t = String(rawType || "").replace(/^Nullable\(/i, "").replace(/\)$/, "").toUpperCase().trim();
	const full = String(columnType || "").toLowerCase();
	if (t === "TINYINT" && full.startsWith("tinyint(1)")) return "bool";
	if (["BOOL", "BOOLEAN"].includes(t)) return "bool";
	if (/^(INT|INTEGER|BIGINT|SMALLINT|TINYINT|MEDIUMINT|INT64|INTEGER64|UINT\d+|INT8|INT16|INT32|YEAR)\b/.test(t)) return "int";
	if (/^(FLOAT|DOUBLE|REAL|FLOAT64|NUMERIC|DECIMAL|BIGNUMERIC)\b/.test(t)) return "float";
	if (/^(DATE|DATETIME|TIMESTAMP|TIME)\b/.test(t)) return "date";
	return "string";
}
/** 深度清洗为 lossless JSON：undefined/NaN/Infinity→null、bigint→number、Date→ISO 串、循环引用→"[Circular]"。 */
function toLossless(v, depth = 0, seen = /* @__PURE__ */ new WeakSet()) {
	if (v === void 0 || v === null) return null;
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "boolean" || typeof v === "string") return v;
	if (typeof v === "bigint") return Number(v);
	if (v instanceof Date) return v.toISOString();
	if (typeof v !== "object") return String(v);
	if (seen.has(v)) return "[Circular]";
	seen.add(v);
	if (Array.isArray(v)) {
		const arr = depth < 10 ? v.map((x) => toLossless(x, depth + 1, seen)) : [];
		seen.delete(v);
		return arr;
	}
	const o = {};
	if (depth < 10) for (const [k, val] of Object.entries(v)) o[k] = toLossless(val, depth + 1, seen);
	seen.delete(v);
	return o;
}
/** 预览行清洗：限制行数、转为纯 JSON 安全值、单元格字符串截断 80 字符。 */
function sanitizePreviewRows(rows, maxRows = 5) {
	if (!Array.isArray(rows)) return [];
	const out = [];
	for (const r of rows.slice(0, maxRows)) {
		if (!r || typeof r !== "object") continue;
		const o = {};
		for (const [k, val] of Object.entries(r)) {
			const v = toLossless(val);
			o[k] = typeof v === "string" ? v.slice(0, 80) : v;
		}
		out.push(o);
	}
	return out;
}
function colNamesOf(rows, maxCols = 24) {
	return Array.from(new Set(rows.flatMap((r) => r && typeof r === "object" ? Object.keys(r) : []))).slice(0, maxCols);
}
function mdCell(v) {
	if (v === null || v === void 0) return "";
	return (typeof v === "object" ? JSON.stringify(toLossless(v)) : String(v)).split("|").join("\\|").split("\n").join(" ").replace(/\s+/g, " ").slice(0, 100);
}
function renderMarkdownTable(rows, colsHint) {
	const cols = colsHint && colsHint.length ? colsHint : colNamesOf(rows, 12);
	if (!cols.length || !rows.length) return "（无数据行）";
	return [
		"| " + cols.map(mdCell).join(" | ") + " |",
		"| " + cols.map(() => "---").join(" | ") + " |",
		...rows.map((r) => "| " + cols.map((c) => mdCell(r[c])).join(" | ") + " |")
	].join("\n");
}
/** 屏蔽 SQL 中的字符串字面量、双引号/反引号标识符、行注释 -- 与块注释（供只读关键字检测，避免字符串内容误报与注释隐藏绕过）。 */
function maskSqlNonCode(sql) {
	let out = "";
	let i = 0;
	const n = sql.length;
	while (i < n) {
		const ch = sql[i];
		const next = sql[i + 1];
		if (ch === "-" && next === "-") {
			i += 2;
			while (i < n && sql[i] !== "\n") i++;
			out += " ";
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
			i = Math.min(n, i + 2);
			out += " ";
			continue;
		}
		if (ch === "'" || ch === "\"" || ch === BT) {
			const quote = ch;
			i++;
			while (i < n) {
				if (sql[i] === "\\") {
					i += 2;
					continue;
				}
				if (sql[i] === quote) {
					if (sql[i + 1] === quote) {
						i += 2;
						continue;
					}
					i++;
					break;
				}
				i++;
			}
			out += ch === "'" ? " \"\" " : " " + quote + quote + " ";
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}
const FORBIDDEN_SQL = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM|MERGE|GRANT|REVOKE|COPY|INTO|OUTFILE|DUMPFILE|EXEC|EXECUTE|CALL|LOAD_EXTENSION|LOAD_FILE)\b/i;
/** 严格只读 SQL 校验：仅允许单条 SELECT/WITH，屏蔽注释与字符串后检测多语句分号与写/文件/执行类关键字。 */
function assertReadOnlySql(input) {
	const s = String(input || "").trim().replace(/;+\s*$/, "").trim();
	if (!s) throw new DataVoiceError("bad-sql", "SQL 不能为空");
	const code = maskSqlNonCode(s);
	if (!/^\s*(SELECT\b|WITH\b)/i.test(code)) throw new DataVoiceError("bad-sql", "仅支持只读 SELECT 或 WITH 查询，禁止写操作");
	if (code.includes(";")) throw new DataVoiceError("bad-sql", "禁止包含多条 SQL 语句（分号逃逸）");
	if (FORBIDDEN_SQL.test(code)) throw new DataVoiceError("bad-sql", "SQL 含非只读关键字（仅允许 SELECT/WITH 只读查询，禁止 INTO/写表/文件函数）");
	return s;
}
// src/profile.ts
const RULE_BUCKETS = [
	"ask_users",
	"business_rules",
	"metrics",
	"enum_scenarios",
	"join_rules",
	"example_sql"
];
const RULE_BUCKET_LABEL = {
	ask_users: "反问用户规则（提问前需要向用户澄清的口径）",
	business_rules: "业务与书写规则（必须遵守的过滤、业务约束或格式规范）",
	metrics: "指标计算公式（怎么算、分子分母、需加什么过滤与聚合）",
	enum_scenarios: "枚举值使用场景（什么场景该用哪一组枚举值子集）",
	join_rules: "连表规则（用什么关联键、大小写处理、等值或大于小于区间比较符）",
	example_sql: "典型示例 SQL（含维度、指标、枚举与谓词条件的经典查询，非简单聚合）"
};
const RULE_BUCKET_SHORT = {
	ask_users: "反问规则",
	business_rules: "业务规则",
	metrics: "计算公式",
	enum_scenarios: "枚举场景",
	join_rules: "连表规则",
	example_sql: "示例 SQL"
};
function isPlainObj(v) {
	return !!v && typeof v === "object" && !Array.isArray(v);
}
function bad(msg) {
	throw new DataVoiceError("bad-profile", msg);
}
function reqStr(v, field, maxLen, label) {
	if (typeof v !== "string" || v.trim() === "") bad(label + "（" + field + "）必填且为非空字符串");
	const s = v.trim();
	if (s.length > maxLen) bad(label + "（" + field + "）过长，上限 " + maxLen + " 字符");
	return s;
}
function optStr(v, field, maxLen, label) {
	if (v === void 0 || v === null || v === "") return void 0;
	return reqStr(v, field, maxLen, label);
}
function cleanKeywords(v) {
	if (v === void 0 || v === null) return [];
	if (!Array.isArray(v)) bad("关键词 keywords 必须是字符串数组");
	const out = [];
	for (const x of v) {
		if (typeof x !== "string") bad("关键词 keywords 每一项都必须是字符串");
		const s = x.trim();
		if (!s || s.length > 40) bad("关键词不能为空且单个不超过 40 字符");
		if (!out.includes(s)) out.push(s);
	}
	if (out.length > 16) bad("关键词最多 16 个");
	return out;
}
function isRuleBucket(v) {
	return typeof v === "string" && RULE_BUCKETS.includes(v);
}
function cleanOrigin(v) {
	if (v === void 0 || v === null || v === "") return "business";
	if (v !== "engineer" && v !== "business") bad("规则来源 origin 只能是 engineer（数据工程师规范）或 business（业务使用经验）");
	return v;
}
/** 校验并规范化概述字段（patch=true 时允许只传部分字段，合并 current 后校验完整必填）。 */
function cleanOverview(input, current, patch = false) {
	if (!isPlainObj(input)) bad("概述 overview 必须是 JSON 对象");
	const merged = { ...current ? { ...current } : {
		summary: "",
		when_to_use: "",
		keywords: []
	} };
	for (const k of [
		"summary",
		"when_to_use",
		"when_not_to_use",
		"grain",
		"keywords"
	]) if (Object.prototype.hasOwnProperty.call(input, k)) merged[k] = input[k];
	if (patch && !current) bad("概述合并缺少基准值");
	const out = {
		summary: reqStr(merged.summary, "summary", 200, "一句话概述 summary"),
		when_to_use: reqStr(merged.when_to_use, "when_to_use", 500, "什么时候使用 when_to_use"),
		keywords: cleanKeywords(merged.keywords)
	};
	const wnu = optStr(merged.when_not_to_use, "when_not_to_use", 500, "不适用场景 when_not_to_use");
	const grain = optStr(merged.grain, "grain", 120, "粒度 grain");
	if (wnu !== void 0) out.when_not_to_use = wnu;
	if (grain !== void 0) out.grain = grain;
	return out;
}
/** 校验并规范化单条规则载荷；严格按桶裁剪字段（其他桶绝不携带 sql/cases）。 */
function cleanRulePayload(bucket, input) {
	if (!isRuleBucket(bucket)) bad("规则分类桶 bucket 非法: " + String(bucket) + "（可选：" + RULE_BUCKETS.join(", ") + "）");
	if (!isPlainObj(input)) bad("规则内容必须是 JSON 对象");
	const label = RULE_BUCKET_SHORT[bucket];
	const rules_name = reqStr(input.rules_name, "rules_name", 60, label + "名称");
	const content = reqStr(input.content, "content", 3e3, label + "规则说明");
	const origin = cleanOrigin(input.origin);
	if (bucket === "example_sql") {
		const sql = assertReadOnlySql(reqStr(input.sql, "sql", 4e3, "示例 SQL"));
		if (!/\b(WHERE|GROUP BY|JOIN)\b/i.test(sql)) bad("示例 SQL 不能是简单聚合或裸 SELECT，必须包含典型过滤条件（WHERE）、维度分组（GROUP BY）或关联（JOIN）之一");
		return {
			rules_name,
			content,
			origin,
			sql
		};
	}
	if (bucket === "enum_scenarios") {
		if (!Array.isArray(input.cases) || input.cases.length === 0) bad("枚举值使用场景桶必须提供非空 cases 数组（[{ scene, values }]）");
		if (input.cases.length > 20) bad("单条枚举场景的 cases 最多 20 组");
		return {
			rules_name,
			content,
			origin,
			cases: input.cases.map((c, i) => {
				if (!isPlainObj(c)) bad("cases[" + i + "] 必须是对象 { scene, values }");
				const scene = reqStr(c.scene, "scene", 120, "cases[" + i + "].scene 场景");
				if (!Array.isArray(c.values) || c.values.length === 0) bad("cases[" + i + "].values 枚举子集必须是非空字符串数组");
				const values = [];
				for (const v of c.values) {
					const vs = reqStr(String(v ?? ""), "values", 80, "枚举值");
					if (!values.includes(vs)) values.push(vs);
				}
				return {
					scene,
					values
				};
			})
		};
	}
	return {
		rules_name,
		content,
		origin
	};
}
function emptyBuckets() {
	return {
		ask_users: [],
		business_rules: [],
		metrics: [],
		enum_scenarios: [],
		join_rules: [],
		example_sql: []
	};
}
function createDraftProfile(init) {
	const now = init.now || (/* @__PURE__ */ new Date()).toISOString();
	const tname = init.scope === "table" ? String(init.tableName || "") : init.sourceId;
	const overview = {
		summary: String(init.displayName || tname),
		when_to_use: "（待完善：自动建档草稿，请补充该表/源适合回答什么业务问题）",
		keywords: []
	};
	const p = {
		version: 1,
		scope: init.scope,
		table_name: tname,
		table_source: init.sourceKind,
		source_id: init.sourceId,
		updatedAt: now,
		overview,
		overview_status: "draft",
		rules: emptyBuckets(),
		pending: [],
		tags: Array.isArray(init.tags) ? init.tags.map(String) : []
	};
	if (init.schemaSnapshot) p.schemaSnapshot = init.schemaSnapshot;
	if (init.displayName && init.displayName !== tname) p.displayName = init.displayName;
	if (init.access) p.access = init.access;
	if (init.note && init.note.trim()) p.note = init.note.trim();
	if (init.schemaSnapshot?.probedAt) p.freshness = init.schemaSnapshot.probedAt;
	return p;
}
/** 从磁盘 JSON 解析并规整为合法 DataProfile（结构损坏抛 bad-profile，由 store 层决定是否报错）。 */
function normalizeLoadedProfile(raw) {
	if (!isPlainObj(raw) || raw.version !== 1) bad("数据档案 version 必须为 1 且为 JSON 对象");
	const scope = raw.scope === "source" ? "source" : raw.scope === "table" ? "table" : bad("scope 必须为 source 或 table");
	const source_id = reqStr(raw.source_id, "source_id", 200, "数据档案");
	const table_name = reqStr(raw.table_name, "table_name", 200, "数据档案");
	const table_source = reqStr(raw.table_source, "table_source", 60, "数据档案");
	const overview = cleanOverview(raw.overview);
	const rules = emptyBuckets();
	if (isPlainObj(raw.rules)) for (const b of RULE_BUCKETS) {
		const arr = raw.rules[b];
		if (!Array.isArray(arr)) continue;
		for (const item of arr) {
			if (!isPlainObj(item) || !Number.isInteger(item.rules_id) || Number(item.rules_id) <= 0) bad("规则 rules_id 必须是正整数");
			const clean = cleanRulePayload(b, item);
			rules[b].push({
				...clean,
				rules_id: Number(item.rules_id)
			});
		}
	}
	const p = {
		version: 1,
		scope,
		table_name,
		table_source,
		source_id,
		updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : (/* @__PURE__ */ new Date()).toISOString(),
		overview,
		overview_status: raw.overview_status === "ready" ? "ready" : "draft",
		rules,
		pending: Array.isArray(raw.pending) ? raw.pending.filter(isPlainObj).map((x) => x) : [],
		tags: Array.isArray(raw.tags) ? raw.tags.map(String) : []
	};
	if (raw.schemaSnapshot && typeof raw.schemaSnapshot === "object") p.schemaSnapshot = raw.schemaSnapshot;
	if (typeof raw.freshness === "string") p.freshness = raw.freshness;
	if (typeof raw.access === "string") p.access = raw.access;
	if (typeof raw.displayName === "string") p.displayName = raw.displayName;
	if (typeof raw.note === "string") p.note = raw.note;
	return p;
}
function maxRulesId(p) {
	let m = 0;
	for (const b of RULE_BUCKETS) for (const r of p.rules[b] || []) if (Number.isInteger(r.rules_id) && r.rules_id > m) m = r.rules_id;
	return m;
}
function ruleTargetDescription(p) {
	if (p.action === "update_overview") return "更新数据档案「概述」字段（第一部分）";
	const bLabel = isRuleBucket(p.bucket) ? RULE_BUCKET_SHORT[p.bucket] : String(p.bucket || "");
	if (p.action === "update_rule") return "修改「" + bLabel + "」桶中已有规则 #" + String(p.target_id) + "（保留原编号）";
	return "新增到「" + bLabel + "」桶（批准后自动分配新编号）";
}
/** 三分类 + Schema 校验后生成纯函数结果：非 must_write 直接分流丢弃/暂缓，不写入档案。 */
function buildProposal(profile, input, opts) {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new DataVoiceError("bad-rule", "提案参数必须是 JSON 对象");
	if (!opts?.skipCategoryCheck) {
		if (input.category_check === "not_allowed") return {
			nextProfile: profile,
			filtered: {
				action: "discarded",
				message: "三分类判断为 not_allowed（不能写：一次性临时条件/具体数值结果/敏感信息/未确认猜测），已按规范丢弃，不写入数据档案。"
			}
		};
		if (input.category_check === "not_now") return {
			nextProfile: profile,
			filtered: {
				action: "deferred",
				message: "三分类判断为 not_now（暂缓写：尚未验证通用性或档案已覆盖），本次不写入数据档案。"
			}
		};
		if (input.category_check !== "must_write") throw new DataVoiceError("bad-rule", "category_check 必填，且只能是 must_write（必须写）/ not_allowed（不能写）/ not_now（不需要现在写）");
	}
	const rationale = reqStr(input.rationale, "rationale", 400, "写入理由 rationale（说明为何属于必须长期沉淀的稳定规则）");
	const minRationale = opts?.skipCategoryCheck ? 1 : 10;
	if (rationale.length < minRationale) throw new DataVoiceError("bad-rule", "写入理由 rationale 至少 " + minRationale + " 个字（AI 提案须说明为什么这条经验值得长期写进数据档案）");
	let action = "add_rule";
	if (input.action !== void 0) action = input.action;
	const origin = cleanOrigin(input.origin);
	const now = opts?.now || (/* @__PURE__ */ new Date()).toISOString();
	const pending_id = opts?.id || "p_" + randomUUID().replace(/-/g, "").slice(0, 10);
	let item;
	if (action === "update_overview") {
		const cleaned = cleanOverview(input.overview, profile.overview, true);
		const partial = {};
		const src = input.overview || {};
		for (const k of [
			"summary",
			"when_to_use",
			"when_not_to_use",
			"grain",
			"keywords"
		]) if (Object.prototype.hasOwnProperty.call(src, k)) partial[k] = cleaned[k];
		item = {
			pending_id,
			action,
			origin,
			overview: partial,
			rationale,
			proposedAt: now
		};
	} else if (action === "update_rule") {
		if (!isRuleBucket(input.bucket)) throw new DataVoiceError("bad-rule", "update_rule 必须指定合法的 bucket");
		const tid = Number(input.target_id);
		if (!Number.isInteger(tid) || tid <= 0) throw new DataVoiceError("bad-rule", "update_rule 必须提供要修改的已有规则 target_id（正整数）");
		if (!profile.rules[input.bucket].some((r) => r.rules_id === tid)) throw new DataVoiceError("not-found", "要修改的规则 #" + tid + " 在「" + RULE_BUCKET_SHORT[input.bucket] + "」桶中不存在");
		const clean = cleanRulePayload(input.bucket, input);
		item = {
			pending_id,
			action,
			bucket: input.bucket,
			target_id: tid,
			...clean,
			rationale,
			proposedAt: now
		};
	} else if (action === "add_rule") {
		if (!isRuleBucket(input.bucket)) throw new DataVoiceError("bad-rule", "add_rule 必须指定 bucket，可选值：" + RULE_BUCKETS.join(", "));
		const clean = cleanRulePayload(input.bucket, input);
		item = {
			pending_id,
			action: "add_rule",
			bucket: input.bucket,
			...clean,
			rationale,
			proposedAt: now
		};
	} else throw new DataVoiceError("bad-rule", "action 只能是 add_rule / update_rule / update_overview");
	const next = {
		...profile,
		pending: profile.pending.slice()
	};
	const dupIdx = next.pending.findIndex((x) => x.action === item.action && x.bucket === item.bucket && x.target_id === item.target_id && x.rules_name === item.rules_name);
	if (dupIdx >= 0) {
		item = {
			...next.pending[dupIdx],
			...item,
			pending_id: next.pending[dupIdx].pending_id
		};
		next.pending[dupIdx] = item;
	} else next.pending.push(item);
	next.updatedAt = now;
	return {
		nextProfile: next,
		proposal: item
	};
}
/** 审批通过（在存储层串行锁内对最新档案调用）：pendingId 或 directInput 二选一，原子分配正式 rules_id。 */
function approveProfileChange(profile, input, now = (/* @__PURE__ */ new Date()).toISOString()) {
	const next = {
		...profile,
		overview: {
			...profile.overview,
			keywords: profile.overview.keywords.slice()
		},
		rules: {
			...emptyBuckets(),
			...Object.fromEntries(RULE_BUCKETS.map((b) => [b, profile.rules[b].slice()]))
		},
		pending: profile.pending.slice()
	};
	let item;
	if (input.pendingId) {
		const idx = next.pending.findIndex((x) => x.pending_id === input.pendingId);
		if (idx < 0) throw new DataVoiceError("not-found", "待审批提案不存在或已被处理: " + input.pendingId);
		item = next.pending[idx];
		next.pending.splice(idx, 1);
	} else if (input.direct) {
		const res = buildProposal(profile, {
			...input.direct,
			rationale: input.direct.rationale ? String(input.direct.rationale) : "本人在对话/面板中确认直接写入"
		}, {
			now,
			skipCategoryCheck: input.direct.category_check !== void 0 ? false : true
		});
		if (!res.proposal) throw new DataVoiceError("bad-rule", "直接入库内容未通过校验");
		item = res.proposal;
	} else throw new DataVoiceError("bad-rule", "审批需指定 pendingId 或提供直接入库内容");
	let assignedRulesId;
	if (item.action === "update_overview" && item.overview) {
		next.overview = cleanOverview(item.overview, next.overview, true);
		next.overview_status = "ready";
	} else if (item.action === "add_rule" && item.bucket) {
		assignedRulesId = maxRulesId(next) + 1;
		const entry = {
			rules_id: assignedRulesId,
			rules_name: String(item.rules_name),
			content: String(item.content),
			origin: item.origin || "business"
		};
		if (item.bucket === "example_sql" && item.sql) entry.sql = item.sql;
		if (item.bucket === "enum_scenarios" && item.cases) entry.cases = item.cases.map((c) => ({
			scene: c.scene,
			values: c.values.slice()
		}));
		next.rules[item.bucket].push(entry);
	} else if (item.action === "update_rule" && item.bucket) {
		const tid = Number(item.target_id);
		const idx = next.rules[item.bucket].findIndex((r) => r.rules_id === tid);
		if (idx < 0) throw new DataVoiceError("not-found", "目标规则 #" + tid + " 已不存在，无法修改（未改动档案）");
		const entry = {
			rules_id: tid,
			rules_name: String(item.rules_name),
			content: String(item.content),
			origin: item.origin || "business"
		};
		if (item.bucket === "example_sql" && item.sql) entry.sql = item.sql;
		if (item.bucket === "enum_scenarios" && item.cases) entry.cases = item.cases.map((c) => ({
			scene: c.scene,
			values: c.values.slice()
		}));
		next.rules[item.bucket][idx] = entry;
	}
	next.updatedAt = now;
	return {
		nextProfile: next,
		applied: item,
		...assignedRulesId !== void 0 ? { assignedRulesId } : {}
	};
}
function rejectProfileChange(profile, pendingId, now = (/* @__PURE__ */ new Date()).toISOString()) {
	const idx = profile.pending.findIndex((x) => x.pending_id === pendingId);
	if (idx < 0) throw new DataVoiceError("not-found", "待审批提案不存在或已被处理: " + pendingId);
	return {
		...profile,
		pending: profile.pending.filter((_, i) => i !== idx),
		updatedAt: now
	};
}
function removeRuleEntry(profile, bucket, rulesId, now = (/* @__PURE__ */ new Date()).toISOString()) {
	if (!isRuleBucket(bucket)) throw new DataVoiceError("bad-profile", "bucket 非法");
	if (!profile.rules[bucket].some((r) => r.rules_id === rulesId)) throw new DataVoiceError("not-found", "规则 #" + rulesId + " 不存在");
	return {
		...profile,
		rules: {
			...profile.rules,
			[bucket]: profile.rules[bucket].filter((r) => r.rules_id !== rulesId)
		},
		updatedAt: now
	};
}
/** schema 探查/刷新只更新 schema 快照与新鲜度，绝不触碰 overview、rules、pending、note。 */
function withSchemaSnapshot(profile, schema, displayName, access) {
	const next = {
		...profile,
		updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
		schemaSnapshot: schema,
		freshness: schema.probedAt || (/* @__PURE__ */ new Date()).toISOString()
	};
	if (displayName) next.displayName = displayName;
	if (access) next.access = access;
	if (next.overview_status === "draft" && displayName && profile.overview.summary === profile.table_name) next.overview = {
		...profile.overview,
		summary: displayName
	};
	return next;
}
/** 实时动态组装概述清单（无独立索引文件，直接从各档案顶层 overview 现场汇总并支持关键词检索打分）。 */
function buildOverviewCatalog(sources, tables, keyword) {
	const kw = String(keyword || "").trim().toLowerCase();
	const terms = kw ? kw.split(/\s+/).filter(Boolean) : [];
	const scoreOf = (parts) => {
		if (terms.length === 0) return 1;
		let s = 0;
		for (const t of terms) {
			let hit = false;
			for (const p of parts) if (p.text.toLowerCase().includes(t)) {
				s += p.weight;
				hit = true;
			}
			if (!hit) return 0;
		}
		return s;
	};
	const sItems = sources.map(({ profile, sourceName }) => ({
		sourceId: profile.source_id,
		sourceName,
		table_source: profile.table_source,
		overview_status: profile.overview_status,
		summary: profile.overview.summary,
		when_to_use: profile.overview.when_to_use,
		...profile.overview.when_not_to_use ? { when_not_to_use: profile.overview.when_not_to_use } : {},
		keywords: profile.overview.keywords
	})).filter((item) => scoreOf([
		{
			text: item.keywords.join(" "),
			weight: 5
		},
		{
			text: item.summary,
			weight: 3
		},
		{
			text: item.when_to_use,
			weight: 2
		},
		{
			text: item.sourceId + " " + item.sourceName,
			weight: 2
		}
	]) > 0);
	const tItems = tables.map(({ profile, sourceName, tableId }) => {
		const ruleCounts = {};
		for (const b of RULE_BUCKETS) {
			const n = profile.rules[b].length;
			if (n > 0) ruleCounts[b] = n;
		}
		return {
			sourceId: profile.source_id,
			sourceName,
			tableId,
			displayName: profile.displayName || tableId,
			table_source: profile.table_source,
			overview_status: profile.overview_status,
			summary: profile.overview.summary,
			when_to_use: profile.overview.when_to_use,
			...profile.overview.when_not_to_use ? { when_not_to_use: profile.overview.when_not_to_use } : {},
			keywords: profile.overview.keywords,
			ruleCounts,
			pendingCount: profile.pending.length
		};
	}).map((item) => ({
		item,
		score: scoreOf([
			{
				text: item.keywords.join(" "),
				weight: 6
			},
			{
				text: item.tableId + " " + item.displayName,
				weight: 4
			},
			{
				text: item.summary,
				weight: 4
			},
			{
				text: item.when_to_use,
				weight: 2
			},
			{
				text: item.sourceName + " " + item.sourceId,
				weight: 1
			}
		])
	})).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).map((x) => x.item);
	const maxTables = 200;
	return {
		generated_at: (/* @__PURE__ */ new Date()).toISOString(),
		...kw ? { keyword: kw } : {},
		guide: "概览清单（实时从各数据档案顶层 overview 现场组装，无独立聚合文件）。先按 summary / when_to_use / keywords 选出 2~5 张候选表，再用 datavoice_read_profile 读候选表完整规则，并用 datavoice_query 拉样本反查验证。overview_status=draft 表示该表概述尚未人工完善，判断时需结合表名与样本谨慎确认。",
		sourceCount: sItems.length,
		sources: sItems.slice(0, 50),
		totalMatchingTables: tItems.length,
		tablesTruncated: tItems.length > maxTables,
		tables: tItems.slice(0, maxTables)
	};
}
// src/store.ts
const VISIBILITIES = ["personal", "shared"];
const ID_WHITELIST = /^[A-Za-z0-9_.-]+$/;
const TABLE_ID_WHITELIST = /^[\p{L}\p{N}_]([\p{L}\p{N}_. -]*[\p{L}\p{N}_-])?$/u;
function checkId(value, what) {
	if (!(what === "tableId" ? typeof value === "string" && value.length > 0 && value.length <= 120 && TABLE_ID_WHITELIST.test(value) && !value.includes("..") : typeof value === "string" && value.length > 0 && ID_WHITELIST.test(value) && !value.includes(".."))) throw new DataVoiceError("bad-id", what + (what === "tableId" ? " 含非法字符或逃逸段（支持中文/英文/数字，禁斜杠与 ..）: " : " 不在白名单 [A-Za-z0-9_.-]+ 或含 .. 逃逸段: ") + JSON.stringify(value));
	return value;
}
async function readRegistry(dir) {
	try {
		const raw = await readFile(path.join(dir, "sources.json"), "utf8");
		const data = JSON.parse(raw);
		return Array.isArray(data) ? data : Array.isArray(data?.sources) ? data.sources : [];
	} catch (error) {
		if (error.code === "ENOENT") return [];
		if (error instanceof SyntaxError) throw new DataVoiceError("corrupt-registry", "sources.json 无法解析——请备份后删除该文件");
		throw new DataVoiceError("io", "sources.json 读取失败: " + error.message);
	}
}
async function writeRegistry(dir, sources) {
	await mkdir(dir, { recursive: true });
	await writeFile(path.join(dir, "sources.json"), JSON.stringify({
		schema: 1,
		sources
	}, null, 2) + "\n", "utf8");
}
async function writeJsonAtomic(file, value) {
	await mkdir(path.dirname(file), { recursive: true });
	const tmp = file + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
	await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
	await rename(tmp, file);
}
/** 把一期旧 profile.md 一次性迁移为 JSON 档案（提取 tags/displayName/正文 note；schema 若未提取成功由下次懒探查补齐）。 */
function migrateLegacyMarkdown(text, init) {
	let head = text;
	let body = "";
	if (text.startsWith("---\n")) {
		const end = text.indexOf("\n---\n");
		if (end !== -1) {
			head = text.slice(4, end);
			body = text.slice(end + 5).trim();
		}
	}
	const tags = [];
	const tagMatch = head.match(/^tags:\s*\[([^\]]*)\]/m);
	if (tagMatch) {
		for (const m of tagMatch[1].matchAll(/"([^"]*)"/g)) if (m[1]) tags.push(m[1]);
	}
	const dmMatch = head.match(/^displayName:\s*"?([^"\n]+)"?\s*$/m);
	const displayName = dmMatch ? dmMatch[1].trim() : void 0;
	const cleanBody = body.replace(/^##\s*标签\s*/m, "").trim();
	const draft = createDraftProfile({
		scope: "table",
		sourceId: init.sourceId,
		sourceKind: init.sourceKind,
		tableName: init.tableId,
		...displayName ? { displayName } : {},
		tags,
		...cleanBody ? { note: cleanBody } : {}
	});
	const cols = [];
	for (const m of head.matchAll(/- name:\s*"([^"]+)"\s*\n\s+type:\s*"([^"]+)"\s*\n\s+nullable:\s*(true|false)(?:\s*\n\s+sample:\s*"([^"]*)")?/g)) cols.push({
		name: m[1],
		type: m[2],
		nullable: m[3] === "true",
		...m[4] !== void 0 ? { sample: m[4] } : {}
	});
	const probedM = head.match(/probedAt:\s*"([^"]+)"/);
	if (cols.length > 0) {
		const probedAt = probedM ? probedM[1] : (/* @__PURE__ */ new Date()).toISOString();
		draft.schemaSnapshot = {
			columns: cols,
			probedAt
		};
		draft.freshness = probedAt;
	}
	return draft;
}
const GLOBAL_CHAIN_KEY = "__DATA_VOICE_WRITE_CHAIN__";
var DataVoiceStore = class {
	dataDir;
	writeChain;
	getSources;
	onPersist;
	constructor(dataDir, options) {
		this.dataDir = path.resolve(dataDir && dataDir.trim() !== "" ? dataDir : path.join(homedir(), ".datavoice"));
		this.getSources = typeof options?.getSources === "function" ? options.getSources : null;
		this.onPersist = typeof options?.onPersist === "function" ? options.onPersist : null;
		if (!dataDir || dataDir.trim() === "") {
			const legacy = path.join(homedir(), ".data-voice");
			const target = this.dataDir;
			(async () => {
				try {
					await stat(legacy);
					try {
						await stat(target);
					} catch {
						await rename(legacy, target);
						return;
					}
				} catch {}
			})();
		}
		const g = globalThis;
		this.writeChain = g[GLOBAL_CHAIN_KEY] ?? Promise.resolve();
		g[GLOBAL_CHAIN_KEY] = this.writeChain;
	}
	chain(task) {
		const run = this.writeChain.then(task);
		const next = run.then(() => void 0, () => void 0);
		this.writeChain = next;
		globalThis[GLOBAL_CHAIN_KEY] = next;
		return run;
	}
	async readSourceList() {
		return this.getSources ? this.getSources().map((s) => ({ ...s })) : readRegistry(this.dataDir);
	}
	async writeSourceList(next) {
		if (this.getSources && this.onPersist) await this.onPersist(next);
		else await writeRegistry(this.dataDir, next);
	}
	listSources() {
		return this.chain(() => this.readSourceList());
	}
	updateSources(mutator) {
		return this.chain(async () => {
			const current = await this.readSourceList();
			const next = mutator(current.map((s) => ({
				...s,
				params: { ...s.params || {} }
			})));
			if (!next) return current;
			await this.writeSourceList(next);
			return next;
		});
	}
	async addSource(cfg) {
		const id = checkId(cfg?.id ?? "", "sourceId");
		if (!SOURCE_KINDS.includes(cfg?.kind)) throw new DataVoiceError("bad-kind", "kind 非法: " + JSON.stringify(cfg?.kind));
		if (!VISIBILITIES.includes(cfg?.visibility)) throw new DataVoiceError("bad-visibility", "visibility 非法: " + JSON.stringify(cfg?.visibility));
		if (typeof cfg?.name !== "string" || typeof cfg?.owner !== "string") throw new DataVoiceError("bad-source", "name/owner 必须是字符串");
		const paramsIn = cfg?.params ?? {};
		if (paramsIn === null || typeof paramsIn !== "object" || Array.isArray(paramsIn)) throw new DataVoiceError("bad-source", "params 必须是对象");
		const params = {};
		for (const [k, v] of Object.entries(paramsIn)) params[k] = String(v);
		const entry = {
			id,
			kind: cfg.kind,
			name: cfg.name,
			visibility: cfg.visibility,
			owner: cfg.owner,
			params,
			createdAt: (/* @__PURE__ */ new Date()).toISOString(),
			...cfg.lastProbe !== void 0 ? { lastProbe: String(cfg.lastProbe) } : {},
			...cfg.probeOk !== void 0 ? { probeOk: Boolean(cfg.probeOk) } : {}
		};
		await this.updateSources((cur) => {
			if (cur.some((s) => s.id === id)) throw new DataVoiceError("dup-id", "源 id 已注册: " + id);
			return [...cur, entry];
		});
		return entry;
	}
	removeSource(id) {
		const safe = checkId(id, "sourceId");
		return this.updateSources((cur) => {
			const next = cur.filter((s) => s.id !== safe);
			return next.length === cur.length ? null : next;
		}).then(() => void 0);
	}
	profileJsonPath(tenant, sourceId, tableId) {
		const base = path.join(this.dataDir, "workspaces", checkId(tenant, "tenantId"), "sources", checkId(sourceId, "sourceId"));
		return tableId !== void 0 ? path.join(base, "tables", checkId(tableId, "tableId"), "profile.json") : path.join(base, "source-profile.json");
	}
	legacyMdPath(tenant, sourceId, tableId) {
		return path.join(this.dataDir, "workspaces", checkId(tenant, "tenantId"), "sources", checkId(sourceId, "sourceId"), "tables", checkId(tableId, "tableId"), "profile.md");
	}
	async readProfileUnlocked(tenant, sourceId, tableId, sourceKindHint) {
		const file = this.profileJsonPath(tenant, sourceId, tableId);
		try {
			const raw = await readFile(file, "utf8");
			try {
				return normalizeLoadedProfile(JSON.parse(raw));
			} catch (e) {
				throw new DataVoiceError("corrupt-profile", "数据档案 JSON 损坏或不合规范（已保留原文件不覆盖）: " + file + "（" + e.message + "）");
			}
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		if (tableId !== void 0) try {
			const migrated = migrateLegacyMarkdown(await readFile(this.legacyMdPath(tenant, sourceId, tableId), "utf8"), {
				sourceId,
				tableId,
				sourceKind: sourceKindHint || "unknown"
			});
			await writeJsonAtomic(file, migrated);
			return migrated;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		return null;
	}
	async writeProfileUnlocked(tenant, profile) {
		const clean = normalizeLoadedProfile(profile);
		await writeJsonAtomic(this.profileJsonPath(tenant, clean.source_id, clean.scope === "table" ? clean.table_name : void 0), clean);
		return clean;
	}
	readProfile(tenant, sourceId, tableId, sourceKindHint) {
		return this.chain(() => this.readProfileUnlocked(tenant, sourceId, tableId, sourceKindHint));
	}
	/** schema 探查/懒建档入口：已有档案只更新 schema 快照，绝不覆盖 overview/rules/pending/note。 */
	upsertSchemaSnapshot(tenant, opts) {
		return this.chain(async () => {
			const existing = await this.readProfileUnlocked(tenant, opts.sourceId, opts.tableId, opts.sourceKind);
			const next = existing ? withSchemaSnapshot(existing, opts.schema, opts.displayName, opts.access) : createDraftProfile({
				scope: "table",
				sourceId: opts.sourceId,
				sourceKind: opts.sourceKind,
				tableName: opts.tableId,
				...opts.displayName ? { displayName: opts.displayName } : {},
				schemaSnapshot: opts.schema,
				tags: opts.tags || [],
				...opts.access ? { access: opts.access } : {}
			});
			await this.writeProfileUnlocked(tenant, next);
			return next;
		});
	}
	proposeRule(tenant, opts) {
		return this.chain(async () => {
			const res = buildProposal(await this.readProfileUnlocked(tenant, opts.sourceId, opts.tableId, opts.sourceKind) || createDraftProfile({
				scope: opts.tableId !== void 0 ? "table" : "source",
				sourceId: opts.sourceId,
				sourceKind: opts.sourceKind,
				...opts.tableId !== void 0 ? { tableName: opts.tableId } : {},
				...opts.displayName ? { displayName: opts.displayName } : {}
			}), opts.input, { ...opts.skipCategoryCheck ? { skipCategoryCheck: true } : {} });
			if (res.proposal) await this.writeProfileUnlocked(tenant, res.nextProfile);
			return {
				nextProfile: res.nextProfile,
				...res.proposal ? { proposal: res.proposal } : {},
				...res.filtered ? { filtered: res.filtered } : {}
			};
		});
	}
	approveRule(tenant, opts) {
		return this.chain(async () => {
			const res = approveProfileChange(await this.readProfileUnlocked(tenant, opts.sourceId, opts.tableId, opts.sourceKind) || createDraftProfile({
				scope: opts.tableId !== void 0 ? "table" : "source",
				sourceId: opts.sourceId,
				sourceKind: opts.sourceKind,
				...opts.tableId !== void 0 ? { tableName: opts.tableId } : {},
				...opts.displayName ? { displayName: opts.displayName } : {}
			}), {
				...opts.pendingId ? { pendingId: opts.pendingId } : {},
				...opts.direct ? { direct: opts.direct } : {}
			});
			await this.writeProfileUnlocked(tenant, res.nextProfile);
			return {
				nextProfile: res.nextProfile,
				applied: res.applied,
				...res.assignedRulesId !== void 0 ? { assignedRulesId: res.assignedRulesId } : {}
			};
		});
	}
	rejectRule(tenant, sourceId, tableId, pendingId) {
		return this.chain(async () => {
			const cur = await this.readProfileUnlocked(tenant, sourceId, tableId);
			if (!cur) throw new DataVoiceError("not-found", "该数据档案不存在，无待审批提案: " + pendingId);
			const next = rejectProfileChange(cur, pendingId);
			await this.writeProfileUnlocked(tenant, next);
			return next;
		});
	}
	deleteRule(tenant, sourceId, tableId, bucket, rulesId) {
		return this.chain(async () => {
			const cur = await this.readProfileUnlocked(tenant, sourceId, tableId);
			if (!cur) throw new DataVoiceError("not-found", "数据档案不存在");
			const next = removeRuleEntry(cur, bucket, rulesId);
			await this.writeProfileUnlocked(tenant, next);
			return next;
		});
	}
	listTableProfiles(tenant, sourceId) {
		return this.chain(async () => {
			const safeTenant = checkId(tenant, "tenantId");
			const sourcesRoot = path.join(this.dataDir, "workspaces", safeTenant, "sources");
			const sourceIds = sourceId !== void 0 ? [checkId(sourceId, "sourceId")] : await readdir(sourcesRoot).catch(() => []);
			const out = [];
			for (const sid of sourceIds) {
				const tRoot = path.join(sourcesRoot, sid, "tables");
				const tids = await readdir(tRoot, { withFileTypes: true }).catch(() => []);
				for (const d of tids) {
					if (!d.isDirectory()) continue;
					try {
						const p = await this.readProfileUnlocked(tenant, sid, d.name);
						if (p) out.push({
							tableId: d.name,
							profile: p
						});
					} catch {}
				}
			}
			return out;
		});
	}
	listSourceProfiles(tenant) {
		return this.chain(async () => {
			const safeTenant = checkId(tenant, "tenantId");
			const sourcesRoot = path.join(this.dataDir, "workspaces", safeTenant, "sources");
			const sourceIds = await readdir(sourcesRoot).catch(() => []);
			const out = [];
			for (const sid of sourceIds) try {
				const p = await this.readProfileUnlocked(tenant, sid);
				if (p) out.push({
					sourceId: sid,
					profile: p
				});
			} catch {}
			return out;
		});
	}
};
// src/adapters/local.ts
const nodeRequire = createRequire(import.meta.url);
function xlsxMod() {
	return nodeRequire("xlsx");
}
function sheetVal(v) {
	if (v instanceof Date) return v.toISOString().slice(0, 10);
	return v;
}
async function readSheetRecords(file) {
	try {
		const XLSX = xlsxMod();
		const wb = XLSX.read(await readFile(file), {
			type: "buffer",
			cellDates: true
		});
		if (!wb.SheetNames.length) throw new Error("工作簿无工作表");
		const ws = wb.Sheets[wb.SheetNames[0]];
		return XLSX.utils.sheet_to_json(ws, {
			defval: null,
			raw: true
		}).map((r) => {
			const out = {};
			for (const [k, v] of Object.entries(r)) out[k] = sheetVal(v);
			return out;
		});
	} catch (error) {
		throw new DataVoiceError("bad-data", "Excel 文件读取失败（非有效 xlsx/xls 或无数据）: " + path.basename(file) + "（" + error.message + "）");
	}
}
const TABLE_EXTS = [
	"csv",
	"tsv",
	"json",
	"jsonl",
	"xlsx",
	"xls",
	"parquet"
];
const MAX_PROBE_ROWS = 20;
const MAX_SAMPLE_ROWS$1 = 2e3;
const RE_INT = /^-?[0-9]+$/;
const RE_FLOAT = /^-?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?$/;
const RE_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}([ T][0-9]{2}:[0-9]{2}(:[0-9]{2})?)?$/;
function rootOf(cfg) {
	const root = cfg?.params?.rootPath;
	if (typeof root !== "string" || root.trim() === "") throw new DataVoiceError("missing-param", "local 源缺 params.rootPath（文件夹或文件路径）");
	return root;
}
function tableIdOf(relNoExt) {
	return relNoExt.split(path.sep).join("__");
}
function parseDelimited(text, delim) {
	if (text.charCodeAt(0) === 65279) text = text.slice(1);
	const rows = [];
	let cur = [];
	let field = "";
	let inQ = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inQ) {
			if (ch === "\"") {
				if (text[i + 1] === "\"") {
					field += "\"";
					i++;
				} else inQ = false;
			} else field += ch;
		} else if (ch === "\"") inQ = true;
		else if (ch === delim) {
			cur.push(field);
			field = "";
		} else if (ch === "\n") {
			cur.push(field);
			rows.push(cur);
			cur = [];
			field = "";
		} else if (ch !== "\r") field += ch;
	}
	if (field !== "" || cur.length > 0) {
		cur.push(field);
		rows.push(cur);
	}
	return rows.filter((r) => !(r.length === 1 && r[0].trim() === ""));
}
/** 列类型推断：前 20 行非空值全 int → int；int/float 混合 → float；全 true/false → bool；
*  全日期字面量 → date；其余 → string（脏值把列降级为 string）。空值集合 → string。 */
function inferColumnType(values) {
	const present = values.map((v) => v.trim()).filter((v) => v !== "");
	if (present.length === 0) return "string";
	if (present.every((v) => RE_INT.test(v))) return "int";
	if (present.every((v) => RE_FLOAT.test(v))) return "float";
	if (present.every((v) => v === "true" || v === "false")) return "bool";
	if (present.every((v) => RE_DATE.test(v))) return "date";
	return "string";
}
async function resolveTableFile(root, tableId) {
	const st = await stat(root).catch(() => null);
	const candidates = [];
	if (st?.isFile()) candidates.push(root);
	else if (st?.isDirectory()) {
		const rel = tableId.split("__").join(path.sep);
		for (const ext of TABLE_EXTS) candidates.push(path.join(root, rel + "." + ext));
	}
	for (const c of candidates) if ((await stat(c).catch(() => null))?.isFile()) return c;
	throw new DataVoiceError("bad-table", "表未找到: " + tableId);
}
async function readParquetRecords(file, limit = 2e3) {
	try {
		const { asyncBufferFromFile, parquetRead, toJson } = await import("hyparquet");
		const buf = await asyncBufferFromFile(file);
		const records = [];
		await parquetRead({
			file: buf,
			rowStart: 0,
			rowEnd: Math.min(limit, 2e3),
			rowFormat: "object",
			onComplete: (rows) => {
				records.push(...rows);
			}
		});
		return records.map((r) => {
			const o = {};
			for (const [k, v] of Object.entries(r)) {
				const val = toJson(v);
				o[k] = val instanceof Date ? val.toISOString() : val;
			}
			return o;
		});
	} catch (error) {
		throw new DataVoiceError("bad-data", "Parquet 文件读取失败: " + path.basename(file) + "（" + error.message + "）");
	}
}
function describeRecords(recs, label) {
	if (recs.length === 0) throw new DataVoiceError("bad-data", "表为空或无对象记录: " + label);
	const keys = [];
	for (const r of recs) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
	return {
		columns: keys.map((name) => {
			const values = recs.map((r) => r[name] === void 0 || r[name] === null ? "" : String(r[name])).filter((v) => v !== "");
			const nullable = recs.some((r) => r[name] === void 0 || r[name] === null || r[name] === "");
			return {
				name,
				type: inferColumnType(values),
				nullable,
				...values.length > 0 ? { sample: values[0] } : {}
			};
		}),
		probedAt: (/* @__PURE__ */ new Date()).toISOString()
	};
}
function extOf(file) {
	return path.extname(file).toLowerCase().replace(/^\./, "");
}
/** shared：root（目录或文件）→ 表清单。demo 适配器复用（设计：demo = rootPath 指向包内 assets/demo 的 local 特例）。 */
async function listTablesInRoot(root, cfg) {
	let st;
	try {
		st = await stat(root);
	} catch {
		throw new DataVoiceError("bad-path", "rootPath 不存在或不可读: " + root);
	}
	const files = [];
	if (st.isFile()) files.push(root);
	else if (st.isDirectory()) for (const name of (await readdir(root)).sort()) {
		const p = path.join(root, name);
		if ((await stat(p).catch(() => null))?.isFile()) files.push(p);
	}
	const refs = [];
	for (const f of files) {
		const ext = extOf(f);
		if (!TABLE_EXTS.includes(ext)) continue;
		const relNoExt = st.isFile() ? path.basename(f, path.extname(f)) : path.relative(root, f).slice(0, path.relative(root, f).length - path.extname(f).length);
		refs.push({
			sourceId: cfg.id,
			tableId: tableIdOf(relNoExt),
			displayName: path.basename(f, path.extname(f)),
			tags: []
		});
	}
	return refs;
}
/** shared：root + tableId → 归一化 ColumnSchema（各库 schema 差异在此归一化，设计 §6）。 */
async function describeTableInRoot(root, _cfg, tableId) {
	const file = await resolveTableFile(root, tableId);
	const ext = extOf(file);
	const probedAt = (/* @__PURE__ */ new Date()).toISOString();
	if (ext === "csv" || ext === "tsv") {
		const rows = parseDelimited(await readFile(file, "utf8"), ext === "tsv" ? "	" : ",");
		if (rows.length === 0) throw new DataVoiceError("bad-data", "表为空（无表头）: " + tableId);
		const header = rows[0].map((h) => h.trim());
		const probe = rows.slice(1, 21);
		return {
			columns: header.map((name, i) => {
				const values = probe.map((r) => (r[i] ?? "").trim());
				const nonEmpty = values.filter((v) => v !== "");
				return {
					name,
					type: inferColumnType(values),
					nullable: values.some((v) => v === ""),
					...nonEmpty.length > 0 ? { sample: nonEmpty[0] } : {}
				};
			}),
			probedAt
		};
	}
	if (ext === "json") {
		let data;
		try {
			data = JSON.parse(await readFile(file, "utf8"));
		} catch {
			throw new DataVoiceError("bad-data", "JSON 解析失败: " + tableId);
		}
		if (!Array.isArray(data)) throw new DataVoiceError("bad-data", "JSON 源须为对象数组: " + tableId);
		return describeRecords(data.slice(0, MAX_PROBE_ROWS).filter((r) => r && typeof r === "object" && !Array.isArray(r)), tableId);
	}
	if (ext === "jsonl") {
		const recs = [];
		for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
			const t = line.trim();
			if (!t) continue;
			if (recs.length >= MAX_PROBE_ROWS) break;
			try {
				const parsed = JSON.parse(t);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
				recs.push(parsed);
			} catch {
				throw new DataVoiceError("bad-data", "JSONL 行非法: " + t.slice(0, 60));
			}
		}
		return describeRecords(recs, tableId);
	}
	if (ext === "xlsx" || ext === "xls") return describeRecords((await readSheetRecords(file)).slice(0, MAX_PROBE_ROWS), tableId);
	if (ext === "parquet") return describeRecords(await readParquetRecords(file, MAX_PROBE_ROWS), tableId);
	throw new DataVoiceError("bad-table", "不支持的表扩展名: " + ext);
}
/** shared：root + tableId → 前 n 行（n 截断；上限 2000；n<=0 空）。CSV/TSV 值保持原样字符串。 */
async function sampleTableInRoot(root, _cfg, tableId, n) {
	if (!Number.isFinite(n) || n <= 0) return [];
	const limit = Math.min(Math.trunc(n), MAX_SAMPLE_ROWS$1);
	const file = await resolveTableFile(root, tableId);
	const ext = extOf(file);
	if (ext === "csv" || ext === "tsv") {
		const rows = parseDelimited(await readFile(file, "utf8"), ext === "tsv" ? "	" : ",");
		if (rows.length === 0) return [];
		const header = rows[0].map((h) => h.trim());
		return rows.slice(1, 1 + limit).map((r) => {
			const out = {};
			header.forEach((h, i) => {
				out[h] = r[i] ?? "";
			});
			return out;
		});
	}
	if (ext === "json") {
		const data = JSON.parse(await readFile(file, "utf8"));
		if (!Array.isArray(data)) throw new DataVoiceError("bad-data", "JSON 源须为对象数组: " + tableId);
		return data.filter((r) => r && typeof r === "object").slice(0, limit);
	}
	if (ext === "jsonl") {
		const out = [];
		for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
			const t = line.trim();
			if (!t) continue;
			if (out.length >= limit) break;
			out.push(JSON.parse(t));
		}
		return out;
	}
	if (ext === "xlsx" || ext === "xls") return (await readSheetRecords(file)).slice(0, limit);
	if (ext === "parquet") return (await readParquetRecords(file, limit)).slice(0, limit);
	throw new DataVoiceError("bad-table", "不支持的表扩展名: " + ext);
}
const localAdapter = {
	kind: "local",
	auth: "file-picker",
	prerequisites: [],
	listTables: (cfg) => listTablesInRoot(rootOf(cfg), cfg),
	describeSchema: (cfg, tableId) => describeTableInRoot(rootOf(cfg), cfg, tableId),
	sampleRows: (cfg, tableId, n) => sampleTableInRoot(rootOf(cfg), cfg, tableId, n)
};
// src/adapters/demo.ts
function demoRoot(cfg) {
	const custom = cfg?.params?.demoRoot;
	if (typeof custom === "string" && custom.trim() !== "") return custom;
	return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "demo");
}
const demoAdapter = {
	kind: "demo",
	auth: "none",
	prerequisites: [],
	listTables: (cfg) => listTablesInRoot(demoRoot(cfg), cfg),
	describeSchema: (cfg, tableId) => describeTableInRoot(demoRoot(cfg), cfg, tableId),
	sampleRows: (cfg, tableId, n) => sampleTableInRoot(demoRoot(cfg), cfg, tableId, n)
};
// src/adapters/sqlite.ts
const MAX_SAMPLE_ROWS = 2e3;
const TABLE_ID$1 = /^[A-Za-z0-9_.-]+$/;
function dbPathOf(cfg) {
	const p = cfg?.params?.dbPath;
	if (typeof p !== "string" || p.trim() === "") throw new DataVoiceError("missing-param", "sqlite 源缺 params.dbPath（本地 SQLite 文件路径）");
	return p;
}
/** 表名门禁：白名单 + 禁 ..；不过关一律 bad-table（含双引号注入）。 */
function checkTableId(tableId) {
	if (typeof tableId !== "string" || !TABLE_ID$1.test(tableId) || tableId.includes("..")) throw new DataVoiceError("bad-table", "tableId 不在白名单或含逃逸/注入字符: " + JSON.stringify(tableId));
	return tableId;
}
/** SQLite 标识符：双引号包裹，内部双引号翻倍（白名单下不可达，纵深防御）。 */
function ident(name) {
	return "\"" + name.split("\"").join("\"\"") + "\"";
}
/** 原生下推只读 SQL 查询（readOnly: true 原库连接，不采样截断，结果全部转为 lossless JSON 值）。 */
function runSqliteReadOnlyQuery(cfg, sql, maxRows = 500) {
	const clean = String(sql || "").trim().replace(/;+$/, "");
	return withDb(cfg, (db) => {
		return db.prepare(clean).all().slice(0, maxRows).map((r) => {
			const o = {};
			for (const [k, v] of Object.entries(r)) o[k] = typeof v === "bigint" ? Number(v) : v === void 0 ? null : v;
			return o;
		});
	});
}
/** 每次调用开→关一个只读连接（无共享状态；只读打开绝不建库/写库）。 */
function withDb(cfg, fn) {
	let db;
	try {
		db = new DatabaseSync(dbPathOf(cfg), { readOnly: true });
	} catch (error) {
		throw new DataVoiceError("bad-path", "SQLite 库打不开（路径不存在或不可读）: " + dbPathOf(cfg) + "（" + error.message + "）");
	}
	try {
		return fn(db);
	} finally {
		db.close();
	}
}
const sqliteAdapter = {
	kind: "sqlite",
	auth: "connection-params",
	prerequisites: [],
	async listTables(cfg) {
		return withDb(cfg, (db) => {
			return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => ({
				sourceId: cfg.id,
				tableId: String(r.name),
				displayName: String(r.name),
				tags: []
			}));
		});
	},
	async describeSchema(cfg, tableId) {
		const safe = checkTableId(tableId);
		return withDb(cfg, (db) => {
			const info = db.prepare("PRAGMA table_info(" + ident(safe) + ")").all();
			const probe = db.prepare("SELECT * FROM " + ident(safe) + " LIMIT 5").all();
			return {
				columns: info.map((c) => {
					const sample = probe.map((r) => r[c.name]).find((v) => v !== null && v !== void 0);
					return {
						name: c.name,
						type: c.type !== void 0 && c.type !== "" ? String(c.type) : "string",
						nullable: c.notnull === 0,
						...sample !== void 0 && sample !== null ? { sample: String(sample) } : {}
					};
				}),
				probedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
		});
	},
	async sampleRows(cfg, tableId, n) {
		if (!Number.isFinite(n) || n <= 0) return [];
		const safe = checkTableId(tableId);
		const limit = Math.min(Math.trunc(n), MAX_SAMPLE_ROWS);
		return withDb(cfg, (db) => {
			return db.prepare("SELECT * FROM " + ident(safe) + " LIMIT ?").all(limit).map((r) => {
				const out = {};
				for (const [k, v] of Object.entries(r)) out[k] = v instanceof Uint8Array ? null : v;
				return out;
			});
		});
	}
};
// src/adapters/pg.ts
const execFileP$7 = promisify(execFile);
const MAX_ROWS$2 = 2e3;
const TABLE_ID = /^[A-Za-z0-9_.-]+$/;
function findPsql() {
	const candidates = [];
	if (process.env.DATAVOICE_PSQL) candidates.push(process.env.DATAVOICE_PSQL);
	const home = homedir();
	const bundle = path.join(home, ".datavoice", "pg-bundle");
	candidates.push(path.join(bundle, "bin", "psql"));
	try {
		for (const sub of readdirSync(bundle)) candidates.push(path.join(bundle, sub, "bin", "psql"));
	} catch {}
	candidates.push("/usr/local/bin/psql", "/opt/homebrew/bin/psql", "/usr/bin/psql", "/usr/local/opt/postgresql@16/bin/psql", "/usr/local/opt/postgresql@15/bin/psql", "/usr/local/opt/postgresql@14/bin/psql", "/opt/homebrew/opt/postgresql@16/bin/psql", "/opt/homebrew/opt/postgresql@15/bin/psql");
	for (const c of candidates) try {
		accessSync(c, constants.X_OK);
		return c;
	} catch {}
	for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
		const p = path.join(dir, "psql");
		try {
			accessSync(p, constants.X_OK);
			return p;
		} catch {}
	}
	return null;
}
function pgCliScript() {
	try {
		const here = path.dirname(fileURLToPath(import.meta.url));
		const cand = path.resolve(here, "..", "scripts", "pg-cli.py");
		accessSync(cand, constants.R_OK);
		return cand;
	} catch {
		return path.join(homedir(), ".datavoice", "pg-cli.py");
	}
}
function runPythonStdin(args, sql, env, timeoutMs) {
	return new Promise((resolve, reject) => {
		const child = spawn("python3", args, {
			env,
			stdio: [
				"pipe",
				"pipe",
				"pipe"
			]
		});
		let out = "";
		let err = "";
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {}
		}, timeoutMs);
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr.on("data", (d) => {
			err += d;
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(out);
			else {
				const e = new Error(err.trim() || "python exit " + code);
				e.stderr = err;
				reject(e);
			}
		});
		try {
			child.stdin.end(sql, "utf8");
		} catch (e) {
			clearTimeout(timer);
			reject(e);
		}
	});
}
/** 统一 PG 查询：本机有 psql 用 psql（--csv / -At），没有则用随包 pg-cli.py（psycopg2）。 */
async function queryPg(conn, sql, mode, readOnly, timeoutMs = 3e4) {
	const psql = findPsql();
	const dataDir = process.env.DATAVOICE_DATA_DIR || path.join(homedir(), ".datavoice");
	const pyPath = [path.join(dataDir, "py-pg"), process.env.PYTHONPATH || ""].filter(Boolean).join(path.delimiter);
	const env = {
		...process.env,
		PGPASSWORD: conn.password,
		PYTHONPATH: pyPath,
		...readOnly ? { PGOPTIONS: "-c default_transaction_read_only=on" } : {}
	};
	try {
		if (psql) {
			const args = [
				"-X",
				"-w",
				"-h",
				conn.host,
				"-p",
				conn.port,
				"-U",
				conn.user,
				"-d",
				conn.database,
				"-v",
				"ON_ERROR_STOP=1",
				...mode === "csv" ? ["--csv"] : ["-A", "-t"],
				"-c",
				sql
			];
			const { stdout } = await execFileP$7(psql, args, {
				env: {
					...env,
					PGCONNECT_TIMEOUT: "5"
				},
				timeout: timeoutMs,
				maxBuffer: 33554432
			});
			return stdout;
		}
		const stdout = await runPythonStdin([
			pgCliScript(),
			"--host",
			conn.host,
			"--port",
			conn.port,
			"--user",
			conn.user,
			"--db",
			conn.database,
			"--mode",
			mode,
			...readOnly ? ["--readonly"] : [],
			"--max-rows",
			String(MAX_ROWS$2)
		], sql, env, timeoutMs);
		return mode === "csv" && !stdout.trim() ? " " : stdout;
	} catch (error) {
		const e = error;
		const detail = (e.stderr || e.message || "PG 查询失败").trim().split("\n")[0];
		throw new DataVoiceError("pg-error", "PostgreSQL 连接/查询失败: " + detail);
	}
}
function pgConnOf(cfg) {
	const p = cfg?.params || {};
	return {
		host: String(p.host || "127.0.0.1"),
		port: String(p.port || "5432"),
		user: String(p.user || p.username || process.env.USER || process.env.USERNAME || "postgres"),
		database: String(p.database || p.dbName || p.db || "postgres"),
		password: String(p.password || "")
	};
}
async function runPsql(conn, sql, csv = true, timeoutMs = 3e4) {
	return queryPg(conn, sql, csv ? "csv" : "plain", true, timeoutMs);
}
/** 解析 psql --csv 输出（RFC4180：双引号包裹、内部双引号翻倍、允许字段内换行）。 */
function parseCsv(text) {
	const rows = [];
	let row = [];
	let field = "";
	let inQ = false;
	let dirty = false;
	const s = text.replace(/\r\n/g, "\n");
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (inQ) {
			if (ch === "\"") {
				if (s[i + 1] === "\"") {
					field += "\"";
					i++;
				} else inQ = false;
			} else field += ch;
		} else if (ch === "\"" && field === "") {
			inQ = true;
			dirty = true;
		} else if (ch === ",") {
			row.push(dirty ? field : field === "" ? "" : field);
			field = "";
			dirty = false;
		} else if (ch === "\n") {
			if (field !== "" || row.length > 0 || dirty) {
				row.push(field);
				rows.push(row);
			}
			row = [];
			field = "";
			dirty = false;
		} else field += ch;
	}
	if (field !== "" || row.length > 0 || dirty) {
		row.push(field);
		rows.push(row);
	}
	if (rows.length === 0) return [];
	const header = rows[0];
	return rows.slice(1).map((r) => {
		const o = {};
		header.forEach((k, i) => {
			o[k] = r[i] === void 0 || r[i] === "" ? null : r[i];
		});
		return o;
	});
}
function identPart(name) {
	return "\"" + name.split("\"").join("\"\"") + "\"";
}
function fullIdent(tableId) {
	if (!TABLE_ID.test(tableId) || tableId.includes("..")) throw new DataVoiceError("bad-table", "tableId 不合法: " + JSON.stringify(tableId));
	return tableId.split(".").map(identPart).join(".");
}
function lit(s) {
	return "'" + s.replace(/'/g, "''") + "'";
}
const pgAdapter = {
	kind: "pg",
	auth: "connection-params",
	prerequisites: [{
		name: "psql 或 psycopg2",
		check: "psql --version",
		guide: "推荐安装 psql 客户端；若本机无 psql，插件自动使用 python3 + psycopg2（pip install psycopg2-binary）"
	}],
	async listTables(cfg) {
		return parseCsv(await runPsql(pgConnOf(cfg), "SELECT table_schema, table_name FROM information_schema.tables WHERE table_type='BASE TABLE' AND table_schema NOT IN ('pg_catalog','information_schema') ORDER BY table_schema, table_name")).map((r) => {
			const schema = String(r.table_schema || "public");
			const name = String(r.table_name || "");
			const tid = schema === "public" ? name : schema + "." + name;
			return {
				sourceId: cfg.id,
				tableId: tid,
				displayName: tid,
				tags: []
			};
		});
	},
	async describeSchema(cfg, tableId) {
		fullIdent(tableId);
		const parts = tableId.split(".");
		const table = parts[parts.length - 1];
		const sql = "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema=" + lit(parts.length > 1 ? parts[parts.length - 2] : "public") + " AND table_name=" + lit(table) + " ORDER BY ordinal_position";
		const conn = pgConnOf(cfg);
		const cols = parseCsv(await runPsql(conn, sql));
		let probe = [];
		try {
			probe = parseCsv(await runPsql(conn, "SELECT * FROM " + fullIdent(tableId) + " LIMIT 5"));
		} catch {
			probe = [];
		}
		return {
			columns: cols.map((c) => {
				const name = String(c.column_name);
				const sample = probe.map((r) => r[name]).find((v) => v !== null && v !== void 0);
				return {
					name,
					type: String(c.data_type || "text"),
					nullable: c.is_nullable !== "NO",
					...sample !== void 0 ? { sample: String(sample) } : {}
				};
			}),
			probedAt: (/* @__PURE__ */ new Date()).toISOString()
		};
	},
	async sampleRows(cfg, tableId, n) {
		if (!Number.isFinite(n) || n <= 0) return [];
		const limit = Math.min(Math.trunc(n), MAX_ROWS$2);
		return parseCsv(await runPsql(pgConnOf(cfg), "SELECT * FROM " + fullIdent(tableId) + " LIMIT " + limit)).map((r) => r);
	}
};
// src/http-curl.ts
function cfgEscape(v) {
	return v.split("\\").join("\\\\").split("\"").join("\\\"").split("\r").join("").split("\n").join("\\n");
}
async function curlJson(method, url, opts) {
	const lines = [];
	lines.push("url = \"" + cfgEscape(url) + "\"");
	lines.push("request = \"" + method.toUpperCase() + "\"");
	if (!!!(opts && opts.headers && Object.keys(opts.headers).some((k) => k.toLowerCase() === "content-type"))) lines.push("header = \"Content-Type: application/json; charset=utf-8\"");
	if (opts && opts.headers) for (const [k, v] of Object.entries(opts.headers)) lines.push("header = \"" + cfgEscape(k + ": " + v) + "\"");
	if (opts && opts.body !== void 0) {
		const bodyStr = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
		lines.push("data = \"" + cfgEscape(bodyStr) + "\"");
	}
	const conf = lines.join("\n") + "\n";
	const raw = await new Promise((resolve, reject) => {
		const child = spawn("curl", [
			"--config",
			"-",
			"--silent",
			"--show-error",
			"--location",
			"--retry",
			"2",
			"--retry-all-errors",
			"--max-time",
			String(opts && opts.timeoutSec || 25),
			"--write-out",
			"\n__HTTP_STATUS__%{http_code}"
		], { stdio: [
			"pipe",
			"pipe",
			"pipe"
		] });
		let out = "";
		const errChunks = [];
		child.stdout.on("data", (d) => {
			out += d.toString("utf8");
		});
		child.stderr.on("data", (d) => {
			errChunks.push(Buffer.from(d));
		});
		child.on("error", (e) => reject(new DataVoiceError("http-transport", "curl 启动失败: " + e.message)));
		child.on("close", (code) => {
			if (code !== 0) reject(new DataVoiceError("http-transport", "HTTPS 请求失败: " + Buffer.concat(errChunks).toString("utf8").slice(0, 160)));
			else resolve(out);
		});
		child.stdin.write(conf);
		child.stdin.end();
	});
	const idx = raw.lastIndexOf("__HTTP_STATUS__");
	const body = idx >= 0 ? raw.slice(0, Math.max(0, idx - 1)) : raw;
	const status = idx >= 0 ? Number(raw.slice(idx + 15).trim()) : 0;
	let data = body;
	try {
		data = JSON.parse(body);
	} catch {}
	return {
		status,
		data
	};
}
// src/credentials.ts
const GOOGLE_SCOPE_SHEETS = "https://www.googleapis.com/auth/spreadsheets.readonly";
const GOOGLE_SCOPE_BQ = "https://www.googleapis.com/auth/bigquery.readonly";
function tokenScopeText(v) {
	return typeof v === "string" ? v : Array.isArray(v) ? v.join(" ") : "";
}
function scopeHasSheets(sc) {
	return sc.includes("spreadsheets") || sc.includes("auth/drive");
}
function scopeHasBq(sc) {
	return sc.includes("bigquery") || sc.includes("cloud-platform");
}
const execFileP$6 = promisify(execFile);
let configuredDataDir = "";
function configureCredentials(dataDir) {
	configuredDataDir = dataDir;
}
function getCredentialsDataDir() {
	return configuredDataDir || path.join(homedir(), ".datavoice");
}
function getHiddenCredDir(dataDir) {
	return path.join(dataDir || getCredentialsDataDir(), "credentials");
}
async function ensureHiddenDir(dataDir) {
	const dir = getHiddenCredDir(dataDir);
	await mkdir(path.join(dir, "feishu"), {
		recursive: true,
		mode: 448
	});
	await mkdir(path.join(dir, "google"), {
		recursive: true,
		mode: 448
	});
	await chmod(dir, 448).catch(() => {});
	return dir;
}
async function writeSecretJson(filePath, data) {
	await mkdir(path.dirname(filePath), {
		recursive: true,
		mode: 448
	});
	await writeFile(filePath, JSON.stringify(data, null, 2), { mode: 384 });
	await chmod(filePath, 384).catch(() => {});
}
const MAIN_GOOGLE_ID = "google-account";
/** 统一收敛到隐藏目录下唯一的 Google OAuth 主凭据文件 google-account.json（原地更新、不再每次新建 goauth-* 文件） */
async function mergeAndSaveMainGoogle(dataDir, patch, setActive) {
	const hiddenDir = await ensureHiddenDir(dataDir);
	const gdir = path.join(hiddenDir, "google");
	const mainFile = path.join(gdir, "google-account.json");
	let old = {};
	try {
		old = JSON.parse(await readFile(mainFile, "utf8"));
	} catch {}
	const oldScopes = Array.isArray(old.scopes) ? old.scopes.map(String) : String(old.scopes || "").split(/\s+/).filter(Boolean);
	const addScopes = Array.isArray(patch.scopes) ? patch.scopes.map(String) : String(patch.scopes || "").split(/\s+/).filter(Boolean);
	const mergedScopes = Array.from(/* @__PURE__ */ new Set([...oldScopes, ...addScopes]));
	const rec = {
		...old,
		...patch,
		id: MAIN_GOOGLE_ID,
		kind: "oauth",
		client_id: String(patch.client_id || old.client_id || ""),
		client_secret: String(patch.client_secret || old.client_secret || ""),
		refresh_token: String(patch.refresh_token || old.refresh_token || ""),
		scopes: mergedScopes,
		label: "Google 授权（" + ([mergedScopes.some((s) => s.includes("spreadsheets")) ? "表格" : "", mergedScopes.some((s) => scopeHasBq(s)) ? "BigQuery" : ""].filter(Boolean).join(" + ") || "云端服务") + "）",
		updatedAt: (/* @__PURE__ */ new Date()).toISOString()
	};
	await writeSecretJson(mainFile, rec);
	if (setActive) await saveAuthSettings(dataDir, { googleOptionId: MAIN_GOOGLE_ID });
	try {
		for (const f of await readdir(gdir)) if (/^goauth-.*\.json$/.test(f)) await (await import("node:fs/promises")).unlink(path.join(gdir, f)).catch(() => {});
	} catch {}
	return rec;
}
async function migrateToSingleGoogleFile(dataDir) {
	const hiddenDir = await ensureHiddenDir(dataDir);
	const gdir = path.join(hiddenDir, "google");
	try {
		const settings = await loadAuthSettings(dataDir);
		const files = (await readdir(gdir)).filter((f) => /^goauth-.*\.json$/.test(f));
		if (!files.length) return;
		let seedFile = files.find((f) => "google/" + f && settings.googleOptionId && f === settings.googleOptionId + ".json") || files[0];
		const mergeAll = {};
		const allScopes = [];
		for (const f of files) try {
			const rec = JSON.parse(await readFile(path.join(gdir, f), "utf8"));
			if (f === seedFile) Object.assign(mergeAll, rec);
			const sc = Array.isArray(rec.scopes) ? rec.scopes.map(String) : String(rec.scopes || "").split(/\s+/).filter(Boolean);
			for (const s of sc) if (!allScopes.includes(s)) allScopes.push(s);
		} catch {}
		if (!(settings.googleOptionId ? files.some((f) => f === settings.googleOptionId + ".json") : false)) await writeSecretJson(path.join(gdir, "google-account.json"), {
			...mergeAll,
			id: MAIN_GOOGLE_ID,
			kind: "oauth",
			scopes: allScopes
		});
		else {
			await mergeAndSaveMainGoogle(dataDir, {
				...mergeAll,
				scopes: allScopes
			}, true);
			return;
		}
		for (const f of files) await (await import("node:fs/promises")).unlink(path.join(gdir, f)).catch(() => {});
	} catch {}
}
/** 为 BigQuery 等场景按 Google 邮箱保存/更新 OAuth 凭据：同一邮箱原地更新已有文件；新邮箱才新建 gacc-<hex>.json（互不覆盖） */
async function upsertGoogleCredentialByEmail(dataDir, email, patch) {
	const hiddenDir = await ensureHiddenDir(dataDir);
	const gdir = path.join(hiddenDir, "google");
	const em = String(email || "").trim().toLowerCase();
	let foundId = "";
	try {
		const files = (await readdir(gdir)).filter((f) => f.endsWith(".json"));
		for (const f of files) try {
			const rec = JSON.parse(await readFile(path.join(gdir, f), "utf8"));
			const recEmail = String(rec.email || "").trim().toLowerCase();
			if (em && recEmail === em) {
				foundId = String(rec.id || f.replace(".json", ""));
				break;
			}
		} catch {}
	} catch {}
	if (foundId === "google-account") {
		await mergeAndSaveMainGoogle(dataDir, {
			...patch,
			email: email || void 0,
			label: email ? "Google 账号 · " + email : patch.label
		}, false);
		return {
			id: MAIN_GOOGLE_ID,
			createdNew: false
		};
	}
	const id = foundId || "gacc-" + Math.random().toString(16).slice(2, 8);
	const file = path.join(gdir, id + ".json");
	let old = {};
	try {
		old = JSON.parse(await readFile(file, "utf8"));
	} catch {}
	const oldScopes = Array.isArray(old.scopes) ? old.scopes.map(String) : String(old.scopes || "").split(" ").filter(Boolean);
	const newScopes = Array.isArray(patch.scopes) ? patch.scopes.map(String) : [];
	const scopes = Array.from(/* @__PURE__ */ new Set([...oldScopes, ...newScopes]));
	await writeSecretJson(file, {
		...old,
		...patch,
		id,
		kind: "oauth",
		email: email || old.email || "",
		label: "Google 账号 · " + (email || old.email || id),
		client_id: String(patch.client_id || old.client_id || ""),
		client_secret: String(patch.client_secret || old.client_secret || ""),
		refresh_token: String(patch.refresh_token || old.refresh_token || ""),
		scopes,
		updatedAt: (/* @__PURE__ */ new Date()).toISOString()
	});
	return {
		id,
		createdNew: !foundId
	};
}
function maskSecret(v) {
	const s = String(v || "").trim();
	if (!s) return "";
	if (s.length <= 8) return "****";
	return s.slice(0, 6) + "…" + s.slice(-4);
}
function parseDotenvText(text) {
	const out = {};
	for (const rawLine of String(text).split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
		if (!m) continue;
		let val = m[2].trim();
		if (val.startsWith("\"") && val.endsWith("\"") || val.startsWith("'") && val.endsWith("'")) val = val.slice(1, -1);
		else {
			const hash = val.indexOf(" #");
			if (hash >= 0) val = val.slice(0, hash).trim();
		}
		out[m[1]] = val;
	}
	return out;
}
function readCredentialFileSync(filePath) {
	const p = String(filePath || "").trim();
	if (!p || !existsSync(p)) throw new DataVoiceError("cred-file-missing", "凭据文件不存在：" + (p || "(空路径)"));
	const text = readFileSync(p, "utf8");
	const trimmed = text.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) try {
		return JSON.parse(trimmed);
	} catch {
		throw new DataVoiceError("cred-file-parse", "凭据文件不是合法 JSON：" + p);
	}
	return parseDotenvText(text);
}
/** 按点路径取嵌套值（如 installed.client_id 或 FEISHU_APP_SECRET）；找不到时大小写不敏感兜底 */
function extractByKeyPath(obj, pathExpr) {
	const expr = String(pathExpr || "").trim();
	if (!expr) return obj;
	const parts = expr.split(".").map((s) => s.trim()).filter(Boolean);
	let cur = obj;
	for (const key of parts) {
		if (cur === null || cur === void 0 || typeof cur !== "object") return void 0;
		const rec = cur;
		if (Object.prototype.hasOwnProperty.call(rec, key)) {
			cur = rec[key];
			continue;
		}
		const lower = key.toLowerCase();
		const alt = Object.keys(rec).find((k) => k.toLowerCase() === lower);
		cur = alt !== void 0 ? rec[alt] : void 0;
	}
	return cur;
}
function firstStr(...vals) {
	for (const v of vals) {
		if (typeof v === "string" && v.trim()) return v.trim();
		if (typeof v === "number") return String(v);
	}
	return "";
}
function extractFeishuFromObj(obj, km) {
	const appId = firstStr(km?.appId ? extractByKeyPath(obj, km.appId) : "", extractByKeyPath(obj, "app_id"), extractByKeyPath(obj, "appId"), obj.FEISHU_APP_ID, obj.LARK_APP_ID);
	const appSecret = firstStr(km?.appSecret ? extractByKeyPath(obj, km.appSecret) : "", extractByKeyPath(obj, "app_secret"), extractByKeyPath(obj, "appSecret"), obj.FEISHU_APP_SECRET, obj.LARK_APP_SECRET);
	const brand = String(obj.brand || "feishu");
	if (!appId || !appSecret) throw new DataVoiceError("cred-field-missing", "未能从该文件解析出 AppID 与 App Secret（可用「键名提取」手动指定路径）");
	return {
		appId,
		appSecret,
		brand
	};
}
function extractGoogleFromObj(obj, km) {
	const nested = obj.installed || obj.web || obj;
	if (obj.type === "service_account" || obj.private_key && obj.client_email || km?.privateKey) {
		const private_key = firstStr(km?.privateKey ? extractByKeyPath(obj, km.privateKey) : "", obj.private_key, obj.privateKey);
		const client_email = firstStr(km?.clientEmail ? extractByKeyPath(obj, km.clientEmail) : "", obj.client_email);
		if (!private_key || !client_email) throw new DataVoiceError("cred-field-missing", "服务账号文件缺 private_key 或 client_email");
		return {
			kind: "service_account",
			type: "service_account",
			private_key,
			client_email
		};
	}
	const client_id = firstStr(km?.clientId ? extractByKeyPath(obj, km.clientId) : "", nested.client_id, obj.client_id, obj.GOOGLE_OAUTH_CLIENT_ID);
	const client_secret = firstStr(km?.clientSecret ? extractByKeyPath(obj, km.clientSecret) : "", nested.client_secret, obj.client_secret, obj.GOOGLE_OAUTH_CLIENT_SECRET);
	const refresh_token = firstStr(km?.refreshToken ? extractByKeyPath(obj, km.refreshToken) : "", obj.refresh_token, obj.refreshToken);
	const access_token = firstStr(km?.accessToken ? extractByKeyPath(obj, km.accessToken) : "", obj.access_token, obj.token, obj.accessToken);
	const apiKey = firstStr(km?.apiKey ? extractByKeyPath(obj, km.apiKey) : "", obj.apiKey, obj.api_key, obj.GOOGLE_API_KEY);
	if (refresh_token && client_id && client_secret) return {
		kind: "oauth",
		client_id,
		client_secret,
		refresh_token
	};
	if (access_token) return {
		kind: "access-token",
		access_token
	};
	if (apiKey) return {
		kind: "api-key",
		apiKey
	};
	if (client_id && client_secret) return {
		kind: "oauth-client",
		client_id,
		client_secret
	};
	throw new DataVoiceError("cred-field-missing", "未能从该文件解析出 Google token / refresh_token / API Key（可用「键名提取」指定字段路径）");
}
const RC_FILES = [
	".zshenv",
	".zshrc",
	".zprofile",
	".bashrc",
	".bash_profile",
	".profile"
];
function readShellEnv() {
	const vars = {};
	const sources = {};
	const home = homedir();
	for (const name of RC_FILES) {
		const file = path.join(home, name);
		if (!existsSync(file)) continue;
		try {
			const envLike = { ...vars };
			const parsed = parseDotenvText(readFileSync(file, "utf8"));
			for (const [k, rawV] of Object.entries(parsed)) {
				vars[k] = rawV.replace(/\$\{([A-Z0-9_]+)\}|\$([A-Z0-9_]+)/g, (_m, a, b) => String(envLike[a || b] ?? process.env[a || b] ?? ""));
				sources[k] = "~/" + name;
			}
		} catch {}
	}
	for (const [k, v] of Object.entries(process.env)) if (typeof v === "string" && !vars[k]) {
		vars[k] = v;
		sources[k] = "进程环境变量";
	}
	return {
		vars,
		sources
	};
}
async function readExternalRefs(dir) {
	try {
		const j = JSON.parse(await readFile(path.join(dir, "external-refs.json"), "utf8"));
		return Array.isArray(j.refs) ? j.refs : [];
	} catch {
		return [];
	}
}
async function saveExternalRef(dataDir, ref) {
	const dir = await ensureHiddenDir(dataDir);
	const next = (await readExternalRefs(dir)).filter((x) => x.id !== ref.id).concat([ref]);
	await writeSecretJson(path.join(dir, "external-refs.json"), { refs: next });
}
async function loadAuthSettings(dataDir) {
	try {
		return JSON.parse(await readFile(path.join(getHiddenCredDir(dataDir), "settings.json"), "utf8"));
	} catch {
		return {};
	}
}
async function saveAuthSettings(dataDir, patch) {
	const next = {
		...await loadAuthSettings(dataDir),
		...patch,
		updatedAt: (/* @__PURE__ */ new Date()).toISOString()
	};
	await writeSecretJson(path.join(getHiddenCredDir(dataDir), "settings.json"), next);
	return next;
}
let cachedProfiles = null;
async function listLarkProfiles(force = false) {
	if (!force && cachedProfiles && Date.now() - cachedProfiles.at < 2e4) return cachedProfiles.list;
	try {
		const { stdout } = await execFileP$6("lark-cli", ["profile", "list"], {
			timeout: 1e4,
			maxBuffer: 4194304
		});
		const arr = JSON.parse(stdout);
		const list = Array.isArray(arr) ? arr : Array.isArray(arr?.profiles) ? arr.profiles : [];
		cachedProfiles = {
			at: Date.now(),
			list
		};
		return list;
	} catch {
		return cachedProfiles ? cachedProfiles.list : [];
	}
}
function hasCli(bin) {
	const dirs = String(process.env.PATH || "").split(path.delimiter);
	for (const d of dirs) if (d && existsSync(path.join(d, bin))) return true;
	const extra = [
		"/usr/local/bin",
		"/opt/homebrew/bin",
		path.join(homedir(), ".npm-global/bin")
	];
	for (const d of extra) if (existsSync(path.join(d, bin))) return true;
	return false;
}
async function discoverCredentials(dataDir, force = false) {
	const hiddenDir = await ensureHiddenDir(dataDir);
	const settings = await loadAuthSettings(dataDir);
	const env = readShellEnv();
	const feishu = [];
	const google = [];
	try {
		for (const f of (await readdir(path.join(hiddenDir, "feishu"))).filter((x) => x.endsWith(".json")).sort()) try {
			const rec = JSON.parse(await readFile(path.join(hiddenDir, "feishu", f), "utf8"));
			if (rec && rec.appId && rec.appSecret) feishu.push({
				id: String(rec.id || f.replace(".json", "")),
				label: String(rec.label || "自建凭据 " + maskSecret(rec.appId)),
				category: "hidden-app",
				categoryLabel: "插件凭据库",
				maskedAppId: maskSecret(rec.appId),
				sourceDetail: "插件隐藏目录 · 权限 0600"
			});
		} catch {}
		for (const f of (await readdir(path.join(hiddenDir, "google"))).filter((x) => x.endsWith(".json")).sort()) try {
			const rec = JSON.parse(await readFile(path.join(hiddenDir, "google", f), "utf8"));
			const id = String(rec.id || f.replace(".json", ""));
			if (rec.kind === "oauth" || rec.refresh_token && rec.client_id) {
				const sc = rec.scopes ? Array.isArray(rec.scopes) ? rec.scopes.join(" ") : String(rec.scopes) : "";
				google.push({
					id,
					label: id === "google-account" ? "我的 Google 账号授权" + (sc.includes("spreadsheets") || scopeHasBq(sc) ? " · " + (sc.includes("spreadsheets") ? "表格" : "") + (scopeHasBq(sc) ? (sc.includes("spreadsheets") ? " + " : "") + "BigQuery" : "") : "") : String(rec.label || "插件内 Google OAuth"),
					category: "hidden-oauth",
					categoryLabel: "插件凭据库 · 统一 Google 凭据",
					sourceDetail: "插件隐藏目录 · 原地更新单文件 · 自动刷新 token",
					scopes: sc || void 0,
					hasSheetsScope: sc ? scopeHasSheets(sc) : void 0
				});
			} else if (rec.kind === "oauth-client" || rec.client_id && rec.client_secret && !rec.refresh_token) google.push({
				id,
				label: String(rec.label || "OAuth 客户端配置"),
				category: "oauth-client",
				categoryLabel: "OAuth 客户端（待授权）",
				sourceDetail: "插件隐藏目录 · 需一键授权获取 token"
			});
			else if (rec.kind === "service_account" || rec.client_email) google.push({
				id,
				label: String(rec.label || "服务账号 " + rec.client_email),
				category: "service-account",
				categoryLabel: "插件凭据库 · 服务账号",
				sourceDetail: "服务账号 JSON（需将表格分享给该邮箱）",
				clientEmail: String(rec.client_email || "")
			});
			else if (rec.kind === "api-key" || rec.apiKey) google.push({
				id,
				label: String(rec.label || "API Key " + maskSecret(rec.apiKey)),
				category: "api-key",
				categoryLabel: "插件凭据库 · API Key",
				sourceDetail: "API Key（适合公开表格或已启用 Sheets API 的项目）"
			});
			else if (rec.access_token) google.push({
				id,
				label: String(rec.label || "Access Token " + maskSecret(rec.access_token)),
				category: "access-token",
				categoryLabel: "插件凭据库 · Token",
				sourceDetail: "直接保存的 Access Token"
			});
		} catch {}
	} catch {}
	const refs = await readExternalRefs(hiddenDir);
	for (const r of refs) {
		const exists = existsSync(r.filePath);
		if (r.platform === "feishu") feishu.push({
			id: r.id,
			label: r.label || "外部文件 " + path.basename(r.filePath),
			category: "external-app",
			categoryLabel: r.mode === "reference" ? "引用外部文件" : "已导入外部文件",
			maskedAppId: exists ? "读取文件内 AppID" : "文件不存在",
			sourceDetail: r.filePath
		});
		else google.push({
			id: r.id,
			label: r.label || "外部文件 " + path.basename(r.filePath),
			category: "external-file",
			categoryLabel: r.mode === "reference" ? "引用外部文件" : "已导入外部文件",
			sourceDetail: r.filePath + (exists ? "" : "（文件不存在）"),
			filePath: r.filePath
		});
	}
	const profiles = await listLarkProfiles(force);
	for (const p of profiles) {
		const name = String(p.name || p.appId || "");
		const appId = String(p.appId || name);
		const userStr = p.user ? "用户：" + p.user : "";
		const tokStr = p.tokenStatus ? "token: " + p.tokenStatus : "";
		feishu.push({
			id: "lark-profile:" + name,
			label: String(p.label || name) + (p.active ? "（当前 lark-cli 默认）" : ""),
			category: "lark-profile",
			categoryLabel: "lark-cli profile",
			maskedAppId: maskSecret(appId),
			sourceDetail: [userStr, tokStr].filter(Boolean).join(" · ") || "lark-cli profile",
			profileName: name
		});
	}
	try {
		const cfg = JSON.parse(await readFile(path.join(homedir(), ".lark-cli", "config.json"), "utf8"));
		for (const app of Array.isArray(cfg.apps) ? cfg.apps : []) {
			const appId = String(app.appId || app.app_id || "");
			const pname = String(app.name || appId);
			if (appId && !feishu.some((x) => x.id === "lark-profile:" + pname)) feishu.push({
				id: "lark-profile:" + pname,
				label: pname,
				category: "lark-profile",
				categoryLabel: "lark-cli 应用配置",
				maskedAppId: maskSecret(appId),
				sourceDetail: "~/.lark-cli/config.json",
				profileName: pname
			});
		}
	} catch {}
	const gwsDir = path.join(homedir(), ".config", "gws");
	const gwsCandidates = [path.join(gwsDir, "token.json"), path.join(gwsDir, "credentials.json")];
	const seenRefresh = /* @__PURE__ */ new Set();
	for (const gf of gwsCandidates) {
		if (!existsSync(gf)) continue;
		try {
			const j = JSON.parse(await readFile(gf, "utf8"));
			const fpKey = String(j.refresh_token || "") || gf;
			if (seenRefresh.has(fpKey)) continue;
			seenRefresh.add(fpKey);
			const sc = String(j.scope || j.scopes || "");
			google.push({
				id: "gws-file:" + path.basename(gf, ".json"),
				label: "gws 本地授权（" + path.basename(gf) + "）",
				category: "gws-file",
				categoryLabel: "gws 已有授权",
				sourceDetail: gf,
				scopes: sc || void 0,
				hasSheetsScope: sc ? sc.includes("spreadsheets") : false
			});
		} catch {}
	}
	if (existsSync(path.join(gwsDir, "client_secret.json"))) {}
	const feiIdKey = env.vars.FEISHU_APP_ID ? "FEISHU_APP_ID" : env.vars.LARK_APP_ID ? "LARK_APP_ID" : "";
	if (feiIdKey) {
		const secKey = env.vars.FEISHU_APP_SECRET ? "FEISHU_APP_SECRET" : env.vars.LARK_APP_SECRET ? "LARK_APP_SECRET" : "";
		if (secKey) {
			const appId = env.vars[feiIdKey];
			const src = env.sources[feiIdKey] || "环境变量";
			feishu.push({
				id: "env-app:" + feiIdKey,
				label: "环境变量 AppID（" + maskSecret(appId) + "）",
				category: "env-app",
				categoryLabel: src + " 环境变量",
				maskedAppId: maskSecret(appId),
				sourceDetail: src + " 中的 " + feiIdKey + " / " + secKey
			});
		}
	}
	const gcloudAdc = path.join(homedir(), ".config", "gcloud", "application_default_credentials.json");
	if (existsSync(gcloudAdc)) google.push({
		id: "gcloud-adc:default",
		label: "gcloud 默认应用凭证（ADC）",
		category: "gcloud-file",
		categoryLabel: "gcloud ADC 文件",
		sourceDetail: gcloudAdc + "（其默认 scope 不含 Sheets，选中可读性以测试为准）",
		filePath: gcloudAdc,
		hasSheetsScope: false
	});
	const googleCredsPath = env.vars.GOOGLE_APPLICATION_CREDENTIALS;
	if (googleCredsPath && existsSync(googleCredsPath)) google.push({
		id: "env-file:GAPC",
		label: "环境变量指定的 Google 凭据文件",
		category: "env-file",
		categoryLabel: "GOOGLE_APPLICATION_CREDENTIALS",
		sourceDetail: googleCredsPath,
		filePath: googleCredsPath
	});
	for (const key of [
		"GSHEETS_API_KEY",
		"GOOGLE_SHEETS_API_KEY",
		"GOOGLE_API_KEY",
		"GOOGLE_GENERATIVE_AI_API_KEY"
	]) if (env.vars[key] && !google.some((g) => g.id === "env-apikey:" + key)) google.push({
		id: "env-apikey:" + key,
		label: "环境变量 API Key（" + maskSecret(env.vars[key]) + "）",
		category: "env-apikey",
		categoryLabel: "环境变量 API Key",
		sourceDetail: (env.sources[key] || "环境变量") + " · " + key
	});
	const hasLark = hasCli("lark-cli");
	const hasGws = hasCli("gws");
	let activeFeishuId = settings.feishuOptionId && feishu.some((f) => f.id === settings.feishuOptionId) ? settings.feishuOptionId : "";
	if (!activeFeishuId) activeFeishuId = feishu.find((f) => f.category === "lark-profile" && f.label.includes("当前 lark-cli 默认"))?.id || feishu.find((f) => f.category === "lark-profile")?.id || "";
	let activeGoogleId = settings.googleOptionId && google.some((g) => g.id === settings.googleOptionId) ? settings.googleOptionId : "";
	if (!activeGoogleId) {
		const hiddenSheets = google.find((g) => g.id === "google-account") || google.find((g) => g.hasSheetsScope === true && g.category.startsWith("hidden"));
		activeGoogleId = hiddenSheets ? hiddenSheets.id : google.find((g) => g.category === "gws-file")?.id || "";
	}
	let googleOAuthClient = null;
	if (env.vars.GOOGLE_OAUTH_CLIENT_ID && env.vars.GOOGLE_OAUTH_CLIENT_SECRET) googleOAuthClient = {
		clientIdMasked: maskSecret(env.vars.GOOGLE_OAUTH_CLIENT_ID),
		source: env.sources.GOOGLE_OAUTH_CLIENT_ID || "环境变量"
	};
	else if (existsSync(path.join(gwsDir, "client_secret.json"))) try {
		const cs = JSON.parse(await readFile(path.join(gwsDir, "client_secret.json"), "utf8"));
		const cid = (cs.installed || cs.web || cs).client_id;
		if (cid) googleOAuthClient = {
			clientIdMasked: maskSecret(String(cid)),
			source: "~/.config/gws/client_secret.json"
		};
	} catch {}
	else if (existsSync(gcloudAdc)) try {
		const ad = JSON.parse(await readFile(gcloudAdc, "utf8"));
		if (ad.client_id && ad.client_secret) googleOAuthClient = {
			clientIdMasked: maskSecret(String(ad.client_id)),
			source: "gcloud ADC 客户端"
		};
	} catch {}
	return {
		feishu,
		google,
		activeFeishuId,
		activeGoogleId,
		hiddenDir,
		googleOAuthClient,
		hasGwsCli: hasGws,
		hasLarkCli: hasLark
	};
}
async function resolveFeishuAuth(dataDir, optionId) {
	const settings = await loadAuthSettings(dataDir);
	const id = optionId !== void 0 ? optionId : settings.feishuOptionId;
	if (!id) return { mode: "default-cli" };
	const hiddenDir = getHiddenCredDir(dataDir);
	if (id.startsWith("lark-profile:")) return {
		mode: "profile",
		profileName: id.slice(13)
	};
	if (id.startsWith("env-app:")) {
		const env = readShellEnv();
		const idKey = env.vars[id.slice(8)] ? id.slice(8) : "FEISHU_APP_ID";
		const appId = env.vars[idKey];
		const appSecret = env.vars.FEISHU_APP_SECRET || env.vars.LARK_APP_SECRET;
		if (appId && appSecret) return {
			mode: "app",
			appId,
			appSecret,
			brand: "feishu"
		};
	}
	const f = path.join(hiddenDir, "feishu", id.replace(/[^A-Za-z0-9_-]/g, "") + ".json");
	if (existsSync(f)) {
		const rec = JSON.parse(await readFile(f, "utf8"));
		if (rec.appId && rec.appSecret) return {
			mode: "app",
			appId: rec.appId,
			appSecret: rec.appSecret,
			brand: rec.brand || "feishu"
		};
	}
	const ref = (await readExternalRefs(hiddenDir)).find((r) => r.id === id);
	if (ref) {
		const fe = extractFeishuFromObj(readCredentialFileSync(ref.filePath), ref.keyMap);
		return {
			mode: "app",
			appId: fe.appId,
			appSecret: fe.appSecret,
			brand: fe.brand
		};
	}
	return { mode: "default-cli" };
}
async function resolveGoogleAuth(dataDir, optionId) {
	const settings = await loadAuthSettings(dataDir);
	const id = optionId !== void 0 ? optionId : settings.googleOptionId;
	const hiddenDir = getHiddenCredDir(dataDir);
	const env = readShellEnv();
	const buildFromExtracted = (ex, suffix) => {
		if (ex.kind === "api-key" && ex.apiKey) return {
			mode: "api-key",
			apiKey: ex.apiKey
		};
		if (ex.kind === "access-token" && ex.access_token) return {
			mode: "access-token",
			accessToken: ex.access_token
		};
		if (ex.kind === "oauth" && ex.client_id && ex.client_secret && ex.refresh_token) return {
			mode: "oauth",
			clientId: ex.client_id,
			clientSecret: ex.client_secret,
			refreshToken: ex.refresh_token,
			optionId: suffix
		};
		if (ex.kind === "service_account" && ex.client_email && ex.private_key) return {
			mode: "service_account",
			clientEmail: ex.client_email,
			privateKey: ex.private_key
		};
		if (ex.client_id && ex.client_secret) return {
			mode: "oauth-client-only",
			clientId: ex.client_id,
			clientSecret: ex.client_secret
		};
		return { mode: "default" };
	};
	if (id) {
		const f = path.join(hiddenDir, "google", id.replace(/[^A-Za-z0-9_-]/g, "") + ".json");
		if (existsSync(f) && !id.startsWith("gws-file:")) {
			const rec = JSON.parse(await readFile(f, "utf8"));
			if (rec.kind === "oauth" && rec.refresh_token) return {
				mode: "oauth",
				clientId: rec.client_id,
				clientSecret: rec.client_secret,
				refreshToken: rec.refresh_token,
				optionId: id,
				hiddenFile: f
			};
			return buildFromExtracted({
				kind: rec.kind,
				access_token: rec.access_token,
				apiKey: rec.apiKey,
				private_key: rec.private_key,
				client_email: rec.client_email,
				client_id: rec.client_id,
				client_secret: rec.client_secret,
				refresh_token: rec.refresh_token
			}, id);
		}
		if (id.startsWith("gws-file:")) {
			const name = id.slice(9);
			const gf = path.join(homedir(), ".config", "gws", name + ".json");
			if (existsSync(gf)) {
				const j = JSON.parse(await readFile(gf, "utf8"));
				const csPath = path.join(homedir(), ".config", "gws", "client_secret.json");
				const cs = existsSync(csPath) ? JSON.parse(await readFile(csPath, "utf8")) : {};
				const nested = cs.installed || cs.web || {};
				return buildFromExtracted({
					kind: "oauth",
					client_id: j.client_id || nested.client_id,
					client_secret: j.client_secret || nested.client_secret,
					refresh_token: j.refresh_token
				}, id);
			}
		}
		if (id.startsWith("env-apikey:")) {
			const k = id.slice(11);
			if (env.vars[k]) return {
				mode: "api-key",
				apiKey: env.vars[k]
			};
		}
		if (id === "gcloud-adc:default") {
			const p = path.join(homedir(), ".config", "gcloud", "application_default_credentials.json");
			if (existsSync(p)) return buildFromExtracted(extractGoogleFromObj(readCredentialFileSync(p)), id);
		}
		if (id === "env-file:GAPC" && env.vars.GOOGLE_APPLICATION_CREDENTIALS) return buildFromExtracted(extractGoogleFromObj(readCredentialFileSync(env.vars.GOOGLE_APPLICATION_CREDENTIALS)), id);
		const ref = (await readExternalRefs(hiddenDir)).find((r) => r.id === id);
		if (ref) return buildFromExtracted(extractGoogleFromObj(readCredentialFileSync(ref.filePath), ref.keyMap), id);
	}
	if (!id) try {
		for (const fn of (await readdir(path.join(hiddenDir, "google"))).filter((x) => x.endsWith(".json"))) {
			const rec = JSON.parse(await readFile(path.join(hiddenDir, "google", fn), "utf8"));
			const sc = Array.isArray(rec.scopes) ? rec.scopes.join(" ") : String(rec.scopes || "");
			if (rec.refresh_token && sc.includes("spreadsheets")) return {
				mode: "oauth",
				clientId: rec.client_id,
				clientSecret: rec.client_secret,
				refreshToken: rec.refresh_token,
				optionId: rec.id,
				hiddenFile: path.join(hiddenDir, "google", fn)
			};
		}
	} catch {}
	return { mode: "default" };
}
const tokenCache = /* @__PURE__ */ new Map();
const feishuTokenCache = /* @__PURE__ */ new Map();
function clearTokenCaches() {
	tokenCache.clear();
	feishuTokenCache.clear();
}
async function getGoogleAccessToken(dataDir, optionId) {
	const auth = await resolveGoogleAuth(dataDir, optionId);
	if (auth.mode === "api-key") return {
		apiKey: auth.apiKey,
		modeLabel: "API Key"
	};
	if (auth.mode === "access-token") return {
		accessToken: auth.accessToken,
		modeLabel: "Access Token"
	};
	if (auth.mode === "oauth") {
		const cached = tokenCache.get("g:" + auth.optionId);
		if (cached && cached.expiresAt > Date.now() + 3e4) return {
			accessToken: cached.accessToken,
			scope: cached.scope,
			modeLabel: "OAuth"
		};
		const cr = await curlJson("POST", "https://oauth2.googleapis.com/token", {
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				client_id: auth.clientId,
				client_secret: auth.clientSecret,
				refresh_token: auth.refreshToken
			}).toString(),
			timeoutSec: 20
		});
		const j = cr.data || {};
		if (cr.status < 200 || cr.status >= 300 || !j.access_token) {
			const errMsg = typeof j.error === "object" && j.error ? j.error.message || JSON.stringify(j.error) : j.error_description || j.error || "";
			throw new DataVoiceError("gws-auth", "Google refresh_token 换取 access_token 失败（HTTP " + cr.status + "）：" + String(errMsg).slice(0, 140) + "。请重新授权 Google 凭据。");
		}
		const expiresAt = Date.now() + Number(j.expires_in || 3600) * 1e3;
		tokenCache.set("g:" + auth.optionId, {
			accessToken: j.access_token,
			expiresAt,
			scope: String(j.scope || "")
		});
		if (auth.hiddenFile) try {
			const rec = JSON.parse(await readFile(auth.hiddenFile, "utf8"));
			rec.access_token = j.access_token;
			rec.expiry_date = expiresAt;
			if (j.scope) rec.scopes = j.scope.split(" ");
			await writeSecretJson(auth.hiddenFile, rec);
		} catch {}
		return {
			accessToken: j.access_token,
			scope: String(j.scope || ""),
			modeLabel: "OAuth"
		};
	}
	if (auth.mode === "service_account") {
		const now = Math.floor(Date.now() / 1e3);
		const header = Buffer.from(JSON.stringify({
			alg: "RS256",
			typ: "JWT"
		})).toString("base64url");
		const scope = "https://www.googleapis.com/auth/spreadsheets.readonly";
		const claim = Buffer.from(JSON.stringify({
			iss: auth.clientEmail,
			scope,
			aud: "https://oauth2.googleapis.com/token",
			iat: now,
			exp: now + 3600
		})).toString("base64url");
		const sig = crypto.sign("RSA-SHA256", Buffer.from(header + "." + claim), auth.privateKey.replace(/\\n/g, "\n")).toString("base64url");
		const assertion = header + "." + claim + "." + sig;
		const cr = await curlJson("POST", "https://oauth2.googleapis.com/token", {
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
				assertion
			}).toString(),
			timeoutSec: 20
		});
		const j = cr.data || {};
		if (cr.status < 200 || cr.status >= 300 || !j.access_token) throw new DataVoiceError("gws-auth", "服务账号换取 token 失败：" + String(j.error_description || j.error || "").slice(0, 140));
		tokenCache.set("g:sa:" + auth.clientEmail, {
			accessToken: j.access_token,
			expiresAt: Date.now() + 35e5,
			scope
		});
		return {
			accessToken: j.access_token,
			scope,
			modeLabel: "服务账号"
		};
	}
	return { modeLabel: "未配置" };
}
async function exchangeGoogleCode(clientId, clientSecret, code, redirectUri) {
	const cr = await curlJson("POST", "https://oauth2.googleapis.com/token", {
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			code,
			client_id: clientId,
			client_secret: clientSecret,
			redirect_uri: redirectUri,
			grant_type: "authorization_code"
		}).toString(),
		timeoutSec: 20
	});
	if (cr.status < 200 || cr.status >= 300 || !(cr.data && cr.data.access_token)) throw new DataVoiceError("gws-auth", "换取 Google token 失败：" + String(cr.data && (cr.data.error_description || cr.data.error) || "HTTP " + cr.status).slice(0, 140));
	return cr.data;
}
async function getFeishuTenantToken(appId, appSecret, brand = "feishu") {
	const ck = appId + ":" + brand;
	const hit = feishuTokenCache.get(ck);
	if (hit && hit.expiresAt > Date.now() + 3e4) return hit.token;
	const resp = await fetch((brand === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn") + "/open-apis/auth/v3/tenant_access_token/internal", {
		method: "POST",
		headers: { "Content-Type": "application/json; charset=utf-8" },
		body: JSON.stringify({
			app_id: appId,
			app_secret: appSecret
		}),
		signal: AbortSignal.timeout(12e3)
	});
	const j = await resp.json().catch(() => ({}));
	if (!resp.ok || j.code !== 0 || !j.tenant_access_token) throw new DataVoiceError("lark-auth", "该 AppID/Secret 获取飞书 tenant_access_token 失败（code=" + (j.code ?? resp.status) + "：" + String(j.msg || "请核对 AppID 与 Secret").slice(0, 80) + "）");
	feishuTokenCache.set(ck, {
		token: j.tenant_access_token,
		expiresAt: Date.now() + Number(j.expire || 7200) * 1e3
	});
	return j.tenant_access_token;
}
async function feishuDirectApi(appId, appSecret, brand, method, apiPath, params, body) {
	let url = (brand === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn") + apiPath;
	if (params && Object.keys(params).length) {
		const q = new URLSearchParams();
		for (const [k, v] of Object.entries(params)) if (v !== void 0 && v !== null) q.append(k, typeof v === "string" ? v : JSON.stringify(v));
		url += "?" + q.toString();
	}
	const token = await getFeishuTenantToken(appId, appSecret, brand);
	const j = await (await fetch(url, {
		method: method.toUpperCase(),
		headers: {
			Authorization: "Bearer " + token,
			"Content-Type": "application/json; charset=utf-8"
		},
		...body ? { body: JSON.stringify(body) } : {},
		signal: AbortSignal.timeout(25e3)
	})).json().catch(() => ({}));
	if (j.code !== 0) {
		const msg = String(j.msg || "飞书接口失败");
		if ([
			131005,
			91403,
			99991672,
			1254036,
			99991661
		].includes(Number(j.code)) || msg.toLowerCase().includes("permission") || msg.toLowerCase().includes("scope") || msg.toLowerCase().includes("forbidden")) throw new DataVoiceError("lark-permission", "当前选中的飞书 AppID（" + maskSecret(appId) + "）没有该文档或接口权限：" + msg.slice(0, 90) + "。可在「凭据设置」切换其他 AppID。");
		throw new DataVoiceError("lark-api", "飞书接口错误(code=" + j.code + "): " + msg.slice(0, 150));
	}
	return j.data !== void 0 ? j.data : j;
}
// src/adapters/remote-links.ts
const execFileP$5 = promisify(execFile);
function findCli(name, envVar) {
	const cands = [];
	if (envVar && process.env[envVar]) cands.push(process.env[envVar]);
	for (const dir of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) cands.push(path.join(dir, name));
	cands.push(path.join(homedir(), ".npm-global", "bin", name), "/usr/local/bin/" + name, "/opt/homebrew/bin/" + name);
	for (const c of cands) try {
		accessSync(c, constants.X_OK);
		return c;
	} catch {}
	return null;
}
async function runCliJson(cli, args, timeoutMs = 3e4) {
	try {
		const { stdout } = await execFileP$5(cli, args, {
			timeout: timeoutMs,
			maxBuffer: 33554432
		});
		return JSON.parse(stdout);
	} catch (e) {
		const ex = e;
		for (const raw of [
			ex.stdout,
			ex.stderr,
			ex.message
		]) {
			if (!raw) continue;
			try {
				return JSON.parse(raw);
			} catch {}
			const i = raw.indexOf("{");
			const j = raw.lastIndexOf("}");
			if (i >= 0 && j > i) try {
				return JSON.parse(raw.slice(i, j + 1));
			} catch {}
		}
		throw new DataVoiceError("cli-error", cli + " 执行失败: " + String(ex.stderr || ex.message || e).slice(0, 200));
	}
}
function mapLarkError(errObj, rawCode) {
	const msg = String(errObj?.message || rawCode || "飞书接口调用失败");
	const code = rawCode || errObj?.code || 0;
	const sub = String(errObj?.subtype || "");
	const type = String(errObj?.type || "");
	if (type === "authentication" || sub === "token_missing" || code === 99991663) return new DataVoiceError("lark-auth", "飞书凭证不可用：user 身份未登录且 bot token 获取失败（" + msg + "）");
	if (type === "permission" || sub === "permission_denied" || code === 131005 || code === 91403 || code === 99991672 || code === 1254036 || msg.includes("permission") || msg.includes("forbidden")) return new DataVoiceError("lark-permission", "暂时读不到这篇飞书文档：可在下方「一键授权飞书」后重试，或把文档分享给你的飞书应用机器人（接口原始信息：" + msg.slice(0, 80) + "）");
	return new DataVoiceError("lark-api", "飞书接口错误" + (code ? "(" + code + ")" : "") + ": " + msg.slice(0, 200));
}
let cachedIdentity = null;
async function larkCall(method, apiPath, params, body) {
	const feAuth = await resolveFeishuAuth(getCredentialsDataDir()).catch(() => ({ mode: "default-cli" }));
	if (feAuth.mode === "app") return feishuDirectApi(feAuth.appId, feAuth.appSecret, feAuth.brand, method, apiPath, params, body);
	const cli = findCli("lark-cli", "DATAVOICE_LARK_CLI");
	if (!cli) throw new DataVoiceError("lark-missing", "未找到 lark-cli（可在「凭据设置」选择 AppID/Secret 直连凭据，无需安装 lark-cli）");
	const baseArgs = [
		...feAuth.mode === "profile" && feAuth.profileName ? ["--profile", feAuth.profileName] : [],
		"api",
		method,
		apiPath
	];
	if (params && Object.keys(params).length) baseArgs.push("--params", JSON.stringify(params));
	if (body) baseArgs.push("--data", JSON.stringify(body));
	const tryAs = async (identity) => {
		const r = await runCliJson(cli, [
			...baseArgs,
			"--as",
			identity
		], 3e4);
		if (r && r.ok === false && r.error) throw mapLarkError(r.error, r.error.code);
		if (r && typeof r.code === "number" && r.code !== 0) throw mapLarkError({
			code: r.code,
			message: r.msg
		}, r.code);
		return r;
	};
	const order = cachedIdentity ? cachedIdentity.value === "user" ? ["user", "bot"] : ["bot", "user"] : ["user", "bot"];
	let lastErr = null;
	for (const id of order) try {
		const r = await tryAs(id);
		cachedIdentity = {
			value: id,
			at: Date.now()
		};
		let cur = r;
		for (let i = 0; i < 4; i++) if (cur && typeof cur === "object" && cur.data && typeof cur.data === "object" && (cur.code === 0 || cur.ok === true)) cur = cur.data;
		else break;
		return cur;
	} catch (e) {
		lastErr = e;
		if (id === "user" && e instanceof DataVoiceError && (e.code === "lark-auth" || e.code === "lark-permission")) continue;
		if (id === "user") continue;
		throw e;
	}
	throw lastErr || new DataVoiceError("lark-api", "飞书接口调用失败");
}
function parseDataLink(rawUrl) {
	const url = String(rawUrl || "").trim();
	if (!/^https?:\/\//i.test(url)) throw new DataVoiceError("bad-url", "请输入 http(s) 链接");
	let u;
	try {
		u = new URL(url);
	} catch {
		throw new DataVoiceError("bad-url", "链接格式不正确: " + url.slice(0, 80));
	}
	const host = u.hostname.toLowerCase();
	const segs = u.pathname.split("/").filter(Boolean);
	if (host.includes("docs.google.com") && segs[0] === "spreadsheets" && segs[1] === "d" && segs[2]) return {
		platform: "gws",
		urlType: "gws",
		token: segs[2],
		url
	};
	if (host.includes("feishu") || host.includes("larksuite") || host.includes("lark")) {
		const kind = segs[0];
		const token = segs[1];
		if (kind === "wiki" && token) return {
			platform: "lark",
			urlType: "wiki",
			token,
			url
		};
		if ((kind === "base" || kind === "bitable") && token) return {
			platform: "lark",
			urlType: "base",
			token,
			url
		};
		if (kind === "sheets" && token) return {
			platform: "lark",
			urlType: "sheets",
			token,
			url
		};
		if ((kind === "docx" || kind === "docs" || kind === "doc") && token) return {
			platform: "lark",
			urlType: "docx",
			token,
			url
		};
	}
	throw new DataVoiceError("unsupported-url", "暂不支持自动识别该链接：支持飞书 wiki/base/sheets 链接与 Google Sheets 链接（当前域名: " + host + "）");
}
async function resolveLarkLink(url) {
	const p = parseDataLink(url);
	if (p.platform !== "lark") throw new DataVoiceError("bad-url", "非飞书链接");
	if (p.urlType === "docx") throw new DataVoiceError("unsupported-type", "这是飞书云文档（文字文档），不是表格；请粘贴多维表格（base）或电子表格（sheets）链接");
	if (p.urlType === "wiki") {
		const d = await larkCall("GET", "/open-apis/wiki/v2/spaces/get_node", { token: p.token });
		const node = d?.node || d;
		const objToken = node?.obj_token;
		const objType = String(node?.obj_type || "");
		const title = String(node?.title || "");
		if (!objToken) throw new DataVoiceError("lark-api", "飞书 wiki 节点解析失败：未返回 obj_token");
		if (objType === "bitable") return {
			kind: "lark-base",
			appToken: objToken,
			title: title || "飞书多维表格"
		};
		if (objType === "sheet") return {
			kind: "lark-sheet",
			spreadsheetToken: objToken,
			title: title || "飞书电子表格"
		};
		throw new DataVoiceError("unsupported-type", "该知识库节点对应的是「" + (objType || "非表格") + "」类型，数说暂只支持多维表格与电子表格");
	}
	if (p.urlType === "base") {
		let title = "飞书多维表格";
		try {
			const d = await larkCall("GET", "/open-apis/bitable/v1/apps/" + encodeURIComponent(p.token));
			title = d?.app?.name || d?.name || title;
		} catch (e) {
			if (e instanceof DataVoiceError && e.code === "lark-permission") throw e;
		}
		return {
			kind: "lark-base",
			appToken: p.token,
			title
		};
	}
	let title = "飞书电子表格";
	try {
		const d = await larkCall("GET", "/open-apis/sheets/v3/spreadsheets/" + encodeURIComponent(p.token));
		title = d?.spreadsheet?.title || d?.title || title;
	} catch (e) {
		if (e instanceof DataVoiceError && e.code === "lark-permission") throw e;
	}
	return {
		kind: "lark-sheet",
		spreadsheetToken: p.token,
		title
	};
}
/** 飞书 Base 字段值归一化为简单标量（文本段数组 / 富文本对象 / 人员对象 / 日期等转成字符串或数值）。 */
function normalizeLarkValue(v) {
	if (v === null || v === void 0) return null;
	if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") {
		if (typeof v === "number" && v > 1e11 && v < 0x9184e72a000) return new Date(v).toISOString();
		return v;
	}
	if (Array.isArray(v)) {
		if (v.every((x) => x && typeof x === "object" && "text" in x)) return v.map((x) => String(x.text ?? "")).join("");
		return v.map((x) => String(normalizeLarkValue(x) ?? "")).join(", ");
	}
	if (typeof v === "object") {
		const o = v;
		if ("text" in o && typeof o.text === "string") return o.text;
		if ("name" in o && typeof o.name === "string") return o.name;
		if ("link" in o && typeof o.link === "string") return o.link;
		return JSON.stringify(o);
	}
	return String(v);
}
function inferSimpleType(values) {
	const nonNull = values.filter((x) => x !== null && x !== void 0 && x !== "");
	if (!nonNull.length) return "string";
	if (nonNull.every((x) => typeof x === "number")) return "float";
	if (nonNull.every((x) => typeof x === "boolean")) return "bool";
	const strs = nonNull.map((x) => String(x));
	if (strs.every((s) => /^-?\d+$/.test(s))) return "int";
	if (strs.every((s) => /^-?\d+(\.\d+)?$/.test(s))) return "float";
	if (strs.every((s) => /^\d{4}-\d{2}-\d{2}/.test(s))) return "date";
	return "string";
}
const LARK_FIELD_TYPE = {
	1: "text",
	2: "number",
	3: "select",
	4: "multi_select",
	5: "datetime",
	7: "checkbox",
	11: "user",
	13: "phone",
	15: "url",
	17: "attachment",
	18: "link",
	19: "lookup",
	20: "formula",
	21: "duplex_link",
	22: "location",
	23: "group_chat",
	1001: "created_time",
	1002: "modified_time",
	1003: "created_by",
	1004: "modified_by",
	1005: "auto_number"
};
async function larkBaseTables(cfg) {
	const resolved = cfg.params?.appToken ? null : await resolveLarkLink(String(cfg.params?.url || ""));
	const appToken = cfg.params?.appToken || resolved?.appToken || "";
	if (!appToken) throw new DataVoiceError("missing-param", "飞书多维表格缺少 appToken / url");
	const items = [];
	let pageToken = "";
	for (let page = 0; page < 10; page++) {
		const params = { page_size: 100 };
		if (pageToken) params.page_token = pageToken;
		const d = await larkCall("GET", "/open-apis/bitable/v1/apps/" + encodeURIComponent(appToken) + "/tables", params);
		const list = Array.isArray(d?.items) ? d.items : [];
		items.push(...list);
		if (!d?.has_more || !d?.page_token) break;
		pageToken = String(d.page_token);
	}
	return items.map((t) => ({
		sourceId: cfg.id,
		tableId: String(t.table_id),
		displayName: String(t.name || t.table_id),
		tags: []
	}));
}
const larkBaseAdapter = {
	kind: "lark-base",
	auth: "cli-login",
	prerequisites: [{
		name: "lark-cli",
		check: "lark-cli auth status",
		guide: "安装并配置 lark-cli（飞书用户授权或机器人文档权限）"
	}],
	listTables: larkBaseTables,
	async describeSchema(cfg, tableId) {
		const resolved = cfg.params?.appToken ? null : await resolveLarkLink(String(cfg.params?.url || ""));
		const appToken = cfg.params?.appToken || resolved?.appToken || "";
		const d = await larkCall("GET", "/open-apis/bitable/v1/apps/" + encodeURIComponent(appToken) + "/tables/" + encodeURIComponent(tableId) + "/fields", { page_size: 200 });
		const fields = Array.isArray(d?.items) ? d.items : [];
		let sampleRecs = [];
		try {
			const rd = await larkCall("GET", "/open-apis/bitable/v1/apps/" + encodeURIComponent(appToken) + "/tables/" + encodeURIComponent(tableId) + "/records", { page_size: 5 });
			sampleRecs = (Array.isArray(rd?.items) ? rd.items : []).map((r) => {
				const o = {};
				const f = r?.fields || {};
				for (const [k, v] of Object.entries(f)) o[k] = normalizeLarkValue(v);
				return o;
			});
		} catch {
			sampleRecs = [];
		}
		const probedAt = (/* @__PURE__ */ new Date()).toISOString();
		return {
			columns: fields.map((f) => {
				const name = String(f.field_name || f.name || f.field_id);
				const vals = sampleRecs.map((r) => r[name]).filter((v) => v !== null && v !== void 0 && v !== "");
				return {
					name,
					type: LARK_FIELD_TYPE[Number(f.type)] || "string",
					nullable: vals.length < sampleRecs.length || Number(f.type) !== 2,
					...vals.length > 0 ? { sample: String(vals[0]) } : {}
				};
			}),
			probedAt
		};
	},
	async sampleRows(cfg, tableId, n) {
		if (!Number.isFinite(n) || n <= 0) return [];
		const limit = Math.min(Math.trunc(n), 2e3);
		const resolved = cfg.params?.appToken ? null : await resolveLarkLink(String(cfg.params?.url || ""));
		const appToken = cfg.params?.appToken || resolved?.appToken || "";
		const out = [];
		let pageToken = "";
		while (out.length < limit) {
			const params = { page_size: Math.min(500, limit - out.length) };
			if (pageToken) params.page_token = pageToken;
			const d = await larkCall("GET", "/open-apis/bitable/v1/apps/" + encodeURIComponent(appToken) + "/tables/" + encodeURIComponent(tableId) + "/records", params);
			const list = Array.isArray(d?.items) ? d.items : [];
			for (const r of list) {
				const o = {};
				const f = r && r.fields || {};
				for (const [k, v] of Object.entries(f)) o[k] = normalizeLarkValue(v);
				out.push(o);
			}
			if (!d?.has_more || !d?.page_token || !list.length) break;
			pageToken = String(d.page_token);
		}
		return out.slice(0, limit);
	}
};
const isBlankCell = (v) => v === void 0 || v === null || typeof v === "string" && v.trim() === "";
/** 有效列索引：剔除「表头为空且采样数据全空」的尾部/夹缝空列（飞书 A1:Z 固定范围会带回 26 列占位） */
function effectiveColumnIndices(matrix) {
	if (!Array.isArray(matrix) || !matrix.length) return [];
	const header = matrix[0] || [];
	const body = matrix.slice(1, 21);
	const idxs = [];
	for (let i = 0; i < header.length; i++) {
		const hasHeader = !isBlankCell(header[i]);
		const hasData = body.some((r) => Array.isArray(r) && !isBlankCell(r[i]));
		if (hasHeader || hasData) idxs.push(i);
	}
	return idxs;
}
/** 二维数组（首行表头）→ ColumnSchema。 */
function matrixToSchema(matrix, probedAt = (/* @__PURE__ */ new Date()).toISOString()) {
	const idxs = effectiveColumnIndices(matrix);
	if (!idxs.length) return {
		columns: [],
		probedAt
	};
	const header = matrix[0] || [];
	const body = matrix.slice(1, 21);
	return {
		columns: idxs.map((i) => {
			const name = String(header[i] ?? "").trim() || "列" + (i + 1);
			const vals = body.map((r) => Array.isArray(r) ? r[i] : void 0).filter((v) => !isBlankCell(v));
			return {
				name,
				type: inferSimpleType(vals),
				nullable: vals.length < body.length,
				...vals.length > 0 ? { sample: String(vals[0]) } : {}
			};
		}),
		probedAt
	};
}
function matrixToRows(matrix, limit) {
	if (!Array.isArray(matrix) || matrix.length < 2) return [];
	const idxs = effectiveColumnIndices(matrix);
	const header = matrix[0] || [];
	const out = [];
	for (const r of matrix.slice(1)) {
		if (!Array.isArray(r)) continue;
		if (idxs.every((i) => isBlankCell(r[i]))) continue;
		const o = {};
		idxs.forEach((i) => {
			o[String(header[i] ?? "").trim() || "列" + (i + 1)] = r[i] ?? null;
		});
		out.push(o);
		if (out.length >= limit) break;
	}
	return out;
}
async function resolveSheetToken(cfg) {
	if (cfg.params?.spreadsheetToken) return cfg.params.spreadsheetToken;
	return (await resolveLarkLink(String(cfg.params?.url || ""))).spreadsheetToken || "";
}
async function larkSheetTabs(cfg) {
	const token = await resolveSheetToken(cfg);
	const d = await larkCall("GET", "/open-apis/sheets/v3/spreadsheets/" + encodeURIComponent(token) + "/sheets/query");
	return (Array.isArray(d?.sheets) ? d.sheets : []).filter((s) => !s.hidden).map((s) => ({
		sheet_id: String(s.sheet_id),
		title: String(s.title || s.sheet_id)
	}));
}
async function larkSheetMatrix(cfg, tableId, maxRows) {
	const token = await resolveSheetToken(cfg);
	const range = encodeURIComponent(tableId + "!A1:Z" + Math.max(2, Math.min(2e3, maxRows)));
	const d = await larkCall("GET", "/open-apis/sheets/v2/spreadsheets/" + encodeURIComponent(token) + "/values/" + range, { valueRenderOption: "ToString" });
	const vals = d?.valueRange?.values || d?.values || [];
	return Array.isArray(vals) ? vals : [];
}
const larkSheetAdapter = {
	kind: "lark-sheet",
	auth: "cli-login",
	prerequisites: [{
		name: "lark-cli",
		check: "lark-cli auth status",
		guide: "安装并配置 lark-cli（飞书用户授权或机器人文档权限）"
	}],
	async listTables(cfg) {
		return (await larkSheetTabs(cfg)).map((t) => ({
			sourceId: cfg.id,
			tableId: t.sheet_id,
			displayName: t.title,
			tags: []
		}));
	},
	async describeSchema(cfg, tableId) {
		return matrixToSchema(await larkSheetMatrix(cfg, tableId, 25));
	},
	async sampleRows(cfg, tableId, n) {
		if (!Number.isFinite(n) || n <= 0) return [];
		return matrixToRows(await larkSheetMatrix(cfg, tableId, Math.min(2e3, Math.trunc(n) + 1)), Math.trunc(n));
	}
};
function gwsSpreadsheetId(cfg) {
	if (cfg.params?.spreadsheetToken) return cfg.params.spreadsheetToken;
	const p = parseDataLink(String(cfg.params?.url || ""));
	if (p.platform !== "gws") throw new DataVoiceError("bad-url", "不是 Google Sheets 链接");
	return p.token;
}
const metaMemCache = /* @__PURE__ */ new Map();
/** 用「凭据设置」选中的 Google 凭据（OAuth refresh token 自动续期 / 服务账号 JWT / Access Token / API Key）调 Sheets v4 REST */
async function googleV4FetchJson(spreadsheetId, subPathAndQuery) {
	const tk = await getGoogleAccessToken(getCredentialsDataDir()).catch(() => ({
		modeLabel: "",
		accessToken: void 0,
		apiKey: void 0
	}));
	const accessToken = tk.accessToken;
	const apiKey = tk.apiKey;
	if (!accessToken && !apiKey) throw new DataVoiceError("gws-auth", "no-cred-token");
	const sep = subPathAndQuery.includes("?") ? "&" : "?";
	const url = "https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(spreadsheetId) + subPathAndQuery + (apiKey ? sep + "key=" + encodeURIComponent(apiKey) : "");
	const label = apiKey ? "API Key" : tk.modeLabel || "OAuth";
	const headers = accessToken ? { Authorization: "Bearer " + accessToken } : {};
	const resp = await fetch(url, {
		headers,
		signal: AbortSignal.timeout(15e3)
	});
	const j = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		const msg = String(j?.error?.message || resp.statusText || "").slice(0, 140);
		throw new DataVoiceError("gws-auth", "Google 凭据（" + label + "）读取被拒绝（HTTP " + resp.status + "）：" + msg);
	}
	return j;
}
async function googleV4MetaWithCred(cfg) {
	const id = gwsSpreadsheetId(cfg);
	const ck = "v4:" + id;
	const hit = metaMemCache.get(ck);
	if (hit && Date.now() - hit.at < 2e4) return hit.val;
	const j = await googleV4FetchJson(id, "?fields=properties.title,sheets.properties(sheetId,title,hidden,index)");
	const sheets = (Array.isArray(j.sheets) ? j.sheets : []).filter((s) => s && s.properties && !s.properties.hidden).sort((a, b) => Number(a.properties.index || 0) - Number(b.properties.index || 0)).map((s) => ({
		id: Number(s.properties.sheetId ?? 0),
		title: String(s.properties.title || "Sheet")
	}));
	const val = {
		title: String(j.properties?.title || "Google Sheets"),
		sheets
	};
	metaMemCache.set(ck, {
		at: Date.now(),
		val
	});
	return val;
}
async function googleV4ValuesWithCred(id, sheetTitle, maxRows) {
	const sq = String.fromCharCode(39);
	const safeTitle = String(sheetTitle || "Sheet1").split(sq).join("''");
	const j = await googleV4FetchJson(id, "/values/" + encodeURIComponent(sq + safeTitle + "'!A1:Z" + Math.max(2, Math.min(2e3, Math.trunc(maxRows)))) + "?valueRenderOption=FORMATTED_VALUE");
	return Array.isArray(j.values) ? j.values : [];
}
function gwsMetaCached(cfg) {
	const ck = "gws:" + gwsSpreadsheetId(cfg);
	const hit = metaMemCache.get(ck);
	if (hit && Date.now() - hit.at < 2e4) return Promise.resolve(hit.val);
	return gwsMeta(cfg).then((val) => {
		metaMemCache.set(ck, {
			at: Date.now(),
			val
		});
		return val;
	});
}
async function gwsMeta(cfg) {
	const cli = findCli("gws", "DATAVOICE_GWS_CLI");
	if (!cli) throw new DataVoiceError("gws-missing", "未找到 gws CLI（请安装 Google Workspace CLI）");
	const id = gwsSpreadsheetId(cfg);
	const r = await runCliJson(cli, [
		"sheets",
		"spreadsheets",
		"get",
		"--params",
		JSON.stringify({ spreadsheetId: id })
	], 8e3);
	if (r && r.error) {
		const msg = String(r.error.message || "gws 调用失败");
		if (r.error.code === 403 || r.error.code === 401) throw new DataVoiceError("gws-auth", "Google Sheets 授权范围不足（" + msg.slice(0, 80) + "）。请运行 gws auth login --scopes https://www.googleapis.com/auth/spreadsheets.readonly 重新授权；若表格已设为「知道链接可查看」，数说会尝试公开读取。");
		throw new DataVoiceError("gws-api", "Google Sheets 接口错误: " + msg.slice(0, 180));
	}
	const sheets = (Array.isArray(r?.sheets) ? r.sheets : []).map((s) => ({
		id: Number(s.properties?.sheetId ?? 0),
		title: String(s.properties?.title || "Sheet")
	}));
	return {
		title: String(r?.properties?.title || "Google Sheets"),
		sheets
	};
}
async function publicGvizMatrix(id, sheetTitle, maxRows = 200) {
	try {
		const url = "https://docs.google.com/spreadsheets/d/" + encodeURIComponent(id) + "/gviz/tq?tqx=out:json&headers=1" + (sheetTitle ? "&sheet=" + encodeURIComponent(sheetTitle) : "");
		const resp = await fetch(url, { signal: AbortSignal.timeout(1e4) });
		if (!resp.ok) return null;
		const m = (await resp.text()).match(/setResponse\(([\s\S]*)\);?\s*$/);
		if (!m) return null;
		const json = JSON.parse(m[1]);
		if (json?.status === "error" || !json?.table) return null;
		const out = [(json.table.cols || []).map((c) => String(c.label || c.id || ""))];
		for (const row of (json.table.rows || []).slice(0, maxRows)) {
			const cells = (row.c || []).map((c) => c == null || c.v == null ? "" : c.f !== void 0 && c.f !== null ? c.f : c.v);
			out.push(cells);
		}
		return out;
	} catch {
		return null;
	}
}
const gwsSheetAdapter = {
	kind: "gws-sheet",
	auth: "cli-login",
	prerequisites: [{
		name: "gws",
		check: "gws auth status",
		guide: "安装并授权 Google Workspace CLI（sheets 读取权限）"
	}],
	async listTables(cfg) {
		let lastErr = null;
		try {
			return (await googleV4MetaWithCred(cfg)).sheets.map((s) => ({
				sourceId: cfg.id,
				tableId: String(s.id),
				displayName: s.title,
				tags: []
			}));
		} catch (e) {
			lastErr = e;
		}
		try {
			const meta = await gwsMetaCached(cfg);
			if (meta.sheets.length) return meta.sheets.map((s) => ({
				sourceId: cfg.id,
				tableId: String(s.id),
				displayName: s.title,
				tags: []
			}));
		} catch (e) {
			lastErr = lastErr || e;
		}
		if (await publicGvizMatrix(gwsSpreadsheetId(cfg), void 0, 25)) return [{
			sourceId: cfg.id,
			tableId: "0",
			displayName: "工作表 1",
			tags: []
		}];
		throw new DataVoiceError("gws-auth", "该 Google 表格当前无法读取（未公开分享，且所选凭据无权限）。请在右上角「⚙ 凭据设置」点击「一键授权 Google Sheets」授权你的 Google 账号，或选择其他带表格权限的凭据。" + (lastErr instanceof DataVoiceError && lastErr.code === "gws-auth" && !lastErr.message.includes("no-cred-token") ? "（" + lastErr.message.slice(0, 110) + "）" : ""));
	},
	async describeSchema(cfg, tableId) {
		let tabTitle;
		try {
			const cm = await googleV4MetaWithCred(cfg);
			tabTitle = (cm.sheets.find((s) => String(s.id) === String(tableId)) || cm.sheets[0])?.title;
			if (tabTitle !== void 0) {
				const matrix = await googleV4ValuesWithCred(gwsSpreadsheetId(cfg), tabTitle, 25);
				if (matrix.length) return matrixToSchema(matrix);
			}
		} catch {}
		try {
			const meta = await gwsMetaCached(cfg);
			const tab = meta.sheets.find((s) => String(s.id) === String(tableId)) || meta.sheets[0];
			if (tab) {
				tabTitle = tabTitle || tab.title;
				const cli = findCli("gws", "DATAVOICE_GWS_CLI");
				if (cli) {
					const r = await runCliJson(cli, [
						"sheets",
						"+read",
						"--spreadsheet",
						gwsSpreadsheetId(cfg),
						"--range",
						tab.title + "!A1:Z25"
					]);
					const vals = r?.values || r?.data?.values || [];
					if (Array.isArray(vals) && vals.length) return matrixToSchema(vals);
				}
			}
		} catch {}
		const m = await publicGvizMatrix(gwsSpreadsheetId(cfg), tabTitle, 25);
		if (m) return matrixToSchema(m);
		return {
			columns: [],
			probedAt: (/* @__PURE__ */ new Date()).toISOString()
		};
	},
	async sampleRows(cfg, tableId, n) {
		if (!Number.isFinite(n) || n <= 0) return [];
		const limit = Math.min(2e3, Math.trunc(n));
		let tabTitle;
		try {
			const cm = await googleV4MetaWithCred(cfg);
			tabTitle = (cm.sheets.find((s) => String(s.id) === String(tableId)) || cm.sheets[0])?.title;
			if (tabTitle !== void 0) {
				const matrix = await googleV4ValuesWithCred(gwsSpreadsheetId(cfg), tabTitle, limit + 1);
				if (matrix.length) return matrixToRows(matrix, limit);
			}
		} catch {}
		try {
			const meta = await gwsMetaCached(cfg);
			const tab = meta.sheets.find((s) => String(s.id) === String(tableId)) || meta.sheets[0];
			if (tab) {
				tabTitle = tabTitle || tab.title;
				const cli = findCli("gws", "DATAVOICE_GWS_CLI");
				if (cli) {
					const r = await runCliJson(cli, [
						"sheets",
						"+read",
						"--spreadsheet",
						gwsSpreadsheetId(cfg),
						"--range",
						tab.title + "!A1:Z" + (limit + 1)
					]);
					const vals = r?.values || r?.data?.values || [];
					if (Array.isArray(vals) && vals.length) return matrixToRows(vals, limit);
				}
			}
		} catch {}
		const m = await publicGvizMatrix(gwsSpreadsheetId(cfg), tabTitle, limit);
		if (m) return matrixToRows(m, limit);
		return [];
	}
};
async function publicGsheetTitle(id) {
	try {
		const resp = await fetch("https://docs.google.com/spreadsheets/d/" + encodeURIComponent(id) + "/edit", {
			signal: AbortSignal.timeout(8e3),
			headers: { Range: "bytes=0-32767" }
		});
		if (!resp.ok) return null;
		let html = "";
		if (resp.body) {
			const reader = resp.body.getReader();
			const dec = new TextDecoder();
			for (let i = 0; i < 64; i++) {
				const { done, value } = await reader.read();
				if (done) break;
				html += dec.decode(value, { stream: true });
				if (html.includes("</title>")) break;
			}
			try {
				await reader.cancel();
			} catch {}
		} else html = await resp.text();
		const m = html.match(/<title>([^<]*)<\/title>/i);
		if (!m) return null;
		return m[1].replace(/\s*-\s*Google( Sheets| 表格)\s*$/i, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, "\"").trim() || null;
	} catch {
		return null;
	}
}
async function resolveLinkInfo(rawUrl) {
	const url = String(rawUrl || "").trim();
	try {
		const p = parseDataLink(url);
		if (p.platform === "lark") {
			const r = await resolveLarkLink(url);
			const kindLabel = r.kind === "lark-base" ? "飞书多维表格" : "飞书电子表格";
			let tableCount;
			let previewTables;
			try {
				if (r.kind === "lark-base") {
					const t = await larkBaseTables({
						id: "preview",
						kind: r.kind,
						name: r.title,
						visibility: "personal",
						owner: "",
						params: { appToken: r.appToken || "" },
						createdAt: ""
					});
					tableCount = t.length;
					previewTables = t.slice(0, 6).map((x) => x.displayName);
				} else {
					const t = await larkSheetTabs({
						id: "preview",
						kind: r.kind,
						name: r.title,
						visibility: "personal",
						owner: "",
						params: { spreadsheetToken: r.spreadsheetToken || "" },
						createdAt: ""
					});
					tableCount = t.length;
					previewTables = t.slice(0, 6).map((x) => x.title);
				}
			} catch {}
			return {
				url,
				ok: true,
				kind: r.kind,
				title: r.title,
				typeLabel: kindLabel,
				tableCount,
				previewTables,
				appToken: r.appToken,
				spreadsheetToken: r.spreadsheetToken
			};
		}
		const cfgPreview = {
			id: "preview",
			kind: "gws-sheet",
			name: "",
			visibility: "personal",
			owner: "",
			params: { spreadsheetToken: p.token },
			createdAt: ""
		};
		let credErrMsg = "";
		const fromCred = googleV4MetaWithCred(cfgPreview).then((m) => {
			if (!m || !m.sheets.length) throw new Error("empty-cred");
			return {
				url,
				ok: true,
				kind: "gws-sheet",
				title: m.title,
				typeLabel: "Google 表格",
				tableCount: m.sheets.length,
				previewTables: m.sheets.slice(0, 6).map((s) => s.title),
				spreadsheetToken: p.token
			};
		}).catch((e) => {
			credErrMsg = e?.message || "";
			throw e;
		});
		const fromGws = gwsMetaCached(cfgPreview).then((m) => {
			if (!m || !m.sheets.length) throw new Error("empty-gws");
			return {
				url,
				ok: true,
				kind: "gws-sheet",
				title: m.title,
				typeLabel: "Google 表格",
				tableCount: m.sheets.length,
				previewTables: m.sheets.slice(0, 6).map((s) => s.title),
				spreadsheetToken: p.token
			};
		});
		const fromPublic = Promise.all([publicGvizMatrix(p.token, void 0, 25), publicGsheetTitle(p.token)]).then(([m, title]) => {
			if (!m) throw new Error("non-public");
			return {
				url,
				ok: true,
				kind: "gws-sheet",
				title: title || "Google 表格",
				typeLabel: "Google 表格（公开只读）",
				tableCount: 1,
				previewTables: ["工作表 1"],
				spreadsheetToken: p.token
			};
		});
		try {
			const hit = await Promise.any([
				fromCred,
				fromGws,
				fromPublic
			]);
			if (hit) return hit;
		} catch {}
		return {
			url,
			ok: false,
			kind: "gws-sheet",
			error: "该 Google 表格未公开分享，当前 Google 凭据也无权限读取。请点右上角「⚙ 凭据设置」→「一键授权 Google Sheets」用浏览器登录你的 Google 账号（凭据保存在插件隐藏目录）后，回来点「重新识别」。" + (credErrMsg && !credErrMsg.includes("no-cred-token") ? "（当前凭据返回：" + credErrMsg.slice(0, 90) + "）" : "")
		};
	} catch (e) {
		return {
			url,
			ok: false,
			error: e.message || String(e)
		};
	}
}
// src/adapters/bq.ts
const execFileP$4 = promisify(execFile);
function safeIdent(s, label) {
	const v = String(s || "").trim();
	if (!/^[A-Za-z0-9_]+$/.test(v)) throw new DataVoiceError("bad-table", label + " 标识符不合法: " + v.slice(0, 60));
	return v;
}
function parseBqTableId(tableId) {
	const parts = String(tableId || "").split(".");
	if (parts.length !== 2) throw new DataVoiceError("bad-table", "BigQuery 表 ID 应为 dataset.table 格式: " + String(tableId).slice(0, 80));
	return {
		ds: safeIdent(parts[0], "dataset"),
		tbl: safeIdent(parts[1], "table")
	};
}
async function resolveProjectId(cfg) {
	const p = String(cfg.params?.projectId || cfg.params?.project || "").trim();
	if (p) return safeIdentProject(p);
	const dp = await defaultProjectId();
	if (dp) return dp;
	throw new DataVoiceError("bad-params", "请填写或选择 BigQuery 项目 ID（projectId）");
}
function safeIdentProject(p) {
	if (!/^[A-Za-z0-9:-]+$/.test(p)) throw new DataVoiceError("bad-params", "项目 ID 格式不正确: " + String(p).slice(0, 60));
	return p;
}
function findBqCli() {
	const cands = [];
	if (process.env.DATAVOICE_BQ_CLI) cands.push(process.env.DATAVOICE_BQ_CLI);
	for (const d of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) cands.push(path.join(d, "bq"));
	cands.push("/usr/local/bin/bq", path.join(homedir(), ".local/bin/bq"), "/opt/homebrew/bin/bq");
	for (const c of cands) try {
		accessSync(c, constants.X_OK);
		return c;
	} catch {}
	return null;
}
let gcloudProjectCache = null;
async function gcloudDefaultProject() {
	if (gcloudProjectCache && Date.now() - gcloudProjectCache.at < 6e4) return gcloudProjectCache.val;
	try {
		const { stdout } = await execFileP$4("gcloud", [
			"config",
			"get-value",
			"project"
		], { timeout: 8e3 });
		const v = String(stdout || "").trim();
		if (v && v !== "(unset)") {
			gcloudProjectCache = {
				at: Date.now(),
				val: v
			};
			return v;
		}
	} catch {}
	return "";
}
async function defaultProjectId() {
	const env = readShellEnv();
	const fromEnv = String(env.vars.GOOGLE_CLOUD_PROJECT || env.vars.GCLOUD_PROJECT || "").trim();
	if (fromEnv) return fromEnv;
	return gcloudDefaultProject();
}
async function fetchCandByOption(optionId, labelHint) {
	try {
		const tk = await getGoogleAccessToken(getCredentialsDataDir(), optionId);
		if (!tk || !tk.accessToken) return null;
		const sc = tokenScopeText(tk.scope) || (optionId === "gcloud-adc:default" ? "https://www.googleapis.com/auth/cloud-platform" : "");
		if (sc && !scopeHasBq(sc)) return {
			accessToken: tk.accessToken,
			sourceLabel: labelHint || optionId,
			scope: sc
		};
		return {
			accessToken: tk.accessToken,
			sourceLabel: labelHint || optionId,
			scope: sc
		};
	} catch {
		return null;
	}
}
async function getBqTokenCandidates(googleOptionId) {
	const out = [];
	const dataDir = getCredentialsDataDir();
	const specified = String(googleOptionId || "").trim();
	if (specified) {
		const c = await fetchCandByOption(specified, specified === "gcloud-adc:default" ? "gcloud 登录态" : "Google OAuth 凭据");
		return c ? [c] : [];
	}
	try {
		const st = await loadAuthSettings(dataDir);
		if (st.bqGoogleOptionId) {
			const c = await fetchCandByOption(st.bqGoogleOptionId);
			if (c) out.push(c);
		}
	} catch {}
	if (out.length) return out;
	const [tk, ad] = await Promise.all([getGoogleAccessToken(dataDir).catch(() => null), getGoogleAccessToken(dataDir, "gcloud-adc:default").catch(() => null)]);
	const sc2 = tokenScopeText(ad && ad.scope) || "https://www.googleapis.com/auth/cloud-platform";
	if (ad && ad.accessToken && scopeHasBq(sc2)) out.push({
		accessToken: ad.accessToken,
		sourceLabel: "gcloud 登录态（免重复认证）",
		scope: sc2
	});
	const sc1 = tokenScopeText(tk && tk.scope);
	if (tk && tk.accessToken && (!sc1 || scopeHasBq(sc1)) && !out.some((x) => x.accessToken === tk.accessToken)) out.push({
		accessToken: tk.accessToken,
		sourceLabel: "Google 授权凭据",
		scope: sc1
	});
	return out;
}
let lastGoodCandIdx = 0;
async function bqRestRequest(method, pathAndQuery, body, googleOptionId) {
	const specified = String(googleOptionId || "").trim();
	const cands = await getBqTokenCandidates(specified || void 0);
	let lastErr = null;
	const order = !specified && cands.length > 1 && lastGoodCandIdx === 1 ? [1, 0] : cands.map((_, i) => i);
	for (const idx of order) {
		const c = cands[idx];
		if (!c) continue;
		try {
			const r = await curlJson(method, "https://bigquery.googleapis.com/bigquery/v2" + pathAndQuery, {
				headers: { Authorization: "Bearer " + c.accessToken },
				...body !== void 0 ? { body } : {},
				timeoutSec: 20
			});
			if (r.status >= 200 && r.status < 300) {
				if (!specified) lastGoodCandIdx = idx === 1 ? 1 : 0;
				return r.data;
			}
			const rawMsg = r.data && r.data.error && (r.data.error.message || r.data.error);
			const msg = String(typeof rawMsg === "object" ? JSON.stringify(rawMsg) : rawMsg || "").slice(0, 180);
			lastErr = new DataVoiceError(r.status === 401 || r.status === 403 ? "bq-auth" : "bq-api", "BigQuery 接口返回 HTTP " + r.status + (msg ? ": " + msg : ""));
			if (r.status !== 401 && r.status !== 403) throw lastErr;
		} catch (e) {
			lastErr = e;
			if (!(e instanceof DataVoiceError && e.code === "http-transport")) throw e;
		}
	}
	if (lastErr) {
		if (lastErr instanceof DataVoiceError && lastErr.code === "bq-auth") throw new DataVoiceError("bq-auth", specified ? "当前所选 BQ 账号暂无该资源权限或缺少 BigQuery scope：" + lastErr.message : "当前 Google 凭据暂无 BigQuery 权限（" + lastErr.message + "），可切换账号或点「一键授权 BigQuery」");
		throw lastErr;
	}
	throw new DataVoiceError("bq-auth", "BigQuery 暂无可用访问令牌（可新增/切换 Google 账号或先执行 gcloud 登录）");
}
async function listBqDatasets(projectId, googleOptionId) {
	const p = safeIdentProject(String(projectId || "").trim());
	if (!p) return [];
	const res = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets?maxResults=200", void 0, googleOptionId);
	return (Array.isArray(res.datasets) ? res.datasets : []).map((d) => String(d.datasetReference && d.datasetReference.datasetId || "")).filter(Boolean);
}
let bqProjectsCache = {
	at: 0,
	list: []
};
async function inspectBqAccess() {
	const dp = await defaultProjectId();
	const dataDir = getCredentialsDataDir();
	const settings = await loadAuthSettings(dataDir).catch(() => ({}));
	const activeOptionId = String(settings.bqGoogleOptionId || settings.bqActiveOptionId || "gcloud-adc:default");
	let accountEmail = "";
	try {
		const { stdout } = await execFileP$4("gcloud", [
			"config",
			"get-value",
			"account"
		], { timeout: 6e3 });
		const v = String(stdout || "").trim();
		if (v && v !== "(unset)") accountEmail = v;
	} catch {}
	const accounts = [];
	if (accountEmail || await getGoogleAccessToken(dataDir, "gcloud-adc:default").then((t) => !!t.accessToken).catch(() => false)) accounts.push({
		id: "gcloud-adc:default",
		kind: "gcloud",
		label: (accountEmail || "gcloud 登录态") + "（gcloud 登录态）",
		email: accountEmail,
		bqReady: true
	});
	try {
		const gdir = path.join(getHiddenCredDir(), "google");
		for (const f of (await (await import("node:fs/promises")).readdir(gdir)).filter((x) => x.endsWith(".json"))) try {
			const rec = JSON.parse(await (await import("node:fs/promises")).readFile(path.join(gdir, f), "utf8"));
			if (!rec.refresh_token) continue;
			const id = String(rec.id || f.replace(".json", ""));
			const em = String(rec.email || "").trim();
			const sc = Array.isArray(rec.scopes) ? rec.scopes.join(" ") : String(rec.scopes || "");
			accounts.push({
				id,
				kind: "oauth",
				label: (em || "Google OAuth 账号") + "（OAuth 授权）",
				email: em,
				bqReady: scopeHasBq(sc)
			});
		} catch {}
	} catch {}
	const activeAcc = accounts.find((a) => a.id === activeOptionId) || accounts[0];
	const effectiveOptId = activeAcc ? activeAcc.id : "gcloud-adc:default";
	let readyNow = !!(activeAcc && activeAcc.bqReady);
	let authModeLabel = activeAcc ? activeAcc.label + (activeAcc.bqReady ? " · 无需重复认证" : " · 缺 BigQuery scope") : "";
	let projects = [];
	if (Date.now() - bqProjectsCache.at < 6e4) projects = bqProjectsCache.list.slice();
	const cand = await fetchCandByOption(effectiveOptId, activeAcc ? activeAcc.label : "BQ 账号");
	if (cand && cand.accessToken) try {
		const r = await curlJson("GET", "https://bigquery.googleapis.com/bigquery/v2/projects?maxResults=100", {
			headers: { Authorization: "Bearer " + cand.accessToken },
			timeoutSec: 8
		});
		if (r.status >= 200 && r.status < 300 && r.data && Array.isArray(r.data.projects)) {
			projects = r.data.projects.map((p) => ({
				projectId: String(p.projectReference && p.projectReference.projectId || p.id || ""),
				name: String(p.friendlyName || p.name || "")
			})).filter((x) => x.projectId);
			bqProjectsCache = {
				at: Date.now(),
				list: projects
			};
			if (!readyNow) {
				readyNow = true;
				authModeLabel = (activeAcc ? activeAcc.label : "当前 BQ 账号") + " · 直接可用";
			}
		}
	} catch {}
	if (dp && !projects.some((x) => x.projectId === dp)) projects.unshift({
		projectId: dp,
		name: "默认项目"
	});
	return {
		readyNow,
		authModeLabel: authModeLabel || "需授权 BigQuery",
		accountEmail,
		activeOptionId: effectiveOptId,
		defaultProject: dp,
		projects,
		accounts
	};
}
function clearBqCache() {
	lastGoodCandIdx = 0;
	bqProjectsCache = {
		at: 0,
		list: []
	};
}
function unwrapCell(v) {
	if (v === null || v === void 0) return null;
	if (typeof v === "object") {
		const o = v;
		if (Array.isArray(o.f)) return JSON.stringify(o.f.map((x) => x && typeof x === "object" && "v" in x ? unwrapCell(x.v) : x));
		return JSON.stringify(v);
	}
	return v;
}
const tableMetaCache = /* @__PURE__ */ new Map();
const dataSampleCache = /* @__PURE__ */ new Map();
async function getTableMetaCached(p, ds, tbl, optId) {
	const ck = p + ":" + ds + "." + tbl + ":" + (optId || "auto");
	const hit = tableMetaCache.get(ck);
	if (hit && Date.now() - hit.at < 6e4) return hit.info;
	const info = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + ds + "/tables/" + tbl, void 0, optId);
	tableMetaCache.set(ck, {
		at: Date.now(),
		info
	});
	return info;
}
async function restSample(cfg, ds, tbl, limit) {
	const p = await resolveProjectId(cfg);
	const optId = cfg.params && (cfg.params.googleOptionId || cfg.params.bqOptionId) ? String(cfg.params.googleOptionId || cfg.params.bqOptionId) : void 0;
	const ck = p + ":" + ds + "." + tbl + ":" + limit + ":" + (optId || "auto");
	const hit = dataSampleCache.get(ck);
	if (hit && Date.now() - hit.at < 1e4) return {
		rows: hit.rows,
		fields: hit.fields
	};
	const info = await getTableMetaCached(p, ds, tbl, optId);
	const fields = (info.schema && Array.isArray(info.schema.fields) ? info.schema.fields : []).map((f) => ({
		name: String(f.name),
		type: String(f.type || "STRING"),
		mode: f.mode
	}));
	const d = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + ds + "/tables/" + tbl + "/data?maxResults=" + limit, void 0, optId);
	const rows = (Array.isArray(d.rows) ? d.rows : []).map((r) => {
		const o = {};
		fields.forEach((f) => {
			const idx = fields.indexOf(f);
			o[f.name] = r && Array.isArray(r.f) && r.f[idx] ? unwrapCell(r.f[idx].v) : null;
		});
		return o;
	});
	dataSampleCache.set(ck, {
		at: Date.now(),
		rows,
		fields
	});
	return {
		rows,
		fields
	};
}
async function describeOnlySchema(cfg, ds, tbl) {
	const info = await getTableMetaCached(await resolveProjectId(cfg), ds, tbl, cfg.params && (cfg.params.googleOptionId || cfg.params.bqOptionId) ? String(cfg.params.googleOptionId || cfg.params.bqOptionId) : void 0);
	return (info.schema && Array.isArray(info.schema.fields) ? info.schema.fields : []).map((f) => ({
		name: String(f.name),
		type: String(f.type || "STRING"),
		mode: f.mode
	}));
}
async function cliSample(cfg, ds, tbl, limit) {
	const cli = findBqCli();
	if (!cli) throw new DataVoiceError("bq-missing", "未找到 bq CLI，且当前 Google 凭据无 BigQuery 权限——请点「一键授权 BigQuery」");
	const p = await resolveProjectId(cfg);
	const n = Math.max(1, Math.min(500, limit));
	const sql = "SELECT * FROM `" + p + "." + ds + "." + tbl + "` LIMIT " + n;
	const r = await execFileP$4(cli, [
		"query",
		"--project_id=" + p,
		"--nouse_legacy_sql",
		"--format=json",
		"--max_rows=" + n,
		"--maximum_bytes_billed=10737418240",
		sql
	], {
		timeout: 6e4,
		maxBuffer: 33554432
	});
	const arr = JSON.parse(r.stdout || "[]");
	return Array.isArray(arr) ? arr : [];
}
const bqAdapter = {
	kind: "bq",
	auth: "cli-login",
	prerequisites: [],
	async listTables(cfg) {
		const p = await resolveProjectId(cfg);
		const optId = cfg.params && (cfg.params.googleOptionId || cfg.params.bqOptionId) ? String(cfg.params.googleOptionId || cfg.params.bqOptionId) : void 0;
		const dsFilter = cfg.params && cfg.params.dataset ? safeIdent(cfg.params.dataset, "dataset") : "";
		const rawTables = cfg.params && cfg.params.tables ? String(cfg.params.tables).trim() : "";
		if (rawTables) {
			let list = [];
			try {
				const j = JSON.parse(rawTables);
				if (Array.isArray(j)) list = j.map(String);
			} catch {
				list = rawTables.split(",").map((s) => s.trim()).filter(Boolean);
			}
			const out = [];
			for (const item of list) {
				const s = String(item || "").trim();
				if (!s) continue;
				const tid = s.includes(".") ? safeIdent(s.split(".")[0], "dataset") + "." + safeIdent(s.split(".")[1], "table") : dsFilter ? dsFilter + "." + safeIdent(s, "table") : safeIdent(s, "table");
				const dsName = tid.includes(".") ? tid.split(".")[0] : "";
				out.push({
					sourceId: cfg.id,
					tableId: tid,
					displayName: tid,
					tags: dsName && !dsFilter ? [dsName] : []
				});
			}
			return out;
		}
		if (dsFilter) try {
			const tr = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + dsFilter + "/tables?maxResults=1000", void 0, optId);
			const out = [];
			for (const t of Array.isArray(tr.tables) ? tr.tables : []) {
				const type = String(t.type || "TABLE");
				if (type !== "TABLE" && type !== "VIEW" && type !== "MATERIALIZED_VIEW") continue;
				const tid = safeIdent(t.tableReference.tableId, "table");
				out.push({
					sourceId: cfg.id,
					tableId: dsFilter + "." + tid,
					displayName: dsFilter + "." + tid,
					tags: []
				});
			}
			return out;
		} catch (e) {
			if (optId) throw e;
		}
		try {
			const dsResp = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets?maxResults=200", void 0, optId);
			const targets = (Array.isArray(dsResp.datasets) ? dsResp.datasets : []).map((d) => safeIdent(d.datasetReference.datasetId, "dataset")).slice(0, 40);
			const out = [];
			let cursor = 0;
			const worker = async () => {
				while (cursor < targets.length && out.length < 300) {
					const ds = targets[cursor++];
					try {
						const tr = await bqRestRequest("GET", "/projects/" + encodeURIComponent(p) + "/datasets/" + ds + "/tables?maxResults=1000", void 0, optId);
						for (const t of Array.isArray(tr.tables) ? tr.tables : []) {
							const type = String(t.type || "TABLE");
							if (type !== "TABLE" && type !== "VIEW" && type !== "MATERIALIZED_VIEW") continue;
							const tid = safeIdent(t.tableReference.tableId, "table");
							out.push({
								sourceId: cfg.id,
								tableId: ds + "." + tid,
								displayName: ds + "." + tid,
								tags: [ds]
							});
						}
					} catch {}
				}
			};
			await Promise.all([
				worker(),
				worker(),
				worker(),
				worker(),
				worker(),
				worker()
			]);
			if (out.length || !optId) {
				if (out.length) return out;
			}
		} catch (e) {
			if (optId) throw e;
		}
		const cli = findBqCli();
		if (!cli) throw new DataVoiceError("bq-auth", "BigQuery 暂无可用读取权限。请在上方切换/新增 BQ 账号，或点「一键授权 BigQuery」。");
		const dsOut = await execFileP$4(cli, [
			"ls",
			"--project_id=" + p,
			"--format=json",
			"--max_results=40"
		], {
			timeout: 6e4,
			maxBuffer: 16777216
		});
		const dsList = JSON.parse(dsOut.stdout || "[]");
		const out = [];
		for (const d of Array.isArray(dsList) ? dsList.slice(0, 20) : []) {
			const ds = safeIdent(d.datasetReference && d.datasetReference.datasetId, "dataset");
			try {
				const tOut = await execFileP$4(cli, [
					"ls",
					"--project_id=" + p,
					"--format=json",
					"--max_results=200",
					ds
				], {
					timeout: 6e4,
					maxBuffer: 16777216
				});
				const tList = JSON.parse(tOut.stdout || "[]");
				for (const t of Array.isArray(tList) ? tList : []) {
					const tid = safeIdent(t.tableReference && t.tableReference.tableId, "table");
					out.push({
						sourceId: cfg.id,
						tableId: ds + "." + tid,
						displayName: ds + "." + tid,
						tags: [ds]
					});
				}
			} catch {}
			if (out.length >= 300) break;
		}
		return out;
	},
	async describeSchema(cfg, tableId) {
		const { ds, tbl } = parseBqTableId(tableId);
		const probedAt = (/* @__PURE__ */ new Date()).toISOString();
		try {
			const fields = await describeOnlySchema(cfg, ds, tbl);
			const rows = [];
			return {
				columns: fields.map((f) => {
					const vals = rows.map((r) => r[f.name]).filter((v) => v !== null && v !== void 0 && v !== "");
					return {
						name: f.name,
						type: mapColumnType(f.type),
						nullable: f.mode !== "REQUIRED" || vals.length < rows.length,
						...vals.length ? { sample: String(vals[0]).slice(0, 80) } : {}
					};
				}),
				probedAt
			};
		} catch {}
		const cli = findBqCli();
		if (!cli) return {
			columns: [],
			probedAt
		};
		const p = await resolveProjectId(cfg);
		const { stdout } = await execFileP$4(cli, [
			"show",
			"--format=json",
			p + ":" + ds + "." + tbl
		], {
			timeout: 6e4,
			maxBuffer: 16777216
		});
		const info = JSON.parse(stdout || "{}");
		const rows = await cliSample(cfg, ds, tbl, 5).catch(() => []);
		return {
			columns: (info.schema && Array.isArray(info.schema.fields) ? info.schema.fields : []).map((f) => {
				const vals = rows.map((r) => r[f.name]).filter((v) => v !== null && v !== void 0 && v !== "");
				return {
					name: f.name,
					type: mapColumnType(f.type),
					nullable: f.mode !== "REQUIRED" || vals.length < rows.length,
					...vals.length ? { sample: String(vals[0]).slice(0, 80) } : {}
				};
			}),
			probedAt
		};
	},
	async sampleRows(cfg, tableId, n) {
		if (!Number.isFinite(n) || n <= 0) return [];
		const { ds, tbl } = parseBqTableId(tableId);
		const limit = Math.min(500, Math.trunc(n));
		try {
			const { rows } = await restSample(cfg, ds, tbl, limit);
			if (rows.length) return rows;
		} catch {}
		return cliSample(cfg, ds, tbl, limit);
	}
};
// src/adapters/mysql.ts
const require = createRequire(import.meta.url);
const MAX_ROWS$1 = 2e3;
const SYSTEM_DBS = [
	"information_schema",
	"mysql",
	"performance_schema",
	"sys"
];
function mysqlConnOf(cfg) {
	const p = cfg.params || {};
	const host = String(p.host || "127.0.0.1").trim();
	const port = Number(String(p.port || "3306").trim());
	if (!Number.isFinite(port) || port <= 0 || port > 65535) throw new DataVoiceError("bad-params", "MySQL 端口不合法: " + String(p.port));
	return {
		host,
		port,
		user: String(p.user || "root").trim() || "root",
		password: String(p.password || ""),
		database: String(p.database || "").trim() || void 0,
		connectTimeout: 8e3
	};
}
function loadMysql2() {
	try {
		return require("mysql2/promise");
	} catch {
		try {
			return createRequire(process.cwd() + "/package.json")("mysql2/promise");
		} catch {
			throw new DataVoiceError("mysql-driver-missing", "MySQL 适配器需要 mysql2 驱动（插件目录执行 npm install mysql2）");
		}
	}
}
function qPart(name, label) {
	const s = String(name || "");
	if (!s || s.length > 120 || s === "." || s === ".." || /[\u0000-\u001f;]/.test(s)) throw new DataVoiceError("bad-table", label + " 不合法: " + JSON.stringify(s));
	return "`" + s.split("`").join("``") + "`";
}
function mysqlTableIdent(tableId, defaultDb) {
	const raw = String(tableId || "").trim();
	if (!raw) throw new DataVoiceError("bad-table", "空表名");
	let db = defaultDb || "";
	let tbl = raw;
	if (raw.includes(".")) {
		const parts = raw.split(".");
		if (parts.length !== 2 || !parts[0] || !parts[1]) throw new DataVoiceError("bad-table", "tableId 应为 table 或 db.table 格式: " + raw);
		db = parts[0];
		tbl = parts[1];
	}
	if (!db) db = "";
	return {
		db,
		tbl,
		sql: (db ? qPart(db, "库名") + "." : "") + qPart(tbl, "表名")
	};
}
async function withMysqlConn(cfg, fn, timeoutMs = 18e3) {
	const mysql = loadMysql2();
	const cc = mysqlConnOf(cfg);
	const conn = await mysql.createConnection({
		host: cc.host,
		port: cc.port,
		user: cc.user,
		password: cc.password,
		database: cc.database,
		connectTimeout: cc.connectTimeout,
		charset: "utf8mb4",
		dateStrings: true,
		supportBigNumbers: true,
		bigNumberStrings: true,
		decimalNumbers: false,
		multipleStatements: false
	});
	const timer = setTimeout(() => {
		try {
			conn.destroy();
		} catch {}
	}, timeoutMs);
	try {
		try {
			await conn.query("SET SESSION TRANSACTION READ ONLY");
		} catch {}
		return await fn(conn);
	} catch (e) {
		const ex = e;
		const msg = ex?.sqlMessage || ex?.message || String(e);
		if (ex?.code === "ECONNREFUSED" || ex?.code === "ETIMEDOUT" || ex?.code === "ENOTFOUND" || String(ex?.code || "").startsWith("PROTOCOL")) throw new DataVoiceError("bad-path", "MySQL 服务器连接失败（" + cc.host + ":" + cc.port + "）：" + msg.slice(0, 120));
		if (ex?.code === "ER_ACCESS_DENIED_ERROR" || ex?.code === "ER_ACCESS_DENIED_NO_PASSWORD_ERROR" || ex?.code === "ER_DBACCESS_DENIED_ERROR") throw new DataVoiceError("bad-params", "MySQL 用户名/密码认证失败（用户 " + cc.user + "@" + cc.host + "）：" + msg.slice(0, 100));
		throw new DataVoiceError("bad-params", "MySQL 查询失败：" + msg.slice(0, 160));
	} finally {
		clearTimeout(timer);
		try {
			await conn.end();
		} catch {
			try {
				conn.destroy();
			} catch {}
		}
	}
}
const mysqlAdapter = {
	kind: "mysql",
	auth: "connection-params",
	prerequisites: [],
	async listTables(cfg) {
		const db = cfg.params && cfg.params.database ? String(cfg.params.database).trim() : "";
		return withMysqlConn(cfg, async (conn) => {
			const sql = db ? "SELECT table_schema, table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema = ? ORDER BY table_name LIMIT 500" : "SELECT table_schema, table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('information_schema','mysql','performance_schema','sys') ORDER BY table_schema, table_name LIMIT 500";
			const [rows] = await conn.query(sql, db ? [db] : []);
			return (Array.isArray(rows) ? rows : []).filter((r) => !SYSTEM_DBS.includes(String(r.TABLE_SCHEMA || r.table_schema || ""))).map((r) => {
				const sch = String(r.TABLE_SCHEMA || r.table_schema || "");
				const tn = String(r.TABLE_NAME || r.table_name || "");
				const tid = db ? tn : sch + "." + tn;
				return {
					sourceId: cfg.id,
					tableId: tid,
					displayName: tid,
					tags: db ? [] : [sch]
				};
			});
		});
	},
	async describeSchema(cfg, tableId) {
		const probedAt = (/* @__PURE__ */ new Date()).toISOString();
		const ident = mysqlTableIdent(tableId, cfg.params && cfg.params.database ? String(cfg.params.database) : "");
		if (!ident.db) throw new DataVoiceError("bad-table", "查询表需指定 database 参数");
		return withMysqlConn(cfg, async (conn) => {
			const [colsRaw] = await conn.query("SELECT column_name, data_type, column_type, is_nullable FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position", [ident.db, ident.tbl]);
			const cols = Array.isArray(colsRaw) ? colsRaw : [];
			let sampleRows = [];
			try {
				const [sr] = await conn.query("SELECT * FROM " + ident.sql + " LIMIT 5");
				sampleRows = Array.isArray(sr) ? sr : [];
			} catch {
				sampleRows = [];
			}
			return {
				columns: cols.map((c) => {
					const name = String(c.COLUMN_NAME || c.column_name || "");
					const sample = sampleRows.map((r) => r[name]).find((v) => v !== null && v !== void 0);
					return {
						name,
						type: mapColumnType(String(c.DATA_TYPE || c.data_type || ""), String(c.COLUMN_TYPE || c.column_type || "")),
						nullable: String(c.IS_NULLABLE || c.is_nullable || "YES") === "YES",
						...sample !== void 0 ? { sample: String(sample).slice(0, 80) } : {}
					};
				}),
				probedAt
			};
		});
	},
	async sampleRows(cfg, tableId, n) {
		if (!Number.isFinite(n) || n <= 0) return [];
		const limit = Math.min(Math.trunc(n), MAX_ROWS$1);
		const ident = mysqlTableIdent(tableId, cfg.params && cfg.params.database ? String(cfg.params.database) : "");
		if (!ident.db) throw new DataVoiceError("bad-table", "查询表需指定 database 参数");
		return withMysqlConn(cfg, async (conn) => {
			const [rows] = await conn.query("SELECT * FROM " + ident.sql + " LIMIT " + limit);
			return Array.isArray(rows) ? rows.map((r) => {
				const o = {};
				for (const [k, v] of Object.entries(r)) o[k] = v instanceof Date ? v.toISOString().slice(0, 19).replace("T", " ") : v;
				return o;
			}) : [];
		});
	}
};
/** 原生下推只读 SQL（会话强制 READ ONLY，结果转 lossless JSON）。 */
async function runMysqlReadOnlyQuery(cfg, sql, maxRows = 500) {
	const clean = String(sql || "").trim().replace(/;+$/, "");
	return withMysqlConn(cfg, async (conn) => {
		const [rows] = await conn.query(clean);
		return (Array.isArray(rows) ? rows.slice(0, maxRows) : []).map((r) => {
			const o = {};
			for (const [k, v] of Object.entries(r)) o[k] = v instanceof Date ? v.toISOString().slice(0, 19).replace("T", " ") : v === void 0 || typeof v === "bigint" ? v === void 0 ? null : Number(v) : v;
			return o;
		});
	});
}
// src/adapters/clickhouse.ts
const MAX_ROWS = 2e3;
function chEndpoint(cfg) {
	const p = cfg.params || {};
	const host = String(p.host || "127.0.0.1").trim();
	const port = Number(String(p.port || "8123").trim());
	if (!Number.isFinite(port) || port <= 0 || port > 65535) throw new DataVoiceError("bad-params", "ClickHouse 端口不合法: " + String(p.port));
	return {
		baseUrl: (String(p.protocol || (port === 8443 ? "https" : "http")).replace(":", "") === "https" ? "https" : "http") + "://" + host + ":" + port + "/",
		user: String(p.user || "default").trim(),
		password: String(p.password || "")
	};
}
function sqlStr(s) {
	return "'" + String(s || "").replace(/'/g, "''") + "'";
}
async function chQuery(cfg, sql, maxRows = 1e4) {
	const ep = chEndpoint(cfg);
	const fullSql = sql.trim().replace(/;+$/, "") + " FORMAT JSON";
	const url = ep.baseUrl + "?readonly=1&max_result_rows=" + Math.min(2e5, maxRows) + "&result_overflow_mode=break&max_execution_time=25";
	let resp;
	try {
		resp = await fetch(url, {
			method: "POST",
			headers: {
				"X-ClickHouse-User": ep.user,
				"X-ClickHouse-Key": ep.password
			},
			body: fullSql,
			signal: AbortSignal.timeout(3e4)
		});
	} catch (e) {
		throw new DataVoiceError("bad-path", "ClickHouse 服务器连接失败（" + ep.baseUrl + "）：" + String(e?.message || e).slice(0, 120));
	}
	const text = await resp.text();
	if (!resp.ok) {
		const msg = text.replace(/\s+/g, " ").trim().slice(0, 200);
		if (resp.status === 401 || resp.status === 403 || msg.indexOf("AUTHENTICATION_FAILED") >= 0) throw new DataVoiceError("bad-params", "ClickHouse 认证失败：" + msg);
		throw new DataVoiceError("bad-params", "ClickHouse 查询失败（HTTP " + resp.status + "）：" + msg);
	}
	const j = JSON.parse(text);
	return Array.isArray(j.data) ? j.data : [];
}
function qIdent(s) {
	const v = String(s || "");
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(v)) throw new DataVoiceError("bad-table", "ClickHouse 标识符不合法: " + JSON.stringify(v));
	return "`" + v.split("`").join("``") + "`";
}
/** 统一解析并白名单校验 database.table（三处方法共用，杜绝未过 qIdent 就直接拼元数据 SQL）。 */
function resolveChTable(cfg, tableId) {
	let db = cfg.params && cfg.params.database ? String(cfg.params.database).trim() : "", tbl = String(tableId || "");
	if (tbl.includes(".")) {
		const parts = tbl.split(".");
		if (parts.length !== 2) throw new DataVoiceError("bad-table", "tableId 格式错误: " + tbl);
		db = parts[0];
		tbl = parts[1];
	}
	qIdent(db);
	qIdent(tbl);
	return {
		db,
		tbl
	};
}
const clickhouseAdapter = {
	kind: "clickhouse",
	auth: "connection-params",
	prerequisites: [],
	async listTables(cfg) {
		const db = cfg.params && cfg.params.database ? qIdent(String(cfg.params.database).trim()) && String(cfg.params.database).trim() : "";
		return (await chQuery(cfg, db ? "SELECT database, name FROM system.tables WHERE database = " + sqlStr(db) + " ORDER BY name LIMIT 1000" : "SELECT database, name FROM system.tables WHERE database NOT IN ('system') ORDER BY database, name LIMIT 2000")).map((r) => {
			const sch = String(r.database || "");
			const tn = String(r.name || "");
			const tid = db ? tn : sch + "." + tn;
			return {
				sourceId: cfg.id,
				tableId: tid,
				displayName: tid,
				tags: db ? [] : [sch]
			};
		});
	},
	async describeSchema(cfg, tableId) {
		const probedAt = (/* @__PURE__ */ new Date()).toISOString();
		const { db, tbl } = resolveChTable(cfg, tableId);
		const rows = await chQuery(cfg, "SELECT name, type FROM system.columns WHERE database = " + sqlStr(db) + " AND table = " + sqlStr(tbl) + " ORDER BY position");
		const sample = await chQuery(cfg, "SELECT * FROM " + qIdent(db) + "." + qIdent(tbl) + " LIMIT 5", 10).catch(() => []);
		return {
			columns: rows.map((x) => {
				const name = String(x.name);
				const vals = sample.map((row) => row[name]).filter((v) => v !== null && v !== void 0);
				return {
					name,
					type: mapColumnType(String(x.type)),
					nullable: String(x.type).indexOf("Nullable") === 0,
					...vals.length ? { sample: String(vals[0]).slice(0, 80) } : {}
				};
			}),
			probedAt
		};
	},
	async sampleRows(cfg, tableId, n) {
		if (!Number.isFinite(n) || n <= 0) return [];
		const limit = Math.min(Math.trunc(n), MAX_ROWS);
		const { db, tbl } = resolveChTable(cfg, tableId);
		return chQuery(cfg, "SELECT * FROM " + qIdent(db) + "." + qIdent(tbl) + " LIMIT " + limit, limit);
	}
};
// src/adapters/contract.ts
const REGISTRY = {
	demo: demoAdapter,
	local: localAdapter,
	sqlite: sqliteAdapter,
	pg: pgAdapter,
	bq: bqAdapter,
	mysql: mysqlAdapter,
	clickhouse: clickhouseAdapter,
	"lark-base": larkBaseAdapter,
	"lark-sheet": larkSheetAdapter,
	"gws-sheet": gwsSheetAdapter
};
function getAdapter(kind) {
	const a = REGISTRY[kind];
	if (!a) throw new DataVoiceError("not-supported", "源类型 " + kind + " 暂未实现（支持 demo/local/sqlite/pg/mysql/clickhouse/bq/lark-base/lark-sheet/gws-sheet）");
	return a;
}
// src/probes.ts
const execFileP$3 = promisify(execFile);
const PREREQ_DOC_URLS = {
	"lark-cli": "https://github.com/larksuite/cli",
	"gws": "https://github.com/googleworkspace/cli",
	"bq": "https://cloud.google.com/bigquery/docs/bq-cli"
};
async function checkPrerequisites(kind) {
	const adapter = getAdapter(kind);
	const out = [];
	for (const p of adapter.prerequisites || []) {
		const bin = p.check ? p.check.split(/\s+/)[0] : p.name;
		let installed = false;
		try {
			await execFileP$3("sh", ["-c", "command -v " + bin.replace(/[^A-Za-z0-9_-]/g, "")], { timeout: 3e3 });
			installed = true;
		} catch {
			installed = false;
		}
		const optional = [
			"pg",
			"bq",
			"lark-base",
			"lark-sheet",
			"gws-sheet"
		].includes(kind);
		out.push({
			name: p.name,
			installed,
			optional,
			guide: p.guide,
			...PREREQ_DOC_URLS[p.name] ? { docUrl: PREREQ_DOC_URLS[p.name] } : {}
		});
	}
	return out;
}
async function runSourceProbeCheck(cfg) {
	const res = await probeSource(cfg);
	const prereqs = await checkPrerequisites(cfg.kind);
	return {
		ok: res.ok,
		detail: res.detail,
		checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
		prereqs
	};
}
async function probeSource(cfg) {
	if (!cfg || !cfg.kind) return {
		ok: false,
		detail: "缺少数据源类型 kind"
	};
	try {
		if (cfg.kind === "demo" && !cfg.params?.demoRoot) {
			const tables = await getAdapter("demo").listTables(cfg);
			return {
				ok: tables.length > 0,
				detail: "内置示例数据（包内 CSV）可用，共 " + tables.length + " 张表"
			};
		}
		if (cfg.kind === "local" || cfg.kind === "demo" && cfg.params?.demoRoot) {
			const root = cfg.kind === "local" ? cfg.params?.rootPath : cfg.params?.demoRoot;
			if (!root) return {
				ok: false,
				detail: "缺路径参数（本地文件夹或文件路径 rootPath）"
			};
			const s = await stat(root).catch(() => null);
			return s ? {
				ok: true,
				detail: (s.isDirectory() ? "目录" : "文件") + "存在且可读: " + root
			} : {
				ok: false,
				detail: "路径不存在或不可读: " + root
			};
		}
		if (cfg.kind === "sqlite") {
			const dbPath = cfg.params?.dbPath;
			if (!dbPath) return {
				ok: false,
				detail: "缺 params.dbPath（本地 SQLite 文件路径）"
			};
			new DatabaseSync(dbPath, { readOnly: true }).close();
			return {
				ok: true,
				detail: "SQLite 只读连接成功: " + dbPath
			};
		}
		const tables = await getAdapter(cfg.kind).listTables(cfg);
		return {
			ok: true,
			detail: cfg.kind + " 连接成功，共 " + tables.length + " 张表"
		};
	} catch (error) {
		return {
			ok: false,
			detail: error?.message || String(error)
		};
	}
}
// src/query-tool.ts
function toSqlValue(v) {
	if (v === null || v === void 0) return null;
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "boolean") return v ? 1 : 0;
	if (typeof v === "bigint") return Number(v);
	const s = String(v);
	if (/^-?\d+(\.\d+)?$/.test(s) && s.length < 18) {
		const n = Number(s);
		if (Number.isFinite(n)) return n;
	}
	return s;
}
async function resolveSource(store, sourceId) {
	const all = await store.listSources();
	const found = all.find((s) => s.id === sourceId) || all.find((s) => s.name === sourceId);
	if (!found) throw new DataVoiceError("not-found", "未找到数据源 '" + sourceId + "'，可用 datavoice_list_sources 查看当前可用源");
	return found;
}
function isNativeSqlKind(kind) {
	return kind === "sqlite" || kind === "pg" || kind === "mysql";
}
async function execNativeReadOnlySql(cfg, sql, limit) {
	const wrapped = "SELECT * FROM (" + assertReadOnlySql(sql) + ") AS _dv_sub LIMIT " + Math.max(1, Math.min(1e3, limit));
	if (cfg.kind === "sqlite") return {
		rows: runSqliteReadOnlyQuery(cfg, wrapped, limit + 1).slice(0, limit),
		scope: "full"
	};
	if (cfg.kind === "mysql") return {
		rows: (await runMysqlReadOnlyQuery(cfg, wrapped, limit + 1)).slice(0, limit),
		scope: "full"
	};
	if (cfg.kind === "pg") return {
		rows: parseCsv(await runPsql(pgConnOf(cfg), wrapped, true, 3e4)).slice(0, limit).map((r) => toLossless(r)),
		scope: "full"
	};
	throw new Error("kind " + cfg.kind + " 不支持原生 SQL 下推");
}
async function querySourceData(deps, args) {
	const sourceId = String(args?.sourceId || "").trim();
	if (!sourceId) throw new DataVoiceError("bad-params", "sourceId 必填（取自 @ 引用标签的 sourceId 属性）");
	const cfg = await resolveSource(deps.store, sourceId);
	const adapter = getAdapter(cfg.kind);
	const limit = Math.min(500, clampLimit(args?.limit, 50, 500) || 50);
	const sqlTasks = [];
	if (Array.isArray(args?.queries) && args.queries.length) args.queries.slice(0, 20).forEach((q, i) => {
		sqlTasks.push({
			label: String(q && (q.name || q.title) || "查询" + (i + 1)),
			sql: String(q && q.sql || "")
		});
	});
	else if (args?.sql && String(args.sql).trim()) sqlTasks.push({
		label: "查询结果",
		sql: String(args.sql)
	});
	if (!sqlTasks.length) {
		let targetIds = [];
		if (Array.isArray(args?.tables) && args.tables.length) targetIds = args.tables.map(String).map((s) => s.trim()).filter(Boolean);
		else if (args?.tableId && String(args.tableId).trim()) targetIds = [String(args.tableId).trim()];
		if (!targetIds.length) targetIds = (await adapter.listTables(cfg)).slice(0, 8).map((r) => r.tableId);
		const results = [];
		for (const tid of targetIds.slice(0, 10)) try {
			const cleanRows = (await adapter.sampleRows(cfg, tid, limit)).map((r) => toLossless(r));
			const cols = Array.from(new Set(cleanRows.flatMap((r) => Object.keys(r)))).slice(0, 30);
			results.push({
				label: tid,
				table: tid,
				columns: cols,
				rows: cleanRows,
				rowCount: cleanRows.length,
				scope: cleanRows.length >= limit ? "sample" : "full"
			});
		} catch (e) {
			results.push({
				label: tid,
				table: tid,
				columns: [],
				rows: [],
				rowCount: 0,
				scope: "sample",
				error: String(e?.message || e).slice(0, 200)
			});
		}
		return toLossless({
			sourceId: cfg.id,
			sourceName: cfg.name,
			kind: cfg.kind,
			results
		});
	}
	if (isNativeSqlKind(cfg.kind)) {
		const results = [];
		for (const t of sqlTasks) try {
			const { rows } = await execNativeReadOnlySql(cfg, t.sql, limit);
			const cleanRows = rows.map((r) => toLossless(r));
			results.push({
				label: t.label,
				columns: cleanRows.length ? Object.keys(cleanRows[0]).slice(0, 30) : [],
				rows: cleanRows,
				rowCount: cleanRows.length,
				scope: "full"
			});
		} catch (e) {
			results.push({
				label: t.label,
				columns: [],
				rows: [],
				rowCount: 0,
				scope: "full",
				error: String(e?.message || e).slice(0, 240)
			});
		}
		return toLossless({
			sourceId: cfg.id,
			sourceName: cfg.name,
			kind: cfg.kind,
			results
		});
	}
	const db = new DatabaseSync(":memory:");
	try {
		let targetIds = [];
		if (Array.isArray(args?.tables) && args.tables.length) targetIds = args.tables.map(String);
		else if (args?.tableId && String(args.tableId).trim()) targetIds = [String(args.tableId).trim()];
		if (!targetIds.length) targetIds = (await adapter.listTables(cfg)).slice(0, 12).map((r) => r.tableId);
		const maxScan = Math.max(200, Math.min(5e3, Math.trunc(Number(args?.maxRows) || 2e3)));
		const used = /* @__PURE__ */ new Set();
		const loadedNotes = [];
		for (const tid of targetIds) try {
			const rs = await adapter.sampleRows(cfg, tid, maxScan);
			const cols = Array.from(new Set(rs.flatMap((r) => Object.keys(r || {})))).slice(0, 40);
			const shortName = tid.includes(".") ? tid.split(".").pop() : tid;
			const pName = !used.has(shortName) ? shortName : !used.has(tid) ? tid : "t_" + used.size;
			db.exec("CREATE TABLE " + quoteIdent(pName) + " (" + (cols.length ? cols.map((c) => quoteIdent(c)).join(", ") : "__empty TEXT") + ")");
			used.add(pName);
			if (cols.length) {
				const stmt = db.prepare("INSERT INTO " + quoteIdent(pName) + " VALUES (" + cols.map(() => "?").join(",") + ")");
				for (const r of rs) stmt.run(...cols.map((c) => toSqlValue(r[c])));
			}
			if (tid !== pName && !used.has(tid)) try {
				db.exec("CREATE VIEW " + quoteIdent(tid) + " AS SELECT * FROM " + quoteIdent(pName));
				used.add(tid);
			} catch {}
			loadedNotes.push(tid + "→" + pName + "(" + rows_len(rs) + "行, 列:" + cols.slice(0, 10).join("/") + ")");
		} catch (e) {
			loadedNotes.push(tid + " 载入失败: " + String(e.message).slice(0, 80));
		}
		const results = [];
		for (const t of sqlTasks) try {
			const clean = assertReadOnlySql(t.sql);
			const cleanRows = db.prepare("SELECT * FROM (" + clean + ") LIMIT " + limit).all().map((r) => toLossless(r));
			results.push({
				label: t.label,
				columns: cleanRows.length ? Object.keys(cleanRows[0]).slice(0, 30) : [],
				rows: cleanRows,
				rowCount: cleanRows.length,
				scope: "sample"
			});
		} catch (e) {
			results.push({
				label: t.label,
				columns: [],
				rows: [],
				rowCount: 0,
				scope: "sample",
				error: String(e?.message || e).slice(0, 180)
			});
		}
		return toLossless({
			sourceId: cfg.id,
			sourceName: cfg.name,
			kind: cfg.kind,
			results: results.map((r) => ({
				...r,
				scope: "sample"
			}))
		});
	} finally {
		try {
			db.close();
		} catch {}
	}
}
function rows_len(r) {
	return Array.isArray(r) ? r.length : 0;
}
function makeQueryTool(deps) {
	return {
		name: "datavoice_query",
		description: "按需读取 data-voice 数据源的真实数据行或执行只读 SQL 统计（补充工具；被 @ 的数据源初始样本已由插件自动附在上下文中，通常无需先调本工具，仅在需要更多数据或精确统计时使用）。返回结果结构固定为 results 数组，每项含 { label, columns, rows, rowCount, scope, error? }。SQL 模式支持 sqlite/pg/mysql 原生只读下推（全量精确）及其它源的隔离内存库跨表 JOIN/GROUP BY。",
		parameters: {
			type: "object",
			properties: {
				sourceId: {
					type: "string",
					description: "数据源 id（取自 @ 引用标签的 sourceId 属性）"
				},
				tableId: {
					type: "string",
					description: "可选：指定单张表拉取数据行（不传则拉该源多张表的行）"
				},
				tables: {
					type: "array",
					items: { type: "string" },
					description: "可选：指定多张表的 tableId 列表"
				},
				sql: {
					type: "string",
					description: "可选：单条只读 SELECT/WITH SQL"
				},
				queries: {
					type: "array",
					items: {
						type: "object",
						properties: {
							name: { type: "string" },
							sql: { type: "string" }
						},
						required: ["sql"],
						additionalProperties: false
					},
					description: "可选：批量只读 SELECT 列表（最多 20 条），一次调用返回全部统计结果到 results 数组"
				},
				limit: {
					type: "number",
					description: "可选：每个结果集返回的最大行数，默认 50，最大 500"
				},
				maxRows: {
					type: "number",
					description: "可选：非 SQL 源在内存计算时每表载入的最大样本行数（默认 2000）"
				}
			},
			required: ["sourceId"],
			additionalProperties: false
		},
		output: {
			schema: {
				type: "object",
				properties: {
					sourceId: { type: "string" },
					sourceName: { type: "string" },
					kind: { type: "string" },
					results: { type: "array" }
				},
				required: [
					"sourceId",
					"sourceName",
					"kind",
					"results"
				]
			},
			render: (_args, value) => {
				const v = value;
				const lines = ["数据源: " + v.sourceName + "（id=" + v.sourceId + "，类型=" + v.kind + "）"];
				const list = Array.isArray(v.results) ? v.results : [];
				lines.push("共 " + list.length + " 个结果块（结构：results[] 数组，每项含 label / columns / rows / rowCount / error）：");
				for (const item of list) {
					lines.push("");
					lines.push("### " + item.label + (item.error ? "（执行失败: " + item.error + "）" : "（" + item.rowCount + " 行" + (item.scope === "sample" ? "，样本/限量" : "") + "）"));
					if (!item.error) lines.push(renderMarkdownTable(item.rows || [], item.columns));
				}
				return [{
					type: "text",
					text: lines.join("\n")
				}];
			}
		},
		async execute(args) {
			return toLossless(await querySourceData({
				store: deps.store,
				tenant: deps.tenant
			}, args || {}));
		}
	};
}
// src/source-preview.ts
const previewCache = /* @__PURE__ */ new Map();
const MAX_PREVIEW_KEYS = 600;
function setPreview(sourceId, tableId, rows) {
	const key = sourceId + "\0" + tableId;
	if (previewCache.size >= MAX_PREVIEW_KEYS && !previewCache.has(key)) {
		const first = previewCache.keys().next();
		if (!first.done) previewCache.delete(first.value);
	}
	previewCache.set(key, rows);
}
function getPreview(sourceId, tableId) {
	return previewCache.get(sourceId + "\0" + tableId);
}
function candidatePreviewKey(kind, params) {
	const sorted = {};
	for (const k of Object.keys(params || {}).sort()) sorted[k] = params[k];
	return JSON.stringify({
		kind,
		params: sorted
	});
}
async function buildCandidatePreview(kind, params) {
	const key = candidatePreviewKey(kind, params);
	const typeLabel = KIND_LABEL[kind] || String(kind);
	const now = (/* @__PURE__ */ new Date()).toISOString();
	const cfg = {
		id: "preview-cand",
		kind,
		name: typeLabel,
		visibility: "personal",
		owner: "preview",
		params,
		createdAt: now
	};
	try {
		const adapter = getAdapter(kind);
		const refs = await adapter.listTables(cfg);
		const slice = refs.slice(0, 6);
		const tables = new Array(slice.length);
		let cursor = 0;
		const worker = async () => {
			while (cursor < slice.length) {
				const idx = cursor++;
				const ref = slice[idx];
				const cleanRows = sanitizePreviewRows(await adapter.sampleRows(cfg, ref.tableId, 5).catch(() => []), 5);
				const schema = cleanRows.length ? null : await adapter.describeSchema(cfg, ref.tableId).catch(() => null);
				const columns = cleanRows.length ? colNamesOf(cleanRows) : schema ? schema.columns.map((c) => c.name).slice(0, 24) : [];
				tables[idx] = {
					tableId: ref.tableId,
					displayName: ref.displayName || ref.tableId,
					columns,
					sampleRows: cleanRows
				};
			}
		};
		await Promise.all([
			worker(),
			worker(),
			worker()
		]);
		return {
			key,
			ok: true,
			kind,
			typeLabel,
			totalTables: refs.length,
			tables,
			...refs.length > 6 ? { truncated: true } : {},
			updatedAt: now
		};
	} catch (e) {
		const ex = e;
		return {
			key,
			ok: false,
			kind,
			typeLabel,
			totalTables: 0,
			tables: [],
			error: String(ex?.message || e).slice(0, 260),
			...ex?.code ? { code: ex.code } : {},
			updatedAt: now
		};
	}
}
// src/tools.ts
const LIST_TABLES_LIMIT = 200;
function accessText(kind) {
	return "adapter:" + kind + "（" + (KIND_LABEL[kind] || kind) + "，只读）";
}
async function findSource(store, sourceId) {
	const cfg = (await store.listSources()).find((s) => s.id === sourceId);
	if (!cfg) throw new DataVoiceError("not-found", "数据源未注册: " + sourceId + "（先登记，或用 datavoice_list_sources 看现有源）");
	return cfg;
}
async function fillPreviewCache(adapter, cfg, tableId) {
	try {
		const rows = await adapter.sampleRows(cfg, tableId, 5);
		setPreview(cfg.id, tableId, sanitizePreviewRows(rows, 5));
	} catch {}
}
/** 懒建档：无 schema 快照档案时探查 schema 写入（已有档案只读不重复打源）。 */
async function ensureProfile(store, tenant, cfg, tableId, displayName) {
	const existing = await store.readProfile(tenant, cfg.id, tableId, cfg.kind);
	if (existing && existing.schemaSnapshot) return existing;
	const schema = await getAdapter(cfg.kind).describeSchema(cfg, tableId);
	await fillPreviewCache(getAdapter(cfg.kind), cfg, tableId);
	return store.upsertSchemaSnapshot(tenant, {
		sourceId: cfg.id,
		tableId,
		sourceKind: cfg.kind,
		schema,
		displayName,
		access: accessText(cfg.kind)
	});
}
function jsonText(_args, value) {
	return [{
		type: "text",
		text: JSON.stringify(value, null, 2)
	}];
}
function createDataVoiceTools(deps) {
	const { store, tenant } = deps;
	const listSources = {
		name: "datavoice_list_sources",
		description: "列出 data-voice 已登记的全部数据源（id、kind、名称、visibility/owner 登记、连接参数与最近探查状态）。无参数。需要分析数据时先调用它拿到 sourceId，再用 datavoice_list_tables 看该源的表清单。",
		parameters: {
			type: "object",
			properties: {},
			additionalProperties: false
		},
		output: {
			schema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						kind: { type: "string" },
						name: { type: "string" },
						visibility: { type: "string" },
						owner: { type: "string" },
						params: { type: "object" },
						createdAt: { type: "string" },
						lastProbe: { type: "string" },
						probeOk: { type: "boolean" }
					}
				}
			},
			render: jsonText
		},
		async execute() {
			return store.listSources();
		}
	};
	const listTables = {
		name: "datavoice_list_tables",
		description: "列出数据源下的全部表（tableId + displayName）；无档案的表自动懒建档（登记 schema 快照），无需再单独建档。单次最多返回 200 张表，超出部分被截断。",
		parameters: {
			type: "object",
			properties: { sourceId: {
				type: "string",
				description: "数据源 id，取自 datavoice_list_sources（如 demo / 本地源 id）"
			} },
			required: ["sourceId"],
			additionalProperties: false
		},
		output: {
			schema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						sourceId: { type: "string" },
						tableId: { type: "string" },
						displayName: { type: "string" },
						tags: {
							type: "array",
							items: { type: "string" }
						}
					}
				}
			},
			render: jsonText
		},
		async execute(args) {
			const sourceId = String(args?.sourceId ?? "").trim();
			const cfg = await findSource(store, sourceId);
			const refs = await getAdapter(cfg.kind).listTables(cfg);
			const out = [];
			for (const ref of refs) {
				if (out.length >= LIST_TABLES_LIMIT) break;
				await ensureProfile(store, tenant, cfg, ref.tableId);
				out.push(ref);
			}
			await deps.sync?.();
			return out;
		}
	};
	const readProfile = {
		name: "datavoice_read_profile",
		description: "读取一张表（或一个数据源）的完整数据档案 Data Profile（第一部分概述 overview + 第二部分全部已批准业务规则 rules + schema 快照）。用于拿到候选表后读取口径、指标公式、枚举场景、连表规则和示例 SQL。样本数据行请用 datavoice_query。",
		parameters: {
			type: "object",
			properties: {
				sourceId: {
					type: "string",
					description: "数据源 id"
				},
				tableId: {
					type: "string",
					description: "表的 tableId（传它读表级数据档案；不传则读该源的源级数据档案）"
				}
			},
			required: ["sourceId"],
			additionalProperties: false
		},
		output: {
			schema: {
				type: "object",
				properties: {
					scope: { type: "string" },
					sourceId: { type: "string" },
					tableId: { type: "string" },
					profile: { type: "object" },
					message: { type: "string" }
				},
				required: [
					"scope",
					"sourceId",
					"tableId",
					"profile",
					"message"
				]
			},
			render: jsonText
		},
		async execute(args) {
			const sourceId = String(args?.sourceId ?? "").trim();
			const tableId = args?.tableId ? String(args.tableId).trim() : void 0;
			const cfg = await findSource(store, sourceId);
			if (tableId) {
				const doc = await ensureProfile(store, tenant, cfg, tableId);
				await deps.sync?.();
				return {
					scope: "table",
					sourceId,
					tableId,
					profile: doc,
					message: "已读取表级数据档案（overview 为适用场景概述，rules 为已批准规则，pending 为尚未批准的提案仅供参考不可当作正式规则）"
				};
			}
			const srcProf = await store.readProfile(tenant, sourceId, void 0, cfg.kind);
			return {
				scope: "source",
				sourceId,
				tableId: "",
				profile: srcProf || {},
				message: srcProf ? "已读取源级数据档案" : "该数据源暂未建立源级数据档案（overview 可在侧边栏「数据档案」页补全或提规则提案）"
			};
		}
	};
	const profileOverviews = {
		name: "datavoice_profile_overviews",
		description: "获取所有数据源与数据表的实时「数据档案概述」清单（每张表仅含一句话介绍、什么时候用、什么时候不用与关键词，轻量）。用于用户未指定表时渐进式找表：先读此清单选出 2~5 张候选表，再用 datavoice_read_profile 读候选表完整规则。数据实时读取，无缓存索引文件。",
		parameters: {
			type: "object",
			properties: { keyword: {
				type: "string",
				description: "可选检索关键词（空格分隔多个词，按命中匹配排序）。不填则返回全部概述（最多 200 张表）。"
			} },
			additionalProperties: false
		},
		output: {
			schema: {
				type: "object",
				properties: {
					generated_at: { type: "string" },
					guide: { type: "string" },
					sourceCount: { type: "number" },
					sources: { type: "array" },
					totalMatchingTables: { type: "number" },
					tablesTruncated: { type: "boolean" },
					tables: { type: "array" }
				},
				required: [
					"generated_at",
					"guide",
					"sourceCount",
					"sources",
					"totalMatchingTables",
					"tablesTruncated",
					"tables"
				]
			},
			render: jsonText
		},
		async execute(args) {
			const keyword = args?.keyword ? String(args.keyword).trim() : void 0;
			const sources = await store.listSources();
			const srcNameById = new Map(sources.map((s) => [s.id, s.name]));
			const srcProfList = await store.listSourceProfiles(tenant);
			return buildOverviewCatalog(sources.map((s) => {
				const hit = srcProfList.find((x) => x.sourceId === s.id);
				return {
					profile: hit ? hit.profile : {
						source_id: s.id,
						table_source: s.kind,
						overview_status: "draft",
						overview: {
							summary: s.name,
							when_to_use: "（尚未编写源级概述）",
							keywords: []
						}
					},
					sourceName: s.name
				};
			}), (await store.listTableProfiles(tenant)).map(({ tableId, profile }) => ({
				tableId,
				profile,
				sourceName: srcNameById.get(profile.source_id) || profile.source_id
			})), keyword);
		}
	};
	const rulePropProps = {
		sourceId: {
			type: "string",
			description: "数据源 id"
		},
		tableId: {
			type: "string",
			description: "表 tableId；处理源级数据档案时不传"
		},
		bucket: {
			type: "string",
			enum: RULE_BUCKETS,
			description: "规则分类桶：" + RULE_BUCKETS.map((b) => b + "=" + RULE_BUCKET_SHORT[b]).join("，")
		},
		target_id: {
			type: "number",
			description: "仅 action=update_rule 时必填：要修改的已有规则编号"
		},
		rules_name: {
			type: "string",
			description: "规则名称（≤60 字）"
		},
		content: {
			type: "string",
			description: "规则正文说明（口径、条件或场景说明）"
		},
		origin: {
			type: "string",
			enum: ["engineer", "business"],
			description: "来源：engineer=数据工程师规范，business=业务使用经验"
		},
		sql: {
			type: "string",
			description: "仅 example_sql 桶必填：只读典型 SQL（须含 WHERE/GROUP BY/JOIN 之一）"
		},
		cases: {
			type: "array",
			description: "仅 enum_scenarios 桶必填：[{ scene: \"场景\", values: [\"枚举值1\",\"枚举值2\"] }]"
		},
		overview: {
			type: "object",
			description: "action=update_overview 或 save_overview 时使用：{ summary, when_to_use, when_not_to_use?, grain?, keywords? }"
		},
		rationale: {
			type: "string",
			description: "写入理由（≥10 字），说明为什么这条属于值得长期沉淀的稳定规则"
		}
	};
	const extractProposalInput = (args) => ({
		action: args.action === "update_rule" || args.action === "update_overview" ? args.action : "add_rule",
		...args.bucket !== void 0 ? { bucket: String(args.bucket) } : {},
		...args.target_id !== void 0 ? { target_id: Number(args.target_id) } : {},
		...args.rules_name !== void 0 ? { rules_name: args.rules_name } : {},
		...args.content !== void 0 ? { content: args.content } : {},
		...args.origin !== void 0 ? { origin: args.origin } : {},
		...args.sql !== void 0 ? { sql: args.sql } : {},
		...args.cases !== void 0 ? { cases: args.cases } : {},
		...args.overview !== void 0 ? { overview: args.overview } : {},
		rationale: args.rationale !== void 0 ? String(args.rationale) : ""
	});
	const rulePropose = {
		name: "datavoice_rule_propose",
		description: "提交数据档案规则或概述提案到「待审批」区（默认不会直接写入正式规则）。必须先做三分类判断并用 category_check 申报（只有 must_write 才进待审批；not_allowed/not_now 会被拦截不写入），并填 rationale 说明理由。规则编号在审批通过那一刻才按顺序分配。",
		parameters: {
			type: "object",
			properties: {
				...rulePropProps,
				action: {
					type: "string",
					enum: [
						"add_rule",
						"update_rule",
						"update_overview"
					],
					description: "add_rule 新增规则（默认）/ update_rule 修改已有规则（配 target_id）/ update_overview 补充修改概述（配 overview）"
				},
				category_check: {
					type: "string",
					enum: [
						"must_write",
						"not_allowed",
						"not_now"
					],
					description: "三分类写入判断：must_write=真正必须写；not_allowed=不能写（一次性/具体数值/敏感/猜测）；not_now=暂不需要现在写"
				}
			},
			required: [
				"sourceId",
				"category_check",
				"rationale"
			],
			additionalProperties: false
		},
		output: {
			schema: {
				type: "object",
				properties: {
					result: { type: "string" },
					pendingId: { type: "string" },
					target: { type: "string" },
					message: { type: "string" }
				},
				required: [
					"result",
					"pendingId",
					"target",
					"message"
				]
			},
			render: jsonText
		},
		async execute(args) {
			const sourceId = String(args?.sourceId ?? "").trim();
			const tableId = args?.tableId ? String(args.tableId).trim() : void 0;
			const cfg = await findSource(store, sourceId);
			if (tableId) await ensureProfile(store, tenant, cfg, tableId);
			const input = {
				...extractProposalInput(args),
				category_check: String(args?.category_check || "")
			};
			const res = await store.proposeRule(tenant, {
				sourceId,
				...tableId ? { tableId } : {},
				sourceKind: cfg.kind,
				displayName: cfg.name,
				input
			});
			await deps.sync?.();
			if (res.filtered || !res.proposal) return {
				result: "filtered",
				pendingId: "",
				target: "",
				message: res.filtered?.message || "未进入待审批队列"
			};
			const p = res.proposal;
			return {
				result: "pending",
				pendingId: p.pending_id,
				target: ruleTargetDescription(p),
				message: "已提交到「" + (tableId || sourceId) + "」数据档案的待审批区（未写入正式规则，未占用正式编号）。请在侧边栏「数据档案」页提醒用户审批；若用户在对话中已明确表示同意写入，可用 datavoice_rule_review（action=\"approve\", pendingId=\"" + p.pending_id + "\"）直接批准。"
			};
		}
	};
	const ruleReview = {
		name: "datavoice_rule_review",
		description: "浏览或处理数据档案待审批提案、或在用户明确同意后直接写入规则/概述。action=list 列出待审批（可跨全部表）；approve 批准提案（后端在串行锁内现场分配正式编号）；reject 驳回；approve_direct 用于对话中用户已明确同意后立即写入；save_overview / delete_rule 用于直接维护概述或删除规则。",
		parameters: {
			type: "object",
			properties: {
				...rulePropProps,
				action: {
					type: "string",
					enum: [
						"list",
						"approve",
						"reject",
						"approve_direct",
						"save_overview",
						"delete_rule"
					],
					description: "list=列出待审批；approve=批准待批提案(需 pendingId)；reject=驳回(需 pendingId)；approve_direct=对话中用户已同意时直接写入；save_overview=直接保存概述(需 overview)；delete_rule=删除已有正式规则(需 bucket 和 rulesId)"
				},
				pendingId: {
					type: "string",
					description: "approve 或 reject 时的待审批提案 pendingId"
				},
				rulesId: {
					type: "number",
					description: "delete_rule 时要删除的正式规则 rules_id"
				}
			},
			required: ["action"],
			additionalProperties: false
		},
		output: {
			schema: {
				type: "object",
				properties: {
					result: { type: "string" },
					assignedRulesId: { type: "number" },
					items: { type: "array" },
					profile: { type: "object" },
					message: { type: "string" }
				},
				required: [
					"result",
					"assignedRulesId",
					"items",
					"profile",
					"message"
				]
			},
			render: jsonText
		},
		async execute(args) {
			const action = String(args?.action || "list");
			const sourceId = args?.sourceId ? String(args.sourceId).trim() : "";
			const tableId = args?.tableId ? String(args.tableId).trim() : void 0;
			if (action === "list") {
				const items = [];
				if (sourceId) {
					const prof = await store.readProfile(tenant, sourceId, tableId);
					for (const p of prof?.pending || []) items.push({
						...p,
						sourceId,
						...tableId ? { tableId } : {},
						targetLabel: ruleTargetDescription(p),
						bucketLabel: p.bucket ? RULE_BUCKET_LABEL[p.bucket] : void 0
					});
				} else {
					for (const { tableId: tid, profile } of await store.listTableProfiles(tenant)) for (const p of profile.pending) items.push({
						...p,
						sourceId: profile.source_id,
						tableId: tid,
						targetLabel: ruleTargetDescription(p)
					});
					for (const { sourceId: sid, profile } of await store.listSourceProfiles(tenant)) for (const p of profile.pending) items.push({
						...p,
						sourceId: sid,
						targetLabel: ruleTargetDescription(p)
					});
				}
				return {
					result: "list",
					assignedRulesId: 0,
					items,
					profile: {},
					message: "共 " + items.length + " 条待审批提案"
				};
			}
			if (!sourceId) throw new DataVoiceError("bad-rule", "该操作必须提供 sourceId");
			const cfg = await findSource(store, sourceId);
			if (tableId) await ensureProfile(store, tenant, cfg, tableId);
			if (action === "approve") {
				const pid = String(args?.pendingId || "").trim();
				if (!pid) throw new DataVoiceError("bad-rule", "approve 必须提供 pendingId");
				const res = await store.approveRule(tenant, {
					sourceId,
					...tableId ? { tableId } : {},
					sourceKind: cfg.kind,
					pendingId: pid
				});
				await deps.sync?.();
				return {
					result: "approved",
					assignedRulesId: res.assignedRulesId || 0,
					items: [],
					profile: res.nextProfile,
					message: res.assignedRulesId ? "已批准并写入正式规则，分配编号 #" + res.assignedRulesId + "（" + RULE_BUCKET_SHORT[res.applied.bucket || "business_rules"] + " 桶）" : "已批准并应用（概述已更新为已完善状态）"
				};
			}
			if (action === "reject") {
				const pid = String(args?.pendingId || "").trim();
				if (!pid) throw new DataVoiceError("bad-rule", "reject 必须提供 pendingId");
				const next = await store.rejectRule(tenant, sourceId, tableId, pid);
				await deps.sync?.();
				return {
					result: "rejected",
					assignedRulesId: 0,
					items: [],
					profile: next,
					message: "已驳回提案 " + pid + "（未占用任何正式编号）"
				};
			}
			if (action === "approve_direct") {
				const d = {
					...extractProposalInput(args),
					action: args.action && args.action !== "approve_direct" ? args.action : args.overview && !args.bucket ? "update_overview" : args.target_id ? "update_rule" : "add_rule"
				};
				if (!d.rationale) d.rationale = "用户在对话中明确确认写入数据档案";
				const res = await store.approveRule(tenant, {
					sourceId,
					...tableId ? { tableId } : {},
					sourceKind: cfg.kind,
					direct: d
				});
				await deps.sync?.();
				return {
					result: "approved",
					assignedRulesId: res.assignedRulesId || 0,
					items: [],
					profile: res.nextProfile,
					message: res.assignedRulesId ? "已按你的确认直接写入正式数据档案，编号 #" + res.assignedRulesId : "已按你的确认更新概述"
				};
			}
			if (action === "save_overview") {
				if (!args.overview || typeof args.overview !== "object") throw new DataVoiceError("bad-rule", "save_overview 必须提供 overview 对象");
				const res = await store.approveRule(tenant, {
					sourceId,
					...tableId ? { tableId } : {},
					sourceKind: cfg.kind,
					direct: {
						action: "update_overview",
						overview: args.overview,
						rationale: "本人直接编辑保存概述"
					}
				});
				await deps.sync?.();
				return {
					result: "saved",
					assignedRulesId: 0,
					items: [],
					profile: res.nextProfile,
					message: "数据档案概述已保存并标记为已完善（ready）"
				};
			}
			if (action === "delete_rule") {
				const rulesId = Number(args?.rulesId);
				if (!Number.isInteger(rulesId) || rulesId <= 0 || typeof args.bucket !== "string") throw new DataVoiceError("bad-rule", "delete_rule 必须提供合法 bucket 和 rulesId");
				const next = await store.deleteRule(tenant, sourceId, tableId, args.bucket, rulesId);
				await deps.sync?.();
				return {
					result: "deleted",
					assignedRulesId: 0,
					items: [],
					profile: next,
					message: "已删除规则 #" + rulesId + "（其余规则编号保持不变，后续新增从最大号继续递增）"
				};
			}
			throw new DataVoiceError("bad-rule", "不支持的 action: " + action);
		}
	};
	const refreshSchema = {
		name: "datavoice_refresh_schema",
		description: "手动刷新一张表的 schema 快照：重新探查源侧列结构并更新档案的 schemaSnapshot 与 freshness（最后探查时间）；标签/规则保留不动。真实取数始终以源为准，快照只是上下文缓存——怀疑源表结构变化后再调用。",
		parameters: {
			type: "object",
			properties: {
				sourceId: {
					type: "string",
					description: "数据源 id，取自 datavoice_list_sources"
				},
				tableId: {
					type: "string",
					description: "表的 tableId（datavoice_list_tables 返回值）"
				}
			},
			required: ["sourceId", "tableId"],
			additionalProperties: false
		},
		output: {
			schema: {
				type: "object",
				properties: {
					sourceId: { type: "string" },
					tableId: { type: "string" },
					probedAt: { type: "string" },
					columnCount: { type: "number" },
					freshness: { type: "string" }
				},
				additionalProperties: false
			},
			render: jsonText
		},
		async execute(args) {
			const sourceId = String(args?.sourceId ?? "").trim();
			const tableId = String(args?.tableId ?? "").trim();
			const cfg = await findSource(store, sourceId);
			await refreshTableProfile(store, tenant, cfg.id, tableId);
			const doc = await store.readProfile(tenant, cfg.id, tableId);
			await deps.sync?.();
			return {
				sourceId: cfg.id,
				tableId,
				probedAt: doc?.schemaSnapshot?.probedAt || "",
				columnCount: doc?.schemaSnapshot?.columns.length || 0,
				freshness: doc?.freshness || ""
			};
		}
	};
	const addSource = {
		name: "datavoice_add_source",
		description: "测试连接通过后添加并登记数据源到数说（连接失败不保存）：kind 支持 demo（内置示例）、local（本地文件/文件夹，params.rootPath 支持 CSV/TSV/JSON/JSONL/Excel xlsx,xls/Parquet）、sqlite（params.dbPath）、pg/mysql/clickhouse（params 填 host/port/user/password/database，pg 可选 password）、bq（BigQuery，可用统一 Google 凭据或 projectId/dataset）以及飞书 lark-base/lark-sheet、Google Sheets（gws-sheet，params.url 填链接）。登记后用 datavoice_list_tables 浏览表。",
		parameters: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "源 id，字母数字点连字符，如 bq-sjsj 或 local-sales；登记后用于 @引用前缀"
				},
				kind: {
					type: "string",
					enum: [
						"demo",
						"local",
						"sqlite",
						"pg",
						"mysql",
						"clickhouse",
						"bq",
						"lark-base",
						"lark-sheet",
						"gws-sheet"
					],
					description: "数据源类型；mysql=MySQL/MariaDB，pg=PostgreSQL，clickhouse=ClickHouse，bq=BigQuery，lark-base=飞书多维表格，lark-sheet=飞书电子表格，gws-sheet=Google Sheets"
				},
				name: {
					type: "string",
					description: "显示名，如 销售本地文件"
				},
				visibility: {
					type: "string",
					enum: ["personal", "shared"],
					description: "personal=仅本人可见；shared=团队共享（登记权约束由配置层表达，工具不判定）"
				},
				owner: {
					type: "string",
					description: "登记人署名；缺省填 current-user"
				},
				params: {
					type: "object",
					description: "连接参数键值对：local→{rootPath}；sqlite→{dbPath}；pg/mysql/clickhouse→{host,port,user,database,password(可选)}；bq→{projectId,dataset?}；lark-base/lark-sheet/gws-sheet→{url}；demo→{}",
					properties: {},
					additionalProperties: { type: "string" }
				},
				tags: {
					type: "array",
					items: { type: "string" },
					description: "业务标签（初始维度键：订单/客户/财务等，可自定义），写入源级默认，建档时带入"
				}
			},
			required: [
				"id",
				"kind",
				"name",
				"visibility"
			],
			additionalProperties: false
		},
		output: {
			schema: {
				type: "object",
				properties: {
					id: { type: "string" },
					probeOk: { type: "boolean" },
					probeDetail: { type: "string" },
					visibility: { type: "string" }
				},
				required: [
					"id",
					"probeOk",
					"visibility"
				],
				additionalProperties: false
			},
			render: jsonText
		},
		async execute(args) {
			const paramsRaw = args?.params ?? {};
			const params = {};
			for (const [k, v] of Object.entries(paramsRaw)) params[k] = String(v);
			const probe = await probeSource({
				id: String(args?.id ?? ""),
				kind: String(args?.kind ?? ""),
				params
			});
			if (!probe.ok) throw new DataVoiceError("probe-failed", "测试连接未通过，未保存数据源：" + probe.detail);
			const cfg = await store.addSource({
				id: String(args?.id ?? "").trim(),
				kind: String(args?.kind ?? ""),
				name: String(args?.name ?? "").trim() || String(args?.id ?? ""),
				visibility: args?.visibility === "shared" ? "shared" : "personal",
				owner: String(args?.owner ?? "current-user").trim(),
				params
			});
			await store.updateSources((cur) => cur.map((s) => s.id === cfg.id ? {
				...s,
				lastProbe: (/* @__PURE__ */ new Date()).toISOString(),
				probeOk: true
			} : s));
			await deps.sync?.();
			return {
				id: cfg.id,
				probeOk: true,
				probeDetail: probe.detail,
				visibility: cfg.visibility
			};
		}
	};
	const removeSource = {
		name: "datavoice_remove_source",
		description: "注销一个 data-voice 数据源（从注册表移除；已生成的表档案保留在磁盘，重登记同 id 可复用）。删除前向用户确认。",
		parameters: {
			type: "object",
			properties: { id: {
				type: "string",
				description: "要注销的数据源 id"
			} },
			required: ["id"],
			additionalProperties: false
		},
		output: {
			schema: {
				type: "object",
				properties: {
					id: { type: "string" },
					removed: { type: "boolean" }
				},
				required: ["id", "removed"],
				additionalProperties: false
			},
			render: jsonText
		},
		async execute(args) {
			const id = String(args?.id ?? "").trim();
			await store.removeSource(id);
			await deps.sync?.();
			return {
				id,
				removed: true
			};
		}
	};
	return [
		makeQueryTool(deps),
		listSources,
		listTables,
		profileOverviews,
		readProfile,
		rulePropose,
		ruleReview,
		refreshSchema,
		addSource,
		removeSource
	];
}
/** 注册 4 工具到宿主工具注册表（ctx.tools）；返回 disposer（宿主 register 的 disposer 逐个转发）。 */
/** 主动探查一个数据源的全部表并懒建档（新源自动接入 / 面板手动扫描复用），完成后刷新索引快照。 */
async function probeSourceTables(store, tenant, sourceId, sync) {
	const cfg = await findSource(store, sourceId);
	const refs = await getAdapter(cfg.kind).listTables(cfg);
	let done = 0;
	for (const ref of refs) {
		if (done >= LIST_TABLES_LIMIT) break;
		await ensureProfile(store, tenant, cfg, ref.tableId, ref.displayName);
		done++;
	}
	await sync?.();
	return done;
}
/** 刷新单表 schema 快照（标签/规则不动），供面板一键刷新与工具复用。 */
async function refreshTableProfile(store, tenant, sourceId, tableId, displayName) {
	const cfg = await findSource(store, sourceId);
	const schema = await getAdapter(cfg.kind).describeSchema(cfg, tableId);
	await fillPreviewCache(getAdapter(cfg.kind), cfg, tableId);
	await store.upsertSchemaSnapshot(tenant, {
		sourceId: cfg.id,
		tableId,
		sourceKind: cfg.kind,
		schema,
		...displayName ? { displayName } : {},
		access: accessText(cfg.kind)
	});
}
/** 刷新一个数据源的全部表：新表懒建档、已有表重探 schema（标签/规则保留）。 */
async function refreshSourceTables(store, tenant, sourceId, sync) {
	const cfg = await findSource(store, sourceId);
	const refs = await getAdapter(cfg.kind).listTables(cfg);
	let done = 0;
	for (const ref of refs) {
		if (done >= LIST_TABLES_LIMIT) break;
		if (!await store.readProfile(tenant, cfg.id, ref.tableId).catch(() => null)) await ensureProfile(store, tenant, cfg, ref.tableId, ref.displayName);
		else await refreshTableProfile(store, tenant, cfg.id, ref.tableId, ref.displayName).catch(() => void 0);
		done++;
	}
	await sync?.();
	return done;
}
function registerDataVoiceTools(ctx, deps) {
	const disposers = [];
	for (const def of createDataVoiceTools(deps)) {
		const reg = ctx?.tools?.register;
		if (typeof reg !== "function") continue;
		try {
			const d = reg.call(ctx.tools, def);
			if (typeof d === "function") disposers.push(d);
		} catch (error) {
			ctx?.logger?.warn?.("[data-voice] 工具注册失败 " + def.name + ": " + error.message);
		}
	}
	return () => {
		for (const d of disposers) try {
			d();
		} catch {}
	};
}
// src/snapshot.ts
async function readAllProfiles(store, tenant, sources) {
	const out = [];
	const cfgById = new Map(sources.map((s) => [s.id, s]));
	const profs = await store.listTableProfiles(tenant).catch(() => []);
	for (const { tableId, profile } of profs) {
		const cfg = cfgById.get(profile.source_id);
		if (!cfg) continue;
		const pv = getPreview(cfg.id, tableId);
		out.push({
			sourceId: cfg.id,
			sourceName: cfg.name,
			kind: cfg.kind,
			visibility: cfg.visibility,
			owner: cfg.owner,
			tableId,
			displayName: profile.displayName || tableId,
			tags: profile.tags,
			probedAt: profile.schemaSnapshot?.probedAt || profile.freshness || profile.updatedAt,
			...profile.schemaSnapshot?.columns ? { columns: profile.schemaSnapshot.columns } : {},
			...pv && pv.length ? { previewRows: pv } : {},
			profile: compactProfileForSnapshot(profile)
		});
	}
	return out;
}
/** 快照中的 profile 去掉与表条目顶层 columns 重复的 schemaSnapshot，避免冗余嵌套膨胀。 */
function compactProfileForSnapshot(p) {
	const { schemaSnapshot: _omit, ...rest } = p;
	return rest;
}
function sanitizeParamsForSnapshot(params = {}) {
	const out = {};
	for (const [k, v] of Object.entries(params || {})) {
		if (/^(password|passwd|pwd|client_secret|secret|token_secret)$/i.test(k)) continue;
		out[k] = String(v);
	}
	return out;
}
async function buildIndexSnapshot(store, tenant, dbCandidates = [], linkResolution = null, feishuSetup = null, probeErrors = {}, candidatePreview = null, credentials = null, probeChecks = {}) {
	const sources = await store.listSources();
	const tables = await readAllProfiles(store, tenant, sources);
	const srcProfMap = new Map((await store.listSourceProfiles(tenant).catch(() => [])).map((x) => [x.sourceId, x.profile]));
	return {
		schema: 1,
		generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
		dbCandidates: (dbCandidates || []).map((c) => ({
			...c,
			params: sanitizeParamsForSnapshot(c.params)
		})),
		linkResolution,
		feishuSetup,
		probeErrors,
		probeChecks,
		candidatePreview,
		credentials,
		sources: sources.map((s) => ({
			id: s.id,
			name: s.name,
			kind: s.kind,
			visibility: s.visibility,
			owner: s.owner,
			params: sanitizeParamsForSnapshot(s.params),
			createdAt: s.createdAt ?? "",
			...s.lastProbe !== void 0 ? { lastProbe: s.lastProbe } : {},
			...s.probeOk !== void 0 ? { probeOk: s.probeOk } : {},
			...srcProfMap.has(s.id) ? { profile: compactProfileForSnapshot(srcProfMap.get(s.id)) } : {}
		})),
		tables
	};
}
/**
* 写快照：宿主数据目录一份 + 每个已注册工作区根一份（client 经 workspaceFiles.read 按
* 工作区绝对路径读取；host cwd≠工作区，2026-12-26 真机实测确认）。best effort。
* 已知局限 v1：新登记工作区在下一次索引变更（工具调用）时才会补写快照。
*/
async function writeIndexSnapshots(store, tenant, workspaceRoots = [], dbCandidates = [], linkResolution = null, feishuSetup = null, probeErrors = {}, candidatePreview = null, credentials = null, probeChecks = {}) {
	const snap = await buildIndexSnapshot(store, tenant, dbCandidates, linkResolution, feishuSetup, probeErrors, candidatePreview, credentials, probeChecks);
	const body = JSON.stringify(snap) + "\n";
	const targets = [path.join(store.dataDir, "index.json")].concat(workspaceRoots.map((root) => path.join(root, ".datavoice", "index.json")));
	for (const target of targets) try {
		await mkdir(path.dirname(target), { recursive: true });
		if (await readFile(target, "utf8").catch(() => "") === body) continue;
		await writeFile(target, body, "utf8");
	} catch {}
}
// src/db-discovery.ts
const execFileP$2 = promisify(execFile);
function localUser() {
	return process.env.USER || process.env.USERNAME || "postgres";
}
function pgDirs(dataDir) {
	const dirs = [];
	const walkBins = (dir, depth) => {
		if (depth < 0 || !existsSync(dir)) return;
		try {
			for (const e of readdirSync(dir, { withFileTypes: true })) {
				if (!e.isDirectory()) continue;
				const sub = path.join(dir, e.name);
				if (e.name === "bin" && existsSync(path.join(sub, "postgres"))) dirs.push(sub);
				else if (e.name !== "lib" && e.name !== "share") walkBins(sub, depth - 1);
			}
		} catch {}
	};
	walkBins(path.join(dataDir, "pg-bundle"), 4);
	for (const prefix of ["/usr/local/opt", "/opt/homebrew/opt"]) try {
		for (const d of readdirSync(prefix)) if (d.startsWith("postgresql")) walkBins(path.join(prefix, d, "bin"), 1);
	} catch {}
	const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
	for (const p of pathDirs) if (existsSync(path.join(p, "postgres"))) dirs.push(p);
	return Array.from(new Set(dirs));
}
function binIn(dirs, name) {
	for (const d of dirs) {
		const p = path.join(d, name);
		try {
			accessSync(p, constants.X_OK);
			return p;
		} catch {}
	}
	return null;
}
function tcpOpen(host, port, timeoutMs = 350) {
	return new Promise((resolve) => {
		const s = new net.Socket();
		let done = false;
		const finish = (v) => {
			if (done) return;
			done = true;
			try {
				s.destroy();
			} catch {}
			resolve(v);
		};
		s.setTimeout(timeoutMs);
		s.once("connect", () => finish(true));
		s.once("timeout", () => finish(false));
		s.once("error", () => finish(false));
		s.connect(port, host);
	});
}
async function psqlRaw(_psqlBin, user, port, db, sql, readOnly = true) {
	return queryPg({
		host: "127.0.0.1",
		port: String(port),
		user,
		database: db,
		password: process.env.PGPASSWORD || ""
	}, sql, "plain", readOnly);
}
/** 确保插件托管的本地 PG 集群在运行（有 postgres 二进制才启动）；返回端口号（未启动则 0）。 */
async function ensureLocalPgCluster(dataDir) {
	const dirs = pgDirs(dataDir);
	const initdb = binIn(dirs, "initdb");
	const pgCtl = binIn(dirs, "pg_ctl");
	if (!initdb || !pgCtl) return 0;
	const user = localUser();
	const pgdata = path.join(dataDir, "pgdata");
	const readRealPort = () => {
		try {
			const pidFile = path.join(pgdata, "postmaster.pid");
			if (!existsSync(pidFile)) return 0;
			const lines = readFileSync(pidFile, "utf8").split("\n");
			const p = Number(String(lines[3] || "").trim());
			return Number.isFinite(p) && p > 0 ? p : 0;
		} catch {
			return 0;
		}
	};
	try {
		let freshlyInitialized = false;
		let running = false;
		try {
			await execFileP$2(pgCtl, [
				"status",
				"-D",
				pgdata
			], { timeout: 5e3 });
			running = true;
		} catch {
			running = false;
		}
		if (!running) {
			const port = await tcpOpen("127.0.0.1", 5432, 300) ? 55432 : 5432;
			if (!existsSync(path.join(pgdata, "PG_VERSION"))) {
				await mkdir(pgdata, { recursive: true });
				await execFileP$2(initdb, [
					"-D",
					pgdata,
					"-U",
					user,
					"--auth=trust",
					"--encoding=UTF8",
					"--locale=C"
				], { timeout: 9e4 });
				freshlyInitialized = true;
			}
			await mkdir(dataDir, { recursive: true });
			const logFile = path.join(dataDir, "pg.log");
			await execFileP$2(pgCtl, [
				"-D",
				pgdata,
				"-l",
				logFile,
				"-o",
				"-p " + port + " -c listen_addresses=127.0.0.1 -k /tmp",
				"start",
				"-w",
				"-t",
				"25"
			], { timeout: 35e3 });
		}
		const port = readRealPort();
		if (!port) return 0;
		if (freshlyInitialized) await seedSampleDatabases(user, port).catch(() => {});
		return port;
	} catch (error) {
		try {
			process.emitWarning("[data-voice] 本地 PG 自动启动失败: " + error.message.slice(0, 200));
		} catch {}
		return 0;
	}
}
async function seedSampleDatabases(user, port) {
	const run = (db, sql) => psqlRaw("", user, port, db, sql, false);
	await run("postgres", "CREATE DATABASE sales_dw");
	await run("sales_dw", `
CREATE TABLE regions (region_id INT PRIMARY KEY, region_name TEXT, manager TEXT);
INSERT INTO regions VALUES (1,'华东','林晓'),(2,'华南','陈默'),(3,'华北','赵一鸣'),(4,'西南','何欢');
CREATE TABLE orders (order_id INT PRIMARY KEY, region_id INT, channel TEXT, category TEXT, amount NUMERIC(12,2), profit NUMERIC(12,2), order_date DATE);
INSERT INTO orders
SELECT g, (g % 4) + 1, (ARRAY['线上','门店','经销商'])[g % 3 + 1], (ARRAY['数码','家电','日用'])[g % 3 + 1],
       round((500 + (g % 37) * 123.45)::numeric, 2), round((40 + (g % 29) * 31.7)::numeric, 2),
       ('2026-10-01'::date + (g % 85)) FROM generate_series(1, 500) AS g;
CREATE VIEW monthly_sales AS SELECT to_char(order_date, 'YYYY-MM') AS month, channel, sum(amount) AS revenue, sum(profit) AS profit FROM orders GROUP BY 1, 2;
  `);
	await run("postgres", "CREATE DATABASE crm_prod");
	await run("crm_prod", `
CREATE TABLE accounts (account_id INT PRIMARY KEY, company TEXT, industry TEXT, tier TEXT, mrr NUMERIC(12,2));
INSERT INTO accounts SELECT g, '企业' || g || '集团', (ARRAY['制造','零售','金融','教育'])[g % 4 + 1], (ARRAY['标准版','专业版','旗舰版'])[g % 3 + 1], 3000 + (g % 20) * 1500 FROM generate_series(1, 80) AS g;
CREATE TABLE renewals (renewal_id INT PRIMARY KEY, account_id INT, due_date DATE, renewed BOOLEAN);
INSERT INTO renewals SELECT g, g, ('2027-01-01'::date + (g % 60)), (g % 4 <> 0) FROM generate_series(1, 80) AS g;
  `);
}
async function scanSqliteDir(dir, depth, out, budget) {
	if (depth < 0 || budget.n <= 0) return;
	let entries = [];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries) {
		if (budget.n <= 0) break;
		if (e.name.startsWith(".") || e.name === "node_modules") continue;
		const full = path.join(dir, e.name);
		if (e.isDirectory()) {
			await scanSqliteDir(full, depth - 1, out, budget);
			continue;
		}
		if (!/\.(db|sqlite|sqlite3)$/i.test(e.name)) continue;
		if (out.has(full)) continue;
		try {
			const st = statSync(full);
			if (!st.isFile() || st.size === 0) continue;
		} catch {
			continue;
		}
		budget.n--;
		const name = e.name.replace(/\.(db|sqlite|sqlite3)$/i, "");
		out.set(full, {
			id: "sqlite:" + full,
			kind: "sqlite",
			name,
			sub: full,
			params: { dbPath: full }
		});
	}
}
async function discoverLocalDatabases(dataDir, workspaceRoots = [], autoStartPg = false) {
	const home = os.homedir();
	const out = /* @__PURE__ */ new Map();
	const dirs = [
		path.join(dataDir, "local-db"),
		path.join(home, "Downloads"),
		path.join(home, "Desktop"),
		path.join(home, "Documents")
	];
	for (const w of workspaceRoots) dirs.push(w);
	const budget = { n: 40 };
	for (const d of dirs) await scanSqliteDir(d, 1, out, budget);
	const ownedPort = autoStartPg ? await ensureLocalPgCluster(dataDir) : 0;
	const psql = "";
	const user = localUser();
	const ports = Array.from(new Set([
		ownedPort || 0,
		5432,
		5433,
		55432
	].filter((p) => p > 0)));
	for (const port of ports) {
		if (!await tcpOpen("127.0.0.1", port, 300)) continue;
		try {
			const names = (await psqlRaw(psql, user, port, "postgres", "SELECT datname FROM pg_database WHERE datistemplate=false ORDER BY CASE WHEN datname='postgres' THEN 1 ELSE 0 END, datname", true)).split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("psql:"));
			for (const db of names.slice(0, 30)) {
				if (db === "postgres" && names.length > 1) continue;
				const key = "pg:127.0.0.1:" + port + "/" + db;
				out.set(key, {
					id: key,
					kind: "pg",
					name: db,
					sub: "127.0.0.1:" + port + " · PostgreSQL",
					params: {
						host: "127.0.0.1",
						port: String(port),
						user,
						database: db
					}
				});
			}
		} catch {}
	}
	for (const port of [
		3306,
		3307,
		13306
	]) {
		if (!await tcpOpen("127.0.0.1", port, 250)) continue;
		for (const u of Array.from(/* @__PURE__ */ new Set([localUser(), "root"]))) try {
			const ts = await Promise.race([mysqlAdapter.listTables({
				id: "disc",
				kind: "mysql",
				name: "disc",
				visibility: "personal",
				owner: u,
				createdAt: "",
				params: {
					host: "127.0.0.1",
					port: String(port),
					user: u
				}
			}), new Promise((_, rej) => setTimeout(() => rej(/* @__PURE__ */ new Error("timeout")), 2e3))]);
			const dbs = Array.from(new Set(ts.map((t) => String((t.tags || [])[0] || t.tableId.split(".")[0])).filter(Boolean))).slice(0, 15);
			for (const db of dbs) {
				const key = "mysql:127.0.0.1:" + port + "/" + db;
				out.set(key, {
					id: key,
					kind: "mysql",
					name: db,
					sub: "本机 MySQL · " + port,
					params: {
						host: "127.0.0.1",
						port: String(port),
						user: u,
						database: db
					}
				});
			}
			break;
		} catch {}
	}
	if (await tcpOpen("127.0.0.1", 8123, 250)) try {
		const ts = await Promise.race([clickhouseAdapter.listTables({
			id: "chd",
			kind: "clickhouse",
			name: "chd",
			visibility: "personal",
			owner: "default",
			createdAt: "",
			params: {
				host: "127.0.0.1",
				port: "8123",
				user: "default"
			}
		}), new Promise((_, rej) => setTimeout(() => rej(/* @__PURE__ */ new Error("timeout")), 2e3))]);
		const dbs = Array.from(new Set(ts.map((t) => t.tableId.split(".")[0]).filter(Boolean))).slice(0, 10);
		for (const db of dbs) {
			const key = "clickhouse:127.0.0.1:8123/" + db;
			out.set(key, {
				id: key,
				kind: "clickhouse",
				name: db,
				sub: "本机 ClickHouse · 8123",
				params: {
					host: "127.0.0.1",
					port: "8123",
					user: "default",
					database: db
				}
			});
		}
	} catch {}
	return Array.from(out.values());
}
// src/feishu-setup.ts
const execFileP$1 = promisify(execFile);
function createFeishuSetup(deps) {
	let state = {
		status: "idle",
		message: "",
		updatedAt: (/* @__PURE__ */ new Date()).toISOString()
	};
	let authGen = 0;
	let pendingAfterAuth = null;
	const setState = async (patch) => {
		state = {
			...state,
			...patch,
			updatedAt: (/* @__PURE__ */ new Date()).toISOString()
		};
		await deps.publish(state);
	};
	const larkBin = () => findCli("lark-cli", "DATAVOICE_LARK_CLI");
	const runJson = async (args, timeoutMs = 3e4) => {
		const bin = larkBin();
		if (!bin) throw new Error("lark-cli 未安装");
		try {
			const { stdout } = await execFileP$1(bin, args, {
				timeout: timeoutMs,
				maxBuffer: 16777216
			});
			return JSON.parse(stdout);
		} catch (e) {
			const ex = e;
			if (ex.stdout) try {
				return JSON.parse(ex.stdout);
			} catch {}
			throw new Error(String(ex.stderr || ex.message || e).slice(0, 200));
		}
	};
	const makeQrDataUrl = async (url) => {
		const bin = larkBin();
		if (!bin) return void 0;
		try {
			const file = "lark-auth-qr.png";
			await execFileP$1(bin, [
				"auth",
				"qrcode",
				url,
				"--output",
				file
			], {
				cwd: deps.dataDir,
				timeout: 15e3
			});
			return "data:image/png;base64," + (await readFile(path.join(deps.dataDir, file))).toString("base64");
		} catch {
			return;
		}
	};
	const check = async (force = false) => {
		if (!force && (state.status === "authorizing" || state.status === "installing-cli" || state.status === "config-init")) return;
		if (!larkBin()) {
			await setState({
				status: "need-cli",
				message: "本机还没有 lark-cli（飞书官方命令行工具）",
				detail: "点击下方「一键安装」，装好后会自动进入飞书授权"
			});
			return;
		}
		try {
			const s = await runJson(["auth", "status"], 15e3);
			const userReady = !!s?.identities?.user?.available;
			const botReady = !!s?.identities?.bot?.available;
			const appId = s?.appId || "";
			const scopeApplyUrl = appId ? "https://open.feishu.cn/page/scope-apply?clientID=" + encodeURIComponent(appId) + "&scopes=sheets%3Aspreadsheet%3Aread%2Csheets%3Aspreadsheet%3Areadonly%2Cbitable%3Aapp%3Areadonly%2Cwiki%3Awiki%3Areadonly%2Cdrive%3Adrive%3Areadonly" : "";
			state.appId = appId;
			state.scopeApplyUrl = scopeApplyUrl;
			if (userReady) await setState({
				status: "ready",
				message: "飞书已授权登录，可直接读取你有权限的表格",
				qrDataUrl: void 0,
				verificationUrl: void 0,
				detail: void 0
			});
			else if (!appId && !botReady) await setState({
				status: "need-app-config",
				message: "lark-cli 尚未绑定飞书应用",
				detail: "点击「一键配置飞书应用」自动创建并绑定，无需手动填写密钥"
			});
			else await setState({
				status: "need-user-auth",
				message: "飞书个人身份未登录（授权后可读取你的知识库与个人表格）",
				qrDataUrl: void 0,
				verificationUrl: void 0,
				detail: botReady ? "机器人身份已就绪；若文档已分享给机器人也可直接读取" : void 0
			});
		} catch (e) {
			await setState({
				status: "need-app-config",
				message: "飞书应用配置尚未完成",
				detail: "点击「一键配置飞书应用」自动完成，或在文档里授权后重试"
			});
		}
	};
	const runAuthFlow = async () => {
		const myGen = ++authGen;
		await setState({
			status: "authorizing",
			message: "正在准备授权二维码…",
			detail: void 0,
			qrDataUrl: void 0
		});
		let j;
		try {
			j = await runJson([
				"auth",
				"login",
				"--scope",
				"wiki:wiki:readonly sheets:spreadsheet:read sheets:spreadsheet:readonly bitable:app:readonly drive:drive:readonly",
				"--no-wait",
				"--json"
			], 25e3);
		} catch (e) {
			await setState({
				status: "need-app-config",
				message: "发起飞书授权失败：需要先完成飞书应用配置",
				detail: String(e.message || e).slice(0, 160)
			});
			return;
		}
		if (myGen !== authGen) return;
		if (!j || !j.verification_url || !j.device_code) {
			await setState({
				status: "need-app-config",
				message: "飞书授权服务暂不可用（可能未配置应用）",
				detail: String(j?.error?.message || "").slice(0, 140)
			});
			return;
		}
		const verificationUrl = String(j.verification_url);
		const deviceCode = String(j.device_code);
		const expiresIn = Number(j.expires_in || 600);
		const qrDataUrl = await makeQrDataUrl(verificationUrl);
		await setState({
			status: "authorizing",
			message: "请用飞书 App 扫码，或在浏览器中打开授权页确认",
			detail: "授权完成后本页会自动识别文档并填入标题，无需再告诉我",
			verificationUrl,
			qrDataUrl
		});
		(async () => {
			try {
				const r = await runJson([
					"auth",
					"login",
					"--device-code",
					deviceCode,
					"--json"
				], (expiresIn + 30) * 1e3);
				if (myGen !== authGen) return;
				if (r && r.ok === false) throw new Error(String(r.error?.message || "授权未完成"));
				await setState({
					status: "checking",
					message: "授权成功！正在为你读取所有表…",
					qrDataUrl: void 0,
					verificationUrl: void 0
				});
				await check(true);
				if (deps.onAuthorized) try {
					await deps.onAuthorized();
				} catch {}
				const pending = pendingAfterAuth;
				pendingAfterAuth = null;
				if (pending && pending.kind === "resolve-link") {
					const res = await resolveLinkInfo(pending.url);
					await deps.onResolvedLink(res);
				} else if (pending && pending.kind === "create-base") await createBase(pending.name);
			} catch (e) {
				if (myGen !== authGen) return;
				await setState({
					status: "need-user-auth",
					message: "授权未完成或二维码已过期",
					detail: "点击下方「重新授权」获取新的二维码"
				});
			}
		})();
	};
	const installCli = async () => {
		++authGen;
		await setState({
			status: "installing-cli",
			message: "正在安装 lark-cli…",
			detail: "从国内 npm 镜像下载安装，通常 10~30 秒，装完自动进入授权"
		});
		const npmBin = findCli("npm") || "npm";
		try {
			await execFileP$1(npmBin, [
				"install",
				"-g",
				"lark-cli",
				"--registry=https://registry.npmmirror.com"
			], {
				timeout: 3e5,
				maxBuffer: 16777216
			});
		} catch {
			try {
				await setState({
					status: "installing-cli",
					message: "镜像源较慢，切换官方源继续安装 lark-cli…"
				});
				await execFileP$1(npmBin, [
					"install",
					"-g",
					"lark-cli"
				], {
					timeout: 3e5,
					maxBuffer: 16777216
				});
			} catch (e) {
				await setState({
					status: "error",
					message: "lark-cli 自动安装未完成",
					detail: String(e.message || e).slice(0, 180) + "；也可手动执行 npm i -g lark-cli 后点下方重试"
				});
				return;
			}
		}
		await setState({
			status: "checking",
			message: "lark-cli 安装完成，正在检查飞书配置…"
		});
		await check(true);
		if (state.status === "need-user-auth" || state.status === "ready") await runAuthFlow();
	};
	const configInit = async () => {
		++authGen;
		const bin = larkBin();
		if (!bin) {
			await check();
			return;
		}
		await setState({
			status: "config-init",
			message: "正在为你创建并绑定飞书应用…",
			detail: "下方按钮/二维码打开后按提示确认即可，完成后自动进入登录授权"
		});
		await new Promise((resolve) => {
			const child = spawn(bin, [
				"config",
				"init",
				"--new"
			], { cwd: deps.dataDir });
			let buf = "";
			let pushedUrl = false;
			const onChunk = (d) => {
				buf += d.toString("utf8");
				if (pushedUrl) return;
				const m = buf.match(/https?:\/\/[^\s"'<>）)]+/);
				if (m && (m[0].includes("feishu") || m[0].includes("larksuite") || m[0].includes("open"))) {
					pushedUrl = true;
					const u = m[0];
					makeQrDataUrl(u).then((qr) => setState({
						status: "config-init",
						message: "请打开链接完成飞书应用创建与授权",
						detail: "完成后会自动继续，无需回来通知",
						verificationUrl: u,
						qrDataUrl: qr
					}));
				}
			};
			child.stdout?.on("data", onChunk);
			child.stderr?.on("data", onChunk);
			const timer = setTimeout(() => {
				try {
					child.kill("SIGTERM");
				} catch {}
				resolve();
			}, 3e5);
			child.on("close", () => {
				clearTimeout(timer);
				resolve();
			});
			child.on("error", () => {
				clearTimeout(timer);
				resolve();
			});
		});
		if (authGen < 0) return;
		await check();
		if (state.status === "need-user-auth") await runAuthFlow();
	};
	const createBase = async (nameHint) => {
		await check(true);
		if (state.status !== "ready") {
			pendingAfterAuth = {
				kind: "create-base",
				name: nameHint
			};
			if (state.status === "need-user-auth") await runAuthFlow();
			else if (state.status === "need-app-config") await configInit();
			return;
		}
		const now = /* @__PURE__ */ new Date();
		const pad = (n) => String(n).padStart(2, "0");
		const name = nameHint && nameHint.trim() || "数说数据表 " + (now.getMonth() + 1) + "-" + now.getDate() + " " + pad(now.getHours()) + ":" + pad(now.getMinutes());
		await setState({
			status: "creating",
			message: "正在为你新建飞书多维表格《" + name + "》…"
		});
		const fields = JSON.stringify([
			{
				name: "标题",
				type: "text"
			},
			{
				name: "分类",
				type: "text"
			},
			{
				name: "数值",
				type: "number"
			}
		]);
		try {
			const bin = larkBin();
			const args = [
				"base",
				"+base-create",
				"--name",
				name,
				"--table-name",
				"数据表",
				"--fields",
				fields,
				"--as",
				"user",
				"--format",
				"json"
			];
			let r;
			try {
				const { stdout } = await execFileP$1(bin, args, {
					timeout: 45e3,
					maxBuffer: 16777216
				});
				r = JSON.parse(stdout);
			} catch (e) {
				const ex = e;
				if (ex.stdout) try {
					r = JSON.parse(ex.stdout);
				} catch {
					r = null;
				}
				if (!r) throw e;
			}
			if (r && r.ok === false) throw new Error(String(r.error?.message || "创建失败").slice(0, 160));
			const findKey = (obj, keys, depth = 0) => {
				if (!obj || typeof obj !== "object" || depth > 5) return "";
				for (const k of keys) if (typeof obj[k] === "string" && obj[k]) return obj[k];
				for (const v of Object.values(obj)) {
					const f = findKey(v, keys, depth + 1);
					if (f) return f;
				}
				return "";
			};
			const appToken = findKey(r, [
				"app_token",
				"appToken",
				"base_token"
			]);
			let url = findKey(r, ["url", "app_url"]);
			if (!url || !url.startsWith("http")) url = appToken ? "https://my.feishu.cn/base/" + appToken : "";
			if (!url) throw new Error("已创建但未解析到新表格链接");
			await setState({
				status: "ready",
				message: "已为你创建飞书多维表格《" + name + "》",
				createdUrl: url
			});
			const res = {
				url,
				ok: true,
				created: true,
				kind: "lark-base",
				title: name,
				typeLabel: "飞书多维表格",
				tableCount: 1,
				previewTables: ["数据表"],
				appToken
			};
			await deps.onResolvedLink(res);
		} catch (e) {
			await setState({
				status: "need-user-auth",
				message: "新建飞书表格暂未完成（飞书写权限需在授权页确认）",
				detail: String(e.message || e).slice(0, 140)
			});
		}
	};
	const handle = async (action, param) => {
		if (action === "check") {
			await check(true);
			return;
		}
		if (action === "install-cli") {
			await installCli();
			return;
		}
		if (action === "auth") {
			if (param) pendingAfterAuth = {
				kind: "resolve-link",
				url: param
			};
			await runAuthFlow();
			return;
		}
		if (action === "config-init") {
			await configInit();
			return;
		}
		if (action === "create-base") {
			await createBase(param || void 0);
			return;
		}
	};
	return {
		handle,
		check,
		getState: () => state
	};
}
// src/credential-controller.ts
const execFileP = promisify(execFile);
function createCredentialController(deps) {
	const testResults = {};
	let oauthFlow = {
		status: "idle",
		message: ""
	};
	let currentServer = null;
	let pendingResolveUrl = "";
	let running = false;
	let pendingAction = null;
	let gcloudLoginInflight = false;
	let migratedOnce = false;
	let lastBqInfo = void 0;
	let lastBqDatasets;
	let lastDiscovery = null;
	let bqProbeInflight = false;
	const emitSnapshot = async () => {
		if (!lastDiscovery) return;
		const d = lastDiscovery;
		const snap = {
			hiddenDir: d.hiddenDir,
			updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
			feishu: {
				activeOptionId: d.activeFeishuId,
				options: d.feishu.map((o) => ({
					...o,
					...testResults[o.id] ? { test: testResults[o.id] } : {}
				}))
			},
			google: {
				activeOptionId: d.activeGoogleId,
				hasClientForOAuth: !!d.googleOAuthClient,
				oauthClientInfo: d.googleOAuthClient ? d.googleOAuthClient.source + "（Client ID " + d.googleOAuthClient.clientIdMasked + "）" : "未自动发现 Google OAuth Client，可手动填 client_id/secret",
				options: d.google.map((o) => ({
					...o,
					...testResults[o.id] ? { test: testResults[o.id] } : {}
				}))
			},
			cliStatus: {
				hasLarkCli: d.hasLarkCli,
				hasGwsCli: d.hasGwsCli
			},
			...lastBqInfo ? { bq: lastBqInfo } : {},
			...lastBqDatasets ? { bqDatasets: lastBqDatasets } : {},
			...oauthFlow.status !== "idle" ? { oauthFlow } : {}
		};
		await deps.publish(snap);
	};
	const refreshBqInfoBg = async () => {
		if (bqProbeInflight) return;
		bqProbeInflight = true;
		try {
			const info = await inspectBqAccess().catch(() => null);
			if (info) {
				lastBqInfo = info;
				await emitSnapshot();
			}
		} finally {
			bqProbeInflight = false;
		}
	};
	const buildAndPublish = async () => {
		if (!migratedOnce) {
			migratedOnce = true;
			await migrateToSingleGoogleFile(deps.dataDir).catch(() => {});
		}
		lastDiscovery = await discoverCredentials(deps.dataDir, false);
		await emitSnapshot();
		refreshBqInfoBg();
	};
	const testFeishuOption = async (optionId) => {
		try {
			const auth = await resolveFeishuAuth(deps.dataDir, optionId);
			if (auth.mode === "app") {
				await getFeishuTenantToken(auth.appId, auth.appSecret, auth.brand);
				return {
					ok: true,
					message: "✓ AppID/Secret 有效，已验证可获取应用访问凭证",
					checkedAt: (/* @__PURE__ */ new Date()).toISOString()
				};
			}
			const profileName = auth.mode === "profile" ? auth.profileName : void 0;
			const args = [
				...profileName ? ["--profile", profileName] : [],
				"auth",
				"status"
			];
			const { stdout } = await execFileP("lark-cli", args, {
				timeout: 1e4,
				maxBuffer: 4194304
			});
			const st = JSON.parse(stdout);
			const userOk = !!st?.identities?.user?.available;
			const botOk = !!st?.identities?.bot?.available;
			return {
				ok: userOk || botOk,
				message: userOk ? "✓ lark-cli profile 可用，用户身份已登录" : botOk ? "✓ 机器人身份可用（用户身份未登录）" : "profile 已配置但身份未登录",
				checkedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
		} catch (e) {
			return {
				ok: false,
				message: String(e?.message || e).slice(0, 160),
				checkedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
		}
	};
	const testGoogleOption = async (optionId) => {
		try {
			const auth = await resolveGoogleAuth(deps.dataDir, optionId);
			if (auth.mode === "oauth-client-only") return {
				ok: true,
				message: "已读取 OAuth 客户端配置（client_id/secret），点「一键授权 Google Sheets」获取表格 token",
				checkedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
			if (auth.mode === "default") return {
				ok: false,
				message: "当前使用默认通道（gws/公开链接），未绑定独立凭据",
				checkedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
			const tk = await getGoogleAccessToken(deps.dataDir, optionId);
			if (tk.apiKey) return {
				ok: true,
				message: "API Key 已读取（具体表格是否可读取决于该 Key 所在项目是否开通 Sheets API）",
				checkedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
			if (tk.accessToken) {
				const r = await fetch("https://oauth2.googleapis.com/tokeninfo?access_token=" + encodeURIComponent(tk.accessToken), { signal: AbortSignal.timeout(1e4) });
				const info = await r.json().catch(() => ({}));
				if (!r.ok) return {
					ok: false,
					message: "Access Token 无效或已过期：" + String(info.error_description || info.error || "").slice(0, 80),
					checkedAt: (/* @__PURE__ */ new Date()).toISOString()
				};
				const sc = String(info.scope || tk.scope || "");
				const hasSheets = sc.includes("spreadsheets") || sc.includes("auth/drive");
				return {
					ok: hasSheets,
					message: hasSheets ? "✓ Token 有效且含表格读取权限（有效期约 " + Math.round(Number(info.expires_in || 0) / 60) + " 分钟，自动刷新）" : "✗ Token 有效但缺 Sheets 权限（当前仅：" + sc.split(" ").map((x) => x.split("/").pop()).slice(0, 3).join(", ") + "）——建议点「一键授权 Google Sheets」",
					checkedAt: (/* @__PURE__ */ new Date()).toISOString()
				};
			}
			return {
				ok: false,
				message: "未能获取访问凭证",
				checkedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
		} catch (e) {
			return {
				ok: false,
				message: String(e?.message || e).slice(0, 180),
				checkedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
		}
	};
	const testAndPublish = async (platform, optionId) => {
		if (!optionId) return;
		const r = platform === "feishu" ? await testFeishuOption(optionId) : await testGoogleOption(optionId);
		testResults[optionId] = r;
		await buildAndPublish();
	};
	const makeId = (prefix) => prefix + "-" + Date.now().toString(36) + crypto.randomBytes(2).toString("hex");
	const handleOne = async (raw) => {
		let cmd = {};
		try {
			cmd = JSON.parse(raw);
		} catch {
			return;
		}
		const action = String(cmd.action || "");
		const dir = deps.dataDir || getCredentialsDataDir();
		if (action === "refresh" || action === "test-all") {
			await buildAndPublish();
			const d = await discoverCredentials(dir, true);
			if (action === "test-all") {
				await testAndPublish("feishu", d.activeFeishuId);
				await testAndPublish("google", d.activeGoogleId);
			}
			return;
		}
		if (action === "test") {
			await testAndPublish(cmd.platform === "feishu" ? "feishu" : "google", String(cmd.optionId || ""));
			return;
		}
		if (action === "select") {
			const platform = cmd.platform === "feishu" ? "feishu" : "google";
			const optionId = String(cmd.optionId || "");
			await saveAuthSettings(dir, platform === "feishu" ? { feishuOptionId: optionId } : { googleOptionId: optionId });
			clearTokenCaches();
			clearBqCache();
			await buildAndPublish();
			testAndPublish(platform, optionId).catch(() => {});
			await deps.onCredentialChanged(platform).catch(() => {});
			return;
		}
		if (action === "save-feishu-app") {
			const appId = String(cmd.appId || "").trim();
			const appSecret = String(cmd.appSecret || "").trim();
			if (!appId || !appSecret) throw new Error("请填写 AppID 与 App Secret");
			const id = makeId("fei");
			await writeSecretJson(path.join(getHiddenCredDir(dir), "feishu", id + ".json"), {
				id,
				label: String(cmd.label || "").trim() || "飞书应用 " + maskSecret(appId),
				appId,
				appSecret,
				brand: String(cmd.brand || "feishu"),
				createdAt: (/* @__PURE__ */ new Date()).toISOString()
			});
			await saveAuthSettings(dir, { feishuOptionId: id });
			clearTokenCaches();
			clearBqCache();
			await buildAndPublish();
			testAndPublish("feishu", id).catch(() => {});
			await deps.onCredentialChanged("feishu");
			return;
		}
		if (action === "save-google-token") {
			const kind = String(cmd.kind || "access-token");
			const id = makeId("goo");
			let rec;
			if (kind === "api-key") {
				if (!cmd.apiKey) throw new Error("请填写 API Key");
				rec = {
					id,
					kind: "api-key",
					label: String(cmd.label || "API Key " + maskSecret(cmd.apiKey)),
					apiKey: String(cmd.apiKey).trim(),
					createdAt: (/* @__PURE__ */ new Date()).toISOString()
				};
			} else if (kind === "oauth") {
				if (!cmd.refreshToken || !cmd.clientId || !cmd.clientSecret) throw new Error("OAuth 凭据需要 client_id、client_secret 与 refresh_token");
				rec = {
					id,
					kind: "oauth",
					label: String(cmd.label || "Google OAuth token"),
					client_id: String(cmd.clientId).trim(),
					client_secret: String(cmd.clientSecret).trim(),
					refresh_token: String(cmd.refreshToken).trim(),
					scopes: [],
					createdAt: (/* @__PURE__ */ new Date()).toISOString()
				};
			} else {
				if (!cmd.accessToken) throw new Error("请填写 Access Token");
				rec = {
					id,
					kind: "access-token",
					label: String(cmd.label || "Access Token"),
					access_token: String(cmd.accessToken).trim(),
					createdAt: (/* @__PURE__ */ new Date()).toISOString()
				};
			}
			await writeSecretJson(path.join(getHiddenCredDir(dir), "google", id + ".json"), rec);
			await saveAuthSettings(dir, { googleOptionId: id });
			clearTokenCaches();
			clearBqCache();
			await buildAndPublish();
			testAndPublish("google", id).catch(() => {});
			await deps.onCredentialChanged("google");
			return;
		}
		if (action === "import-file") {
			const pendingUrlResolve = String(cmd.urlToResolve || "").trim();
			const platform = cmd.platform === "feishu" ? "feishu" : "google";
			const filePath = String(cmd.filePath || "").trim().replace(/^~\//, process.env.HOME + "/");
			const mode = cmd.mode === "reference" ? "reference" : "import";
			const km = cmd.keyMap && typeof cmd.keyMap === "object" ? cmd.keyMap : void 0;
			const label = String(cmd.label || "").trim() || path.basename(filePath);
			if (!existsSync(filePath)) throw new Error("文件不存在：" + filePath);
			const obj = readCredentialFileSync(filePath);
			const id = makeId(platform === "feishu" ? "fei" : "goo");
			if (mode === "reference") {
				if (platform === "feishu") extractFeishuFromObj(obj, km);
				else extractGoogleFromObj(obj, km);
				await saveExternalRef(dir, {
					id,
					platform,
					label,
					filePath,
					mode: "reference",
					...km ? { keyMap: km } : {},
					createdAt: (/* @__PURE__ */ new Date()).toISOString()
				});
				await saveAuthSettings(dir, platform === "feishu" ? { feishuOptionId: id } : { googleOptionId: id });
			} else if (platform === "feishu") {
				const fe = extractFeishuFromObj(obj, km);
				await writeSecretJson(path.join(getHiddenCredDir(dir), "feishu", id + ".json"), {
					id,
					label,
					appId: fe.appId,
					appSecret: fe.appSecret,
					brand: fe.brand,
					createdAt: (/* @__PURE__ */ new Date()).toISOString()
				});
				await saveAuthSettings(dir, { feishuOptionId: id });
			} else {
				const ex = extractGoogleFromObj(obj, km);
				if (ex.kind === "oauth-client") {
					await writeSecretJson(path.join(getHiddenCredDir(dir), "google", id + ".json"), {
						id,
						label,
						kind: "oauth-client",
						client_id: ex.client_id,
						client_secret: ex.client_secret,
						createdAt: (/* @__PURE__ */ new Date()).toISOString()
					});
					await buildAndPublish();
					oauthFlow = {
						status: "idle",
						message: "已保存 OAuth 客户端配置到隐藏目录（该文件不含 refresh_token），正在为你发起 Google Sheets 授权…"
					};
					await buildAndPublish();
					handleOne(JSON.stringify({
						action: "start-google-oauth",
						clientId: ex.client_id,
						clientSecret: ex.client_secret,
						label,
						...pendingUrlResolve ? { urlToResolve: pendingUrlResolve } : {}
					})).catch(() => {});
					return;
				}
				await writeSecretJson(path.join(getHiddenCredDir(dir), "google", id + ".json"), {
					...ex,
					id,
					label,
					createdAt: (/* @__PURE__ */ new Date()).toISOString()
				});
				await saveAuthSettings(dir, { googleOptionId: id });
			}
			clearTokenCaches();
			clearBqCache();
			await buildAndPublish();
			testAndPublish(platform, id).catch(() => {});
			await deps.onCredentialChanged(platform);
			if (pendingUrlResolve && deps.resolveLink && deps.onResolvedLink) try {
				const lr = await deps.resolveLink(pendingUrlResolve);
				await deps.onResolvedLink(lr);
			} catch {}
			return;
		}
		if (cmd.action === "bq-select-account") {
			await saveAuthSettings(dir, { bqGoogleOptionId: String(cmd.optionId || "gcloud-adc:default").trim() || "gcloud-adc:default" });
			clearTokenCaches();
			clearBqCache();
			lastBqDatasets = void 0;
			await buildAndPublish();
			return;
		}
		if (cmd.action === "bq-list-datasets") {
			const pj = String(cmd.projectId || "").trim();
			if (pj) {
				try {
					lastBqDatasets = {
						projectId: pj,
						datasets: await listBqDatasets(pj, cmd.optionId ? String(cmd.optionId) : void 0),
						updatedAt: (/* @__PURE__ */ new Date()).toISOString()
					};
				} catch {
					lastBqDatasets = {
						projectId: pj,
						datasets: [],
						updatedAt: (/* @__PURE__ */ new Date()).toISOString()
					};
				}
				await emitSnapshot();
			}
			return;
		}
		if (action === "gcloud-login") {
			if (gcloudLoginInflight) return;
			gcloudLoginInflight = true;
			oauthFlow = {
				status: "authorizing",
				purpose: "gcloud",
				message: "正在打开浏览器执行 gcloud auth login，请完成 Google 账号登录…"
			};
			await buildAndPublish();
			try {
				await execFileP("gcloud", [
					"auth",
					"login",
					"--update-adc"
				], { timeout: 18e4 });
				clearTokenCaches();
				clearBqCache();
				oauthFlow = {
					status: "success",
					purpose: "gcloud",
					message: "✓ gcloud 登录成功（ADC 已更新），现在可以直接免授权读取 BigQuery"
				};
				await buildAndPublish();
			} catch (e) {
				oauthFlow = {
					status: "error",
					purpose: "gcloud",
					message: "gcloud 登录未完成：" + String(e?.message || e).slice(0, 140)
				};
				await buildAndPublish();
			} finally {
				gcloudLoginInflight = false;
			}
			return;
		}
		if (action === "start-google-oauth") {
			if (currentServer) {
				try {
					currentServer.close();
				} catch {}
				currentServer = null;
			}
			let clientId = String(cmd.clientId || "").trim();
			let clientSecret = String(cmd.clientSecret || "").trim();
			if (!clientId || !clientSecret) try {
				const sel = await resolveGoogleAuth(dir);
				if (sel.mode === "oauth" || sel.mode === "oauth-client-only") {
					clientId = clientId || sel.clientId;
					clientSecret = clientSecret || sel.clientSecret;
				}
			} catch {}
			const gwsCs = path.join(process.env.HOME || "", ".config", "gws", "client_secret.json");
			if ((!clientId || !clientSecret) && existsSync(gwsCs)) try {
				const cs = JSON.parse(await readFile(gwsCs, "utf8"));
				const n = cs.installed || cs.web || cs;
				clientId = clientId || n.client_id || "";
				clientSecret = clientSecret || n.client_secret || "";
			} catch {}
			if (!clientId || !clientSecret) {
				const adcP = path.join(process.env.HOME || "", ".config", "gcloud", "application_default_credentials.json");
				if (existsSync(adcP)) try {
					const ad = JSON.parse(await readFile(adcP, "utf8"));
					clientId = clientId || ad.client_id || "";
					clientSecret = clientSecret || ad.client_secret || "";
				} catch {}
			}
			if (!clientId || !clientSecret) {
				const sh = readShellEnv();
				clientId = clientId || sh.vars.GOOGLE_OAUTH_CLIENT_ID || "";
				clientSecret = clientSecret || sh.vars.GOOGLE_OAUTH_CLIENT_SECRET || "";
			}
			if (!clientId || !clientSecret) {
				oauthFlow = {
					status: "error",
					message: "未找到可用的 Google OAuth Client ID / Secret。请在下方手动填写 client_id 和 client_secret，或导入 client_secret.json 文件。"
				};
				await buildAndPublish();
				return;
			}
			pendingResolveUrl = String(cmd.urlToResolve || "").trim();
			const purpose = cmd.purpose === "bigquery" ? "bigquery" : "sheets";
			const isNewAcc = cmd.newAccount === true;
			let finalScopes = (Array.isArray(cmd.scopes) && cmd.scopes.length ? cmd.scopes.map((x) => String(x)) : purpose === "bigquery" ? [GOOGLE_SCOPE_BQ] : [GOOGLE_SCOPE_SHEETS]).slice();
			if (!isNewAcc && cmd.keepExistingScopes !== false) try {
				const st = await loadAuthSettings(dir).catch(() => ({}));
				const targetOpt = st.bqGoogleOptionId && st.bqGoogleOptionId !== "gcloud-adc:default" ? st.bqGoogleOptionId : MAIN_GOOGLE_ID;
				const targetFile = path.join(getHiddenCredDir(dir), "google", targetOpt + ".json");
				if (existsSync(targetFile)) {
					const rec = JSON.parse(await readFile(targetFile, "utf8"));
					const ex = Array.isArray(rec.scopes) ? rec.scopes.map(String) : [];
					for (const s2 of ex) if (!finalScopes.includes(s2)) finalScopes.push(s2);
				}
			} catch {}
			const labelAuto = isNewAcc ? "新增 BigQuery 账号授权" : purpose === "bigquery" ? "Google 授权（BigQuery）" : String(cmd.label || "Google Sheets 账号授权");
			await runLoopbackOAuth(clientId, clientSecret, labelAuto, dir, finalScopes, purpose, { newAccount: isNewAcc });
			return;
		}
	};
	const runLoopbackOAuth = async (clientId, clientSecret, _label, dir, scopeList, purpose, opts) => {
		const scope = scopeList.join(" ");
		const stateParam = crypto.randomBytes(16).toString("hex");
		let redirectUri = "";
		const server = http.createServer();
		currentServer = server;
		const finished = new Promise((resolve) => {
			const finish = async () => {
				try {
					server.close();
				} catch {}
				if (currentServer === server) currentServer = null;
				resolve();
			};
			const timer = setTimeout(() => {
				oauthFlow = {
					status: "error",
					message: "Google 授权超时（5 分钟内未完成），请重新点击授权获取新链接"
				};
				buildAndPublish().then(finish);
			}, 3e5);
			server.on("request", (req, res) => {
				(async () => {
					try {
						const u = new URL(String(req.url || "/"), "http://127.0.0.1");
						if (u.pathname !== "/oauth2callback") {
							res.writeHead(404);
							res.end("not found");
							return;
						}
						if (u.searchParams.get("state") !== stateParam) {
							res.writeHead(400);
							res.end("invalid state");
							return;
						}
						const code = u.searchParams.get("code") || "";
						const errParam = u.searchParams.get("error") || "";
						if (!code || errParam) {
							clearTimeout(timer);
							res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
							res.end("<meta charset=utf-8><h3>授权未完成：" + (errParam || "未返回授权码") + "</h3><p>你可以关闭此页面回数说面板重试。</p>");
							oauthFlow = {
								status: "error",
								message: "Google 授权被取消或失败：" + (errParam || "无授权码")
							};
							await buildAndPublish();
							finish();
							return;
						}
						let tk;
						try {
							tk = await exchangeGoogleCode(clientId, clientSecret, code, redirectUri);
						} catch (e) {
							clearTimeout(timer);
							oauthFlow = {
								status: "error",
								message: String(e?.message || e).slice(0, 160),
								purpose
							};
							await buildAndPublish();
							res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
							res.end("<meta charset=utf-8><h3>授权换取 token 失败</h3><p>请回数说面板查看原因并重试。</p>");
							finish();
							return;
						}
						clearTimeout(timer);
						if (opts && opts.newAccount) {
							let email = "";
							try {
								const ui = await curlJson("GET", "https://www.googleapis.com/oauth2/v2/userinfo", {
									headers: { Authorization: "Bearer " + tk.access_token },
									timeoutSec: 12
								});
								email = String(ui.data && ui.data.email || "");
							} catch {}
							const saved = await upsertGoogleCredentialByEmail(dir, email || "bq-acc-" + Date.now(), {
								client_id: clientId,
								client_secret: clientSecret,
								...tk.refresh_token ? { refresh_token: tk.refresh_token } : {},
								access_token: tk.access_token,
								expiry_date: Date.now() + Number(tk.expires_in || 3600) * 1e3,
								scopes: scopeList
							});
							await saveAuthSettings(dir, { bqGoogleOptionId: saved.id });
							clearTokenCaches();
							clearBqCache();
							testResults[saved.id] = {
								ok: true,
								message: "✓ BigQuery 账号已添加" + (email ? "（" + email + "）" : "") + "并切换为当前 BQ 账号",
								checkedAt: (/* @__PURE__ */ new Date()).toISOString()
							};
						} else if (purpose === "bigquery") {
							let email = "";
							try {
								const ui = await curlJson("GET", "https://www.googleapis.com/oauth2/v2/userinfo", {
									headers: { Authorization: "Bearer " + tk.access_token },
									timeoutSec: 10
								});
								email = String(ui.data && ui.data.email || "");
							} catch {}
							const st = await loadAuthSettings(dir).catch(() => ({}));
							if (st.bqGoogleOptionId && st.bqGoogleOptionId !== "gcloud-adc:default" && st.bqGoogleOptionId !== "google-account") await saveAuthSettings(dir, { bqGoogleOptionId: (await upsertGoogleCredentialByEmail(dir, email, {
								client_id: clientId,
								client_secret: clientSecret,
								...tk.refresh_token ? { refresh_token: tk.refresh_token } : {},
								access_token: tk.access_token,
								expiry_date: Date.now() + Number(tk.expires_in || 3600) * 1e3,
								scopes: scopeList
							})).id });
							else {
								await mergeAndSaveMainGoogle(dir, {
									client_id: clientId,
									client_secret: clientSecret,
									...tk.refresh_token ? { refresh_token: tk.refresh_token } : {},
									...email ? { email } : {},
									access_token: tk.access_token,
									expiry_date: Date.now() + Number(tk.expires_in || 3600) * 1e3,
									scopes: scopeList
								}, true);
								await saveAuthSettings(dir, { bqGoogleOptionId: MAIN_GOOGLE_ID });
							}
							clearTokenCaches();
							clearBqCache();
							testResults[MAIN_GOOGLE_ID] = {
								ok: true,
								message: "✓ BigQuery 读取权限已增量合并到原凭据文件",
								checkedAt: (/* @__PURE__ */ new Date()).toISOString()
							};
						} else {
							await mergeAndSaveMainGoogle(dir, {
								client_id: clientId,
								client_secret: clientSecret,
								...tk.refresh_token ? { refresh_token: tk.refresh_token } : {},
								access_token: tk.access_token,
								expiry_date: Date.now() + Number(tk.expires_in || 3600) * 1e3,
								scopes: scopeList
							}, true);
							clearTokenCaches();
							clearBqCache();
							testResults[MAIN_GOOGLE_ID] = {
								ok: true,
								message: "✓ Google 授权成功（权限合并保存到隐藏目录单一文件，自动续期）",
								checkedAt: (/* @__PURE__ */ new Date()).toISOString()
							};
						}
						oauthFlow = {
							status: "success",
							purpose,
							message: "Google 授权成功！凭据已原地保存到隐藏目录单一文件，正在自动读取…"
						};
						await buildAndPublish();
						res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
						res.end("<meta charset=utf-8><body style='font-family:system-ui;padding:40px;text-align:center'><h2 style='color:#16a34a'>✓ Google Sheets 授权成功</h2><p>凭据已安全保存到数说隐藏目录。你可以关闭此页面回到数说。</p></body>");
						if (pendingResolveUrl && deps.resolveLink && deps.onResolvedLink) {
							const targetUrl = pendingResolveUrl;
							try {
								const lr = await deps.resolveLink(targetUrl);
								await deps.onResolvedLink(lr);
							} catch {}
						}
						await deps.onCredentialChanged("google").catch(() => {});
						finish();
					} catch (e) {
						clearTimeout(timer);
						res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
						res.end("<meta charset=utf-8><h3>回调处理异常</h3>");
						oauthFlow = {
							status: "error",
							message: "回调处理异常：" + String(e?.message || e).slice(0, 140)
						};
						await buildAndPublish();
						finish();
					}
				})();
			});
		});
		const tryListen = (port) => new Promise((resolve) => {
			const onErr = () => {
				resolve(false);
			};
			server.once("error", onErr);
			server.listen(port, "127.0.0.1", () => {
				server.off("error", onErr);
				resolve(true);
			});
		});
		if (!await tryListen(19876)) await tryListen(0);
		const addr = server.address();
		redirectUri = "http://127.0.0.1:" + (typeof addr === "object" && addr ? addr.port : 0) + "/oauth2callback";
		const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=" + encodeURIComponent(clientId) + "&redirect_uri=" + encodeURIComponent(redirectUri) + "&response_type=code&scope=" + encodeURIComponent(scope) + "&access_type=offline&prompt=" + encodeURIComponent(opts && opts.newAccount ? "consent select_account" : "consent") + (opts && opts.newAccount ? "" : "&include_granted_scopes=true") + "&state=" + encodeURIComponent(stateParam);
		let qrDataUrl;
		try {
			const qrFile = path.join(dir, "google-oauth-qr.png");
			await execFileP("lark-cli", [
				"auth",
				"qrcode",
				authUrl,
				"--output",
				qrFile
			], { timeout: 1e4 });
			qrDataUrl = "data:image/png;base64," + (await readFile(qrFile)).toString("base64");
		} catch {}
		oauthFlow = {
			status: "authorizing",
			purpose,
			verificationUrl: authUrl,
			...qrDataUrl ? { qrDataUrl } : {},
			message: "请在自动打开的浏览器页面里登录 Google 账号并允许表格只读权限（也可扫码），完成后此处自动填入表格标题"
		};
		await buildAndPublish();
		try {
			if (process.platform === "darwin") execFile("open", [authUrl], { timeout: 8e3 }, () => {}).unref?.();
		} catch {}
		await finished;
	};
	const handle = async (raw) => {
		if (running) {
			pendingAction = raw;
			return;
		}
		running = true;
		try {
			await handleOne(raw);
		} catch (e) {
			oauthFlow = {
				status: "error",
				message: "操作未完成：" + String(e?.message || e).slice(0, 160)
			};
			await buildAndPublish().catch(() => {});
		} finally {
			running = false;
			if (pendingAction) {
				const next = pendingAction;
				pendingAction = null;
				setTimeout(() => {
					handle(next);
				}, 100);
			}
		}
	};
	const dispose = () => {
		if (currentServer) {
			try {
				currentServer.close();
			} catch {}
			currentServer = null;
		}
	};
	return {
		handle,
		buildAndPublish,
		getSnapshotState: () => oauthFlow,
		dispose
	};
}
// src/ref-context.ts
function attrOf(head, key) {
	const m = head.match(new RegExp(key + "=\"([^\"]*)\""));
	return m ? m[1].split("&quot;").join("\"").split("&amp;").join("&").split("&lt;").join("<").split("&gt;").join(">") : "";
}
/** 提取文本中的 <data_source .../> 引用；cleanText 把标签替换为普通可读的 @名称（后续 step 不再重复展开，跟官方 session-reference 同理）。 */
function extractDataSourceRefs(text) {
	const s = String(text || "");
	if (!s.includes("<data_source")) return {
		cleanText: s,
		refs: []
	};
	const refs = [];
	let out = "";
	let pos = 0;
	while (pos < s.length) {
		const idx = s.indexOf("<data_source ", pos);
		if (idx < 0) {
			out += s.slice(pos);
			break;
		}
		out += s.slice(pos, idx);
		const gt = s.indexOf(">", idx);
		if (gt < 0) {
			out += s.slice(idx);
			break;
		}
		let end = gt + 1;
		if (s[gt - 1] !== "/") {
			const ci = s.indexOf("</data_source>", gt);
			end = ci >= 0 ? ci + 14 : gt + 1;
		}
		const head = s.slice(idx, gt + 1);
		const sid = attrOf(head, "sourceId") || attrOf(head, "ref").replace(/^src:/, "");
		const tid = attrOf(head, "tableId");
		const label = attrOf(head, "label") || sid;
		if (sid) {
			refs.push({
				sourceId: sid,
				...tid ? { tableId: tid } : {},
				label
			});
			out += "@" + label;
		} else out += s.slice(idx, end);
		pos = end;
	}
	return {
		cleanText: out,
		refs
	};
}
function targetSummary(cfg) {
	const p = cfg.params || {};
	if (cfg.kind === "local") return "本地路径: " + String(p.rootPath || "");
	if (cfg.kind === "sqlite") return "SQLite 文件: " + String(p.dbPath || "");
	if (cfg.kind === "pg" || cfg.kind === "mysql" || cfg.kind === "clickhouse") return "服务器: " + String(p.host || "127.0.0.1") + ":" + String(p.port || "") + (p.database ? "/" + p.database : "");
	if (cfg.kind === "bq") return "GCP 项目: " + String(p.projectId || "") + (p.dataset ? "，数据集: " + p.dataset : "");
	if (p.url) return "在线链接: " + String(p.url);
	return "";
}
/** 由插件后端预读引用源的真实数据样本，生成紧跟用户消息之后的上下文文本（不含任何密码字段）。 */
async function buildDataSourceContextText(store, refs) {
	const all = await store.listSources();
	const uniq = [];
	const seen = /* @__PURE__ */ new Set();
	for (const r of refs) {
		const k = r.sourceId + "::" + (r.tableId || "");
		if (seen.has(k) || uniq.length >= 3) continue;
		seen.add(k);
		uniq.push(r);
	}
	const blocks = [];
	for (const r of uniq) {
		const cfg = all.find((s) => s.id === r.sourceId) || all.find((s) => s.name === r.sourceId);
		if (!cfg) {
			blocks.push("## 数据源 " + r.sourceId + "：未在注册表中找到");
			continue;
		}
		const adapter = getAdapter(cfg.kind);
		const lines = [];
		lines.push("## 数据源：" + cfg.name + "（sourceId=" + cfg.id + "）");
		lines.push("类型: " + (KIND_LABEL[cfg.kind] || cfg.kind) + "（kind=" + cfg.kind + "）" + (targetSummary(cfg) ? "；" + targetSummary(cfg) : ""));
		try {
			if (r.tableId) {
				const rows = await adapter.sampleRows(cfg, r.tableId, 80);
				const cols = Array.from(new Set(rows.flatMap((x) => Object.keys(x || {}))));
				lines.push("目标表: " + r.tableId + "（列: " + cols.join(", ") + "）");
				lines.push("以下是插件预读取的真实数据（最多 80 行，返回 " + rows.length + " 行）：");
				lines.push(renderMarkdownTable(rows.slice(0, 80)));
			} else {
				const refsList = await adapter.listTables(cfg);
				lines.push("共 " + refsList.length + " 张表。");
				const show = refsList.slice(0, 8);
				for (const t of show) try {
					const rows = await adapter.sampleRows(cfg, t.tableId, 15);
					const cols = Array.from(new Set(rows.flatMap((x) => Object.keys(x || {}))));
					lines.push("");
					lines.push("### 表 " + t.tableId + "（列: " + cols.join(", ") + "；以下为真实样本 " + rows.length + " 行）");
					lines.push(renderMarkdownTable(rows.slice(0, 15)));
				} catch (e) {
					lines.push("表 " + t.tableId + " 读取样本失败: " + String(e.message).slice(0, 120));
				}
				if (refsList.length > 8) {
					lines.push("");
					lines.push("其余表名: " + refsList.slice(8, 30).map((t) => t.tableId).join(", ") + (refsList.length > 30 ? " 等" : ""));
				}
			}
		} catch (e) {
			lines.push("预读数据时遇到错误（可尝试后续用 datavoice_query 查询）: " + String(e.message).slice(0, 200));
		}
		lines.push("");
		lines.push("提示: 以上真实样本与字段信息已由数说插件直接读取附在上下文中，你可以直接基于这些数据进行分析汇报，无需再调用工具重复拉取样本。仅当需要全量精确统计（样本行数少于全表行数时）或跨表 JOIN 明细计算时，才调用一次只读工具 datavoice_query({ sourceId: \"" + cfg.id + "\", sql 或 queries })（返回结构固定为 results 数组）。");
		blocks.push(lines.join("\n"));
	}
	if (!blocks.length) return "";
	return [
		"## 用户引用的数据源内容快照（数说插件预读取，只读）",
		"",
		"以下是用户通过 @ 引用的数据源实际数据快照，可信来源为数说插件只读适配器：",
		"",
		"<referenced-data-sources>",
		"",
		...blocks,
		"",
		"</referenced-data-sources>"
	].join("\n");
}
/** 官方 session-reference 同构的 pre-step 消息展开：替换原消息中的标签为 @名称，并紧跟附加上下文 user 消息（只处理 source.kind==='user'，不重复注入）。 */
async function expandDataSourceInMessages(messages, store) {
	if (!Array.isArray(messages) || !messages.length) return messages;
	const out = [];
	for (const m of messages) {
		if (!m || !m.source || m.source.kind !== "user" || !Array.isArray(m.content)) {
			out.push(m);
			continue;
		}
		let anyRef = false;
		const pendingRefs = [];
		const newContent = m.content.map((blk) => {
			if (!blk || blk.type !== "text" || typeof blk.text !== "string" || !blk.text.includes("<data_source")) return blk;
			const parsed = extractDataSourceRefs(blk.text);
			if (parsed.refs.length) {
				anyRef = true;
				for (const r of parsed.refs) pendingRefs.push(r);
				return {
					...blk,
					text: parsed.cleanText
				};
			}
			return blk;
		});
		if (!anyRef) {
			out.push(m);
			continue;
		}
		out.push({
			...m,
			content: newContent
		});
		try {
			const ctxText = await Promise.race([buildDataSourceContextText(store, pendingRefs), new Promise((resolve) => setTimeout(() => resolve("（数据源预读超时，已跳过自动附加快照；可改用 datavoice_query 按需查询）"), 8e3))]);
			if (ctxText) out.push({
				id: globalThis.crypto && typeof globalThis.crypto.randomUUID === "function" ? globalThis.crypto.randomUUID() : "dv-" + Date.now() + "-" + Math.random().toString(16).slice(2),
				role: "user",
				source: {
					kind: "plugin:data-voice",
					form: "recall"
				},
				content: [{
					type: "text",
					text: ctxText
				}]
			});
		} catch {}
	}
	return out;
}
const DATA_PROFILE_SKILLS = [{
	name: "datavoice-table-matching",
	description: "数据档案找表与渐进式上下文加载（当用户想查数据、未指定具体表，或需要判断该用哪些数据源/表时使用）。先读实时概述清单匹配候选表，再读候选表完整数据档案、拉样本反查验证，按需反问用户后再取数分析。",
	whenToUse: "用户提出数据查询/分析需求但没有明确指定用哪张表，或指定了源/表但需要先了解其口径规则时使用。",
	content: [
		"# datavoice-table-matching — 数据档案渐进式找表与加载规范",
		"",
		"## 一、概念与铁律",
		"- 所有数据源的规则与用法信息统称「数据档案（Data Profile）」，它属于数据源层，不是分析流程里的某个环节。",
		"- 渐进式加载：先读「概述」（轻量、全部表的概要），再读「候选表完整数据档案」（规则详情），最后「示例样本反查验证」，绝不一开始就全量拉所有表的详细规则或全表数据。",
		"- 禁止为了找表去用 bash/find 翻底层目录文件；找表只用本 Skill 指定的 datavoice_* 工具。",
		"",
		"## 二、场景分流",
		"- **入口 A：用户已明确指定表或数据源**（例如 @ 了某张表）→ 跳过第 1、2 步全局选表，直接进入第 3 步读取指定表完整档案。",
		"- **入口 B：用户只说了想查什么数据，没有指定具体表** → 严格按下面 1→5 步渐进执行。",
		"",
		"## 三、入口 B 标准五步流程",
		"1. **读取实时概述清单**：调用工具 datavoice_profile_overviews（不传参数返回全部概述；若返回 truncated 或表太多，传入 keyword 参数（如业务关键词）过滤）。",
		"   - 该工具实时从每份数据档案顶层的 overview 字段动态汇总，永远最新，没有独立的索引文件。",
		"2. **匹配 2~5 张候选表**：对照用户需求与每张表的 summary（一句话介绍）、when_to_use（什么时候用）、when_not_to_use（什么时候不要用）、keywords：",
		"   - 选出最相关的 2~5 张候选表（同一主题也可先看 sources 源概述判断去哪个数据源）；",
		"   - 明确排除 when_not_to_use 命中的表；若 overview_status = draft，说明该表概述还没人工完善，判断时更依赖第 4 步样本验证。",
		"3. **读候选表完整数据档案**：对每张候选表调用 datavoice_read_profile（传 sourceId 和 tableId），仔细阅读：",
		"   - rules.ask_users（反问规则）、rules.business_rules（业务与书写硬规则）、rules.metrics（计算公式）、rules.enum_scenarios（枚举场景子集）、rules.join_rules（连表规则）、rules.example_sql（典型示例 SQL）。",
		"4. **示例样本反查验证**：用 datavoice_query（传 sourceId、tableId、limit=10~20 或一条小范围只读 SELECT）拉真实样本，验证：",
		"   - 表里是否真的有用户要找的字段值/枚举值/时间范围/业务对象？候选表内容是否与档案描述一致？",
		"   - 若发现枚举值对不上或数据不符合预期，回到第 2 步换其他候选表，不要硬凑。",
		"5. **先澄清、再取数分析**：",
		"   - 检查候选表的 ask_users 规则：如果用户问题命中了其中任何一条（例如「利润」需要问清哪种利润口径、「区域」需要问清省还是市），**在跑最终查询前必须先用中文向用户提出澄清问题**，等用户回答后再执行；",
		"   - 若未命中反问规则或用户已经给出了答案，则严格按 business_rules（如剔除测试数据、lower() 比较）、metrics 公式、enum_scenarios 的场景枚举子集、join_rules 的关联键与比较符、参考 example_sql 的结构编写只读 SQL 调用 datavoice_query 取数；",
		"   - 回答用户时简要说明「本次用了哪些表、按哪条口径算的」，便于用户核对。"
	].join("\n")
}, {
	name: "datavoice-rules-archive",
	description: "数据档案规则规范与使用经验反哺（当用户使用表/数据源过程中产生了可沉淀的业务口径、指标公式、枚举场景或踩坑经验，需要判断要不要写入数据档案、提交提案或协助审批时使用）。规定严格的必填/选配格式、三分类写入过滤、个人审批与编号规则。",
	whenToUse: "用户在分析中纠正了口径、补充了表使用规范、说「记住这个规则 / 写进数据档案」，或询问待审批规则时使用。",
	content: [
		"# datavoice-rules-archive — 数据档案写入规范与经验反哺",
		"",
		"## 一、定位与铁律",
		"- 「数据档案（Data Profile）」落盘为纯 JSON（profile.json），只有代码工具能写文件；你（AI）绝不能尝试直接编辑或覆盖底层档案文件。",
		"- 个人使用、个人审批：你负责发现与提议，用户（本人）决定是否正式写库。",
		"- 写入两条路径底层完全一样：侧边栏档案页点批准，或对话中用户同意后你调工具批准——未获批准前正式规则里不会出现它。",
		"",
		"## 二、三分类写入判断（最重要：不是什么东西都要写进去！）",
		"每次准备反哺经验前，必须先在心里做三分类，并在工具参数 category_check 中如实申报：",
		"- must_write（真正、一定、非要写进去的，才选这个）：",
		"  · 跨会话稳定复用的业务口径/指标公式（下次不知道就会算错）；",
		"  · 稳定的必加过滤条件（如剔除测试数据、剔除内部账号）、通用的枚举场景选择规则；",
		"  · 通用且每次都会歧义的澄清点（写入 ask_users）；",
		"  · 反复踩坑的连表键/大小写/区间比较规范；或用户明确说「记住，以后都按这个口径」。",
		"- not_allowed（绝对不能写，选它工具会直接丢弃不记录）：",
		"  · 一次性临时条件（「就今天先不算华南」「这次先排除某单」）；",
		"  · 具体的数值结果（如「上月销售额是 123 万」——数字是数据，会过时，不是规则！）；",
		"  · 密码、token、密钥、个人隐私明细等敏感信息；",
		"  · 用户尚未确认的、你自己猜测的口径。",
		"- not_now（不需要现在写，选它本次不写入队列）：",
		"  · 只在这一次场景用过、尚未验证是否通用的经验；",
		"  · 数据档案 schemaSnapshot 已经包含的全量字段名和类型列表（不要照抄 schema 当规则）；",
		"  · 与档案已有规则内容完全重复的条目（应先调 datavoice_read_profile 查重，若是补充已有规则用 action=update_rule 而不是重复新增）。",
		"- rationale 参数必须写清「为什么属于 must_write（≥10 个字）」，不能只写「用户说的」。",
		"",
		"## 三、档案规则结构规范（必填与选配、分类桶）",
		"每条规则核心字段：rules_name（规则名称，≤60 字，必填）、content（规则正文说明，必填）、origin（engineer=数据工程师规范，business=业务使用经验）。",
		"按内容选正确的 bucket（分类桶），各桶附加格式要求：",
		"1. ask_users（反问规则）：写清什么触发词/什么场景下必须反问用户什么（只写 content）。",
		"2. business_rules（业务与书写规则）：写清必须遵守的过滤条件、排除范围或 SQL 书写规范（如 lower(field)=...）（只写 content）。",
		"3. metrics（指标计算公式）：写清指标怎么算、取哪个字段、聚合方式（sum/count 等）、必须附加的过滤条件与分母口径（只写 content）。",
		"4. enum_scenarios（枚举值使用场景）：必须额外提供 cases 数组 [{ scene: \"场景描述\", values: [\"枚举A\",\"枚举B\"] }]，说明什么场景用哪几个枚举值子集；content 写总体说明。",
		"5. join_rules（连表规则）：写清 A 表与 B 表用什么键关联、是否需要 lower()/upper() 统一大小写、用等值还是 >= / < 等区间比较符及防翻倍注意事项（只写 content）。",
		"6. example_sql（典型示例 SQL）：必须额外提供 sql 字段（只读 SELECT，必须包含 WHERE / GROUP BY / JOIN 之一，不能是 SELECT COUNT(*) 这种简单聚合），content 写这个示例适用什么典型问题。",
		"",
		"## 四、标准操作步骤",
		"1. **先读现有档案查重**：调用 datavoice_read_profile（sourceId 必填，表规则传 tableId）看已有 rules 和 pending，避免与已有规则重复或冲突。",
		"2. **提交提案（默认路径）**：调用 datavoice_rule_propose（传 sourceId、tableId、bucket、rules_name、content、origin、category_check=\"must_write\"、rationale，以及对应桶的 sql 或 cases）。",
		"   - 若返回 result = filtered，说明三分类判定未通过，**尊重结果，不要换个说法硬塞**，只需把结论告诉用户；",
		"   - 若返回 result = pending，告知用户提案已进入该表「待审批」区（编号不占正式号），可在侧边栏档案页一键审批。",
		"3. **对话中即时确认直接入库**：如果在对话中你先问过用户「这条规则要写进 XX 表的数据档案吗？」且用户明确回复了「同意/写进去吧/可以」，调用 datavoice_rule_review，传 action=\"approve_direct\" 及规则字段（bucket、rules_name、content、origin、sql/cases、rationale=\"用户对话确认写入...\"）——后端会立刻在串行锁内分配正式 rules_id 写入档案。",
		"4. **处理已有待审批提案**：用户问有哪些待审批规则时，调 datavoice_rule_review（action=\"list\"，不带 sourceId 可列出全部）；用户说批准某条时调 action=\"approve\" + pendingId（后端按批准先后现场发正式号，如 ID 4、ID 5，提案阶段的临时 ID 不作数）；用户说驳回时调 action=\"reject\" + pendingId。",
		"5. **写入位置说明**：新增规则写入对应 bucket 末尾并拿新 rules_id；update_rule 修改指定 target_id 的规则并保留原 ID；update_overview 更新概述的 overview 对象指定字段并把档案概述状态标记为已完善。"
	].join("\n")
}];
// src/index.ts
const rootAlsSnapshot = AsyncLocalStorage.snapshot();
/** 在干净的 AsyncLocalStorage 作用域中执行派生任务。
* 背景：面板的 settings.update 在 HMR runExclusive 内执行，配置事件回调与派生 setTimeout 会继承 executing=true 的 ALS 上下文；
* 回调里若再调 configEditor.edit（内部也走 hmr.runExclusive）就会被拒绝「HMR transactions cannot be nested」。
* 通过 hmr.executing.run(undefined, fn) 显式清空该作用域，使异步子回调也不携带 HMR 执行标记。
*/
function runDetached(ctx, fn) {
	let als = null;
	try {
		const c = ctx;
		const ex = (c && typeof c.get === "function" ? c.get("hmr") : c?.hmr)?.executing;
		if (ex && typeof ex.run === "function") als = ex;
	} catch {}
	if (als) als.run(void 0, fn);
	else rootAlsSnapshot(fn);
}
const inject = [
	"tools",
	"workspaceRegistry",
	"configEditor"
];
const Config = z.object({
	enabled: z.boolean().default(true),
	dataDir: z.string().default(""),
	activeTenant: z.string().default("default"),
	sources: z.array(z.object({
		id: z.string(),
		kind: z.string(),
		name: z.string(),
		visibility: z.union(["personal", "shared"]),
		owner: z.string(),
		params: z.any(),
		tags: z.array(z.string()).default([]),
		createdAt: z.string()
	})).default([]).volatile(),
	scanNonce: z.number().default(0).volatile(),
	probeSourceId: z.string().default("").volatile(),
	probeNonce: z.number().default(0).volatile(),
	resolveUrl: z.string().default("").volatile(),
	resolveNonce: z.number().default(0).volatile(),
	probeTableKey: z.string().default("").volatile(),
	fsAction: z.string().default("").volatile(),
	fsNonce: z.number().default(0).volatile(),
	fsParam: z.string().default("").volatile(),
	previewCandidate: z.string().default("").volatile(),
	previewNonce: z.number().default(0).volatile(),
	credAction: z.string().default("").volatile(),
	credNonce: z.number().default(0).volatile(),
	profileAction: z.string().default("").volatile(),
	profileNonce: z.number().default(0).volatile()
});
function plainConfig(config) {
	const out = {};
	const src = config && typeof config === "object" ? config : {};
	for (const [k, v] of Object.entries(src)) out[k] = isVolatile(v) ? v.get() : v;
	const sources = (Array.isArray(out.sources) ? out.sources : []).filter((s) => !!s && typeof s === "object").map((s) => ({
		...s,
		params: s.params && typeof s.params === "object" && !Array.isArray(s.params) ? Object.fromEntries(Object.entries(s.params).map(([k, v]) => [k, String(v)])) : {},
		tags: Array.isArray(s.tags) ? s.tags.map((t) => String(t)) : []
	}));
	return {
		enabled: out.enabled === void 0 ? true : Boolean(out.enabled),
		dataDir: typeof out.dataDir === "string" ? out.dataDir : "",
		activeTenant: typeof out.activeTenant === "string" && out.activeTenant.trim() !== "" ? out.activeTenant : "default",
		sources
	};
}
function storeDataDir(dataDir) {
	return dataDir && dataDir.trim() ? dataDir : path.join(homedir(), ".datavoice");
}
async function writeRegistryFallback(dir, sources) {
	const { mkdir, writeFile } = await import("node:fs/promises");
	await mkdir(dir, { recursive: true });
	await writeFile(path.join(dir, "sources.json"), JSON.stringify({ sources }, null, 2) + "\n", "utf8");
}
function apply(ctx, config = {}) {
	const plain = plainConfig(config);
	if (!plain.enabled) return () => {};
	let entryRef = void 0;
	try {
		entryRef = (ctx.configEditor?.entries?.() ?? []).find((e) => e?.options?.id === "data-voice" || e?.options?.id === "include:data-voice" || e?.id === "data-voice" || e?.id === "include:data-voice" || e?.name === "@oh-summy/data-voice");
	} catch {
		entryRef = void 0;
	}
	const configEditorReady = !!entryRef && typeof ctx?.configEditor?.edit === "function";
	const localList = plain.sources.map((s) => ({ ...s }));
	const storeOptions = configEditorReady ? {
		getSources: () => plainConfig(ctx?.fiber?.effectiveConfig || config).sources,
		onPersist: async (next) => {
			await new Promise((resolve, reject) => {
				runDetached(ctx, () => {
					Promise.resolve(ctx.configEditor.edit(entryRef, (current) => ({
						...current,
						sources: next
					}))).then(() => resolve(), reject);
				});
			});
		}
	} : {
		getSources: () => localList,
		onPersist: async (next) => {
			localList.splice(0, localList.length, ...next.map((s) => ({ ...s })));
			await writeRegistryFallback(storeDataDir(plain.dataDir), next);
		}
	};
	const store = new DataVoiceStore(plain.dataDir, storeOptions);
	try {
		ctx.dataVoice = {
			store,
			probeSource
		};
	} catch (error) {
		ctx?.logger?.warn?.("[data-voice] ctx.dataVoice 挂载失败（ctx 只读？）: " + error.message);
	}
	if (!ctx?.tools?.register) ctx?.logger?.warn?.("[data-voice] 宿主无工具注册表（ctx.tools）——4 个 agent 工具未注册，服务 ctx.dataVoice 仍可用");
	let dbCandidates = [];
	let linkResolution = null;
	let feishuSetupState = null;
	let candidatePreviewState = null;
	let credentialsState = null;
	const probeErrors = {};
	const probeChecks = {};
	const workspaceRoots = () => {
		try {
			return Array.from(new Set((ctx.workspaceRegistry?.list?.() ?? []).map((w) => String(w.path))));
		} catch {
			return [];
		}
	};
	let syncChain = Promise.resolve();
	const sync = () => {
		const next = syncChain.then(async () => {
			if (disposed) return;
			await writeIndexSnapshots(store, plain.activeTenant, workspaceRoots(), dbCandidates, linkResolution, feishuSetupState, probeErrors, candidatePreviewState, credentialsState, probeChecks);
		}).catch(() => {});
		syncChain = next;
		return next;
	};
	const DATA_VOICE_PROMPT_GUIDE = [
		"<data_source> 或 @名称 的数据源引用与数据档案（数说 Data Profile）：",
		"- 当用户消息含 <data_source> 引用时，插件会自动附带 <referenced-data-sources> 真实数据快照（表名、字段与真实样本）。已有该快照时直接基于它分析，不要重复拉取同样样本。",
		"- 若用户想查数据但未指定表，加载 Skill「datavoice-table-matching」按渐进式规范找表：先调 datavoice_profile_overviews 读实时概述，选 2~5 张候选表后用 datavoice_read_profile 读它们的完整数据档案规则，再用 datavoice_query 拉样本反查验证，命中 ask_users 规则先反问用户再算。",
		"- 取数/样本验证统一用只读工具 datavoice_query（返回 results 数组），禁止用 bash/find 翻数据源底层路径、禁止摸索 --help。",
		"- 对话中产生值得长期沉淀的稳定口径/公式/枚举场景/连表规范时，遵循 Skill「datavoice-rules-archive」的三分类过滤（只写真正必要的）向用户确认后沉淀进数据档案。"
	].join("\n");
	const toolDisposer = registerDataVoiceTools(ctx, {
		store,
		tenant: plain.activeTenant,
		sync
	});
	try {
		const ctxAny = ctx;
		if (typeof ctxAny.inject === "function") ctxAny.inject(["systemPrompt"], (scope) => {
			try {
				scope.effect(() => scope.systemPrompt.section({
					name: "context:data-voice",
					order: (typeof scope.systemPrompt.getSectionOrder === "function" ? scope.systemPrompt.getSectionOrder("FILE_REFERENCE") || 900 : 900) + 5,
					text: DATA_VOICE_PROMPT_GUIDE,
					retirement: "数说 <data_source> 引用使用指引已不再适用。"
				}), "data-voice: prompt section");
			} catch {}
		});
	} catch {}
	const skillDisposers = [];
	try {
		const skillsSvc = (typeof ctx.get === "function" ? ctx.get("skills") : void 0) || ctx.skills;
		if (skillsSvc && typeof skillsSvc.register === "function") for (const sk of DATA_PROFILE_SKILLS) try {
			const off = skillsSvc.register({
				name: sk.name,
				description: sk.description,
				whenToUse: sk.whenToUse,
				content: sk.content,
				source: "runtime"
			});
			if (typeof off === "function") skillDisposers.push(off);
		} catch (e) {
			ctx?.logger?.warn?.("[data-voice] Skill 注册失败 " + sk.name + ": " + e.message);
		}
	} catch {}
	const handleProfileAction = async (cmd) => {
		const action = String(cmd.action || "");
		const sourceId = String(cmd.sourceId || "");
		const tableId = cmd.tableId ? String(cmd.tableId) : void 0;
		if (!sourceId) throw new Error("缺少 sourceId");
		const cfg = (await store.listSources()).find((s) => s.id === sourceId);
		const kind = cfg ? cfg.kind : String(cmd.sourceKind || "unknown");
		if (action === "approve") return store.approveRule(plain.activeTenant, {
			sourceId,
			...tableId ? { tableId } : {},
			sourceKind: kind,
			pendingId: String(cmd.pendingId || "")
		});
		if (action === "reject") return { nextProfile: await store.rejectRule(plain.activeTenant, sourceId, tableId, String(cmd.pendingId || "")) };
		if (action === "save_overview") return store.approveRule(plain.activeTenant, {
			sourceId,
			...tableId ? { tableId } : {},
			sourceKind: kind,
			direct: {
				action: "update_overview",
				overview: cmd.overview || {},
				rationale: "侧边栏本人编辑保存"
			}
		});
		if (action === "add_rule") return store.approveRule(plain.activeTenant, {
			sourceId,
			...tableId ? { tableId } : {},
			sourceKind: kind,
			direct: {
				action: "add_rule",
				bucket: String(cmd.bucket || ""),
				rules_name: String(cmd.rules_name || ""),
				content: String(cmd.content || ""),
				origin: cmd.origin === "engineer" ? "engineer" : "business",
				...cmd.sql ? { sql: String(cmd.sql) } : {},
				...Array.isArray(cmd.cases) ? { cases: cmd.cases } : {},
				rationale: "侧边栏本人直接新增规则"
			}
		});
		if (action === "delete_rule") return { nextProfile: await store.deleteRule(plain.activeTenant, sourceId, tableId, String(cmd.bucket || ""), Number(cmd.rulesId)) };
		throw new Error("未知的数据档案操作 action: " + action);
	};
	try {
		ctx.dataVoice = {
			...ctx.dataVoice,
			handleProfileAction
		};
	} catch {}
	sync().catch(() => {});
	let syncTimer = null;
	let disposed = false;
	const pendingTimers = /* @__PURE__ */ new Set();
	const later = (fn, ms) => {
		const t = setTimeout(() => {
			pendingTimers.delete(t);
			runDetached(ctx, fn);
		}, ms);
		pendingTimers.add(t);
		return t;
	};
	const readScanNonce = () => Number(readField("scanNonce") || 0);
	const readField = (key) => {
		const raw = (ctx?.fiber?.effectiveConfig || config)?.[key];
		return isVolatile(raw) ? raw.get() : raw;
	};
	let lastProbeNonce = Number(readField("probeNonce") || 0);
	const seenSourceIds = /* @__PURE__ */ new Set();
	store.listSources().then((l) => {
		for (const s of l) seenSourceIds.add(s.id);
	}).catch(() => {});
	let probingBg = false;
	const manualInflight = /* @__PURE__ */ new Set();
	const sidKey = (id) => id;
	const runManualProbe = async (targetId, tableKey) => {
		if (disposed) return;
		const scopeKey = tableKey.includes("||") ? tableKey : targetId;
		if (!scopeKey || manualInflight.has(scopeKey)) return;
		manualInflight.add(scopeKey);
		try {
			if (tableKey === "probe-test") {
				const cfg = (await store.listSources()).find((s) => s.id === targetId);
				if (cfg) {
					const chk = await runSourceProbeCheck(cfg);
					probeChecks[sidKey(targetId)] = chk;
					if (chk.ok) delete probeErrors[targetId];
					else probeErrors[targetId] = {
						message: chk.detail,
						at: (/* @__PURE__ */ new Date()).toISOString()
					};
					await store.updateSources((cur) => cur.map((s) => s.id === targetId ? {
						...s,
						lastProbe: chk.checkedAt,
						probeOk: chk.ok
					} : s));
				}
			} else if (tableKey.includes("||")) {
				const parts = tableKey.split("||");
				const sid = parts[0];
				const tid = parts.slice(1).join("||");
				await refreshTableProfile(store, plain.activeTenant, sid, tid);
				delete probeErrors[sid];
			} else if (targetId) {
				await refreshSourceTables(store, plain.activeTenant, targetId, async () => {});
				delete probeErrors[targetId];
			} else return;
		} catch (e) {
			const sid = targetId || tableKey.split("||")[0];
			if (sid) probeErrors[sid] = {
				message: e?.message || String(e),
				code: e?.code,
				at: (/* @__PURE__ */ new Date()).toISOString()
			};
		} finally {
			manualInflight.delete(scopeKey);
			await sync().catch(() => {});
		}
	};
	const runAutoProbe = async () => {
		if (probingBg || disposed) return;
		probingBg = true;
		try {
			const list = await store.listSources();
			const rootDir = path.join(store.dataDir, "workspaces", plain.activeTenant, "sources");
			const targets = [];
			for (const s of list) {
				if (!seenSourceIds.has(s.id)) {
					seenSourceIds.add(s.id);
					targets.push(s.id);
					continue;
				}
				try {
					if (!(await readdir(path.join(rootDir, s.id, "tables"), { withFileTypes: true })).some((d) => d.isDirectory())) targets.push(s.id);
				} catch {
					targets.push(s.id);
				}
			}
			for (const id of targets) try {
				await probeSourceTables(store, plain.activeTenant, id, async () => {});
				delete probeErrors[id];
			} catch (e) {
				probeErrors[id] = {
					message: e?.message || String(e),
					code: e?.code,
					at: (/* @__PURE__ */ new Date()).toISOString()
				};
			}
			if (targets.length) await sync();
		} catch {} finally {
			probingBg = false;
		}
	};
	const checkNewSourcesBg = async () => {
		try {
			if ((await store.listSources()).some((s) => !seenSourceIds.has(s.id))) await runAutoProbe();
		} catch {}
	};
	const fsSetup = createFeishuSetup({
		dataDir: store.dataDir,
		publish: async (s) => {
			feishuSetupState = s;
			await sync();
		},
		onResolvedLink: async (res) => {
			linkResolution = {
				...res,
				nonce: Number(readField("resolveNonce") || Date.now())
			};
			await sync();
		},
		onAuthorized: async () => {
			const list = await store.listSources();
			for (const s of list) {
				if (s.kind === "demo" || s.kind === "local") continue;
				try {
					await refreshSourceTables(store, plain.activeTenant, s.id, async () => {});
					delete probeErrors[s.id];
				} catch (e) {
					probeErrors[s.id] = {
						message: e.message || String(e),
						code: e.code,
						at: (/* @__PURE__ */ new Date()).toISOString()
					};
				}
			}
			await sync();
		}
	});
	configureCredentials(store.dataDir);
	const credController = createCredentialController({
		dataDir: store.dataDir,
		publish: async (s) => {
			credentialsState = s;
			await sync();
		},
		resolveLink: async (url) => resolveLinkInfo(url),
		onResolvedLink: async (res) => {
			linkResolution = {
				...res,
				nonce: Date.now()
			};
			await sync();
		},
		onCredentialChanged: async (platform) => {
			const list = await store.listSources();
			for (const s of list) {
				if (!(platform === "google" ? s.kind === "gws-sheet" : s.kind === "lark-base" || s.kind === "lark-sheet")) continue;
				try {
					await refreshSourceTables(store, plain.activeTenant, s.id, async () => {});
					delete probeErrors[s.id];
				} catch (e) {
					probeErrors[s.id] = {
						message: e?.message || String(e),
						code: e?.code,
						at: (/* @__PURE__ */ new Date()).toISOString()
					};
				}
			}
			if (linkResolution && !linkResolution.ok) {
				const url = linkResolution.url;
				const res = await resolveLinkInfo(url).catch(() => null);
				if (res) linkResolution = {
					...res,
					nonce: Number(readField("resolveNonce") || Date.now())
				};
			}
			await sync();
		}
	});
	let lastCredNonce = Number(readField("credNonce") || 0);
	let lastProfileNonce = Number(readField("profileNonce") || 0);
	const initCredTimer = later(() => {
		credController.handle(JSON.stringify({ action: "refresh" })).catch(() => {});
	}, 2200);
	let lastFsNonce = Number(readField("fsNonce") || 0);
	const initFsTimer = setTimeout(() => {
		fsSetup.check().catch(() => {});
	}, 1800);
	let lastPreviewNonce = Number(readField("previewNonce") || 0);
	const runCandidatePreview = async () => {
		let spec = {};
		try {
			spec = JSON.parse(String(readField("previewCandidate") || "{}"));
		} catch {
			return;
		}
		if (!spec || !spec.kind || !spec.params) return;
		const nonceAtStart = Number(readField("previewNonce") || 0);
		let previewTimer = null;
		const timeoutP = new Promise((_, rej) => {
			previewTimer = setTimeout(() => rej(/* @__PURE__ */ new Error("预览拉取超时（超过 45 秒），可缩小数据集范围后点「刷新预览」重试")), 45e3);
		});
		let res;
		try {
			res = await Promise.race([buildCandidatePreview(spec.kind, spec.params), timeoutP]);
		} catch (e) {
			res = {
				key: candidatePreviewKey(spec.kind || "", spec.params || {}),
				ok: false,
				kind: spec.kind,
				typeLabel: "数据源",
				totalTables: 0,
				tables: [],
				error: String(e?.message || e),
				updatedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
		} finally {
			if (previewTimer) clearTimeout(previewTimer);
		}
		if (nonceAtStart !== Number(readField("previewNonce") || 0)) return;
		candidatePreviewState = res;
		await sync();
	};
	let lastResolveNonce = Number(readField("resolveNonce") || 0);
	const runLinkResolve = async () => {
		const url = String(readField("resolveUrl") || "").trim();
		const nonce = Number(readField("resolveNonce") || 0);
		if (!url) return;
		const res = await resolveLinkInfo(url);
		if (nonce !== Number(readField("resolveNonce") || 0)) return;
		linkResolution = {
			...res,
			nonce
		};
		await sync();
		if (!res.ok && (url.toLowerCase().includes("feishu") || url.toLowerCase().includes("lark"))) await fsSetup.check(false).catch(() => {});
	};
	let lastScanNonce = readScanNonce();
	let scanning = false;
	const runDiscovery = async (autoStartPg) => {
		if (scanning || disposed) return;
		scanning = true;
		try {
			dbCandidates = await discoverLocalDatabases(store.dataDir, workspaceRoots(), autoStartPg);
			await sync();
		} catch {} finally {
			scanning = false;
		}
	};
	const scheduleSync = (withDiscovery = false) => {
		if (syncTimer) clearTimeout(syncTimer);
		syncTimer = setTimeout(() => {
			syncTimer = null;
			sync().then(() => {
				if (withDiscovery) return runDiscovery(false);
			}).catch(() => {});
		}, 200);
	};
	const initTimer = later(() => {
		runDiscovery(true);
	}, 1e3);
	const bootProbeTimer = setTimeout(() => {
		runAutoProbe();
	}, 2400);
	const unsubs = [];
	try {
		if (typeof ctx.on === "function") {
			const offPre = ctx.on("agent/pre-step", async (_payload, next) => {
				const decision = await next();
				if (!decision || decision.kind === "reject" || !Array.isArray(decision.messages)) return decision;
				try {
					const expanded = await expandDataSourceInMessages(decision.messages, store);
					return {
						...decision,
						messages: expanded
					};
				} catch {
					return decision;
				}
			}, { prepend: true });
			if (typeof offPre === "function") unsubs.push(offPre);
		}
	} catch {}
	if (typeof ctx.on === "function") for (const ev of ["settings/document-updated", "internal/commit"]) try {
		const off = ctx.on(ev, (...args) => {
			if (ev === "settings/document-updated" && args[0] !== void 0 && String(args[0]) !== "data-voice") return;
			const pNonce2 = Number(readField("profileNonce") || 0);
			if (pNonce2 !== lastProfileNonce) {
				lastProfileNonce = pNonce2;
				const pRaw = String(readField("profileAction") || "");
				if (pRaw) later(() => {
					handleProfileAction(JSON.parse(pRaw)).then(() => sync()).catch((e) => {
						ctx?.logger?.warn?.("[data-voice] 档案操作失败: " + e.message);
					});
				}, 80);
			}
			const cN = Number(readField("credNonce") || 0);
			if (cN !== lastCredNonce) {
				lastCredNonce = cN;
				const cRaw = String(readField("credAction") || "");
				if (cRaw) later(() => {
					credController.handle(cRaw).catch(() => {});
				}, 80);
			}
			const pvN = Number(readField("previewNonce") || 0);
			if (pvN !== lastPreviewNonce) {
				lastPreviewNonce = pvN;
				later(() => {
					runCandidatePreview().catch(() => {});
				}, 80);
			}
			const fsN = Number(readField("fsNonce") || 0);
			if (fsN !== lastFsNonce) {
				lastFsNonce = fsN;
				const act = String(readField("fsAction") || "");
				const prm = String(readField("fsParam") || "");
				if (act) later(() => {
					fsSetup.handle(act, prm).catch(() => {});
				}, 80);
			}
			const rNonce = Number(readField("resolveNonce") || 0);
			if (rNonce !== lastResolveNonce) {
				lastResolveNonce = rNonce;
				later(() => {
					runLinkResolve().catch(() => {});
				}, 150);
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
				later(() => {
					runManualProbe(target, tKey);
				}, 120);
				return;
			}
			if (scanRequested) {
				scheduleSync(false);
				later(() => {
					runDiscovery(true);
				}, 300);
				return;
			}
			scheduleSync(false);
			later(() => {
				checkNewSourcesBg();
			}, 400);
		});
		if (typeof off === "function") unsubs.push(off);
	} catch {}
	return async () => {
		disposed = true;
		clearTimeout(initTimer);
		clearTimeout(initFsTimer);
		clearTimeout(bootProbeTimer);
		clearTimeout(initCredTimer);
		credController.dispose();
		for (const off of skillDisposers) try {
			off();
		} catch {}
		toolDisposer();
		if (syncTimer) clearTimeout(syncTimer);
		for (const off of unsubs) try {
			off();
		} catch {}
		try {
			delete ctx.dataVoice;
		} catch {}
	};
}
export { Config, DataVoiceError, DataVoiceStore, apply, inject };
