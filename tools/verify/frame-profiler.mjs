// Developer CLI: records the normal authored Play path in an isolated, real-GPU tab.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { waitFor, waitForEditorReady, isHardwareGpu, ensureServer, launchEditorSession, DEFAULT_HEADED_WINDOW_POSITION } from './editor-smoke-lib.mjs';
import { crowdPerformanceBootstrap, installCrowdPerformance } from './crowd-performance-page.mjs';
import { installFrameProfilerGpu } from './frame-profiler-page.mjs';
import { CPU_SAMPLE_INTERVAL_US, calibratedOrigin, locateProfileNodes, joinProfile, compareGpuTarget } from './frame-profiler-model.mjs';
import { renderFrameProfiler } from './frame-profiler-report.mjs';

const stormgate = 'assets/scenes/act1/stormgate-horde.scene.json';
const argv = process.argv.slice(2);
if (argv[0] === '--') argv.shift();
const { values: opt } = parseArgs({ args: argv, options: {
  help: { type: 'boolean' }, scene: { type: 'string', default: stormgate }, seconds: { type: 'string', default: '6' },
  out: { type: 'string' }, port: { type: 'string' }, url: { type: 'string' }, chrome: { type: 'string' },
  target: { type: 'string' }, manual: { type: 'boolean' }, 'window-position': { type: 'string' },
} });
if (opt.help) {
  console.log('pnpm run verify:frame-profiler [--scene assets/scenes/...scene.json] [--seconds 6] [--out 目录] [--manual] [--target 目标键]\n可选已授权的项目测试 Chrome：--port 9473；其他浏览器/地址可用 --chrome、--url。--manual 前台 F8 开始/结束。');
  process.exit(0);
}
const seconds = Number(opt.seconds), explicitPort = opt.port === undefined ? null : Number(opt.port);
const position = opt['window-position'] ?? DEFAULT_HEADED_WINDOW_POSITION;
if (!(seconds >= 1 && seconds <= 30) || explicitPort !== null && (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535) ||
    !/^-?\d+,-?\d+$/.test(position) || opt.target === '') throw Error('指定 1–30 秒、有效的本地 CDP 端口和 x,y 窗口位置');
const output = resolve(opt.out ?? '.workbuddy/tmp/frame-profile-' + new Date().toISOString().replace(/[:.]/g, '-'));
const project = JSON.parse(await readFile('aether.project.json', 'utf8'));
if (!project.scenes.some(scene => scene.path === opt.scene)) throw Error('场景未在 aether.project.json 登记：' + opt.scene);
const source = await readFile(opt.scene);
const auto = JSON.parse(source).nodes.some(n => n.components.some(c => c.kind === 'RunRules' && c.enabled && c.arena?.autoDemonstrate));
const data = { version: 1, recordedAt: new Date().toISOString(), revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  scene: opt.scene, sceneHash: createHash('sha256').update(source).digest('hex'), seconds, manual: !!opt.manual, target: opt.target ?? null,
  options: { url: opt.url ?? null, port: explicitPort, chrome: opt.chrome ?? null, position }, sections: [] };

const ephemeralPort = () => new Promise((ok, fail) => {
  const server = createServer().once('error', fail).listen(0, '127.0.0.1', () => {
    const { port } = server.address(); server.close(err => err ? fail(err) : ok(port));
  });
});
const evalCall = (cdp, fn, ...args) => cdp.eval('(' + fn + ')(...' + JSON.stringify(args) + ')');

function checkProjectChromeProfile() {
  if (process.platform !== 'win32') return;
  const profilePath = resolve('.workbuddy/tmp/chrome-profile').toLowerCase().replaceAll('\\', '/');
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe'\" | ForEach-Object CommandLine"], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (raw.toLowerCase().replaceAll('\\', '/').includes(profilePath)) {
    throw Error('项目测试 Chrome profile 已被占用；用 --port 指定已授权的有界面项目测试 Chrome，或待其结束后再试。');
  }
}

function installProfilerControl() {
  const perf = window.__crowdPerf;
  let arm, end, timer, panel;
  const show = text => {
    if (!panel) {
      panel = document.createElement('output');
      panel.style.cssText = 'position:fixed;top:44px;left:12px;z-index:10000;background:#171d27;color:#fff;padding:6px 10px;font:14px system-ui;pointer-events:none;border-radius:5px';
      document.body.append(panel);
    }
    panel.textContent = text;
  };
  const key = event => {
    if (event.code !== 'F8' || event.repeat || !(end || arm)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (end) end(); else arm();
  };
  window.addEventListener('keydown', key, true);
  perf.restores.push(() => { window.removeEventListener('keydown', key, true); panel?.remove(); clearTimeout(timer); });
  perf.arm = name => new Promise(resolve => {
    show(name + '｜F8 开始（可等待 90 秒）');
    timer = setTimeout(() => { arm = null; resolve(false); }, 90000);
    arm = () => { arm = null; clearTimeout(timer); show(name + '｜正在启动…'); resolve(true); };
  });
  perf.record = (seconds, manual, target, name) => new Promise(resolve => {
    perf.frameProfiler.configure(target);
    perf.begin();
    show(name + (manual ? '｜录制中 · F8 停止' : '｜录制中'));
    const finish = () => {
      end = null; clearTimeout(timer);
      perf.end(); show(name + '｜录制结束，整理数据…'); resolve(true);
    };
    if (manual) end = finish;
    timer = setTimeout(finish, seconds * 1000);
  });
}

async function clock(cdp) {
  const before = await cdp.eval('[performance.now(),performance.timeOrigin]');
  const { metrics } = await cdp.send('Performance.getMetrics');
  const after = await cdp.eval('[performance.now(),performance.timeOrigin]');
  const time = name => metrics.find(m => m.name === name)?.value * 1e6;
  return { before: before[0], after: after[0], timeOriginBefore: before[1], timeOriginAfter: after[1],
    navigationStartUs: time('NavigationStart'), timestampUs: time('Timestamp') };
}

let server, session;
async function closeSession() {
  if (!session) return;
  const { cdp, ws, browserContextId, chrome } = session;
  session = null;
  cdp.timeoutMs = 4000;
  try {
    data.stop = await cdp.eval("(async()=>{const p=window.__crowdPerf,e=window.__editor;if(!p)return null;p.active=false;if(e?.playCtl.isPlaying)document.querySelector('#btn-stop')?.click();await p.dispose();return {state:e?.playCtl.state,pending:e?.playCtl.ledger.pending};})()");
  } catch (error) { data.stop = { error: error.message }; }
  cdp.sessionId = undefined;
  try { await cdp.send('Target.disposeBrowserContext', { browserContextId }); }
  catch (error) { data.closeError = error.message; }
  if (chrome) try { await cdp.send('Browser.close'); } catch { /* Chrome closes CDP during shutdown. */ }
  ws.close(); chrome?.kill();
}
const main = async () => {
  if (explicitPort === null) checkProjectChromeProfile();
  const local = opt.url ? { url: opt.url } : await ensureServer(5100, 'apps/editor/vite.config.ts');
  server = local.server;
  const appUrl = opt.url ?? local.url.replace('https://localhost:', 'https://fangye-win11-office.tail6b29a2.ts.net:');
  const url = new URL(appUrl);
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('仅支持项目 HTTP(S) 编辑器');
  url.search = '';
  url.searchParams.set('scene', opt.scene); url.searchParams.set('runMode', 'test');
  if (auto) url.searchParams.set('game', '1');
  const cdpPort = explicitPort ?? await ephemeralPort();
  session = await launchEditorSession({ chromePath: opt.chrome ?? (process.platform === 'win32' ?
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : 'google-chrome'), cdpPort, headed: true, appUrl: url.href,
    reuseBrowser: explicitPort !== null, isolatedContext: true,
    windowPosition: position, windowSize: '1920,1120', ignoreCertificateErrors: false, setupTimeoutMs: 25000 });
  const { cdp, ws, targetId } = session;
  cdp.timeoutMs = 100000;
  const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId });
  const [left, top] = position.split(',').map(Number);
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left, top, width: 1920, height: 1120 } });
  data.bounds = (await cdp.send('Browser.getWindowBounds', { windowId })).bounds;
  if (Math.abs(data.bounds.left - left) > 16 || Math.abs(data.bounds.top - top) > 16) throw Error('未在指定显示器位置打开测试窗口');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + crowdPerformanceBootstrap + ')(true,false,true,true)' });
  await cdp.send('Page.bringToFront');
  await cdp.send('Page.navigate', { url: url.href });
  await waitForEditorReady(cdp, { expectedScene: opt.scene, timeout: 90000 });
  data.hardware = await cdp.eval(String.raw`(() => {
    const {vendor,architecture,device,description,isFallbackAdapter}=__editor.renderer.device.adapterInfo;
    return {secure:isSecureContext, info:{vendor,architecture,device,description}, fallback:isFallbackAdapter,
      browser:navigator.userAgent, timestampQuery:__editor.renderer.device.features.has('timestamp-query')};
  })()`);
  if (!isHardwareGpu(data.hardware) || !data.hardware.info.vendor) throw Error('无法确认实际编辑器使用真实 GPU');
  if (!auto) await cdp.eval("document.querySelector('#btn-play').click();true");
  await waitFor(() => cdp.eval("window.__editor.playCtl.state==='playing' && window.__editor.playCtl.tick>0"), { timeout: 30000, label: '正式 Play 运行' });
  for (const install of [installCrowdPerformance, installFrameProfilerGpu, installProfilerControl]) await evalCall(cdp, install);
  const scripts = Object.create(null);
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.sessionId !== cdp.sessionId || msg.method !== 'Debugger.scriptParsed') return;
    const {scriptId, url, sourceMapURL} = msg.params;
    scripts[scriptId] = { url, sourceMapURL };
  });
  await cdp.send('Performance.enable', { timeDomain: 'timeTicks' });
  await cdp.send('Debugger.enable');
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: CPU_SAMPLE_INTERVAL_US });
  const section = async (kind, target) => {
    const name = kind === 'baseline' ? '正常场景' : '目标 GPU 对照';
    if (opt.manual) {
      console.log(name + '：切到测试窗口，按 F8 开始，录制中再按 F8 提前结束。');
      if (!await cdp.eval('__crowdPerf.arm(' + JSON.stringify(name) + ')')) throw Error(name + '没有收到 F8');
    } else console.log(name + '：录制 ' + seconds + ' 秒…');
    const start = await clock(cdp);
    await cdp.send('Profiler.start');
    let profile;
    try { await cdp.eval('__crowdPerf.record(' + JSON.stringify(seconds) + ',' + !!opt.manual + ',' + JSON.stringify(target) + ',' + JSON.stringify(name) + ')'); }
    finally { ({ profile } = await cdp.send('Profiler.stop')); }
    const clocks = [start, await clock(cdp)];
    calibratedOrigin(clocks);
    const page = await cdp.eval(String.raw`(async () => {
      const p=__crowdPerf, e=__editor; await p.drainGpu();
      return {start:p.start, elapsedMs:p.elapsedMs, frames:p.frames, gpu:p.gpu, errors:p.errors, droppedGpu:p.droppedGpu,
        scene:e.renderer.getSceneSource()?.url, longFrames:p.frameProfiler.longFrames(p.start,p.start+p.elapsedMs)};
    })()`);
    const locations = locateProfileNodes(profile.nodes, scripts);
    data.sections.push({ kind, clocks, page, profile, locations });
  };
  await mkdir(output, { recursive: true });
  try {
    await section('baseline', null);
    if (opt.target) await section('ab', opt.target);
  } finally {
    await closeSession();
    if (data.sections.length) {
      data.consoleErrors = cdp.consoleErrors;
      data.exceptions = cdp.exceptions;
      await writeFile(resolve(output, 'capture.json'), JSON.stringify(data));
      const sections = data.sections.map(joinProfile);
      const ab = opt.target && sections[1] ? compareGpuTarget(sections[1].frames, opt.target) : null;
      if (ab) await writeFile(resolve(output, 'gpu-target.json'), JSON.stringify(ab, null, 2));
      await writeFile(resolve(output, 'index.html'), renderFrameProfiler(data, sections, ab));
      console.log('报告：' + resolve(output, 'index.html'));
      console.log('原始记录：' + resolve(output, 'capture.json'));
      const frames = sections[0].frames;
      if (!frames.some(f => f.submitSpan.segments && f.state === 'playing' && f.cpuSamples) ||
          !frames.some(f => Number.isFinite(f.gpuMs)) ||
          data.sections.some(s => s.page.errors.length) || opt.target && !ab?.pairs.length ||
          data.stop?.state !== 'stopped' || data.stop?.pending !== 0 || data.closeError) {
        console.warn('报告已保留，主画布提交区间、Play 样本、GPU 查询、目标 A/B 配对或测试会话清理有缺项，详情见原始记录。');
        process.exitCode = 2;
      }
    }
  }
};

try { await main(); }
finally {
  await closeSession();
  server?.kill();
}
