// Build the DSH browser module for the data-voice sidebar panel and @ composer dock.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";

const body = readFileSync(new URL("../client-src/client.js", import.meta.url), "utf8");
const { name } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const out = `window.__ModuleLoader__.load({
\tid: ${JSON.stringify(name)},
\tfactory: (require) => {
\t\tvar module = { exports: {} };
\t\tvar exports = module.exports;
\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
\t\tconst React = require("react");
\t\t${body}
\t\texports.apply = apply;
\t\texports.inject = inject;
\t\treturn module.exports;
\t}
});
`;
// 语法门禁：client-src 是纯 JS（tsc 不检查），写盘前必须能编译成合法 Script（2026-12-26 裸 CSS 混进数组导致整批模块 SyntaxError 的教训）
new vm.Script(out, { filename: "lib/client.js" });
mkdirSync(new URL("../lib", import.meta.url), { recursive: true });
writeFileSync(new URL("../lib/client.js", import.meta.url), out);
console.log("lib/client.js written (" + out.length + " bytes)");
