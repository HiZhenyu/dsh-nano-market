// 基于系统 curl 的可靠 HTTPS JSON 传输：配置经 stdin（--config -）传入，secret/body 不暴露给 ps argv；
// 自动使用环境代理（HTTPS_PROXY）并内置 --retry 抗本地代理偶发抖动。
import { spawn } from "node:child_process";
import { DataVoiceError } from "./types.js";

function cfgEscape(v: string): string {
  return v.split("\\").join("\\\\").split('"').join('\\"').split("\r").join("").split("\n").join("\\n");
}

export interface CurlJsonResult { status: number; data: any }

export async function curlJson(method: string, url: string, opts?: { headers?: Record<string, string>; body?: unknown; timeoutSec?: number }): Promise<CurlJsonResult> {
  const lines: string[] = [];
  lines.push('url = "' + cfgEscape(url) + '"');
  lines.push('request = "' + method.toUpperCase() + '"');
  const hasCT = !!(opts && opts.headers && Object.keys(opts.headers).some((k) => k.toLowerCase() === "content-type"));
  if (!hasCT) lines.push('header = "Content-Type: application/json; charset=utf-8"');
  if (opts && opts.headers) for (const [k, v] of Object.entries(opts.headers)) lines.push('header = "' + cfgEscape(k + ": " + v) + '"');
  if (opts && opts.body !== undefined) {
    const bodyStr = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    lines.push('data = "' + cfgEscape(bodyStr) + '"');
  }
  const conf = lines.join("\n") + "\n";

  const raw = await new Promise<string>((resolve, reject) => {
    const child = spawn("curl", ["--config", "-", "--silent", "--show-error", "--location", "--retry", "2", "--retry-all-errors", "--max-time", String((opts && opts.timeoutSec) || 25), "--write-out", "\n__HTTP_STATUS__%{http_code}"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = ""; const errChunks: Buffer[] = [];
    child.stdout.on("data", (d) => { out += d.toString("utf8"); });
    child.stderr.on("data", (d) => { errChunks.push(Buffer.from(d)); });
    child.on("error", (e) => reject(new DataVoiceError("http-transport", "curl 启动失败: " + e.message)));
    child.on("close", (code) => {
      if (code !== 0) reject(new DataVoiceError("http-transport", "HTTPS 请求失败: " + Buffer.concat(errChunks).toString("utf8").slice(0, 160)));
      else resolve(out);
    });
    child.stdin.write(conf); child.stdin.end();
  });
  const marker = "__HTTP_STATUS__";
  const idx = raw.lastIndexOf(marker);
  const body = idx >= 0 ? raw.slice(0, Math.max(0, idx - 1)) : raw;
  const status = idx >= 0 ? Number(raw.slice(idx + marker.length).trim()) : 0;
  let data: any = body;
  try { data = JSON.parse(body); } catch { }
  return { status, data };
}
