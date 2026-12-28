import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function loadLayout() {
  const src = fs.readFileSync(path.join(rootDir, "client-src", "client.js"), "utf8");
  const a = src.indexOf("/* PURE_FACET_UTILS_START */");
  const b = src.indexOf("/* PURE_FACET_UTILS_END */");
  const ctx = {};
  vm.runInNewContext(src.slice(a, b) + "\nthis.__fn = computeBrowseLayout;", ctx);
  return (w, pref) => JSON.parse(JSON.stringify(ctx.__fn(w, pref)));
}

test("自适应列宽：大屏尊重用户拖宽偏好，不干预", () => {
  const layout = loadLayout();
  const r = layout(1500, { facet: 230, src: 360, tbl: 330 });
  assert.equal(r.showFacet, true);
  assert.equal(r.facet, 230);
  assert.equal(r.src, 360);
  assert.equal(r.tbl, 330);
  assert.ok(r.detailW >= 380 && r.tooNarrow === false);
});

test("自适应列宽：小窗口拖宽三栏后自动收缩左栏，详情区保底 ≥380px 不被挤扁", () => {
  const layout = loadLayout();
  // 用户截图复现：容器宽约 1180px，左三栏拖到 205/300/330（合计 835px 原本会把详情挤到 ~300px）
  const r = layout(1180, { facet: 205, src: 300, tbl: 330 });
  assert.equal(r.showFacet, true);
  assert.ok(r.detailW >= 380, "详情区至少保留 380px，实际 " + r.detailW);
  assert.ok(r.facet >= 128 && r.facet <= 205, "facet 在最小值与原偏好间收缩");
  assert.ok(r.src >= 196 && r.src <= 300, "src 在最小值与原偏好间收缩");
  assert.ok(r.tbl >= 180 && r.tbl <= 330, "tbl 在最小值与原偏好间收缩");
  assert.ok(r.facet + r.src + r.tbl <= 1180 - 380 - 39 + 1, "左栏总宽不超出详情保底预算");
  assert.ok(r.maxes.tbl >= r.tbl && r.maxes.src >= r.src, "拖拽条 max 不小于当前有效宽");
});

test("自适应列宽：中等宽度自动收起分类筛选列让位给详情，详情仍 ≥380px", () => {
  const layout = loadLayout();
  const r = layout(980, { facet: 200, src: 320, tbl: 320 });
  assert.equal(r.showFacet, false, "小于 1060px 自动隐藏分类筛选列");
  assert.equal(r.facet, 0);
  assert.ok(r.detailW >= 380, "详情区保底 380px，实际 " + r.detailW);
  assert.ok(r.src >= 196 && r.tbl >= 180);
});

test("自适应列宽：极端窄面板开启横向滚动而不把任何栏压到最小值以下", () => {
  const layout = loadLayout();
  const r = layout(700, { facet: 200, src: 300, tbl: 330 });
  assert.equal(r.tooNarrow, true);
  assert.ok(r.src >= 196 && r.tbl >= 180 && r.detailW >= 380);
});
