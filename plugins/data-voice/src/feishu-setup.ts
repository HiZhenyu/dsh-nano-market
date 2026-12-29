// 面板内一站式飞书接入引导（状态机跑在宿主，快照下发状态给面板渲染）：
//   check       检测 lark-cli 安装与授权状态（user/bot）
//   install-cli 一键安装 lark-cli（npm 国内镜像优先，失败回退默认源），装完自动进入用户授权
//   auth        发起飞书用户 device 授权（生成二维码 data URI + 授权链接），宿主后台自动 --device-code 轮询完成登录，
//               登录成功自动续跑挂起动作（重新解析链接 URL / 新建飞书多维表格）——全程无需用户回对话找 agent
//   config-init 未绑定应用时一键创建/绑定飞书应用（lark-cli config init --new），完成后自动进入用户授权
//   create-base 直接帮用户新建一个飞书多维表格（落在用户自己的云空间），返回新链接与标题回填表单
import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { findCli, resolveLinkInfo, type LinkResolution } from './adapters/remote-links.js';

const execFileP = promisify(execFile);

export interface FeishuSetupState {
  status: 'idle' | 'checking' | 'need-cli' | 'installing-cli' | 'need-app-config' | 'config-init' | 'need-user-auth' | 'authorizing' | 'ready' | 'creating' | 'error';
  message: string;
  detail?: string;
  verificationUrl?: string;
  qrDataUrl?: string;
  /** 刚新建好的飞书表格链接（面板自动填入 url 字段） */
  createdUrl?: string;
  appId?: string;
  scopeApplyUrl?: string;
  updatedAt: string;
}

interface Deps {
  dataDir: string;
  publish: (s: FeishuSetupState) => Promise<void>;
  onResolvedLink: (r: LinkResolution) => Promise<void>;
  onAuthorized?: () => Promise<void>; // 用户授权成功后回调：自动重试此前探表失败的数据源
}

export function createFeishuSetup(deps: Deps) {
  let state: FeishuSetupState = { status: 'idle', message: '', updatedAt: new Date().toISOString() };
  let authGen = 0; // 防止旧的 device 轮询覆盖新状态
  let pendingAfterAuth: { kind: 'resolve-link'; url: string } | { kind: 'create-base'; name?: string } | null = null;

  const setState = async (patch: Partial<FeishuSetupState>) => {
    state = { ...state, ...patch, updatedAt: new Date().toISOString() };
    await deps.publish(state);
  };

  const larkBin = () => findCli('lark-cli', 'DATAVOICE_LARK_CLI');

  const runJson = async (args: string[], timeoutMs = 30000): Promise<any> => {
    const bin = larkBin();
    if (!bin) throw new Error('lark-cli 未安装');
    try {
      const { stdout } = await execFileP(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (e) {
      const ex = e as { stdout?: string; stderr?: string; message?: string };
      if (ex.stdout) { try { return JSON.parse(ex.stdout); } catch { } }
      throw new Error(String(ex.stderr || ex.message || e).slice(0, 200));
    }
  };

  const makeQrDataUrl = async (url: string): Promise<string | undefined> => {
    const bin = larkBin();
    if (!bin) return undefined;
    try {
      const file = 'lark-auth-qr.png';
      await execFileP(bin, ['auth', 'qrcode', url, '--output', file], { cwd: deps.dataDir, timeout: 15000 });
      const buf = await readFile(path.join(deps.dataDir, file));
      return 'data:image/png;base64,' + buf.toString('base64');
    } catch { return undefined; }
  };

  const check = async (force = false): Promise<void> => {
    if (!force && (state.status === 'authorizing' || state.status === 'installing-cli' || state.status === 'config-init')) return; // 不覆盖进行中的授权/安装
    const bin = larkBin();
    if (!bin) { await setState({ status: 'need-cli', message: '本机还没有 lark-cli（飞书官方命令行工具）', detail: '点击下方「一键安装」，装好后会自动进入飞书授权' }); return; }
    try {
      const s = await runJson(['auth', 'status'], 15000);
      const userReady = !!(s?.identities?.user?.available);
      const botReady = !!(s?.identities?.bot?.available);
      const appId = s?.appId || '';
      const scopeApplyUrl = appId ? ('https://open.feishu.cn/page/scope-apply?clientID=' + encodeURIComponent(appId) + '&scopes=' + encodeURIComponent('sheets:spreadsheet:read,sheets:spreadsheet:readonly,bitable:app:readonly,wiki:wiki:readonly,drive:drive:readonly')) : '';
      state.appId = appId;
      state.scopeApplyUrl = scopeApplyUrl;
      if (userReady) {
        await setState({ status: 'ready', message: '飞书已授权登录，可直接读取你有权限的表格', qrDataUrl: undefined, verificationUrl: undefined, detail: undefined });
      } else if (!appId && !botReady) {
        await setState({ status: 'need-app-config', message: 'lark-cli 尚未绑定飞书应用', detail: '点击「一键配置飞书应用」自动创建并绑定，无需手动填写密钥' });
      } else {
        await setState({ status: 'need-user-auth', message: '飞书个人身份未登录（授权后可读取你的知识库与个人表格）', qrDataUrl: undefined, verificationUrl: undefined, detail: botReady ? '机器人身份已就绪；若文档已分享给机器人也可直接读取' : undefined });
      }
    } catch (e) {
      await setState({ status: 'need-app-config', message: '飞书应用配置尚未完成', detail: '点击「一键配置飞书应用」自动完成，或在文档里授权后重试' });
    }
  };

  const runAuthFlow = async () => {
    const myGen = ++authGen;
    await setState({ status: 'authorizing', message: '正在准备授权二维码…', detail: undefined, qrDataUrl: undefined });
    let j: any;
    try {
      j = await runJson(['auth', 'login', '--scope', 'wiki:wiki:readonly sheets:spreadsheet:read sheets:spreadsheet:readonly bitable:app:readonly drive:drive:readonly', '--no-wait', '--json'], 25000);
    } catch (e) {
      await setState({ status: 'need-app-config', message: '发起飞书授权失败：需要先完成飞书应用配置', detail: String((e as Error).message || e).slice(0, 160) });
      return;
    }
    if (myGen !== authGen) return;
    if (!j || !j.verification_url || !j.device_code) {
      await setState({ status: 'need-app-config', message: '飞书授权服务暂不可用（可能未配置应用）', detail: String(j?.error?.message || '').slice(0, 140) });
      return;
    }
    const verificationUrl = String(j.verification_url);
    const deviceCode = String(j.device_code);
    const expiresIn = Number(j.expires_in || 600);
    const qrDataUrl = await makeQrDataUrl(verificationUrl);
    await setState({
      status: 'authorizing',
      message: '请用飞书 App 扫码，或在浏览器中打开授权页确认',
      detail: '授权完成后本页会自动识别文档并填入标题，无需再告诉我',
      verificationUrl, qrDataUrl,
    });
    // 宿主后台自动 --device-code 轮询（阻塞直到用户授权或过期；UI 已实时展示二维码，用户能立即看到）
    void (async () => {
      try {
        const r = await runJson(['auth', 'login', '--device-code', deviceCode, '--json'], (expiresIn + 30) * 1000);
        if (myGen !== authGen) return;
        if (r && r.ok === false) throw new Error(String(r.error?.message || '授权未完成'));
        await setState({ status: 'checking', message: '授权成功！正在为你读取所有表…', qrDataUrl: undefined, verificationUrl: undefined });
        await check(true);
        if (deps.onAuthorized) { try { await deps.onAuthorized(); } catch { /* best effort */ } }
        // 续跑授权前的挂起意图（读链接 / 新建表）
        const pending = pendingAfterAuth;
        pendingAfterAuth = null;
        if (pending && pending.kind === 'resolve-link') {
          const res = await resolveLinkInfo(pending.url);
          await deps.onResolvedLink(res);
        } else if (pending && pending.kind === 'create-base') {
          await createBase(pending.name);
        }
      } catch (e) {
        if (myGen !== authGen) return;
        await setState({ status: 'need-user-auth', message: '授权未完成或二维码已过期', detail: '点击下方「重新授权」获取新的二维码' });
      }
    })();
  };

  const installCli = async () => {
    ++authGen; // 取消旧授权轮询状态影响
    await setState({ status: 'installing-cli', message: '正在安装 lark-cli…', detail: '从国内 npm 镜像下载安装，通常 10~30 秒，装完自动进入授权' });
    const npmBin = findCli('npm') || 'npm';
    try {
      await execFileP(npmBin, ['install', '-g', 'lark-cli', '--registry=https://registry.npmmirror.com'], { timeout: 300000, maxBuffer: 16 * 1024 * 1024 });
    } catch {
      try {
        await setState({ status: 'installing-cli', message: '镜像源较慢，切换官方源继续安装 lark-cli…' });
        await execFileP(npmBin, ['install', '-g', 'lark-cli'], { timeout: 300000, maxBuffer: 16 * 1024 * 1024 });
      } catch (e) {
        await setState({ status: 'error', message: 'lark-cli 自动安装未完成', detail: String((e as Error).message || e).slice(0, 180) + '；也可手动执行 npm i -g lark-cli 后点下方重试' });
        return;
      }
    }
    await setState({ status: 'checking', message: 'lark-cli 安装完成，正在检查飞书配置…' });
    await check(true);
    // 装完自动接着拉起用户授权（零额外步骤）
    if (state.status === 'need-user-auth' || state.status === 'ready') await runAuthFlow();
  };

  const configInit = async () => {
    const myGen = ++authGen;
    const bin = larkBin();
    if (!bin) { await check(); return; }
    await setState({ status: 'config-init', message: '正在为你创建并绑定飞书应用…', detail: '下方按钮/二维码打开后按提示确认即可，完成后自动进入登录授权' });
    await new Promise<void>((resolve) => {
      const child = spawn(bin, ['config', 'init', '--new'], { cwd: deps.dataDir });
      let buf = '';
      let pushedUrl = false;
      const onChunk = (d: Buffer) => {
        buf += d.toString('utf8');
        if (pushedUrl) return;
        const m = buf.match(/https?:\/\/[^\s"'<>）)]+/);
        if (m && (m[0].includes('feishu') || m[0].includes('larksuite') || m[0].includes('open'))) {
          pushedUrl = true;
          const u = m[0];
          void makeQrDataUrl(u).then((qr) => setState({ status: 'config-init', message: '请打开链接完成飞书应用创建与授权', detail: '完成后会自动继续，无需回来通知', verificationUrl: u, qrDataUrl: qr }));
        }
      };
      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);
      const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { } resolve(); }, 300000);
      child.on('close', () => { clearTimeout(timer); resolve(); });
      child.on('error', () => { clearTimeout(timer); resolve(); });
    });
    if (myGen !== authGen) return;
    await check();
    if (state.status === 'need-user-auth') await runAuthFlow();
  };

  const createBase = async (nameHint?: string): Promise<void> => {
    // 未登录则先走授权，授权成功后自动回来建表
    await check(true);
    if (state.status !== 'ready') {
      pendingAfterAuth = { kind: 'create-base', name: nameHint };
      if (state.status === 'need-user-auth') await runAuthFlow();
      else if (state.status === 'need-app-config') await configInit();
      return;
    }
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const name = (nameHint && nameHint.trim()) || ('数说数据表 ' + (now.getMonth() + 1) + '-' + now.getDate() + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes()));
    await setState({ status: 'creating', message: '正在为你新建飞书多维表格《' + name + '》…' });
    const fields = JSON.stringify([{ name: '标题', type: 'text' }, { name: '分类', type: 'text' }, { name: '数值', type: 'number' }]);
    try {
      const bin = larkBin()!;
      const args = ['base', '+base-create', '--name', name, '--table-name', '数据表', '--fields', fields, '--as', 'user', '--format', 'json'];
      let r: any;
      try {
        const { stdout } = await execFileP(bin, args, { timeout: 45000, maxBuffer: 16 * 1024 * 1024 });
        r = JSON.parse(stdout);
      } catch (e) {
        const ex = e as { stdout?: string };
        if (ex.stdout) { try { r = JSON.parse(ex.stdout); } catch { r = null; } }
        if (!r) throw e;
      }
      if (r && r.ok === false) throw new Error(String(r.error?.message || '创建失败').slice(0, 160));
      // 兼容多种返回结构提取 app_token 与 url
      const findKey = (obj: any, keys: string[], depth = 0): string => {
        if (!obj || typeof obj !== 'object' || depth > 5) return '';
        for (const k of keys) if (typeof obj[k] === 'string' && obj[k]) return obj[k];
        for (const v of Object.values(obj)) { const f = findKey(v, keys, depth + 1); if (f) return f; }
        return '';
      };
      const appToken = findKey(r, ['app_token', 'appToken', 'base_token']);
      let url = findKey(r, ['url', 'app_url']);
      if (!url || !url.startsWith('http')) url = appToken ? ('https://my.feishu.cn/base/' + appToken) : '';
      if (!url) throw new Error('已创建但未解析到新表格链接');
      await setState({ status: 'ready', message: '已为你创建飞书多维表格《' + name + '》', createdUrl: url });
      const res: LinkResolution = {
        url, ok: true, created: true, kind: 'lark-base', title: name, typeLabel: '飞书多维表格',
        tableCount: 1, previewTables: ['数据表'], appToken,
      };
      await deps.onResolvedLink(res);
    } catch (e) {
      await setState({ status: 'need-user-auth', message: '新建飞书表格暂未完成（飞书写权限需在授权页确认）', detail: String((e as Error).message || e).slice(0, 140) });
    }
  };

  const handle = async (action: string, param: string): Promise<void> => {
    if (action === 'check') { await check(true); return; }
    if (action === 'install-cli') { await installCli(); return; }
    if (action === 'auth') {
      if (param) pendingAfterAuth = { kind: 'resolve-link', url: param };
      await runAuthFlow();
      return;
    }
    if (action === 'config-init') { await configInit(); return; }
    if (action === 'create-base') { await createBase(param || undefined); return; }
  };

  return { handle, check, getState: () => state };
}
