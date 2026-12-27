// 清理 lib 目录中的旧构建产物（含历史哈希 chunk），保证 lib/ 下永远只有 index.mjs / internal.mjs / client.js 三个确定文件。
import { rmSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const libDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib");
if (existsSync(libDir)) {
  for (const f of readdirSync(libDir)) rmSync(path.join(libDir, f), { recursive: true, force: true });
}
