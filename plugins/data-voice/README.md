# DataVoice 数说

> 把数据背后的内容说出来 —— DeepSeek Harness (DSH) 数据接入与智能分析工作台。

分两部分构成：
- **Data-Source（数据源配置）**：在侧边栏接入本地文件、数据库、在线表格与数据仓库，完成凭据配置与测试连接。这是前置配置工作，配置完即可使用，不属于后续使用数据的工作流环节。
- **数据档案（Data Profile）**：挂在数据源与表上的业务说明与规则规范（什么时候用这张表、口径公式、枚举场景、连表规则、示例 SQL 等）。数据档案独立于分析环节——在侧边栏查看源或表时可直接浏览和审批，在分析时由 AI 按需读取。
- **使用数据的工作流**：**Data-Analyze（分析）** → **Data-Report（呈现 / 汇报）**。分析阶段（含取数、探查、清洗、信息加工等内部过程）在当前版本已实现核心能力；呈现与汇报阶段在路线图中持续演进。

## 安装

当前版本：`@oh-summy/data-voice@0.3.0`（请使用精确版本安装，不使用 latest 浮动版本）。

- **CLI 安装**：
  ```bash
  dsh plugin --profile web add @oh-summy/data-voice@0.3.0
  ```
- **市场（Discover）安装**：在 DSH「插件 → Discover」的默认市场 oh-summy's DSH Nano Market 中搜索「数说」或 `data-voice` 安装对应版本。

要求：Node.js ≥ 24，DSH ≥ 0.2.1-rc.4（或 ≥ 0.2.2-0）。

## 支持的数据源（Data-Source）

| 分类 | 类型（kind） | 数据格式 / 范围 | 取数与依赖方式 | 凭据方式 |
|---|---|---|---|---|
| 内置示例 | `demo` | 包内 3 张示例 CSV（订单/客户/退款） | 纯 Node 读取，零外部依赖 | 无需凭据 |
| 本地文件/文件夹 | `local` | CSV、TSV、JSON、JSONL、Excel（xlsx/xls）、Parquet | SheetJS 与 hyparquet 纯 JS 解析；TXT/MD 不建表 | 无需凭据 |
| SQLite | `sqlite` | 本地 .db / .sqlite 文件 | 内置 node:sqlite 只读打开 | 无需凭据 |
| PostgreSQL | `pg` | 可达 PG 实例 | 优先 psql，无 psql 回退随包 scripts/pg-cli.py | 账号密码表单（快照脱敏） |
| MySQL / MariaDB | `mysql` | 可达 MySQL/MariaDB 实例 | mysql2 原生驱动直连 | 账号密码表单（快照脱敏） |
| ClickHouse | `clickhouse` | 可达 ClickHouse HTTP 端口 | HTTP 只读查询 | 账号密码表单（快照脱敏） |
| BigQuery | `bq` | GCP 项目 dataset.table | bq CLI 或 REST API 双通道 | 统一 Google OAuth、服务账号 JSON 或 gcloud auth login（ADC） |
| 飞书电子表格 / 多维表格 | `lark-sheet` / `lark-base` | 飞书表格/Base/wiki 链接 | lark-cli 优先，内置凭据中心直连兜底 | 飞书 App ID/Secret + 授权 |
| Google 表格 | `gws-sheet` | Google Sheets 链接 | Sheets API 或 gws CLI | 统一 Google OAuth 主凭据 |

依赖按需检查：只检查当前源涉及的 CLI 并展示安装指引，绝不静默安装；飞书/Google/BigQuery 内置凭据直连通道，不强制依赖外部 CLI。

## 数据档案（Data Profile）规范与使用

### 1. 存储与命名（定稿）

- 中文统一叫 **数据档案**；英文统一叫 **Data Profile**（源级 Source Profile、表级 Table Profile）。
- **落盘为纯 JSON 文件**（表级 `~/.datavoice/workspaces/<tenant>/sources/<sourceId>/tables/<tableId>/profile.json`，源级 `source-profile.json`）。不使用 Markdown 作为存储，避免手写格式漂移；**AI 永远不直接写档案文件，只能调用工具传参，由代码做 Schema 校验后在串行锁内原子写盘**。
- 一期旧 `profile.md` 档案首次读取时自动一次性迁移为 `profile.json`（保留字段快照、标签与笔记），此后只读写 JSON。
- **不维护任何独立的聚合索引文件**：所有表的「概述」集中在各档案顶层的 `overview` 字段，调用工具时实时汇总。

### 2. 档案两部分结构

- **第一部分 `overview`（概述）**：必填 `summary`（一句话介绍）与 `when_to_use`（什么时候用）；选配 `when_not_to_use`（什么时候不用）、`grain`（数据粒度）、`keywords`（检索关键词）。字段用于告诉 AI「什么需求该用这张表」。未人工/审批补全前状态为 `draft`，完善后为 `ready`。
- **第二部分 `rules`（规则集合，6 个固定桶，全部为选配槽位但填写须符合各自规范）**：

| 桶 key | 中文名 | 内容要求 |
|---|---|---|
| `ask_users` | 反问规则 | 什么场景必须先向用户确认（如「利润」需问清纯利润还是净利润、「区域」需问国家/省/市） |
| `business_rules` | 业务规则 | 必守过滤条件与书写规范（如 notes 含 -test 必须剔除、字符串比较统一用 `lower(col)=...`） |
| `metrics` | 计算公式 | 指标怎么算、取哪个字段、聚合方式与必加过滤条件 |
| `enum_scenarios` | 枚举场景 | 必须含结构化 `cases: [{ scene, values }]`，说明什么场景选哪组枚举子集 |
| `join_rules` | 连表规则 | 关联键、大小写处理、等值还是 `>=`/`<` 区间比较及防一对多翻倍说明 |
| `example_sql` | 示例 SQL | 只读 SELECT 且含 WHERE / GROUP BY / JOIN 之一，不能是简单计数；附适用场景说明 |

每条正式规则有单份档案内唯一的整数编号 `rules_id`（`#1`、`#2`…）、`rules_name`、`content` 与 `origin`（`engineer` 数据工程师规范 / `business` 业务使用经验）。

### 3. 渐进式找表（Skill：`datavoice-table-matching`）

插件通过宿主官方 `ctx.skills.register` 原生注册两个 Skill，AI 可直接用宿主 `skill` 工具加载：

- **入口 A（用户指定了表/源或 @ 了表）**：直接读取对应表的完整数据档案规则，按规则执行分析。
- **入口 B（用户只说要查什么数据，没指定表）**：AI 按 `datavoice-table-matching` 执行五步渐进加载：
  1. 调 `datavoice_profile_overviews` 获取实时动态汇总的所有表概述（支持 `keyword` 关键词过滤）；
  2. 对照 `summary` / `when_to_use` / `when_not_to_use` / `keywords` 选出 **2~5 张候选表**；
  3. 调 `datavoice_read_profile` 只读这几张候选表的完整 `rules`；
  4. 调 `datavoice_query` 拉少量真实样本反查验证是否匹配；
  5. 命中 `ask_users` 规则时**先反问用户澄清**，确认后按口径与示例 SQL 规范执行查询分析。

### 4. 使用经验反哺与审批（Skill：`datavoice-rules-archive`）

当分析过程中学到新的口径、公式或踩坑经验时，AI 遵循 `datavoice-rules-archive` Skill 的**三分类过滤**（工具层同样强制校验）：

- **必须写（must_write）**：跨会话稳定复用、不写就会算错的业务口径、固定过滤、指标公式或通用澄清点 → 提交为「待审批提案」（进入档案 `pending` 区，不占正式编号）；
- **不能写（not_allowed）**：一次性临时条件、具体数值结果（数字是数据不是规则）、敏感信息、未确认的猜测 → 工具直接拦截丢弃；
- **暂不需要现在写（not_now）**：尚未验证通用性、schema 已有的字段列表或完全重复的内容 → 本次不写入。

**审批双通道（个人使用个人审批，同一后端发号逻辑）**：
1. **侧边栏审批**：侧边栏「数据源」→ 选中表点「数据档案」标签（或点右上角「源数据档案」看源级档案）→ 顶部「待审批提案」卡片清楚标明**写入位置**（哪个规则桶 / 修改第几条 / 更新概述）与提案理由，点「批准写入」或「驳回」；也可直接「编辑概述」或「＋ 新增规则」。
2. **对话确认直接写入**：AI 在对话中问「这条规则要写进数据档案吗？」，你回复「同意」，AI 调 `datavoice_rule_review` 立即走同一入库接口写入。

**编号发号规则**：正式 `rules_id` 只在「批准落库」瞬间于后端全局串行锁内分配——**先批先得号、后批后得号、并发不重号、驳回不占号**。修改已有规则保留原编号；刷新表 schema 绝不覆盖已沉淀的概述与规则。

## 暴露给 agent 的工具（共 10 个）

| 工具 | 作用 |
|---|---|
| `datavoice_query` | 只读取数/样本反查：SQL 源原生 SQL 下推（全量精确），非 SQL 源用一次性隔离内存 SQLite 计算；统一返回 `results` 数组 |
| `datavoice_list_sources` | 列出已登记数据源 |
| `datavoice_list_tables` | 列出源的表清单（无档案表自动懒建档） |
| `datavoice_profile_overviews` | 实时汇总全部源/表的数据档案概述（支持关键词过滤，渐进式找表第 1 步） |
| `datavoice_read_profile` | 读取指定表（或数据源）的完整数据档案（概述 + 已批准规则 + schema） |
| `datavoice_rule_propose` | 按三分类规范提交数据档案规则/概述提案到待审批区 |
| `datavoice_rule_review` | 列出/批准/驳回待批提案；对话中用户明确同意后也可直接入库；支持维护概述与删除规则 |
| `datavoice_refresh_schema` | 手动刷新表结构快照（不覆盖数据档案概述与规则） |
| `datavoice_add_source` | 测试连接通过后才保存新数据源 |
| `datavoice_remove_source` | 移除数据源登记 |

## 数据目录与凭据安全

- 数据目录默认 `~/.datavoice`：源配置存于宿主插件配置 `sources` 字段；数据档案为纯 JSON（`profile.json` / `source-profile.json`），写入采用串行写锁 + 临时文件原子替换；文件损坏时报错保护、绝不覆盖原文件。
- 凭据存于 `~/.datavoice/credentials/`（目录 `0700`、凭据文件 `0600`），快照与界面只输出脱敏掩码；数据库密码入宿主配置且在快照中剔除。
- SQL 工具强制只读状态机校验，禁止写操作、`SELECT ... INTO`、注释逃逸与多语句注入。

## 未来规划（按最新定稿工作流边界）

使用数据的工作流固定为 **Data-Analyze（分析）→ Data-Report（呈现 / 汇报）**，Data-Source 为前置配置层，数据档案（Data Profile）为贯穿分析过程的独立资产层：

- **二期（本版本，issue [#76](https://github.com/oh-summy/dsh-nano-market/issues/76)）**：数据档案规范、纯 JSON 落盘与实时概述加载、`datavoice-table-matching` 与 `datavoice-rules-archive` 两个 Skill、三分类经验反哺与个人审批闭环。
- **下一阶段 · 分析深化（Data-Analyze）**：丰富分析过程内的取数/探查/清洗/校验能力（作为分析内部智能过程，而非预先配置的独立环节），可按业务需要补充少量新连接器（如 MongoDB）。原「环节×技能五环节装配」议题（[#77](https://github.com/oh-summy/dsh-nano-market/issues/77)）已按最新定稿调整待重新评估，旧五环节模型不再沿用。
- **后续阶段 · 呈现与汇报（Data-Report，issue [#78](https://github.com/oh-summy/dsh-nano-market/issues/78)）**：分析结果的标准化报告呈现（Markdown / 图表 / 飞书消息与云文档 / 交互式 HTML 报表）与外部 BI 对接评估。

## 依赖许可致谢

本插件以 MIT 许可开源。运行时第三方依赖：`xlsx`（Apache-2.0）、`mysql2`（MIT）、`hyparquet`（MIT）、`@deepseek-ai/schemastery` 与 `@deepseek-ai/cosmokit`（MIT）。详细架构见 [DESIGN.md](./DESIGN.md)。
