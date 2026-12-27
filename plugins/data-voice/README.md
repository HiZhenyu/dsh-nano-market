# DataVoice 数说

> 把数据背后的内容说出来 —— DeepSeek Harness (DSH) 数据源接入与只读分析工作台。

在 DSH 中连接本地文件、数据库与在线表格：侧边栏管理数据源与凭据，输入框用 `@` 引用数据源，发送消息时插件自动把该源的真实表结构与样本数据附进模型上下文，模型按需使用只读 SQL 工具精确统计、跨源关联，就地给出分析结论。

## 安装

包名与当前固定版本：`@oh-summy/data-voice@0.2.0`（遵循市场精确版本安装规范，不使用 latest 浮动版本）。

- **方式一：DSH CLI 安装（npm 精确版本）**
  ```bash
  dsh plugin --profile web add @oh-summy/data-voice@0.2.0
  ```
- **方式二：DSH 市场（Discover）安装**
  打开 DSH「插件 → Discover（发现）」，在默认的 oh-summy's DSH Nano Market（https://oh-summy.github.io/dsh-nano-market/index.json）中搜索 data-voice 或「数说」，选择 `0.2.0` 安装。

要求：Node.js ≥ 24，DSH ≥ 0.2.1-rc.4（或 ≥ 0.2.2-0）。

## 支持的数据源（v0.2.0 已实现）

| 分类 | 类型（kind） | 数据格式 / 范围 | 取数与依赖方式 | 凭据方式 |
|---|---|---|---|---|
| 内置示例 | `demo` | 包内 3 张示例 CSV（订单/客户/退款） | 纯 Node 读取，零外部依赖，开箱即用 | 无需凭据 |
| 本地文件/文件夹 | `local` | CSV、TSV、JSON、JSONL、Excel（.xlsx/.xls）、Parquet（.parquet） | SheetJS（xlsx）与 hyparquet 纯 JS 解析；TXT/MD 等非结构化文本不建表 | 无需凭据（填路径或选目录） |
| SQLite | `sqlite` | 本地 .db / .sqlite / .sqlite3 文件 | 内置 node:sqlite 只读模式打开 | 无需凭据 |
| PostgreSQL | `pg` | 任意可达 PG 实例 | 优先本机 psql；无 psql 时回退自带 scripts/pg-cli.py（需 Python + psycopg2） | 账号密码表单（写入宿主配置，界面/快照脱敏） |
| MySQL / MariaDB | `mysql` | 任意可达 MySQL/MariaDB 实例 | mysql2 驱动直连（Node 原生，无外部 CLI 依赖） | 账号密码表单（同上脱敏） |
| ClickHouse | `clickhouse` | 任意可达 ClickHouse HTTP 端口（默认 8123） | HTTP 接口只读查询，无额外依赖 | 账号密码表单（同上脱敏） |
| BigQuery | `bq` | GCP 项目下的 dataset.table | 支持 bq CLI 或 REST API 直连双通道 | 统一 Google OAuth 授权（浏览器回环或扫码）、服务账号 JSON、或 gcloud auth login（token 留在 gcloud ADC，插件不复制） |
| 飞书电子表格 | `lark-sheet` | 飞书 Sheets 链接 | lark-cli 优先，内置凭据中心直连兜底 | 飞书开放平台应用 App ID / App Secret + 用户授权 |
| 飞书多维表格 | `lark-base` | 飞书 Base（含 wiki 链接解析） | lark-cli / 飞书开放平台 OpenAPI | 同上 |
| Google 表格 | `gws-sheet` | Google Sheets 链接 | Google Sheets API 直连或 gws CLI | 统一 Google OAuth 主凭据（一次授权 Sheets + BigQuery scope 自动合并） |

**依赖按需装配（设计 `8）**：适配器声明 prerequisites，面板测试连接时只检查当前源需要的 CLI（如 lark-cli）；缺失时给出安装引导与官方文档链接，**绝不静默安装全局工具**。飞书/Google 源同时具备内置 OAuth / 凭据中心直连通道，CLI 是可选加速而非强制前置。

## 使用方式

1. **添加数据源**：打开左侧边栏「数据源」面板 → 点「＋ 添加数据源」，分「本地」「数据库」「在线链接」三类向导填写 → 点「预览」可先看真实表与前几行样本（不落库）→ 确认保存（自动探查表结构）。
2. **状态灯与测试连接**：源列表圆点显示连接健康状态（绿=正常，红=最近连接报错）；详情页「测试连接」按钮即时重测连通性并列出依赖检查结果，「↻ 刷新表」重新拉取表清单与 schema，单表也有独立「刷新 schema」入口。schema 漂移本地不做自动监听，以源为准。
3. **归属与标签**：添加时可选「个人 / 公共」归属与业务标签（订单/客户/财务等，也可自定义新增），支持按归属、类型、标签多维筛选。
4. **`@` 引用提问（推荐）**：在对话输入框输入 `@`，从候选 dock 选择数据源或具体表（下钻查看），再输入问题发送。插件通过宿主原生 `agent/pre-step` 钩子，在模型开始本轮推理前自动预读引用源/表的字段与真实样本，以 `<referenced-data-sources>` 上下文消息注入：
   - 样本内的直接问答无需再调工具、也不会瞎猜字段；
   - 需要全表精确统计、复杂 JOIN 或特定条件过滤时，模型会自动调用只读工具 `datavoice_query` 拉取精确结果。
5. **凭据设置**：面板「凭据与授权」页集中管理 Google、飞书、BigQuery 等授权状态，支持一键浏览器 OAuth、扫码/复制链接、导入 JSON 凭据文件，以及多 Google 账号切换（按邮箱区分，同一邮箱重复授权自动合并权限 scope、不生成冗余文件）。

## 数据目录与凭据安全

默认数据目录为 `~/.datavoice`（可在插件配置 `dataDir` 中修改）：

- **源注册表**：单一事实源为宿主插件配置的 `sources` 字段（经 `ctx.configEditor.edit` 原子写回 profile patch；无 configEditor 环境下才回退 sources.json）。
- **表档案缓存**：`~/.datavoice/workspaces/<tenant>/sources/<sourceId>/tables/<tableId>/profile.md`（YAML 头存 schema 快照、探查时间、标签与 rules 预留字段 + Markdown 正文）。档案只是给模型看的上下文缓存，**真实取数永远以源库为准**；刷新 schema 不会抹掉档案正文里已写入的笔记。
- **凭据存储**：位于 `~/.datavoice/credentials/`（目录权限 `0700`），各凭据 JSON 文件权限 `0600`。数据库密码保存在宿主配置中，写入 `index.json` 快照前由 `sanitizeParamsForSnapshot` 统一脱敏（剔除 password/secret/token 等敏感键）；凭据快照也只发布掩码（如 `clilon…CDEF`），绝不外泄明文。
- **只读安全红线**：SQL 工具强制只读校验（拒绝 INSERT/UPDATE/DELETE/DDL/PRAGMA/ATTACH、多语句分号逃逸、注释隐藏语句及 `SELECT ... INTO` 写表/文件导出函数），SQLite 以只读模式打开，PG/MySQL 会话强制只读或单语句只读拦截。

## 暴露给 agent 的工具（共 7 个）

| 工具 | 作用 |
|---|---|
| `datavoice_query` | 按需只读取数：SQL 源原生 SQL 下推（全量精确、不被采样行数截断）；非 SQL 源（本地 CSV/Excel、飞书、Sheets 等）加载到隔离的临时内存 SQLite 计算跨表 JOIN。统一返回 `{ results: [{ label, columns, rows, rowCount, scope, error? }] }`，支持 `queries` 批量提交多条 SELECT。 |
| `datavoice_list_sources` | 列出已登记数据源（id、名称、类型、归属、标签、连接状态） |
| `datavoice_list_tables` | 列出指定源的表清单（无档案表自动懒建档，最多返回 200 张） |
| `datavoice_read_profile` | 读取一张表的完整档案（schema 快照、探查时间、标签、备注正文） |
| `datavoice_refresh_schema` | 手动重新探查指定源或单表的 schema 并更新档案 |
| `datavoice_add_source` | 先执行测试连接探针，**连接通过才保存**（失败返回 `probe-failed` 且不写入注册表） |
| `datavoice_remove_source` | 移除数据源登记（幂等） |

## 范围边界与未来规划

**一期（数据源接入层，issue #74）**聚焦「把数据源可靠接进来 + @ 引用上下文正确 + 只读取数」，**不包含**权限审批管控、多租户隔离切换（`activeTenant` 恒为 default）、定时数据同步/数据仓库落地、持久化数据看板。

后续阶段规划已拆分为独立跟踪 issue：

- **二期 · 自进化知识库与表档案规则审批（[#76](https://github.com/oh-summy/dsh-nano-market/issues/76)）**：`datavoice_propose_rule` / `datavoice_review_rules` 提案与审批状态机（pending → approved/rejected），五类业务规则（字段枚举含义、Join 规范、术语口径、使用条件、踩坑提示）审批后才合入正式档案，避免模型把未确认猜测写进公共知识。
- **三期 · 装配式工作流与技能编排（[#77](https://github.com/oh-summy/dsh-nano-market/issues/77)）**：以 `assembly.json` 声明「选源→取数→清洗→分析→汇报」各环节启用的技能组合（三档预置 + 自定义），提供 `datavoice_workflow_hint` 运行时引导工具与面板装配视图。
- **四期 · 分析输出层（[#78](https://github.com/oh-summy/dsh-nano-market/issues/78)）**：分析报告标准化模板、飞书消息卡片/云文档导出、内嵌数据的交互式 HTML 看板导出，以及外部 BI（如 Looker Studio）对接调研。

一期总排期与验收对照见 [issue #74](https://github.com/oh-summy/dsh-nano-market/issues/74)。

## 文档与许可致谢

- [DESIGN.md](./DESIGN.md) — 架构与实现细节（模块分层、DataAdapter 契约、凭据解析链、SQL 下推与只读安全、生命周期）
- 本插件以 MIT 许可开源。运行时第三方依赖（均为宽松开源许可）：
  - `xlsx`（SheetJS Community Edition，Apache-2.0）：本地 Excel .xlsx/.xls 解析
  - `mysql2`（MIT）：MySQL/MariaDB 直连驱动
  - `hyparquet`（MIT，零第三方传递依赖）：本地 Parquet 纯 JS 读取（内置 snappy 解压）
  - `@deepseek-ai/schemastery`、`@deepseek-ai/cosmokit`（MIT）：DSH 配置 schema 校验与 volatile 配置解包
