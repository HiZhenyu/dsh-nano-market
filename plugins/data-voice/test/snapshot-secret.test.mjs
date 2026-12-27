import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildIndexSnapshot, sanitizeParamsForSnapshot } from "../lib/index.mjs";

test("snapshot 脱敏：mysql/pg 密码等敏感字段绝不写入 index.json", async () => {
  const cleaned = sanitizeParamsForSnapshot({ host: "10.0.0.8", port: "3306", password: "s3cr3t", database: "shop" });
  assert.equal(cleaned.password, undefined);
  assert.equal(cleaned.host, "10.0.0.8");
  const dir = mkdtempSync(path.join(tmpdir(), "dv-snap-sec-"));
  try {
    const fakeStore = { dataDir: dir, listSources: async () => [
      { id: "m1", kind: "mysql", name: "生产MySQL", visibility: "personal", owner: "u", createdAt: "2026-12-27", params: { host: "10.1.1.5", port: "3306", user: "ro_user", password: "TOP_SECRET_PW", database: "order_db" } },
    ] };
    const snap = await buildIndexSnapshot(fakeStore, "default", [{ id: "c1", kind: "mysql", name: "候选", sub: "", params: { host: "10.1.1.5", port: "3306", password: "CAND_SECRET" } }]);
    const json = JSON.stringify(snap);
    assert.ok(!json.includes("TOP_SECRET_PW"), "源密码不得出现在快照中");
    assert.ok(!json.includes("CAND_SECRET"), "候选库密码不得出现在快照中");
    assert.equal(snap.sources[0].params.user, "ro_user");
    assert.equal(snap.sources[0].params.database, "order_db");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
