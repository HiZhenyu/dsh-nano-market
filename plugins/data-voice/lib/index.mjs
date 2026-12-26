import { createRequire } from "node:module";
import z from "@deepseek-ai/schemastery";
import { isVolatile } from "@deepseek-ai/cosmokit";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import os, { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import net from "node:net";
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
// src/store.ts
const BS = String.fromCharCode(92);
const SOURCE_KINDS = [
	"demo",
	"local",
	"sqlite",
	"pg",
	"bq",
	"lark-base",
	"lark-sheet",
	"gws-sheet"
];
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
function emitYaml(doc) {
	const out = [];
	out.push("source: " + JSON.stringify(doc.source));
	out.push("table: " + JSON.stringify(doc.table));
	if (doc.displayName !== void 0) out.push("displayName: " + JSON.stringify(doc.displayName));
	out.push("updatedAt: " + JSON.stringify(doc.updatedAt));
	const snap = doc.schemaSnapshot;
	if (snap) {
		out.push("schemaSnapshot:");
		out.push("  columns:");
		for (const col of snap.columns) {
			out.push("    - name: " + JSON.stringify(col.name));
			out.push("      type: " + JSON.stringify(col.type));
			out.push("      nullable: " + String(col.nullable));
			if (col.sample !== void 0) out.push("      sample: " + JSON.stringify(String(col.sample)));
		}
		out.push("  probedAt: " + JSON.stringify(snap.probedAt));
	}
	out.push(doc.tags.length === 0 ? "tags: []" : "tags:");
	for (const t of doc.tags) out.push("  - " + JSON.stringify(t));
	out.push("access: " + JSON.stringify(doc.access));
	if (doc.freshness !== void 0) out.push("freshness: " + JSON.stringify(doc.freshness));
	out.push(doc.rules.length === 0 ? "rules: []" : "rules:");
	for (const r of doc.rules) {
		out.push("  - id: " + JSON.stringify(r.id));
		out.push("    kind: " + JSON.stringify(r.kind));
		out.push("    subject: " + JSON.stringify(r.subject));
		out.push("    status: " + JSON.stringify(r.status));
	}
	return out.join("\n");
}
function indentOf(line) {
	let n = 0;
	while (n < line.length && (line[n] === " " || line[n] === "	")) n++;
	return n;
}
function parseScalar(tok) {
	const t = tok.trim();
	if (t === "") return null;
	if (t === "null" || t === "~") return null;
	if (t === "true") return true;
	if (t === "false") return false;
	if (t.startsWith("\"")) {
		let s = t.slice(1);
		if (s.endsWith("\"")) s = s.slice(0, -1);
		return s.split("\\\"").join("\"").split("\\\\").join(BS);
	}
	if (/^-?[0-9]+([.][0-9]+)?$/.test(t)) return Number(t);
	return t;
}
function looksLikeMap(text) {
	const t = text.trim();
	if (t === "" || t.startsWith("- ")) return false;
	return t.indexOf(":") > 0;
}
function toMiniLines(lines) {
	const out = [];
	for (const raw of lines) {
		const t = raw.trim();
		if (t === "" || t.startsWith("#")) continue;
		out.push({
			indent: indentOf(raw),
			text: t
		});
	}
	return out;
}
/** 从 from 起收集缩进 >= childBase 的连续块，重排成「原缩进 + 内容」的原始行（供递归解析）。 */
function collectBlock(arr, from, childBase) {
	let j = from;
	const child = [];
	while (j < arr.length && arr[j].indent >= childBase) {
		child.push(" ".repeat(arr[j].indent) + arr[j].text);
		j++;
	}
	return {
		child,
		next: j
	};
}
function parseMiniMapRaw(lines, base) {
	const arr = toMiniLines(lines);
	let i = 0;
	const obj = {};
	while (i < arr.length && arr[i].indent === base && !arr[i].text.startsWith("- ")) {
		const line = arr[i].text;
		const ci = line.indexOf(":");
		if (ci <= 0) {
			i++;
			continue;
		}
		const key = String(parseScalar(line.slice(0, ci)));
		const rest = line.slice(ci + 1).trim();
		i++;
		if (rest === "") {
			if (i < arr.length && arr[i].indent > base) {
				const childBase = arr[i].indent;
				const { child, next } = collectBlock(arr, i, childBase);
				obj[key] = (child[0] ?? "").trim().startsWith("- ") ? parseMiniListRaw(child, childBase) : parseMiniMapRaw(child, childBase);
				i = next;
			} else obj[key] = null;
		} else if (rest === "[]") obj[key] = [];
		else if (rest === "{}") obj[key] = {};
		else obj[key] = parseScalar(rest);
	}
	return obj;
}
function parseMiniListRaw(lines, base) {
	const sub = toMiniLines(lines);
	let i = 0;
	const out = [];
	while (i < sub.length && sub[i].indent === base && sub[i].text.startsWith("- ")) {
		const text = sub[i].text;
		i++;
		const inline = text.slice(2).trim();
		if (inline === "" || inline === "-") {
			if (i < sub.length && sub[i].indent > base) {
				const childBase = sub[i].indent;
				const { child, next } = collectBlock(sub, i, childBase);
				const first = (child[0] ?? "").trim();
				out.push(first.startsWith("- ") ? parseMiniListRaw(child, childBase) : parseMiniMapRaw(child, childBase));
				i = next;
			} else out.push(null);
			continue;
		}
		if (inline.indexOf(":") >= 0 && looksLikeMap(inline)) {
			const block = [" ".repeat(base + 2) + inline];
			while (i < sub.length && sub[i].indent === base + 2 && !sub[i].text.startsWith("- ")) {
				block.push(" ".repeat(sub[i].indent) + sub[i].text);
				i++;
			}
			out.push(parseMiniMapRaw(block, base + 2));
		} else out.push(parseScalar(inline));
	}
	return out;
}
function parseMiniYaml(text) {
	const lines = toMiniLines(text.split("\n"));
	if (lines.length === 0) return null;
	const raw = lines.map((l) => " ".repeat(l.indent) + l.text);
	if (lines[0].text.startsWith("- ")) return parseMiniListRaw(raw, lines[0].indent);
	return parseMiniMapRaw(raw, lines[0].indent);
}
function normalizeSnapshot(v) {
	if (!v || typeof v !== "object" || Array.isArray(v)) return void 0;
	const s = v;
	const colsRaw = Array.isArray(s.columns) ? s.columns : void 0;
	if (!colsRaw) return void 0;
	return {
		columns: colsRaw.map((c) => {
			const o = c ?? {};
			return {
				name: String(o.name ?? ""),
				type: String(o.type ?? "string"),
				nullable: o.nullable === void 0 ? true : Boolean(o.nullable),
				...typeof o.sample === "string" ? { sample: o.sample } : {}
			};
		}),
		probedAt: typeof s.probedAt === "string" ? s.probedAt : String(s.probedAt ?? "")
	};
}
function normalizeDoc(raw) {
	const o = raw ?? {};
	const src = typeof o.source === "string" ? o.source : String(o.source ?? "");
	const tbl = typeof o.table === "string" ? o.table : String(o.table ?? "");
	if (src === "" || tbl === "") throw new DataVoiceError("corrupt-profile", "档案 YAML 头缺 source/table 字段");
	const tagsRaw = o.tags;
	const rulesRaw = o.rules;
	return {
		source: src,
		table: tbl,
		...typeof o.displayName === "string" && o.displayName !== "" ? { displayName: o.displayName } : {},
		updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : String(o.updatedAt ?? ""),
		...normalizeSnapshot(o.schemaSnapshot) ? { schemaSnapshot: normalizeSnapshot(o.schemaSnapshot) } : {},
		tags: Array.isArray(tagsRaw) ? tagsRaw.map((t) => String(t)) : [],
		access: typeof o.access === "string" ? o.access : String(o.access ?? ""),
		...typeof o.freshness === "string" ? { freshness: o.freshness } : {},
		rules: Array.isArray(rulesRaw) ? rulesRaw.map((r) => {
			const ro = r ?? {};
			return {
				id: String(ro.id ?? ""),
				kind: String(ro.kind ?? ""),
				subject: String(ro.subject ?? ""),
				status: String(ro.status ?? "")
			};
		}) : []
	};
}
const GLOBAL_CHAIN_KEY = "__DATA_VOICE_WRITE_CHAIN__";
var DataVoiceStore = class {
	dataDir;
	/** 全局串行写链：跨 HMR 模块实例唯一（挂在 globalThis，参照 connect-lark globalThis 链注释，防 nested transactions）。 */
	writeChain;
	/** config 驱动模式（v2）：注册表 = config.sources（volatile 实时 getter），写操作经 onPersist 回调落到 configEditor。 */
	getSources;
	onPersist;
	constructor(dataDir, options) {
		this.dataDir = path.resolve(dataDir && dataDir.trim() !== "" ? dataDir : path.join(homedir(), ".datavoice"));
		this.getSources = typeof options?.getSources === "function" ? options.getSources : null;
		this.onPersist = typeof options?.onPersist === "function" ? options.onPersist : null;
		const target = this.dataDir;
		if (!dataDir || dataDir.trim() === "") {
			const legacy = path.join(homedir(), ".data-voice");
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
	/** 把一次写操作接进全局串行链：前序失败不阻塞后续（单条坏档案/坏写不阻塞整库）。 */
	chain(task) {
		const run = this.writeChain.then(task);
		const next = run.then(() => void 0, () => void 0);
		this.writeChain = next;
		globalThis[GLOBAL_CHAIN_KEY] = next;
		return run;
	}
	profilePath(tenant, sourceId, tableId) {
		return path.join(this.dataDir, "workspaces", tenant, "sources", sourceId, "tables", tableId, "profile.md");
	}
	listSources() {
		return this.chain(async () => {
			if (this.getSources) return this.getSources().map((s) => ({ ...s }));
			return readRegistry(this.dataDir);
		});
	}
	async addSource(cfg) {
		const id = checkId(cfg?.id ?? "", "sourceId");
		const kind = cfg?.kind;
		if (typeof kind !== "string" || !SOURCE_KINDS.includes(kind)) throw new DataVoiceError("bad-kind", "kind 非法: " + JSON.stringify(kind));
		const visibility = cfg?.visibility;
		if (typeof visibility !== "string" || !VISIBILITIES.includes(visibility)) throw new DataVoiceError("bad-visibility", "visibility 非法: " + JSON.stringify(visibility));
		const name = cfg?.name;
		if (typeof name !== "string") throw new DataVoiceError("bad-source", "name 必须是字符串");
		const owner = cfg?.owner;
		if (typeof owner !== "string") throw new DataVoiceError("bad-source", "owner 必须是字符串");
		const paramsIn = cfg?.params ?? {};
		if (paramsIn === null || typeof paramsIn !== "object" || Array.isArray(paramsIn)) throw new DataVoiceError("bad-source", "params 必须是对象");
		const params = {};
		for (const [k, v] of Object.entries(paramsIn)) params[k] = String(v);
		const entry = {
			id,
			kind,
			name,
			visibility,
			owner,
			params,
			createdAt: (/* @__PURE__ */ new Date()).toISOString(),
			...cfg.lastProbe !== void 0 ? { lastProbe: String(cfg.lastProbe) } : {},
			...cfg.probeOk !== void 0 ? { probeOk: Boolean(cfg.probeOk) } : {}
		};
		return this.chain(async () => {
			if (this.getSources) {
				const sources = this.getSources();
				if (sources.some((s) => s.id === id)) throw new DataVoiceError("dup-id", "源 id 已注册: " + id);
				sources.push(entry);
				await this.onPersist?.(sources);
				return entry;
			}
			const sources = await readRegistry(this.dataDir);
			if (sources.some((s) => s.id === id)) throw new DataVoiceError("dup-id", "源 id 已注册: " + id);
			sources.push(entry);
			await writeRegistry(this.dataDir, sources);
			return entry;
		});
	}
	async removeSource(id) {
		const safe = checkId(id, "sourceId");
		return this.chain(async () => {
			if (this.getSources) {
				const sources = this.getSources();
				const next = sources.filter((s) => s.id !== safe);
				if (next.length === sources.length) return;
				await this.onPersist?.(next);
				return;
			}
			const sources = await readRegistry(this.dataDir);
			const next = sources.filter((s) => s.id !== safe);
			if (next.length === sources.length) return;
			await writeRegistry(this.dataDir, next);
		});
	}
	/** 读档案；档案缺失或 YAML 头损坏 → null（单条坏档案不阻塞整库加载，§10；刷新时重建）。 */
	async readProfile(tenant, sourceId, tableId) {
		const file = await this.readProfileFile(tenant, sourceId, tableId);
		return file ? file.doc : null;
	}
	/** 读档案（扩展方法，供工具渲染「档案全文 = YAML 头键值行 + 正文」）；缺失/损坏 → null。 */
	async readProfileFile(tenant, sourceId, tableId) {
		const t = checkId(tenant, "tenantId");
		const s = checkId(sourceId, "sourceId");
		const tb = checkId(tableId, "tableId");
		const file = this.profilePath(t, s, tb);
		let text;
		try {
			text = await readFile(file, "utf8");
		} catch {
			return null;
		}
		let head = text;
		let body = "";
		if (text.startsWith("---\n")) {
			const end = text.indexOf("\n---", 4);
			if (end !== -1) {
				head = text.slice(4, end);
				const after = text.slice(end + 5);
				body = after.startsWith("\n") ? after.slice(1) : after;
			}
		}
		let raw;
		try {
			raw = parseMiniYaml(head);
		} catch {
			return null;
		}
		try {
			return {
				doc: normalizeDoc(raw),
				body
			};
		} catch {
			return null;
		}
	}
	/** 写档案：路径 workspaces/<tenant>/sources/<sid>/tables/<tid>/profile.md（YAML 头 + 「## 标签」正文），过全局串行写链。 */
	async writeProfile(tenant, doc) {
		if (doc === null || typeof doc !== "object") throw new DataVoiceError("bad-profile", "doc 必须是 ProfileDoc");
		const t = checkId(tenant, "tenantId");
		const s = checkId(typeof doc.source === "string" ? doc.source : "", "sourceId");
		const tb = checkId(typeof doc.table === "string" ? doc.table : "", "tableId");
		if (typeof doc.updatedAt !== "string") throw new DataVoiceError("bad-profile", "updatedAt 必须是字符串");
		const content = "---\n" + emitYaml(doc) + "\n---\n## 标签\n";
		return this.chain(async () => {
			const file = this.profilePath(t, s, tb);
			await mkdir(path.dirname(file), { recursive: true });
			await writeFile(file, content, "utf8");
		});
	}
};
// src/adapters/pg.ts
const execFileP$3 = promisify(execFile);
const MAX_ROWS = 2e3;
const TABLE_ID$1 = /^[A-Za-z0-9_.-]+$/;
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
			const { stdout } = await execFileP$3(psql, args, {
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
			String(MAX_ROWS)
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
	if (!TABLE_ID$1.test(tableId) || tableId.includes("..")) throw new DataVoiceError("bad-table", "tableId 不合法: " + JSON.stringify(tableId));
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
		const limit = Math.min(Math.trunc(n), MAX_ROWS);
		return parseCsv(await runPsql(pgConnOf(cfg), "SELECT * FROM " + fullIdent(tableId) + " LIMIT " + limit)).map((r) => r);
	}
};
// src/adapters/remote-links.ts
const execFileP$2 = promisify(execFile);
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
		const { stdout } = await execFileP$2(cli, args, {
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
	const cli = findCli("lark-cli", "DATAVOICE_LARK_CLI");
	if (!cli) throw new DataVoiceError("lark-missing", "未找到 lark-cli（请先安装飞书 lark-cli 或配置 PATH）");
	const baseArgs = [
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
		try {
			return (await gwsMeta(cfg)).sheets.map((s) => ({
				sourceId: cfg.id,
				tableId: String(s.id),
				displayName: s.title,
				tags: []
			}));
		} catch (e) {
			if (e instanceof DataVoiceError && (e.code === "gws-auth" || e.code === "gws-api")) {
				if (await publicGvizMatrix(gwsSpreadsheetId(cfg))) return [{
					sourceId: cfg.id,
					tableId: "0",
					displayName: "工作表 1",
					tags: []
				}];
			}
			throw e;
		}
	},
	async describeSchema(cfg, tableId) {
		let matrix = null;
		try {
			const meta = await gwsMeta(cfg);
			const tab = meta.sheets.find((s) => String(s.id) === String(tableId)) || meta.sheets[0];
			if (tab) {
				const r = await runCliJson(findCli("gws", "DATAVOICE_GWS_CLI"), [
					"sheets",
					"+read",
					"--spreadsheet",
					gwsSpreadsheetId(cfg),
					"--range",
					tab.title + "!A1:Z25"
				]);
				const vals = r?.values || r?.data?.values || [];
				matrix = Array.isArray(vals) ? vals : null;
				if (matrix) return matrixToSchema(matrix);
			}
		} catch (e) {
			const m = await publicGvizMatrix(gwsSpreadsheetId(cfg), void 0, 25);
			if (m) return matrixToSchema(m);
			throw e;
		}
		return {
			columns: [],
			probedAt: (/* @__PURE__ */ new Date()).toISOString()
		};
	},
	async sampleRows(cfg, tableId, n) {
		if (!Number.isFinite(n) || n <= 0) return [];
		const limit = Math.min(2e3, Math.trunc(n));
		try {
			const meta = await gwsMeta(cfg);
			const tab = meta.sheets.find((s) => String(s.id) === String(tableId)) || meta.sheets[0];
			if (!tab) return [];
			const r = await runCliJson(findCli("gws", "DATAVOICE_GWS_CLI"), [
				"sheets",
				"+read",
				"--spreadsheet",
				gwsSpreadsheetId(cfg),
				"--range",
				tab.title + "!A1:Z" + (limit + 1)
			]);
			const vals = r?.values || r?.data?.values || [];
			return matrixToRows(Array.isArray(vals) ? vals : [], limit);
		} catch (e) {
			const m = await publicGvizMatrix(gwsSpreadsheetId(cfg), void 0, limit);
			if (m) return matrixToRows(m, limit);
			throw e;
		}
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
		const fromGws = gwsMeta({
			id: "preview",
			kind: "gws-sheet",
			name: "",
			visibility: "personal",
			owner: "",
			params: { spreadsheetToken: p.token },
			createdAt: ""
		}).then((m) => ({
			url,
			ok: true,
			kind: "gws-sheet",
			title: m.title,
			typeLabel: "Google 表格",
			tableCount: m.sheets.length,
			previewTables: m.sheets.slice(0, 6).map((s) => s.title),
			spreadsheetToken: p.token
		}));
		const fromPublic = Promise.all([publicGvizMatrix(p.token, void 0, 25), publicGsheetTitle(p.token)]).then(([m, title]) => {
			if (!m) throw new Error("非公开表格");
			return {
				url,
				ok: true,
				kind: "gws-sheet",
				title: title || "Google 表格",
				typeLabel: "Google 表格（公开只读）",
				tableCount: 1,
				previewTables: ["工作表 1"]
			};
		});
		return await Promise.any([fromGws, fromPublic]);
	} catch (e) {
		return {
			url,
			ok: false,
			error: e.message || String(e)
		};
	}
}
// src/probes.ts
async function probeSource(cfg) {
	switch (cfg?.kind) {
		case "demo": {
			const root = cfg.params?.demoRoot;
			if (!root) return {
				ok: true,
				detail: "内置示例数据（包内 CSV），开箱可用"
			};
			return await stat(root).catch(() => null) ? {
				ok: true,
				detail: "示例目录存在且可读: " + root
			} : {
				ok: false,
				detail: "demoRoot 不存在或不可读: " + root
			};
		}
		case "local": {
			const root = cfg.params?.rootPath;
			if (!root) return {
				ok: false,
				detail: "缺 params.rootPath（本地文件夹或文件路径）"
			};
			const s = await stat(root).catch(() => null);
			if (!s) return {
				ok: false,
				detail: "rootPath 不存在或不可读: " + root
			};
			return {
				ok: true,
				detail: (s.isDirectory() ? "目录" : "文件") + "存在且可读: " + root
			};
		}
		case "sqlite": {
			const dbPath = cfg.params?.dbPath;
			if (!dbPath) return {
				ok: false,
				detail: "缺 params.dbPath（本地 SQLite 文件路径）"
			};
			try {
				new DatabaseSync(dbPath, { readOnly: true }).close();
				return {
					ok: true,
					detail: "只读连接成功: " + dbPath
				};
			} catch (error) {
				return {
					ok: false,
					detail: "只读连接失败（文件缺失或不是 SQLite 库）: " + error.message
				};
			}
		}
		case "pg": try {
			return {
				ok: true,
				detail: "PostgreSQL 连接成功，共 " + (await pgAdapter.listTables(cfg)).length + " 张表"
			};
		} catch (error) {
			return {
				ok: false,
				detail: error.message
			};
		}
		case "lark-base":
		case "lark-sheet":
		case "gws-sheet": try {
			const ts = await (cfg.kind === "lark-base" ? larkBaseAdapter : cfg.kind === "lark-sheet" ? larkSheetAdapter : gwsSheetAdapter).listTables(cfg);
			return {
				ok: true,
				detail: cfg.kind + " 连接成功，共 " + ts.length + " 张表"
			};
		} catch (error) {
			return {
				ok: false,
				detail: error.message
			};
		}
		default: return {
			ok: false,
			detail: "云源 " + cfg?.kind + " 一期未实现（Plan 2），暂不可用"
		};
	}
}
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
	"xls"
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
async function describeTableInRoot(root, cfg, tableId) {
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
		const recs = data.slice(0, MAX_PROBE_ROWS).filter((r) => r && typeof r === "object" && !Array.isArray(r));
		if (recs.length === 0) throw new DataVoiceError("bad-data", "JSON 源为空或无对象记录: " + tableId);
		return {
			columns: Object.keys(recs[0]).map((name) => {
				const values = recs.map((r) => r[name] === void 0 ? "" : String(r[name] ?? "")).filter((v) => v !== "");
				const nullable = recs.some((r) => r[name] === void 0 || r[name] === null);
				return {
					name,
					type: inferColumnType(values),
					nullable,
					...values.length > 0 ? { sample: values[0] } : {}
				};
			}),
			probedAt
		};
	}
	if (ext === "jsonl") {
		const lines = (await readFile(file, "utf8")).split(/\r?\n/);
		const recs = [];
		for (const line of lines) {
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
		if (recs.length === 0) throw new DataVoiceError("bad-data", "JSONL 源为空: " + tableId);
		const keys = [];
		for (const r of recs) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
		return {
			columns: keys.map((name) => {
				const values = recs.map((r) => r[name] === void 0 ? "" : String(r[name] ?? "")).filter((v) => v !== "");
				const nullable = recs.some((r) => r[name] === void 0 || r[name] === null);
				return {
					name,
					type: inferColumnType(values),
					nullable,
					...values.length > 0 ? { sample: values[0] } : {}
				};
			}),
			probedAt
		};
	}
	if (ext === "xlsx" || ext === "xls") {
		const recs = (await readSheetRecords(file)).slice(0, MAX_PROBE_ROWS);
		if (recs.length === 0) throw new DataVoiceError("bad-data", "Excel 表为空（无数据行）: " + tableId);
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
			probedAt
		};
	}
	throw new DataVoiceError("bad-table", "不支持的表扩展名: " + ext);
}
/** shared：root + tableId → 前 n 行（n 截断；上限 2000；n<=0 空）。CSV/TSV 值保持原样字符串。 */
async function sampleTableInRoot(root, cfg, tableId, n) {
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
const TABLE_ID = /^[A-Za-z0-9_.-]+$/;
function dbPathOf(cfg) {
	const p = cfg?.params?.dbPath;
	if (typeof p !== "string" || p.trim() === "") throw new DataVoiceError("missing-param", "sqlite 源缺 params.dbPath（本地 SQLite 文件路径）");
	return p;
}
/** 表名门禁：白名单 + 禁 ..；不过关一律 bad-table（含双引号注入）。 */
function checkTableId(tableId) {
	if (typeof tableId !== "string" || !TABLE_ID.test(tableId) || tableId.includes("..")) throw new DataVoiceError("bad-table", "tableId 不在白名单或含逃逸/注入字符: " + JSON.stringify(tableId));
	return tableId;
}
/** SQLite 标识符：双引号包裹，内部双引号翻倍（白名单下不可达，纵深防御）。 */
function ident(name) {
	return "\"" + name.split("\"").join("\"\"") + "\"";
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
// src/adapters/contract.ts
const REGISTRY = {
	demo: demoAdapter,
	local: localAdapter,
	sqlite: sqliteAdapter,
	pg: pgAdapter,
	"lark-base": larkBaseAdapter,
	"lark-sheet": larkSheetAdapter,
	"gws-sheet": gwsSheetAdapter
};
function getAdapter(kind) {
	const a = REGISTRY[kind];
	if (!a) throw new DataVoiceError("not-supported", "源类型 " + kind + " 暂未实现（支持 demo/local/sqlite/pg/lark-base/lark-sheet/gws-sheet）");
	return a;
}
// src/preview-cache.ts
const cache = /* @__PURE__ */ new Map();
const MAX_KEYS = 600;
function sanitizePreviewRows(rows, maxRows = 5) {
	if (!Array.isArray(rows)) return [];
	const out = [];
	for (const r of rows.slice(0, maxRows)) {
		if (!r || typeof r !== "object") continue;
		const o = {};
		for (const [k, v] of Object.entries(r)) if (v === null || v === void 0) o[k] = null;
		else if (typeof v === "number" || typeof v === "boolean") o[k] = v;
		else o[k] = String(typeof v === "object" ? JSON.stringify(v) : v).slice(0, 80);
		out.push(o);
	}
	return out;
}
function setPreview(sourceId, tableId, rows) {
	const key = sourceId + "\0" + tableId;
	if (cache.size >= MAX_KEYS && !cache.has(key)) {
		const first = cache.keys().next();
		if (!first.done) cache.delete(first.value);
	}
	cache.set(key, rows);
}
function getPreview(sourceId, tableId) {
	return cache.get(sourceId + "\0" + tableId);
}
// src/tools.ts
/** 懒建档（§13 验收 3）：无档案表 → describeSchema + writeProfile（schemaSnapshot + tags=[]）。 */
const LIST_TABLES_LIMIT = 200;
function accessText(kind) {
	switch (kind) {
		case "demo": return "adapter:demo（内置示例 CSV）";
		case "local": return "adapter:local（本地文件/文件夹）";
		case "sqlite": return "adapter:sqlite（本地文件库，只读）";
		case "pg": return "adapter:pg（PostgreSQL，只读）";
		case "lark-base": return "adapter:lark-base（飞书多维表格，lark-cli 只读）";
		case "lark-sheet": return "adapter:lark-sheet（飞书电子表格，lark-cli 只读）";
		case "gws-sheet": return "adapter:gws-sheet（Google Sheets，gws/公开只读）";
		default: return "adapter:" + kind;
	}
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
async function ensureProfile(store, tenant, cfg, tableId, displayName) {
	const existing = await store.readProfile(tenant, cfg.id, tableId);
	if (existing) return existing;
	const adapter = getAdapter(cfg.kind);
	const schema = await adapter.describeSchema(cfg, tableId);
	const now = (/* @__PURE__ */ new Date()).toISOString();
	const doc = {
		source: cfg.id,
		table: tableId,
		...displayName && displayName !== tableId ? { displayName } : {},
		updatedAt: now,
		schemaSnapshot: schema,
		tags: [],
		access: accessText(cfg.kind),
		freshness: now,
		rules: []
	};
	await fillPreviewCache(adapter, cfg, tableId);
	await store.writeProfile(tenant, doc);
	return doc;
}
/** 档案全文渲染：YAML 头键值行 + 正文（「## 标签」小节）。 */
function renderProfileText(cfg, tableId, doc, body) {
	const lines = [];
	lines.push("# 表档案 " + doc.source + "." + doc.table);
	lines.push("source: " + doc.source);
	lines.push("table: " + doc.table);
	lines.push("access: " + doc.access);
	lines.push("updatedAt: " + doc.updatedAt);
	if (doc.freshness) lines.push("freshness: " + doc.freshness + "（schema 最后探查时间；数据新鲜度以源为准）");
	lines.push("tags: " + (doc.tags.length > 0 ? doc.tags.join(", ") : "（无）"));
	const snap = doc.schemaSnapshot;
	if (snap) {
		lines.push("schemaSnapshot:");
		for (const c of snap.columns) lines.push("  - " + c.name + ": " + c.type + (c.nullable ? "（可空）" : "") + (c.sample !== void 0 ? " 示例=\"" + c.sample + "\"" : ""));
		lines.push("  探查时间: " + snap.probedAt);
	}
	if (doc.rules.length > 0) {
		lines.push("rules:");
		for (const r of doc.rules) lines.push("  - " + r.id + " [" + r.kind + "] " + r.subject + "（" + r.status + "）");
	} else lines.push("rules: （无）");
	lines.push("---");
	lines.push(body.trim() === "" ? "## 标签\n（暂无条目）" : body.trimEnd());
	return lines.join("\n");
}
function jsonText(_args, value) {
	return [{
		type: "text",
		text: JSON.stringify(value, null, 2)
	}];
}
function rawText(_args, value) {
	return [{
		type: "text",
		text: String(value ?? "")
	}];
}
function createDataVoiceTools(deps) {
	const { store, tenant } = deps;
	return [
		{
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
		},
		{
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
		},
		{
			name: "datavoice_read_profile",
			description: "读一张表的数据档案全文：schema 快照（列名/类型/可空/示例）+ 标签 + 规则 + 正文小节；档案缺失时先自动建档再返回。分析 @ 源.表 引用前先取上下文用。",
			parameters: {
				type: "object",
				properties: {
					sourceId: {
						type: "string",
						description: "数据源 id，取自 datavoice_list_sources"
					},
					tableId: {
						type: "string",
						description: "表的 tableId（datavoice_list_tables 返回值，不是 displayName）"
					}
				},
				required: ["sourceId", "tableId"],
				additionalProperties: false
			},
			output: {
				schema: { type: "string" },
				render: rawText
			},
			async execute(args) {
				const sourceId = String(args?.sourceId ?? "").trim();
				const tableId = String(args?.tableId ?? "").trim();
				const cfg = await findSource(store, sourceId);
				const doc = await ensureProfile(store, tenant, cfg, tableId);
				const file = await store.readProfileFile(tenant, cfg.id, tableId);
				await deps.sync?.();
				return renderProfileText(cfg, tableId, doc, file?.body ?? "");
			}
		},
		{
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
				const schema = await getAdapter(cfg.kind).describeSchema(cfg, tableId);
				const now = (/* @__PURE__ */ new Date()).toISOString();
				const existing = await store.readProfile(tenant, cfg.id, tableId);
				const doc = {
					source: cfg.id,
					table: tableId,
					...existing?.displayName ? { displayName: existing.displayName } : {},
					updatedAt: now,
					schemaSnapshot: schema,
					tags: existing?.tags ?? [],
					access: existing?.access ?? accessText(cfg.kind),
					freshness: now,
					rules: existing?.rules ?? []
				};
				await store.writeProfile(tenant, doc);
				await deps.sync?.();
				return {
					sourceId: cfg.id,
					tableId,
					probedAt: schema.probedAt,
					columnCount: schema.columns.length,
					freshness: now
				};
			}
		},
		{
			name: "datavoice_add_source",
			description: "登记一个数据源到 data-voice：kind 决定适配器（demo=内置示例/local=本地文件或文件夹/sqlite=本地 SQLite 库/pg=PostgreSQL）；登记后用 datavoice_list_tables 浏览表。local 源 params.rootPath 填文件夹或单文件路径（支持 CSV/TSV/Excel(.xlsx/.xls)/JSON/JSONL，Excel 读首个工作表）；sqlite 源 params.dbPath 填 .db/.sqlite 文件路径；pg 源 params 填 host/port/user/database（可选 password）。",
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
							"lark-base",
							"lark-sheet",
							"gws-sheet"
						],
						description: "数据源类型；lark-base=飞书多维表格(含wiki包装链接)，lark-sheet=飞书电子表格，gws-sheet=Google Sheets"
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
						description: "连接参数键值对：local→{rootPath}；sqlite→{dbPath}；pg→{host,port,user,database}；lark-base/lark-sheet/gws-sheet→{url}；demo→{}",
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
				const cfg = await store.addSource({
					id: String(args?.id ?? "").trim(),
					kind: String(args?.kind ?? ""),
					name: String(args?.name ?? "").trim() || String(args?.id ?? ""),
					visibility: args?.visibility === "shared" ? "shared" : "personal",
					owner: String(args?.owner ?? "current-user").trim(),
					params
				});
				await deps.sync?.();
				return {
					id: cfg.id,
					probeOk: probe.ok,
					probeDetail: probe.detail,
					visibility: cfg.visibility
				};
			}
		},
		{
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
		}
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
	const now = (/* @__PURE__ */ new Date()).toISOString();
	const existing = await store.readProfile(tenant, cfg.id, tableId);
	const dn = displayName || existing && existing.displayName;
	const doc = {
		source: cfg.id,
		table: tableId,
		...dn && dn !== tableId ? { displayName: dn } : {},
		updatedAt: now,
		schemaSnapshot: schema,
		tags: existing ? existing.tags : [],
		access: accessText(cfg.kind),
		freshness: now,
		rules: existing ? existing.rules : []
	};
	await fillPreviewCache(getAdapter(cfg.kind), cfg, tableId);
	await store.writeProfile(tenant, doc);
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
	const wsRoot = path.join(store.dataDir, "workspaces", tenant, "sources");
	for (const cfg of sources) {
		let tableIds = [];
		try {
			tableIds = (await readdir(path.join(wsRoot, cfg.id, "tables"), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
		} catch {
			continue;
		}
		for (const tableId of tableIds) {
			const doc = await store.readProfile(tenant, cfg.id, tableId).catch(() => null);
			if (!doc) continue;
			const pv = getPreview(cfg.id, tableId);
			out.push({
				sourceId: cfg.id,
				sourceName: cfg.name,
				kind: cfg.kind,
				visibility: cfg.visibility,
				owner: cfg.owner,
				tableId,
				displayName: doc.displayName || (doc.table === tableId ? tableId : doc.table),
				tags: doc.tags,
				probedAt: doc.schemaSnapshot?.probedAt ?? doc.freshness ?? doc.updatedAt,
				columns: doc.schemaSnapshot?.columns,
				...pv && pv.length ? { previewRows: pv } : {}
			});
		}
	}
	return out;
}
async function buildIndexSnapshot(store, tenant, dbCandidates = [], linkResolution = null, feishuSetup = null, probeErrors = {}, candidatePreview = null) {
	const sources = await store.listSources();
	const tables = await readAllProfiles(store, tenant, sources);
	return {
		schema: 1,
		generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
		dbCandidates,
		linkResolution,
		feishuSetup,
		probeErrors,
		candidatePreview,
		sources: sources.map((s) => ({
			id: s.id,
			name: s.name,
			kind: s.kind,
			visibility: s.visibility,
			owner: s.owner,
			params: s.params ?? {},
			createdAt: s.createdAt ?? "",
			...s.lastProbe !== void 0 ? { lastProbe: s.lastProbe } : {},
			...s.probeOk !== void 0 ? { probeOk: s.probeOk } : {}
		})),
		tables
	};
}
/**
* 写快照：宿主数据目录一份 + 每个已注册工作区根一份（client 经 workspaceFiles.read 按
* 工作区绝对路径读取；host cwd≠工作区，2026-12-26 真机实测确认）。best effort。
* 已知局限 v1：新登记工作区在下一次索引变更（工具调用）时才会补写快照。
*/
async function writeIndexSnapshots(store, tenant, workspaceRoots = [], dbCandidates = [], linkResolution = null, feishuSetup = null, probeErrors = {}, candidatePreview = null) {
	const snap = await buildIndexSnapshot(store, tenant, dbCandidates, linkResolution, feishuSetup, probeErrors, candidatePreview);
	const body = JSON.stringify(snap, null, 2) + "\n";
	const targets = [path.join(store.dataDir, "index.json")].concat(workspaceRoots.map((root) => path.join(root, ".datavoice", "index.json")));
	for (const target of targets) try {
		await mkdir(path.dirname(target), { recursive: true });
		if (await readFile(target, "utf8").catch(() => "") === body) continue;
		await writeFile(target, body, "utf8");
	} catch {}
}
// src/db-discovery.ts
const execFileP$1 = promisify(execFile);
function localUser() {
	return process.env.USER || process.env.USERNAME || "postgres";
}
function pgDirs(dataDir) {
	os.homedir();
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
	try {
		let port = 5432;
		let running = false;
		try {
			await execFileP$1(pgCtl, [
				"status",
				"-D",
				pgdata
			], { timeout: 5e3 });
			running = true;
		} catch {
			running = false;
		}
		if (!running) {
			if (await tcpOpen("127.0.0.1", 5432, 300)) port = 55432;
			if (!existsSync(path.join(pgdata, "PG_VERSION"))) {
				await mkdir(pgdata, { recursive: true });
				await execFileP$1(initdb, [
					"-D",
					pgdata,
					"-U",
					user,
					"--auth=trust",
					"--encoding=UTF8",
					"--locale=C"
				], { timeout: 9e4 });
			}
			await mkdir(dataDir, { recursive: true });
			const logFile = path.join(dataDir, "pg.log");
			await execFileP$1(pgCtl, [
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
		const marker = path.join(pgdata, ".datavoice-seeded");
		if (!existsSync(marker)) {
			await seedSampleDatabases("", user, port);
			writeFileSync(marker, (/* @__PURE__ */ new Date()).toISOString() + "\n");
		}
		return port;
	} catch (error) {
		try {
			process.emitWarning("[data-voice] 本地 PG 自动启动失败: " + error.message.slice(0, 200));
		} catch {}
		return 0;
	}
}
async function seedSampleDatabases(psql, user, port) {
	const run = (db, sql) => psqlRaw(psql, user, port, db, sql, false);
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
	return Array.from(out.values());
}
// src/feishu-setup.ts
const execFileP = promisify(execFile);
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
			const { stdout } = await execFileP(bin, args, {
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
			await execFileP(bin, [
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
			await execFileP(npmBin, [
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
				await execFileP(npmBin, [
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
				const { stdout } = await execFileP(bin, args, {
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
// src/source-preview.ts
function candidatePreviewKey(kind, params) {
	const keys = Object.keys(params || {}).sort();
	const sorted = {};
	for (const k of keys) sorted[k] = params[k];
	return JSON.stringify({
		kind,
		params: sorted
	});
}
const TYPE_LABEL = {
	local: "本地文件 / 文件夹",
	sqlite: "SQLite 数据库",
	pg: "PostgreSQL 数据库",
	"lark-sheet": "飞书电子表格",
	"lark-base": "飞书多维表格",
	"gws-sheet": "Google 表格",
	demo: "示例数据"
};
async function buildCandidatePreview(kind, params) {
	const key = candidatePreviewKey(kind, params);
	const typeLabel = TYPE_LABEL[kind] || String(kind);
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
		const slice = refs.slice(0, 12);
		const tables = await Promise.all(slice.map(async (ref) => {
			const schema = await adapter.describeSchema(cfg, ref.tableId).catch(() => null);
			const rows = await adapter.sampleRows(cfg, ref.tableId, 3).catch(() => []);
			return {
				tableId: ref.tableId,
				displayName: ref.displayName || ref.tableId,
				columns: schema ? schema.columns.map((c) => c.name).slice(0, 24) : [],
				sampleRows: sanitizePreviewRows(rows, 3)
			};
		}));
		return {
			key,
			ok: true,
			kind,
			typeLabel,
			totalTables: refs.length,
			tables,
			...refs.length > 12 ? { truncated: true } : {},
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
// src/index.ts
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
		kind: z.union([
			"demo",
			"local",
			"sqlite",
			"pg",
			"bq",
			"lark-base",
			"lark-sheet",
			"gws-sheet"
		]),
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
	previewNonce: z.number().default(0).volatile()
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
function apply(ctx, config = {}) {
	const plain = plainConfig(config);
	if (!plain.enabled) return () => {};
	let entryId = void 0;
	try {
		entryId = (ctx.configEditor?.entries?.() ?? []).find((e) => e.id === "include:data-voice" || e.name === "@oh-summy/data-voice");
	} catch {
		entryId = void 0;
	}
	const configEditorReady = !!entryId && typeof ctx.configEditor?.edit === "function";
	if (!configEditorReady) ctx?.logger?.warn?.("[data-voice] configEditor 不可用——源注册表降级文件模式，面板添加不可用");
	let seedSources = plain.sources;
	if (seedSources.length === 0) try {
		const legacyPath = path.join(plain.dataDir || path.join(homedir(), ".datavoice"), "sources.json");
		const raw = JSON.parse(readFileSync(legacyPath, "utf8"));
		const legacy = Array.isArray(raw) ? raw : Array.isArray(raw?.sources) ? raw.sources : [];
		if (legacy.length > 0) seedSources = legacy;
	} catch {}
	const storeOptions = configEditorReady ? {
		getSources: () => {
			const latest = plainConfig(ctx?.fiber?.effectiveConfig || config).sources;
			return latest.length > 0 ? latest : seedSources;
		},
		onPersist: async (next) => {
			await ctx.configEditor.edit(entryId, (current) => ({
				...current,
				sources: next
			}));
		}
	} : void 0;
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
	const probeErrors = {};
	const workspaceRoots = () => {
		try {
			return Array.from(new Set((ctx.workspaceRegistry?.list?.() ?? []).map((w) => String(w.path))));
		} catch {
			return [];
		}
	};
	const sync = async () => {
		await writeIndexSnapshots(store, plain.activeTenant, workspaceRoots(), dbCandidates, linkResolution, feishuSetupState, probeErrors, candidatePreviewState);
	};
	const toolDisposer = registerDataVoiceTools(ctx, {
		store,
		tenant: plain.activeTenant,
		sync
	});
	sync().catch(() => {});
	let syncTimer = null;
	let disposed = false;
	const readScanNonce = () => {
		const raw = config?.scanNonce;
		const v = isVolatile(raw) ? raw.get() : raw;
		return typeof v === "number" ? v : Number(v || 0);
	};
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
	const runManualProbe = async (targetId, tableKey) => {
		if (disposed) return;
		const scopeKey = tableKey.includes("||") ? tableKey : targetId;
		if (!scopeKey || manualInflight.has(scopeKey)) return;
		manualInflight.add(scopeKey);
		try {
			if (tableKey.includes("||")) {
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
		const res = await buildCandidatePreview(spec.kind, spec.params);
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
	const initTimer = setTimeout(() => {
		runDiscovery(true);
	}, 1e3);
	const bootProbeTimer = setTimeout(() => {
		runAutoProbe();
	}, 2400);
	const unsubs = [];
	if (typeof ctx.on === "function") for (const ev of ["settings/document-updated", "internal/commit"]) try {
		const off = ctx.on(ev, (...args) => {
			if (ev === "settings/document-updated" && args[0] !== void 0 && String(args[0]) !== "data-voice") return;
			const pvN = Number(readField("previewNonce") || 0);
			if (pvN !== lastPreviewNonce) {
				lastPreviewNonce = pvN;
				setTimeout(() => {
					runCandidatePreview().catch(() => {});
				}, 80);
			}
			const fsN = Number(readField("fsNonce") || 0);
			if (fsN !== lastFsNonce) {
				lastFsNonce = fsN;
				const act = String(readField("fsAction") || "");
				const prm = String(readField("fsParam") || "");
				if (act) setTimeout(() => {
					fsSetup.handle(act, prm).catch(() => {});
				}, 80);
			}
			const rNonce = Number(readField("resolveNonce") || 0);
			if (rNonce !== lastResolveNonce) {
				lastResolveNonce = rNonce;
				setTimeout(() => {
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
				setTimeout(() => {
					runManualProbe(target, tKey);
				}, 120);
				return;
			}
			if (scanRequested) {
				scheduleSync(false);
				setTimeout(() => {
					runDiscovery(true);
				}, 300);
				return;
			}
			scheduleSync(false);
			setTimeout(() => {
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
export { Config, DataVoiceError, DataVoiceStore, apply, buildCandidatePreview, candidatePreviewKey, createDataVoiceTools, createFeishuSetup, demoAdapter, discoverLocalDatabases, ensureLocalPgCluster, getAdapter, getPreview, gwsSheetAdapter, inject, larkBaseAdapter, larkSheetAdapter, localAdapter, matrixToRows, matrixToSchema, normalizeLarkValue, parseDataLink, parseCsv as parsePgCsv, pgAdapter, probeSource, probeSourceTables, refreshSourceTables, refreshTableProfile, registerDataVoiceTools, resolveLarkLink, resolveLinkInfo, sanitizePreviewRows, setPreview, sqliteAdapter };
