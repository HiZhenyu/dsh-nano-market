# DataVoice 数说 — 架构设计（v0.2.0）

本文描述当前代码的真实架构与工程约定。一期排期与历史决策记录见 GitHub issue [#74](https://github.com/oh-summy/dsh-nano-market/issues/74)；后续阶段规划见 [#76（二期）](https://github.com/oh-summy/dsh-nano-market/issues/76)、[#77（三期）](https://github.com/oh-summy/dsh-nano-market/issues/77)、[#78（四期）](https://github.com/oh-summy/dsh-nano-market/issues/78)。

## 1. 模块分层与目录职责

```text
┌─ 前端呈现层（client-src/client.js → scripts/build-client.mjs → lib/client.js 单 IIFE）
│   · 侧边栏「数据源」面板（浏览/多维分组筛选/三类添加向导/表清单/字段 schema/样本预览/测试连接/档案查看）
│   · 凭据与授权设置页（Google 统一 OAuth / gcloud 登录 / 服务账号导入、飞书应用配置与扫码登录引导）
│   · 输入框 composer 浮层 @ 引用 dock（源列表 → 下钻表列表，插入 <data_source> 结构化标签）
│   · 与宿主通信：
│       - 写配置/触发动作：settings.update 写 volatile config 字段（nonce 触发宿主副作用）
│       - 读界面快照：ctx.get('remote.workspaceFiles').read 读取工作区/数据目录下的 index.json（模块级缓存 + sessionStorage 防闪烁）
│       - 组件内所有延迟刷新 timer 统一经 uiLater / scheduleIndexRefresh 管理，卸载时全部清理
├─ 宿主插件层（src/index.ts → lib/index.mjs，标准 DSH 插件契约：inject / Config / apply）
│   · inject = ['tools', 'workspaceRegistry', 'configEditor']
│   · 源注册表：config.sources 唯一事实源（volatile 热更新；经 ctx.configEditor.edit(entry, change) 原子写回）
│   · DataVoiceStore：表档案读写、全局串行写链、profile.md YAML 头解析与生成（自带无第三方依赖 mini-YAML）
│   · 快照发布：串行链 sync() → writeIndexSnapshots() 写 <dataDir>/index.json 与各 workspace/.datavoice/index.json
│   · 凭据控制器 credential-controller.ts / feishu-setup.ts：处理 credAction / fsAction volatile 指令并发布脱敏状态
│   · systemPrompt 注入：注入简短的 <data_source> 使用指引（优先用已注入快照、精确统计用 datavoice_query）
│   · agent/pre-step 钩子：解析最后一条用户消息中的 <data_source>，预读源数据并注入快照上下文
└─ 适配器与工具层（src/adapters/*、src/tools.ts、src/query-tool.ts）
    · contract.ts：DataAdapter 接口与 kind → 单例适配器注册表
    · 10 个适配器实现：demo / local / sqlite / pg / mysql / clickhouse / bq / lark-base / lark-sheet / gws-sheet
    · sql-util.ts：共享底层工具（只读 SQL 状态机校验、标识符白名单与转义、统一列类型映射、toLossless、预览清洗、Markdown 表格渲染）
    · 7 个 agent 工具（见 README）+ query-tool.ts 只读取数引擎
```

### 公开入口与内部测试入口分离

- `lib/index.mjs`（对应 `src/index.ts`）只导出 `inject`、`Config`、`apply`、`DataVoiceStore`、`DataVoiceError` 及类型，不对外泄漏内部函数。
- `src/internal.ts` 单独构建为 `lib/internal.mjs`，仅供本仓库离线单元测试导入内部模块（不放进 npm `files` 发布清单）。
- 构建脚本先执行 `scripts/clean-lib.mjs` 清空 `lib/` 旧产物，再分别打包两个单入口（`--no-splitting --no-clean`），保证 `lib/` 下永远是确定的 3 个文件：`index.mjs`、`internal.mjs`、`client.js`（CI 判脏稳定）。

## 2. DataAdapter 契约与实现清单

```ts
interface DataAdapter {
  kind: SourceKind;
  auth: 'none' | 'cli-login' | 'file-picker' | 'connection-params';
  prerequisites: Prereq[]; // { name, check, guide }：声明该源的可选/所需 CLI 依赖
  listTables(cfg: SourceConfig): Promise<TableRef[]>;
  describeSchema(cfg: SourceConfig, tableId: string): Promise<ColumnSchema>;
  sampleRows(cfg: SourceConfig, tableId: string, n: number): Promise<Record<string, unknown>[]>;
}
```

`contract.ts` 中的 `REGISTRY` 静态注册全部 10 个 `SourceKind`；`getAdapter(kind)` 对未知 kind 抛 `DataVoiceError('not-supported')`。

- **本地与示例**：`demo` 复用 `local` 的解析器读取包内 `assets/demo/*.csv`（通过 `import.meta.url` 解析，npm 安装后路径同样成立）；`local` 支持 CSV/TSV/JSON/JSONL/XLSX/XLS/Parquet，显式排除 `.txt`/`.md`（非结构化文件应走普通文件引用而非数据源表）。
- **SQL 数据库**：
  - `sqlite`：`new DatabaseSync(dbPath, { readOnly: true })`，`tableId` 白名单正则校验，过滤 `sqlite_` 内部表。
  - `pg`：优先探测 `psql`（`--csv` 输出 + `default_transaction_read_only=on` 会话），无 `psql` 时回退随包发布的 `scripts/pg-cli.py`（Python3 + psycopg2）。
  - `mysql`：`mysql2/promise` 连接池（每次查询结束释放连接，设置会话只读与执行超时），标识符经反引号转义与白名单校验。
  - `clickhouse`：HTTP 接口 POST SQL（`FORMAT JSON`），所有表名/库名统一先过 `resolveChTable` → `qIdent` 白名单校验再拼接。
- **云仓库与在线表格**：`bq`（bq CLI 与 REST API 双通道）、`lark-base` / `lark-sheet`（lark-cli 子进程或飞书 OpenAPI 直连）、`gws-sheet`（Google Sheets API 或 gws CLI）。`remote-links.ts` 还负责 URL 解析（飞书 wiki/base/sheets、Google Sheets 链接 → 真实文档 token 与工作表清单）。

## 3. 源注册表一致性与存储并发

1. **单一事实源**：`store.getSources()` 总是从当前生效配置读取 `sources`（经 `isVolatile` 解包）。**不存在「config 为空就回读旧 sources.json」的逻辑**——这消除了「用户删掉全部源后旧源复活」的缺陷；早期遗留的 `sources.json` 仅在 `configEditor` 不可写时作为进程内变更的落盘兜底文件。
2. **ConfigEditor 契约**：调用 `ctx.configEditor.edit(entry, change)` 时传入的是 `ctx.configEditor.entries()` 返回的 Loader Entry 对象实例（按 `options.id` 为 `data-voice` / `include:data-voice` 或 `name === '@oh-summy/data-voice'` 匹配），宿主内部以引用相等校验 entry 有效性。
3. **串行写链**：`DataVoiceStore` 使用挂在 `globalThis` 上的进程级 Promise 链串行化所有写操作（跨 HMR 模块实例唯一）。`updateSources(mutator)` 把「读当前列表 → 计算新列表 → onPersist 写回」放在同一段临界区内执行，杜绝并发添加互相覆盖。`addSource` / `removeSource` 均基于该方法实现。
4. **档案正文保留**：`writeProfile` 更新 YAML 头时读取已有 profile.md 的正文部分原样保留，只更新 schema 快照、探查时间与标签，不会清空用户或后续流程写入的正文笔记。

## 4. 凭据发现链与统一 Google 主凭据

`src/credentials.ts` 集中管理凭据发现、导入与 token 获取：

- **Google 凭据优先级**（`resolveGoogleAuth`）：用户显式选择的凭据（`settings.googleOptionId`）→ 环境变量 `GOOGLE_APPLICATION_CREDENTIALS` / `GOOGLE_OAUTH_ACCESS_TOKEN` → 隐藏目录 `~/.datavoice/credentials/google/*.json`（按修改时间）→ `gcloud` ADC（`~/.config/gcloud/application_default_credentials.json`）。所有 token 获取经 `curlJson`（带 `--retry` 抗代理抖动与超时）向 Google OAuth 端点交换，内存缓存至过期前 60 秒。
- **统一多账号治理（upsertGoogleCredentialByEmail）**：以 OAuth userinfo 邮箱（小写归一）作为凭据文件主键。同一邮箱再次授权只覆盖该文件并合并新旧 scope 集合、更新 refresh_token；不同邮箱各自独立文件互不覆盖，文件权限强制 `0600`。
- **飞书凭据**：`~/.datavoice/credentials/feishu/*.json`（app_id/app_secret），或环境变量 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`；tenant_access_token 缓存复用。
- **数据库密码**：存在插件 `config.sources[i].params.password` 中（由宿主 profile 配置保护），对外输出快照前 `sanitizeParamsForSnapshot` 剔除所有敏感键（password/secret/token 等）。

## 5. @ 引用自动上下文与取数引擎（v0.2.0 核心机制）

一期原设计为「@ 只注入档案文本，模型自己找 CLI 拉数」；实践中模型容易忽略工具去用 bash 乱找文件或翻 lark-cli help。因此按负责人后续决策改为**两段式**：

1. **发送前自动预读（`agent/pre-step` → `expandDataSourceInMessages`）**：
   - 仅在最后一条用户消息（`source.kind === 'user'`）含 `<data_source ...>` 标签时触发；解析出 `sourceId` 与可选 `tableId` 后，把正文中的标签替换为可读的 `@名称`，保留原消息的 `role` 与 `source` 结构，**返回新消息对象、绝不原地修改冻结的输入消息**。
   - 紧接着插入一条 `role: 'user'`、`source.kind === 'plugin:data-voice'` 的上下文消息，内含 `<referenced-data-sources>` XML 块：列出源类型、数据性质、表清单、目标表字段（名称/类型/可空）与预读的真实样本 Markdown 表格（每表上限 20 行）。同一 `sourceId` 去重。
   - **超时与容错护栏**：整段预读有 **8 秒超时上限**，单个源/表读取失败也只输出降级提示，绝不抛异常阻断用户提问。
2. **按需精确查询（`datavoice_query`）**：当样本不足（需要精确全量统计、复杂聚合/JOIN、特定条件过滤）时调用。
   - SQL 型源（`sqlite` / `pg` / `mysql`）：**原生 SQL 下推到源库执行**，在源库内完成 COUNT/SUM/JOIN，不被本地采样上限截断；SQL 语句本身必须过 `assertReadOnlySql` 只读状态机校验，且会话/连接层再套只读保护。
   - 非 SQL 型源（`local` / `demo` / 飞书 / Google Sheets）：从适配器拉取表数据（每表默认上限 2000 行）装入**一次查询一建的临时内存 SQLite**，执行只读 SELECT 后关闭内存库——不在本机落任何持久化业务库。
   - 返回结构所有分支统一为 `{ results: Array<{ label, columns, rows, rowCount, scope, error? }> }`，其中所有值经 `toLossless` 清洗为纯 JSON 安全值（BigInt→Number、Date→ISO、undefined/NaN/Infinity→null、循环引用截断），确保跨宿主 RPC 序列化无损。

### SQL 只读安全模型（`sql-util.ts`）

- 先做首尾 trim 与末尾分号剥离，然后用**字符状态机**屏蔽字符串字面量（单引号）、引号标识符（双引号/反引号）以及 `--` 行注释、`/* */` 块注释，生成 `code` 视图。
- 在 `code` 视图上执行三条硬规则：① 必须以 `SELECT` 或 `WITH` 开头；② 不得再包含 `;`（杜绝多语句分号逃逸）；③ 不得命中 `FORBIDDEN_SQL`（INSERT/UPDATE/DELETE/DROP/ALTER/CREATE/TRUNCATE/REPLACE/ATTACH/DETACH/PRAGMA/VACUUM/MERGE/GRANT/REVOKE/COPY/**INTO**/OUTFILE/DUMPFILE/EXEC/EXECUTE/CALL/LOAD_EXTENSION/LOAD_FILE）。
- 这样做既避免注释里的分号或字符串里的 'DELETE' 造成误杀，又堵住 `SELECT 1 -- 注释\\n INTO target` 这类换行注释隐藏语句或 `SELECT INTO` 建表写库的绕过手法。

## 6. 一期边界与需求演进记录（与 issue #74 对照）

以下为一期执行过程中由负责人明确调整、以当前代码为准的演进点：

1. **包名与目录**：包名 `@oh-summy/data-voice`（非最初的 `data-atlas`），中文名「数说」，目录 `plugins/data-voice`，默认数据目录 `~/.datavoice`。
2. **归属权限与凭据位置的演进**：原一期口径为「凭据只入 CLI 自有存储或 ctx.credentials」。后续按负责人要求演进为：
   - Google 凭据支持统一隐藏目录 `~/.datavoice/credentials/google/` 持久化 OAuth refresh_token（`0600`），实现一次授权多源共用、多账号切换；
   - 数据库连接密码存于宿主插件配置 `sources[].params`（依托 DSH 宿主配置文件权限保护），快照/凭据状态输出前强制脱敏；
   - 同时保留 `gcloud auth login`（token 留 gcloud ADC）通道与 lark-cli 自有登录态。
3. **归属（个人/公共）规则**：一期不做多租户隔离（`tenant` 恒 `default`），`visibility` 作分组展示与筛选；归属在添加表单选定（详情页曾有的归属切换徽标已按负责人要求移除）。
4. **不做的事**：不做定时同步、不做本地持久化数据仓库、不做权限审批拦截引擎、不做自动 schema 漂移监听（显示最后探查时间 + 手动刷新）。

## 7. 未来规划与代码挂钩点

| 阶段 | 跟踪 Issue | 目标能力 | 当前代码中的预留/挂钩点 |
|---|---|---|---|
| 二期：自进化知识库与业务规则审批 | [#76](https://github.com/oh-summy/dsh-nano-market/issues/76) | `datavoice_propose_rule` / `datavoice_review_rules` 工具；pending → approved/rejected 状态机；五类业务规则经审批后写入档案并注入上下文 | `types.ts` 的 `ProfileDoc.rules` 数组结构（`id/kind/subject/status`）与 `store.ts` 的 YAML 序列化已支持读写 `rules` 字段；`tools.ts` 的 `renderProfileText` 已渲染 `rules` 小节，只需补提案/审批工具与按状态过滤逻辑 |
| 三期：装配式工作流 | [#77](https://github.com/oh-summy/dsh-nano-market/issues/77) | `assembly.json`（环节×技能）三档预置 + 自定义；`datavoice_workflow_hint` 工具与面板配置视图 | `Config` 为 schemastery 声明，可加 `assembly` 配置节；`tools.ts` 的 `registerDataVoiceTools` 可同模式追加工具 |
| 四期：分析输出层 | [#78](https://github.com/oh-summy/dsh-nano-market/issues/78) | Markdown/飞书文档/HTML 看板报告导出；Looker 对接评估 | 凭据中心已打通 Google（Docs/Slides 可加 scope）与飞书 tenant token（飞书云文档 API 可直接复用 `getFeishuTenantToken`） |

## 8. 测试与构建门禁

- 测试命令：`npm test`（在 `plugins/data-voice/` 下执行）：先 `clean-lib.mjs` + `tsc --noEmit`（已开启 `strict`、`noUnusedLocals`、`noUnusedParameters` 自动拦截死变量与死导入）+ 打包 3 个固定 `lib/` 文件 + `node scripts/build-client.mjs`（内置 `vm.Script` 语法门禁），最后 `node --test test/*.test.mjs`。
- 测试文件按主题收敛为 6 个文件 + 1 个公共辅助 `test/helpers.mjs`（提供 `srcConfig`、`useTempDir` 自动清理临时目录、`createSqliteFile` 造库），全部离线运行，不访问外网、不读写真实 `~/.datavoice`：
  - `adapters.test.mjs`：10 类适配器注册契约、本地 CSV/TSV/JSON/JSONL/XLSX/Parquet 识别与 schema 推断、TXT/MD 排除、BOM/类型边界、SQLite 只读与内部表过滤、MySQL/CH/BQ 注入标识符前置拒绝。
  - `sql-query.test.mjs`：SQL 只读白名单与注释/`INTO`/多语句绕过拦截、`toLossless` 深度清洗、5000 行 SQLite 原生 `COUNT(*)`/`SUM` 全量下推不截断验证、统一 `results` 结构、跨表/批量查询与坏 SQL 隔离。
  - `ref-context.test.mjs`：`<data_source>` 解析、不可变冻结消息展开、`plugin:data-voice` 上下文消息注入格式、重复注入防护、未知源降级不阻断、同源去重。
  - `store-snapshot.test.mjs`：注册表 CRUD/并发原子性/路径逃逸拒绝、档案正文保留与中文 tableId、快照与预览密码脱敏、预览缓存行数与长度截断、候选预览。
  - `credentials.test.mjs`：dotenv/键路径解析、`maskSecret` 掩码、导入凭据 `0600` 权限与快照零泄露、多 Google 账号同邮箱合并/异邮箱隔离。
  - `assembly.test.mjs`：探针与 prereq 结构、7 工具 schema 契约、`add_source`「测试连接通过才保存」门禁、工具全链路懒建档/读档/刷新、链接解析与矩阵去假列、PG CSV 解析与本地库发现、标准 `apply`/`disposer` 装配清理、无 `configEditor` 下的 `config.sources` 事实源一致性、真实 `ConfigEditor` Entry 实例契约。
