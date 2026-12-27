# DataVoice 数说 — 架构设计（v0.3.0，数据档案定稿版）

本文档描述当前代码的真实架构与工程规范。定稿术语与边界一经确定不再更改。

## 1. 概念与术语统一（定稿）

- **中文**：**数据档案**；**英文**：**Data Profile**（源级 `Source Profile`、表级 `Table Profile`）。代码中对应类型 `DataProfile`、字段 `profile` / `profile.json`，不再使用 `Knowledge` / `Rules` 指代整体，也不使用容易与冷数据归档混淆的 `Archive`。
- **工作流边界（2026-12-27 定稿，废止旧 `source→fetch→clean→analyze→report` 五环节模型）**：
  - **Data-Source**：数据源接入与配置（前置工作，一期完成），配置完即可使用，不属于使用数据的工作流环节。
  - **数据档案（Data Profile）**：挂在数据源/表上的独立知识资产（概述 + 规则规范）。**不是 Data-Analyze 的子环节**——在侧边栏数据源/表详情中直接展示和维护，在 Data-Analyze 过程中被按需读取与反哺。
  - **Data-Analyze**：使用数据的第一环节，包含两个入口（用户指定表/源分析；或用户提出查询需求由 AI 渐进找表分析）。取数、探查、清洗与信息加工都在分析内部完成，不作为预先配置的独立环节。
  - **Data-Report**：呈现/汇报环节（后续阶段 #78 实现）。

## 2. 模块结构与存储层

```text
src/
  profile.ts          数据档案纯函数领域模型与 Schema 校验（无 IO）：
                      cleanOverview / cleanRulePayload / buildProposal /
                      approveProfileChange / rejectProfileChange / withSchemaSnapshot / buildOverviewCatalog
  store.ts            DataVoiceStore 存储层：进程级 globalThis 串行写链 + 临时文件原子 rename 写盘；
                      旧 profile.md 首次读取自动一次性迁移为 profile.json（此后只读写 .json）；
                      所有公开读档、改 schema、提案、审批、驳回、删除规则统一进入串行链防嵌套死锁与并发覆盖
  profile-skills.ts   两个 Skill（datavoice-table-matching / datavoice-rules-archive）的 SOP 指令文本
  tools.ts            10 个 agent 工具定义（含 datavoice_profile_overviews / datavoice_rule_propose / datavoice_rule_review）
  snapshot.ts         写紧凑单行 index.json（规避宿主 workspaceFiles.read 默认 maxLines=5000 截断）并携带 profile 供侧边栏展示
  index.ts            标准 DSH apply：注入配置监听、注册工具、systemPrompt 指引、ctx.skills.register 原生注册 Skill、profileNonce 处理
client-src/client.js  DataProfileView 组件（模块级独立组件避免输入框重挂载失焦）：待审批卡片、概述编辑、6 桶规则展示、手动新增与删除
```

### 落盘文件格式（纯 JSON，AI 绝不直接写文件）

表级路径：`~/.datavoice/workspaces/<tenant>/sources/<sourceId>/tables/<tableId>/profile.json`；
源级路径：`.../sources/<sourceId>/source-profile.json`。

核心字段：
- 固定元信息：`version: 1`、`scope: 'source' | 'table'`、`table_name`、`table_source`、`source_id`、`updatedAt`；
- **`overview`**（第一部分）：`summary`（必填）、`when_to_use`（必填）、`when_not_to_use?`、`grain?`、`keywords: string[]`；配套 `overview_status: 'draft' | 'ready'`；
- **`rules`**（第二部分）：6 个固定桶 `ask_users` / `business_rules` / `metrics` / `enum_scenarios` / `join_rules` / `example_sql`。每条正式规则必有 `rules_id`（整数）、`rules_name`、`content`、`origin`（`'engineer' | 'business'`）。**只有 `example_sql` 携带 `sql`（经只读 SQL 状态机校验且含 WHERE/GROUP BY/JOIN 之一）、只有 `enum_scenarios` 携带 `cases: [{scene, values}]`**，其他桶在 `cleanRulePayload` 中强制裁剪掉多余字段，保证磁盘结构绝对统一；
- **`pending`**：`PendingProposal[]`（`pending_id` 临时随机串、`action: 'add_rule' | 'update_rule' | 'update_overview'`、`bucket?`、`target_id?`、`overview?`、规则载荷、`rationale`、`proposedAt`）。

保护纪律：
- 代码是档案文件的唯一写盘者：AI 通过工具传参，参数在 `profile.ts` 中强校验，不合法抛 `DataVoiceError('bad-profile' | 'bad-rule')` 并返回中文修正指引；
- 原子写（写同目录 `.tmp` 文件后 `rename`），写失败不破坏原文件；若磁盘 JSON 损坏（`JSON.parse` 失败或 Schema 校验不过），抛 `corrupt-profile` 且**拒绝覆盖原文件**；
- 旧一期 `profile.md`（YAML 头 + 正文）仅在首次 `profile.json` 不存在时一次性迁移（提取 tags、displayName、简单列快照与正文到 `note`），旧手写 mini-YAML 解析器已全部删除。

## 3. 渐进式加载（无独立聚合文件，实时动态组装）

不维护任何单独的索引/聚合文档（避免与单表档案双写不一致）。`buildOverviewCatalog` 在每次 `datavoice_profile_overviews` 被调用时，实时读取所有源/表档案并只抽取顶层 `overview` 组装清单；传入 `keyword` 时按空格分词、各词都命中才保留（关键词、表名、summary 权重高于 when_to_use），最多返回 200 张表并显式标注 `tablesTruncated`。

`ctx.skills.register` 原生注册的两个 Skill 把 SOP 交给宿主 Skill 系统（AI 通过 `skill` 工具加载，`disposer` 在插件停用时注销）：
- **`datavoice-table-matching`**：定义入口 A（已指定表直接读档案）与入口 B（先 `datavoice_profile_overviews` → 选 2~5 张候选表 → `datavoice_read_profile` 读规则 → `datavoice_query` 样本反查 → 命中 `ask_users` 先反问用户 → 按规则/示例 SQL 执行）。
- **`datavoice-rules-archive`**：定义数据档案 6 桶规范、三分类过滤（`must_write` / `not_allowed` / `not_now`）、理由校验（AI 提案 `rationale` ≥ 10 字）与审批/对话确认调用规范。

## 4. 经验反哺三分类与审批发号

### 三分类过滤（Skill 指导 + 后端强制双重保障）
- `must_write` → `buildProposal` 校验 `rationale`（AI 提案 ≥10 字）与目标桶 Schema，写入 `pending`（同桶同规则名未批提案自动合并去重）；
- `not_allowed` → 返回 `{ filtered: { action: 'discarded' } }`，**不写盘、不进入 pending**；
- `not_now` → 返回 `{ filtered: { action: 'deferred' } }`，同样不写盘。

### 审批与编号（先批先得号）
- 正式 `rules_id` 是**单份档案内跨桶唯一递增整数**（`max(所有桶 rules_id) + 1`），提案阶段不预占号；
- `approveProfileChange` 只在存储层串行写锁内对**最新读到的档案**执行：`pendingId` 批准时移除该提案并分配新号（`add_rule`）或保留原 `target_id`（`update_rule`）或更新 `overview` 并置 `ready`（`update_overview`）；重复批准同一 `pendingId` 抛 `not-found` 防止重放/重复点击。
- **审批双通道共用同一方法**：工具 `datavoice_rule_review` 与前端 `profileNonce` 事件触发的 `handleProfileAction` 都调用 `store.approveRule` / `rejectRule` / `upsertSchemaSnapshot` 等同一组方法。

## 5. 前端与宿主通信要点

- 面板读写配置：前端经宿主 `settings.update` 写 volatile 字段；档案操作写 `profileAction`（JSON 指令串）+ `profileNonce`（时间戳自增）；
- **volatile 事件与定时器**：后端监听 `settings/document-updated` / `internal/commit`，检测到 `profileNonce` 变化后通过 `later(fn, 80)` 排入延迟任务（`later` 内部经 `runDetached` 脱离 HMR AsyncLocalStorage，防止 `HMR transactions cannot be nested`）：
  - **关键约束**：`scheduleSync` 只能清理自己的 `syncTimer` 防抖句柄，**绝不能清空 `pendingTimers`**（否则会误杀同一轮事件刚排入的业务动作定时器）；
  - `pendingTimers` 仅在插件卸载 `dispose` 时统一清理。
- 快照显示：表详情有「数据预览 / 数据档案」切换标签，列表中显示待审批角标；右上角「源数据档案」查看源级档案。`DataProfileView` 为顶层模块组件，避免内联组件在每次输入时重挂载导致输入框失焦。

## 6. 未来规划

- 下一阶段 **Data-Analyze 分析深化**：强化分析内部取数/探查/清洗与按需补充数据源（如 MongoDB）；原五环节装配（#77）废止待重评估。
- 后续 **Data-Report 呈现/汇报（#78）**：报告结构规范、图表渲染、飞书消息/云文档与 HTML 报告导出。
