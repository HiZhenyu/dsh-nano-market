// 可选重型组件按需加载与按需安装（统一铁律：不管什么可选组件，必要时才安装；默认不预装、绝不静默后台安装）。
// 安装位置：数说自己的数据目录下 <dataDir>/optional-deps（独立 node_modules，绝不改动插件包目录或宿主依赖树，装完立即生效、无需重启）。
// 安全约束：仅允许下方白名单中的固定包名与固定精确版本；npm 参数数组直传（不经 shell），--ignore-scripts 禁执行第三方安装脚本。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { DataVoiceError } from './types.js';

const execFileP = promisify(execFile);
const localRequire = createRequire(import.meta.url);

export interface OptionalDepSpec {
  key: 'xlsx' | 'mysql2' | 'hyparquet';
  pkg: string;
  /** 安装固定精确版本（与 package.json 移除的版本保持一致） */
  version: string;
  /** require 时的模块子路径（如 mysql2 需要 mysql2/promise） */
  moduleId: string;
  label: string;
  sizeHint: string;
}

export const OPTIONAL_DEPS: Record<string, OptionalDepSpec> = {
  xlsx: { key: 'xlsx', pkg: 'xlsx', version: '0.18.5', moduleId: 'xlsx', label: 'Excel 文件支持（.xlsx / .xls）', sizeHint: '约 7 MB' },
  mysql2: { key: 'mysql2', pkg: 'mysql2', version: '3.27.0', moduleId: 'mysql2/promise', label: 'MySQL 数据库连接器', sizeHint: '约 2 MB' },
  hyparquet: { key: 'hyparquet', pkg: 'hyparquet', version: '1.35.3', moduleId: 'hyparquet', label: 'Parquet 文件支持（.parquet）', sizeHint: '约 0.3 MB' },
};

let currentDataDir = path.join(os.homedir(), '.datavoice');
export function configureOptionalDeps(dataDir: string): void {
  if (dataDir && typeof dataDir === 'string' && dataDir.trim()) currentDataDir = dataDir;
}
export function optionalDepsDir(): string {
  return path.join(currentDataDir, 'optional-deps');
}

export function getOptionalDepSpec(key: string): OptionalDepSpec {
  const spec = OPTIONAL_DEPS[String(key || '')];
  if (!spec) throw new DataVoiceError('bad-params', '未知的可选组件标识: ' + String(key));
  return spec;
}

/** 供其它模块按说明文案提示用的组件信息 */
export function optionalDepMeta(key: string): { label: string; sizeHint: string } | null {
  const s = OPTIONAL_DEPS[key];
  return s ? { label: s.label, sizeHint: s.sizeHint } : null;
}

/** 构造 npm 安装参数数组（纯函数，供单测验证白名单与参数安全性） */
export function buildOptionalInstallArgs(key: string, targetDir?: string): string[] {
  const spec = getOptionalDepSpec(key);
  const dir = targetDir || optionalDepsDir();
  return [
    'install',
    '--prefix', dir,
    '--no-save',
    '--no-audit',
    '--no-fund',
    '--ignore-scripts',
    spec.pkg + '@' + spec.version,
  ];
}

/** 从两个允许的位置解析模块入口文件绝对路径：1) 插件常规依赖路径 2) 数说 optional-deps 目录 */
function resolveEntryFile(spec: OptionalDepSpec): string {
  // DATAVOICE_DISABLE_BUNDLED_OPT_DEPS=1 供测试模拟「用户未预装该可选组件」的干净环境（不改动磁盘 node_modules）
  if (process.env.DATAVOICE_DISABLE_BUNDLED_OPT_DEPS !== '1') {
    try { return localRequire.resolve(spec.moduleId); } catch { /* 未在插件 node_modules 中找到 */ }
  }
  try {
    const req2 = createRequire(path.join(optionalDepsDir(), 'package.json'));
    return req2.resolve(spec.moduleId);
  } catch { /* 未在 optional-deps 中找到 */ }
  throw new DataVoiceError(
    'optional-dep-missing',
    '[可选组件未安装:' + spec.key + '] ' + spec.label + '需安装 ' + spec.pkg + '@' + spec.version + '（' + spec.sizeHint + '）。仅在首次使用时安装一次，不使用则无需安装；点下方「立即安装」即可自动完成。'
  );
}

/** 同步加载可选 CJS 依赖（xlsx、mysql2/promise） */
export function loadOptionalSync(key: string): any {
  const spec = getOptionalDepSpec(key);
  const entry = resolveEntryFile(spec);
  const req = entry.startsWith(optionalDepsDir()) ? createRequire(path.join(optionalDepsDir(), 'package.json')) : localRequire;
  return req(entry);
}

/** 异步加载可选依赖（ESM 如 hyparquet 或 CJS 通用） */
export async function loadOptionalAsync(key: string): Promise<any> {
  const spec = getOptionalDepSpec(key);
  const entry = resolveEntryFile(spec);
  const mod: any = await import(pathToFileURL(entry).href);
  return mod && mod.default && !mod.asyncBufferFromFile && typeof mod.default === 'object' ? { ...mod.default, ...mod } : (mod && mod.default && typeof mod.read === 'function' ? mod.default : mod);
}

const installingMap = new Map<string, Promise<void>>();

export function isOptionalInstalling(key: string): boolean {
  return installingMap.has(key);
}

/** 用户点击确认后才执行：将白名单组件安装到 <dataDir>/optional-deps（并发去重，同一组件只装一次） */
export async function installOptionalDep(key: string): Promise<string> {
  const spec = getOptionalDepSpec(key);
  const exist = installingMap.get(key);
  if (exist) { await exist; return spec.label + ' 已安装'; }
  const dir = optionalDepsDir();
  const task = (async () => {
    fs.mkdirSync(dir, { recursive: true });
    const args = buildOptionalInstallArgs(key, dir);
    try {
      await execFileP('npm', args, { timeout: 150000, maxBuffer: 16 * 1024 * 1024 });
    } catch (e) {
      const msg = String((e as { stderr?: string; message?: string })?.stderr || (e as Error)?.message || e).replace(/\s+/g, ' ').trim().slice(0, 220);
      throw new DataVoiceError('optional-install-failed', '安装「' + spec.label + '」未完成：' + msg + '。你可以稍后重试，或在终端手动执行：npm install --prefix ' + dir + ' ' + spec.pkg + '@' + spec.version);
    }
    // 安装后立刻验证能加载，确保不是只建了目录没装上
    const entry = path.join(dir, 'node_modules', spec.pkg);
    if (!fs.existsSync(entry)) throw new DataVoiceError('optional-install-failed', '安装目录未生成 ' + spec.pkg + ' 文件，请重试');
    resolveEntryFile(spec);
  })();
  installingMap.set(key, task);
  try { await task; } finally { installingMap.delete(key); }
  return spec.label + ' 已安装（' + spec.pkg + '@' + spec.version + '）';
}
