/**
 * 编辑器冒烟共享库（2026-09-23 拆分，docs/21 报告落地）。
 *
 * editor-smoke.mjs（核心套件：A~J2 + N）与 editor-binding-smoke.mjs（绑定套件：
 * K~L3 + MCP 探针）共用：断言记账、条件轮询 waitFor、dev server 探活/自起、
 * Chrome 启动 + CDP 会话接线、起始场景真源推导。原来全部内联在单文件里，
 * 拆分后两侧各自 import，改帮助器只改一处。
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 探针启动测试场景时带上模式；同一服务也可以显式验收普通启动。 */
export function testSceneUrl(value, origin) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || (origin && url.origin !== origin)) return value;
  const mode = url.searchParams.get('runMode');
  if (mode === 'test' || mode === 'normal') return value;
  url.searchParams.set('runMode', 'test');
  return url.href;
}

/** 在页面内执行。一次读取比较同一个采样窗口中的画布计数和可见文字。 */
export function visibleEditorFps() {
  const output = document.getElementById('play-fps');
  const value = window.__editor?.fps?.();
  return Number.isFinite(value) && value > 0 && output?.checkVisibility({opacityProperty: true, visibilityProperty: true})
    && output.textContent === value.toFixed(1) + ' FPS' ? value : 0;
}

/** 在被测页内执行，返回实际绘制的面板边界；透明的 HUD 布局容器不占画面。 */
export function visibleGameHudRects() {
  const center = document.querySelector('#center');
  if (!center) return [];
  const hud = center.querySelector('.game-hud');
  const selectors = [
    hud?.querySelector('.hud-status') ? '.hud-status' : '.hud-life,.hud-wave,.hud-objective,.hud-help',
    '.hud-radar,.game-toolbar > button,.game-toolbar > details,.run-hud,.weapon-notice,.hud-dialog,.arena-skills',
    '.expedition-hud,.run-settlement,.game-touch-controls button',
    '#hud,#play-fps,#runtime-body-ik-panel,#runtime-motion-panel,#actor-hold-slot-panel,.animation-debug,#observation-camera-hint',
  ];
  const elements = [...document.querySelectorAll(selectors.join(','))];
  if (hud && getComputedStyle(hud, '::before').content === '""' && getComputedStyle(hud, '::before').display !== 'none') elements.push(center);
  return elements.filter(el => el.checkVisibility({ visibilityProperty: true })).map(el => {
    const { left, top, right, bottom } = el.getBoundingClientRect();
    return { className: el.className, id: el.id, left, top, right, bottom };
  }).filter(rect => rect.right > rect.left && rect.bottom > rect.top);
}

/**
 * 条件轮询（docs/21 §2.4）：条件成立立即返回，超时返回最后一次取值。
 * 取代按最慢机器取值的固定 sleep——快机器省 30~60% 等待，慢机器不会因
 * 固定值不够长而假失败。fn 抛异常按「未就绪」处理（页面上文还没到）。
 * @returns 条件成立时的真值，或超时的最后一次假值
 */
export async function waitFor(fn, { timeout = 15000, interval = 200, label = '' } = {}) {
  const t0 = Date.now();
  let last;
  for (;;) {
    try {
      last = await fn();
    } catch {
      last = false;
    }
    if (last) return last;
    if (Date.now() - t0 > timeout) {
      if (label !== '') console.log(`  （waitFor 超时 ${timeout}ms：${label}）`);
      return last;
    }
    await sleep(interval);
  }
}

// ---------------------------------------------------------------- 断言记账

export function createRecorder() {
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail });
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
  };
  const skip = (name, why) => {
    results.push({ name, skipped: true, detail: why });
    console.log(`  [SKIP] ${name} — ${why}`);
  };
  const summary = (consoleErrors, exceptions) => {
    const passed = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok && !r.skipped).length;
    const skipped = results.filter((r) => r.skipped).length;
    console.log(`\n${'='.repeat(60)}`);
    console.log(`断言：${passed} PASS / ${failed} FAIL / ${skipped} SKIP（共 ${results.length}）`);
    console.log(`CONSOLE ERRORS: ${consoleErrors.length}`);
    for (const e of consoleErrors.slice(0, 10)) console.log(`   ! ${e.slice(0, 200)}`);
    console.log(`EXCEPTIONS: ${exceptions.length}`);
    for (const e of exceptions.slice(0, 10)) console.log(`   ! ${e.slice(0, 200)}`);
    console.log('='.repeat(60));
    const ok = failed === 0 && consoleErrors.length === 0 && exceptions.length === 0;
    console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL');
    return ok ? 0 : 1;
  };
  return { results, check, skip, summary };
}

// ---------------------------------------------------------------- 参数

export function makeArgParser(argv) {
  const args = argv.slice(2);
  const arg = (name, dflt) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
  };
  const has = (name) => args.includes(`--${name}`);
  return { arg, has };
}

// ---------------------------------------------------------------- dev server

// HTTPS 是常态不是例外：本机 vite.config 检测到 Tailscale 证书会自动开 https，
// 此时 curl/http 探测返回 000，得忽略自签证书。用原生 http/https 而非 fetch(undici)：
// undici 在自签证书下 TLS 握手会挂。
// 不改变进程全局 TLS 设置；仅 probe 的 localhost 原生请求允许本地证书。

function aliveRaw(url, timeoutMs = 8000) {
  const lib = url.startsWith('https') ? https : http;
  return new Promise((resolve) => {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
    const req = lib.get(url, { rejectUnauthorized: !local, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode !== undefined && res.statusCode < 500);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

async function alive(url, timeoutMs = 8000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch {
    return aliveRaw(url, timeoutMs);
  }
}

async function probe(port) {
  for (const proto of ['https', 'http']) {
    const url = `${proto}://localhost:${port}/`;
    if (await alive(url)) return url;
  }
  return null;
}

/**
 * 探活 + 按需自起 dev server。@returns {server|null, url}——server 为 null
 * 表示复用已运行的实例（不负责关它）。
 */
export async function ensureServer(port, viteConfig) {
  const existing = await probe(port);
  if (existing !== null) {
    console.log(`dev server 已在 ${existing}（复用，不新建）`);
    return { server: null, url: existing };
  }
  console.log(`dev server 未起，启动 vite --config ${viteConfig}`);
  const server = spawn(
    process.execPath,
    [path.resolve('node_modules/vite/bin/vite.js'), '--config', viteConfig, '--port', String(port)],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  // vite 往 pipe 写带 ANSI 颜色码，会把 localhost:5188 拆成 localhost:\x1b[1m5188\x1b[22m
  let out = '';
  server.stdout.on('data', (b) => { out += String(b); });
  server.stderr.on('data', (b) => { out += String(b); });
  const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
  for (let i = 0; i < 90; i++) {
    await sleep(500);
    if (/Local:\s+https?:\/\/\S+/.test(stripAnsi(out)) || (await probe(port)) !== null) {
      const url = await probe(port);
      if (url !== null) return { server, url };
    }
  }
  server.kill();
  throw new Error('dev server 45s 未就绪');
}

// ---------------------------------------------------------------- CDP

export async function cdpTargets(cdpPort) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
      if (r.ok) return await r.json();
    } catch {
      /* 还没起来 */
    }
    await sleep(500);
  }
  throw new Error('Chrome 调试端口 20s 内未就绪');
}

export class Cdp {
  constructor(ws, sessionId, {timeoutMs=30000, testAppUrl}={}) {
    this.ws = ws;
    this.sessionId = sessionId;
    this.id = 0;
    this.pending = new Map();
    this.timeoutMs = timeoutMs;
    this.testAppOrigin = testAppUrl && new URL(testAppUrl).origin;
    this.consoleErrors = [];
    this.exceptions = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p !== undefined) {
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
        }
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        // GPU 错误每帧重复上报，按文本去重，否则真正的源头被冲掉
        const text = (msg.params.args ?? [])
          .map((a) => a.value ?? a.description ?? '')
          .join(' ');
        if (!this.consoleErrors.includes(text)) this.consoleErrors.push(text);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails ?? {};
        const text = d.exception?.description ?? d.text ?? 'unknown';
        if (!this.exceptions.includes(text)) this.exceptions.push(text);
      }
    });
    const disconnect=()=>{
      for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('CDP连接关闭'));}
      this.pending.clear();
    };
    ws.addEventListener('close',disconnect);
    ws.addEventListener('error',disconnect);
  }

  send(method, params = {}, sessionId = this.sessionId) {
    if (method === 'Page.navigate' && this.testAppOrigin) {
      params = { ...params, url: testSceneUrl(params.url, this.testAppOrigin) };
    }
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error(`CDP ${method} 超时（${this.timeoutMs}ms）`));},this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {this.ws.send(JSON.stringify({ id, method, params, sessionId }));}
      catch(error){clearTimeout(timer);this.pending.delete(id);reject(error);}
    });
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails !== undefined) {
      throw new Error('JS 异常: ' + JSON.stringify(r.exceptionDetails));
    }
    return r.result.value;
  }
}

/**
 * 构造既有 Chrome 参数；严格TLS调用显式关闭证书忽略。
 */
// 本机多显示器：headed 验证窗口默认固定到 Windows DISPLAY1（x=1920 起），
// 不覆盖用户在主屏（DISPLAY5, x=0）与 DISPLAY2（x=3840）上的工作。
export const DEFAULT_HEADED_WINDOW_POSITION='1920,80';

export function editorSessionFlags({cdpPort,headed,appUrl,windowSize='1280,800',windowPosition=null,userDataDir='.workbuddy/tmp/chrome-profile',ignoreCertificateErrors=appUrl.startsWith('https://')}) {
  // headless 没有可放置的窗口，显式坐标也不应产出位置 flag。
  const effectivePosition=headed?(windowPosition??DEFAULT_HEADED_WINDOW_POSITION):null;
  // 这四条 WebGPU flag 是一个整体，缺一条 requestAdapter() 就返回 null
  const flags = [
    '--enable-unsafe-webgpu',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${path.resolve(userDataDir)}`,
    `--window-size=${windowSize}`,
    // 显式传入的坐标优先，便于换屏或复跑指定位置。
    ...(effectivePosition ? [`--window-position=${effectivePosition}`] : []),
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (headed) {
    // 反遮挡三件套（Windows）：窗口被盖住时 Chrome 的原生遮挡追踪会冻结 RAF/渲染
    flags.push(
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    );
  } else {
    flags.unshift('--headless=new');
    flags.push('--enable-unsafe-swiftshader', '--use-webgpu-adapter=swiftshader', '--enable-features=Vulkan');
  }
  // 旧冒烟调用沿用原默认；严格 TLS 验证必须显式 false，不设置 Security bypass。
  if (ignoreCertificateErrors) flags.push('--ignore-certificate-errors');
  return flags;
}

export async function launchEditorSession({ chromePath, cdpPort, headed, appUrl, windowSize = '1280,800', windowPosition = null, grantClipboard = false, userDataDir='.workbuddy/tmp/chrome-profile', ignoreCertificateErrors=appUrl.startsWith('https://'), setupTimeoutMs=0, reuseBrowser=false, isolatedContext=reuseBrowser }) {
  if (reuseBrowser && !headed) throw Error('复用项目测试 Chrome 时须带 --headed');
  console.log(`${reuseBrowser ? '复用' : '启动'} ${headed ? 'headed' : 'headless'} Chrome（WebGPU）→ ${appUrl}`);
  const flags=reuseBrowser ? [] : editorSessionFlags({cdpPort,headed,appUrl,windowSize,windowPosition,userDataDir,ignoreCertificateErrors});
  const chrome = reuseBrowser ? null : spawn(chromePath, [...flags, 'about:blank'], { stdio: 'ignore' });
  let setupWs,setupTimer;
  try {
  if (chrome) await once(chrome, 'spawn');
  const connect=async()=>{
  const ver = await cdpTargets(cdpPort);
  const ws = new WebSocket(ver.webSocketDebuggerUrl);setupWs=ws;
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  const cdp = new Cdp(ws, undefined, { testAppUrl: appUrl });
  const target = { url: 'about:blank' };
  if (isolatedContext) {
    const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true });
    const [left, top] = (windowPosition ?? DEFAULT_HEADED_WINDOW_POSITION).split(',').map(Number);
    const [width, height] = windowSize.split(',').map(Number);
    Object.assign(target, { browserContextId, newWindow: true, left, top, width, height });
  }
  const { targetId } = await cdp.send('Target.createTarget', target);
  if (grantClipboard) {
    // 复制验收必须具备明确的读写授权；授权失败直接使本套件失败，不能静默跳过。
    await cdp.send('Browser.grantPermissions', {
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
      origin: new URL(appUrl).origin,
      browserContextId: target.browserContextId,
    });
  }
  cdp.sessionId = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return { chrome, cdp, ws, targetId, flags, browserContextId: target.browserContextId };
  };
  return await (setupTimeoutMs>0?Promise.race([connect(),new Promise((_,reject)=>{setupTimer=setTimeout(()=>reject(new Error('Chrome/CDP setup timeout')),setupTimeoutMs);})]):connect());
  } catch(error) { setupWs?.close();chrome?.kill();throw error; }
  finally { clearTimeout(setupTimer); }
}

/**
 * 编辑器状态归一（两套件共用）：清掉 chrome-profile 持久化 UI 残留（dock 挤压
 * 画布、收起态）、锁定 zh（标签断言按中文源文案写），reload 后等到 __editor 就绪。
 */
export async function waitForEditorReady(cdp, {timeout=60000,interval=200,afterTimeOrigin=null,expectedScene=null}={}) {
  let last,timer,stopped=false;
  try {
  const ready=await Promise.race([waitFor(async()=>{
    if(stopped)return true;
    last=await cdp.eval(`(()=>{
      const e=window.__editor,c=document.getElementById('gpu'),f=document.getElementById('fatal');
      const fatal=f&&getComputedStyle(f).display!=='none'?f.innerText:null;
      const source=e?.renderer.getSceneSource();
      let frames=0;try{frames=e?.fps?.()??0;}catch{/* 早期hook存在，主循环闭包尚未初始化 */}
      const requiresFps = new URLSearchParams(location.search).get('runMode') === 'test';
      const fpsReady = !requiresFps || frames > 0 && (${visibleEditorFps})();
      return {timeOrigin:performance.timeOrigin,url:location.href,fatal,source,fpsReady:!!fpsReady,
        pending:e?.renderer.pendingAssetCount,frames,
        assets:typeof e?.assets?.getState==='function',preview:typeof e?.preview?.getState==='function',
        width:c?.clientWidth??0,height:c?.clientHeight??0};
    })()`);
    if(afterTimeOrigin!==null&&last.timeOrigin===afterTimeOrigin)return false;
    if(expectedScene!==null&&!last.source?.url.endsWith(expectedScene)&&!last.fatal)return false;
    return last.fatal||last.source&&last.pending===0&&last.frames>0&&last.fpsReady&&last.assets&&last.preview&&last.width>0&&last.height>0;
  },{timeout,interval,label:'完整编辑器与场景首帧'}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(`编辑器未就绪（超时 ${timeout}ms）：${JSON.stringify(last)}`)),timeout);})]);
  if(!ready||last?.fatal)throw new Error(`编辑器未就绪：${JSON.stringify(last)}`);
  return last;
  } finally {stopped=true;clearTimeout(timer);}
}

export function isHardwareGpu(hardware) {
  return hardware?.secure===true&&hardware.info!==null&&hardware.info!==undefined&&hardware.fallback===false&&!/swiftshader|llvmpipe|software/i.test(JSON.stringify(hardware.info));
}

export async function reloadEditor(cdp) {
  const previous=await cdp.eval('({time:performance.timeOrigin,scene:window.__editor?.renderer.getSceneSource()?.url??null})');
  await cdp.send('Page.reload');
  return waitForEditorReady(cdp,{afterTimeOrigin:previous.time,expectedScene:previous.scene});
}

export async function normalizeEditorState(cdp) {
  await cdp.eval(`(() => {
    localStorage.removeItem('zh.ui.dockH');
    localStorage.removeItem('zh.ui.assets.collapsed');
    localStorage.setItem('zh.ui.lang', 'zh');
    return true;
  })()`);
  return reloadEditor(cdp);
}

// ---------------------------------------------------------------- 真源推导（B2 / H / J2 共用）

/**
 * 从**项目文件 + 起始场景**推导「应该看到什么」（防门禁长期红灯的关键设计，
 * docs/21 §六：不得硬编码期望值）。口径与 instantiateScene 对齐。
 */
export function readStartSceneExpectation() {
  const proj = JSON.parse(fs.readFileSync(path.resolve('aether.project.json'), 'utf8'));
  const rawIndex = proj.startIndex;
  const index = typeof rawIndex === 'number' ? rawIndex : 0;
  const start = proj.scenes[index];
  if (start === undefined || typeof start.path !== 'string') {
    throw new Error(`aether.project.json 的 scenes[${index}] 不可用（startIndex=${String(rawIndex)}）`);
  }
  return readSceneExpectation(start.path);
}

export function readSceneExpectation(scenePath) {
  const doc = JSON.parse(fs.readFileSync(path.resolve(scenePath), 'utf8'));
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const visibleChain = (n) => {
    let cur = n;
    for (let d = 0; cur && d < 64; d++) {
      if (cur.visible === false) return false;
      cur = cur.parent ? byId.get(cur.parent) : null;
    }
    return true;
  };
  const compOf = (n) => n.components.find((c) => c.kind === 'MeshRenderer');
  const nodes = doc.nodes.filter(
    (n) =>
      n.components.some((c) => c.kind === 'MeshRenderer' && c.enabled !== false) &&
      visibleChain(n) &&
      // asset 来源的 MeshRenderer 装载期用占位几何顶住、随后补载真 GLB，
      // 渲染器里它和 builtin 一样是渲染物体 —— truth 集必须包含（PR#16 review：
      // 排除后掩体资产会让物体数期望 13 vs 实际 19，B2 假红）
      (compOf(n).source?.type === 'builtin' || compOf(n).source?.type === 'asset'),
  );
  const background = nodes.filter((n) => compOf(n).background === true).map((n) => n.name);
  return {
    path: scenePath,
    nodes:nodes.map(n=>({id:n.id,name:n.name,category:n.category??'道具',pickable:n.pickable??false,background:compOf(n).background===true})),
    objects: nodes.length,
    hierarchy: nodes.length - background.length,
    names: nodes.map((n) => n.name),
    background,
    category: Object.fromEntries(nodes.map((n) => [n.name, n.category ?? '道具'])),
    pickable: Object.fromEntries(nodes.map((n) => [n.name, n.pickable ?? false])),
    // 功能体期望：场景文档里的 SpawnPoint 组件数（层级 ✦ 行数按它断言）
    spawnPoints: doc.nodes.filter((n) => n.components.some((c) => c.kind === 'SpawnPoint')).length,
  };
}

/** 选已交接且带元数据的H-01家族，不能把无sidecar源模当作可加载运行资产。 */
export function readLodSmokeFixture() {
  const manifest=JSON.parse(fs.readFileSync('assets/_data/asset-manifest.json','utf8'));
  const family=manifest.characters.find(c=>c.id==='H-01')?.lods;
  if(!Array.isArray(family))throw new Error('LOD冒烟夹具缺少H-01家族');
  const ready=family.map((lod,index)=>({...lod,index,path:`assets/${lod.file}`}))
    .filter(lod=>fs.existsSync(lod.path)&&fs.existsSync(lod.path+'.meta.json')&&Number.isFinite(lod.tris));
  const sorted=ready.toSorted((a,b)=>a.tris-b.tris),low=sorted[0],high=sorted.at(-1);
  if(!low||!high||high.tris<=low.tris*2)throw new Error('LOD冒烟需要有元数据且面数明显不同的两档');
  return {low,high};
}
