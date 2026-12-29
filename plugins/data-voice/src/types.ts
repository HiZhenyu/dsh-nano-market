// @oh-summy/data-voice — 共享数据模型（知识库 + 源注册表）。
// 数据源、表结构、列 schema 与表档案核心类型定义。
// 一期范围红线（设计文档 §15）：不做权限判定（visibility 仅登记）、不做租户切换（tenantId 恒 default）、
// schema 快照只是上下文缓存（不做自动监听/刷新）。

export type Visibility = 'personal' | 'shared';
export type SourceKind = 'demo' | 'local' | 'sqlite' | 'pg' | 'mysql' | 'clickhouse' | 'bq' | 'lark-base' | 'lark-sheet' | 'gws-sheet';

/** 表标签（一期 = 登记值字符串；key=value 结构化形式后续版本，设计 §16.3）。 */

export interface SourceConfig {
  id: string;
  kind: SourceKind;
  name: string;
  visibility: Visibility;
  owner: string;
  /** local: rootPath; sqlite: dbPath; demo: '' */
  params: Record<string, string>;
  createdAt: string;
  lastProbe?: string;
  probeOk?: boolean;
  /** 业务标签（分组筛选/检索维度） */
  tags?: string[];
}

export interface TableRef {
  sourceId: string;
  tableId: string;
  displayName: string;
  tags: string[];
}

/** 各库 schema 差异在此归一化（DataAdapter.describeSchema，设计 §6）。 */
export interface ColumnSchema {
  columns: { name: string; type: string; nullable: boolean; sample?: string }[];
  probedAt: string;
}

/** 领域错误：code 区分失败类型（dup-id / bad-id / bad-table / corrupt…），detail 是人类可读上下文。 */
export class DataVoiceError extends Error {
  readonly code: string;
  constructor(code: string, detail?: string) {
    super(detail ? code + ': ' + detail : code);
    this.name = 'DataVoiceError';
    this.code = code;
  }
}