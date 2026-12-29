import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function loadPureFacetHelpers() {
  const src = fs.readFileSync(path.join(rootDir, "client-src", "client.js"), "utf8");
  const a = src.indexOf("/* PURE_FACET_UTILS_START */");
  const b = src.indexOf("/* PURE_FACET_UTILS_END */");
  assert.ok(a >= 0 && b > a, "纯函数标记块存在");
  const block = src.slice(a, b);
  const ctx = {};
  vm.runInNewContext(block + "\nthis.__api = { FACET_TAG_GROUPS, classifyTagGroupKey, sortFacetItems };", ctx);
  return {
    FACET_TAG_GROUPS: JSON.parse(JSON.stringify(ctx.__api.FACET_TAG_GROUPS)),
    classifyTagGroupKey: ctx.__api.classifyTagGroupKey,
    sortFacetItems: (arr, cfg) => JSON.parse(JSON.stringify(ctx.__api.sortFacetItems(arr, cfg))),
  };
}

test("标签首字分组：数字、字母、汉字三分组顺序固定，兼容全角数字与全角字母，符号兜底进其它", () => {
  const { FACET_TAG_GROUPS, classifyTagGroupKey } = loadPureFacetHelpers();
  assert.deepEqual(FACET_TAG_GROUPS.slice(0, 3).map((g) => g.key), ["num", "alpha", "cjk"], "前三组必须按数字→字母→汉字顺序");
  assert.equal(FACET_TAG_GROUPS[0].label, "数字开头");
  assert.equal(FACET_TAG_GROUPS[1].label, "字母开头");
  assert.equal(FACET_TAG_GROUPS[2].label, "汉字开头");
  assert.equal(classifyTagGroupKey("2024大促"), "num");
  assert.equal(classifyTagGroupKey("  9 折"), "num");
  assert.equal(classifyTagGroupKey("９折"), "num", "全角数字归数字组");
  assert.equal(classifyTagGroupKey("CRM"), "alpha");
  assert.equal(classifyTagGroupKey("google"), "alpha");
  assert.equal(classifyTagGroupKey("Ａ测试"), "alpha", "全角字母归字母组");
  assert.equal(classifyTagGroupKey("电商零售"), "cjk");
  assert.equal(classifyTagGroupKey("社交舆情"), "cjk");
  assert.equal(classifyTagGroupKey("🌷花卉"), "other");
  assert.equal(classifyTagGroupKey("#标签"), "other");
});

test("分类排序：支持名称正序/倒序与数据量正序/倒序，数量相同时按名称稳定排列", () => {
  const { sortFacetItems } = loadPureFacetHelpers();
  const base = [
    { label: "PostgreSQL", count: 2 },
    { label: "SQLite", count: 1 },
    { label: "本地文件 / 目录", count: 3 },
    { label: "MySQL", count: 2 },
  ];
  const na = sortFacetItems(base, { by: "name", dir: "asc" }).map((x) => x.label);
  const nd = sortFacetItems(base, { by: "name", dir: "desc" }).map((x) => x.label);
  assert.deepEqual(na, sortFacetItems(na.map((label) => ({ label, count: 1 })), { by: "name", dir: "asc" }).map((x) => x.label));
  assert.deepEqual(nd, na.slice().reverse(), "名称倒序应等于正序反转");
  const cd = sortFacetItems(base, { by: "count", dir: "desc" }).map((x) => x.label + ":" + x.count);
  assert.deepEqual(cd[0], "本地文件 / 目录:3", "数量倒序第一个必须是数量最多的");
  assert.deepEqual(cd.slice(1), ["MySQL:2", "PostgreSQL:2", "SQLite:1"], "数量相同按名称升序稳定排");
  const ca = sortFacetItems(base, { by: "count", dir: "asc" }).map((x) => x.count);
  assert.deepEqual(ca, [1, 2, 2, 3], "数量正序应为递增 1,2,2,3");
  assert.equal(base[0].label, "PostgreSQL", "原数组不被原地修改");
});
