// 测试公共辅助：统一 fixture 构造、临时目录自动回收（基于 node:test 的 t.after）、离线微型 SQLite 造数。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function srcConfig(kind, params = {}, extra = {}) {
  return {
    id: "src-" + kind,
    kind,
    name: "测试源-" + kind,
    visibility: "personal",
    owner: "tester",
    params,
    createdAt: "2026-12-27T00:00:00.000Z",
    ...extra,
  };
}

/** 在 node:test 用例上下文里创建临时目录并在测试结束时自动删除（无需手写 try/finally）。 */
export function useTempDir(t, prefix = "dv-test-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { } });
  return dir;
}

/** 生成带指定行数的真实 SQLite 文件，返回 dbPath。 */
export function createSqliteFile(dir, tableName = "items", rowCount = 5) {
  const dbPath = path.join(dir, tableName + ".sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE " + tableName + " (id INTEGER PRIMARY KEY, name TEXT NOT NULL, amount REAL)");
  const stmt = db.prepare("INSERT INTO " + tableName + " (name, amount) VALUES (?, ?)");
  for (let i = 1; i <= rowCount; i++) stmt.run("item_" + i, i * 1.5);
  db.close();
  return dbPath;
}

export const PROFILE_BASE = {
  source: "demo",
  table: "orders",
  updatedAt: "2026-12-25T12:00:00.000Z",
  schemaSnapshot: {
    columns: [
      { name: "id", type: "int", nullable: false, sample: "1" },
      { name: "amount", type: "float", nullable: true, sample: "12.5" },
    ],
    probedAt: "2026-12-25T12:00:00.000Z",
  },
  tags: ["订单", "财务"],
  access: "adapter:demo（内置示例数据，只读）",
  freshness: "2026-12-25T12:00:00.000Z",
  rules: [],
};
