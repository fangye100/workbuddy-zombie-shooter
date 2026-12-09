// 复用已在 DISPLAY1 启动的有界面 Chrome。示例（坐标按本机显示器调整）
// node tools/verify/harbour-survival-cadence.mjs --port 9473 --left 3848 --top 0 --out .workbuddy/tmp/harbour-cadence
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Cdp, cdpTargets, isHardwareGpu, sleep, waitForEditorReady } from './editor-smoke-lib.mjs';
import { crowdPerformanceBootstrap, installCrowdPerformance } from './crowd-performance-page.mjs';
import { crowdCanvasCadence } from './crowd-canvas-cadence.mjs';

const { values } = parseArgs({ options: {
  port: { type: 'string', default: '9473' },
  url: { type: 'string', default: 'https://fangye-win11-office.tail6b29a2.ts.net:5100/' },
  left: { type: 'string' }, top: { type: 'string' }, out: { type: 'string' },
} });
const port = Number(values.port), left = Number(values.left), top = Number(values.top);
if (!values.out || ![port, left, top].every(Number.isInteger) || port < 1 || port > 65535) {
  throw Error('指定 --port CDP端口 --left DISPLAY1左边界 --top 上边界 --out 证据目录');
}
const scene = 'assets/scenes/act1/harbour-district.scene.json';
const url = new URL('/', values.url);
url.searchParams.set('game', '1');
url.searchParams.set('scene', scene);
const models = ['E-01', 'E-02', 'E-03', 'E-04'];
const populations = [0, 200, 400, 600, 800, 1000];
const output = resolve(values.out);
mkdirSync(output, { recursive: true });
const save = (name, data) => writeFileSync(resolve(output, name + '.json'), JSON.stringify(data, null, 2) + '\n');
const report = {
  date: new Date().toISOString(), url: url.href, models,
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  sceneHash: createHash('sha256').update(readFileSync(scene)).digest('hex'),
  profile: false, trace: false, shield: false, runs: {},
};

// 以下函数在页面内执行。按正式更新后的活跃人数分组，保留加载中的帧。
function observePlay(ids) {
  const editor = window.__editor, perf = window.__crowdPerf, controller = editor.playCtl;
  const update = controller.update;
  controller.update = function (...args) {
    const begin = performance.now(), preparing = this.preparingFractureVfx || this.preparingMobileDebris;
    const result = update.apply(this, args), runtime = this.session.runtime;
    if (perf.active && perf.current && runtime) {
      Object.assign(perf.current, {
        begin, preparing, fracture: !!this.preparingFractureVfx, debris: !!this.preparingMobileDebris,
        pending: editor.renderer.pendingAssetCount, models: ids.map(id => !!editor.actorLib.get(id)),
        npc: runtime.countNpc(), hp: runtime.player()?.hp, outcome: runtime.outcome, mode: this.state,
      });
    }
    return result;
  };
  perf.restores.push(() => { controller.update = update; });
}

function finishCapture() {
  const editor = window.__editor, controller = editor.playCtl, runtime = controller.session.runtime;
  const perf = window.__crowdPerf;
  perf.end();
  const stamp = performance.now(), capture = perf.snapshot();
  const { vendor, architecture, isFallbackAdapter } = editor.renderer.device.adapterInfo;
  return {
    ...capture, stamp, shield: false, profile: false, trace: false, timeOrigin: performance.timeOrigin,
    adapter: { vendor, architecture, fallback: isFallbackAdapter, viewport: [innerWidth, innerHeight], dpr: devicePixelRatio },
    source: {
      state: controller.state, tick: runtime.tick, fixedStep: runtime.fixedStep, pos: runtime.expeditionPosition,
      npc: runtime.countNpc(), events: runtime.sessionEvents.filter(event => event.type === 'wave-start'),
      camera: editor.camera, elevation: editor.elevation(), raster: capture.raster,
      pending: editor.renderer.pendingAssetCount, focused: document.hasFocus(), error: editor.renderer.core.dynamicError,
      ledger: controller.ledger,
    },
  };
}

const round = value => Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const quantile = p => round(sorted[Math.ceil(sorted.length * p) - 1]);
  return {
    n: sorted.length, p50: quantile(.5), p95: quantile(.95), p99: quantile(.99), max: quantile(1),
    gt50: sorted.filter(x => x > 50).length, gt100: sorted.filter(x => x > 100).length,
  };
}

function summarize(label, capture) {
  // 下一回调的 intervalMs 才是本帧之后的间隔。先对齐再分组，避免丢掉跨波长帧。
  const frames = capture.frames.map((frame, i) => ({ ...frame, gap: capture.frames[i + 1]?.intervalMs }));
  const ready = models.map((_, i) => {
    const f = frames.find(row => row.models?.[i]);
    return f ? { tick: f.tick, elapsedMs: round(f.begin - capture.origin), npc: f.npc } : null;
  });
  const groups = [];
  for (const npc of populations) {
    const rows = frames.filter(f => f.npc === npc && f.outcome === 'running');
    if (!rows.length) continue;
    const first = rows[0], last = rows.at(-1);
    const worst = rows.filter(f => Number.isFinite(f.gap)).sort((a, b) => b.gap - a.gap)[0];
    groups.push({
      npc, ticks: [first.tick, last.tick], gameSeconds: round((last.tick - first.tick) * capture.source.fixedStep),
      hp: [first.hp, last.hp], beforeAllModels: rows.filter(f => !f.models?.every(Boolean)).length,
      pending: rows.filter(f => f.fracture || f.debris || f.pending).length,
      cadence: crowdCanvasCadence(rows), raf: stats(rows.map(f => f.gap)), cpu: stats(rows.map(f => f.cpuMs)),
      simulationAndPresentation: stats(rows.map(f => f.simulationAndPresentationMs)),
      first: { cpu: round(first.cpuMs), gap: round(first.gap), models: first.models },
      worst: worst ? { tick: worst.tick, cpu: round(worst.cpuMs), gap: round(worst.gap), models: worst.models } : null,
    });
  }
  return {
    label, source: capture.source, adapter: capture.adapter, shield: false, profile: false, trace: false,
    errors: capture.errors, allFocused: frames.every(f => f.focused && f.visible), ready, groups,
    // cadence 统计主画布命令提交，显示器实际呈现帧数可能更低。
    cadence: crowdCanvasCadence(frames),
    longFrames: frames.filter(f => f.gap > 50).map(f => ({
      frameId: f.frameId, tick: f.tick, npc: f.npc, gap: round(f.gap), cpu: round(f.cpuMs), models: f.models,
    })),
  };
}

function verify(capture, metrics) {
  const { frames, source } = capture;
  if (capture.scene !== scene || capture.timeOrigin !== report.page.timeOrigin || capture.startNpc !== 0 ||
      capture.outcome !== 'running' || capture.state !== 'playing' || capture.npc !== 1000 ||
      frames.some(f => f.mode !== 'playing' || f.outcome !== 'running' || !(f.hp > 0))) {
    throw Error('场景、页面或连续生存状态发生变化');
  }
  if (!metrics.allFocused || !capture.focused || capture.visibility !== 'visible' || capture.errors.length || source.error) {
    throw Error('前台焦点、采样或绘制异常');
  }
  const { cadence } = metrics;
  if (!cadence.submissions || cadence.invalid || cadence.missing || cadence.duplicate) throw Error('主画布提交异常');
  const changes = frames.filter((f, i) => f.npc !== frames[i - 1]?.npc).map(f => f.npc);
  const waves = source.events.filter(e => e.roomNodeId === 'nd_harbour_survival');
  if (changes.join() !== populations.join() || waves.length !== 5 || waves.some((e, i) => e.wave !== i + 1)) {
    throw Error('未记录到五次各 200 人的正式刷入');
  }
  const full = metrics.groups.at(-1);
  if (metrics.ready.some(r => !r) || full.beforeAllModels || full.pending) throw Error('满员期角色模型或资产未就绪');
  if (full.gameSeconds < 10 || full.cadence.spanMs < 10000) throw Error('千人连续活动未满 10 秒');
}

const chrome = await cdpTargets(port);
if (/headless/i.test(chrome.Browser)) throw Error('需要有界面 Chrome');
const socket = new WebSocket(chrome.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
const cdp = new Cdp(socket, undefined, { timeoutMs: 75000, testAppUrl: url.href });
const call = (fn, ...args) => cdp.eval('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')');

async function measure(label) {
  const run = report.runs[label] = {};
  try {
    const origin = await call(() => {
      const controller = window.__editor.playCtl;
      if (controller.state !== 'stopped') throw Error('采样开始前仍在运行');
      document.querySelector('#btn-play').click();
      if (!controller.isPlaying) throw Error(controller.error || 'Play 启动失败');
      window.__crowdPerf.begin();
      return performance.now();
    });
    // 留出首末提交间隔，并同时要求模拟时钟走满十秒。超时仍落盘原始帧供排查。
    const deadline = Date.now() + 65000;
    let fullSince = 0;
    while (Date.now() < deadline) {
      await sleep(240);
      const status = await call(() => {
        const runtime = window.__editor.playCtl.session.runtime;
        const first = window.__crowdPerf.frames.find(f => f.npc === 1000);
        return {
          outcome: runtime?.outcome, full: runtime?.countNpc() === 1000,
          seconds: runtime && first ? (runtime.tick - first.tick) * runtime.fixedStep : 0,
        };
      });
      if (status.outcome !== 'running') break;
      if (!status.full) fullSince = 0;
      else if (!fullSince) fullSince = Date.now();
      else if (Date.now() - fullSince >= 10700 && status.seconds >= 10) break;
    }
    const capture = await call(finishCapture);
    capture.origin = origin;
    save(label, capture);
    const metrics = summarize(label, capture);
    save(label + '-metrics', metrics);
    run.ready = metrics.ready;
    run.groups = metrics.groups;
    run.cadence = metrics.cadence;
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(resolve(output, label + '.png'), Buffer.from(shot.data, 'base64'));
    verify(capture, metrics);
    console.log(label, JSON.stringify({ ready: run.ready, full: run.groups.at(-1) }));
  } finally {
    await call(() => {
      if (window.__crowdPerf?.active) window.__crowdPerf.end();
      if (window.__editor?.playCtl.isPlaying) document.querySelector('#btn-stop').click();
    });
    await sleep(450);
    run.stop = await call(() => {
      const controller = window.__editor.playCtl;
      return { state: controller.state, ledger: controller.ledger };
    });
    console.log(label, 'Stop', run.stop);
  }
  const { state, ledger } = run.stop;
  if (state !== 'stopped' || ledger.pending !== 0 || ledger.registered !== ledger.disposed) {
    throw Error(label + ' Stop 或资源释放检查失败');
  }
}

let context;
try {
  // 冷页使用独立上下文，同页 Stop 后热开。两轮均走原始场景和正式按钮。
  context = (await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
  const bounds = { left, top, width: 1920, height: 1120 };
  const { targetId } = await cdp.send('Target.createTarget', {
    url: 'about:blank', browserContextId: context, newWindow: true, ...bounds,
  });
  const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId });
  await cdp.send('Browser.setWindowBounds', { windowId, bounds });
  report.bounds = (await cdp.send('Browser.getWindowBounds', { windowId })).bounds;
  if (Math.abs(report.bounds.left - left) > 16 || Math.abs(report.bounds.top - top) > 16) {
    throw Error('测试窗口未在指定位置');
  }
  cdp.sessionId = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Page.bringToFront');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: '(' + crowdPerformanceBootstrap.toString() + ')(false,false,true)',
  });
  await cdp.send('Page.navigate', { url: url.href });
  report.page = await waitForEditorReady(cdp, { expectedScene: scene, timeout: 90000 });
  report.gpu = await call(() => {
    const { vendor, architecture, device, description, isFallbackAdapter } = window.__editor.renderer.device.adapterInfo;
    return { secure: isSecureContext, info: { vendor, architecture, device, description }, fallback: isFallbackAdapter, browser: navigator.userAgent };
  });
  if (!isHardwareGpu(report.gpu) || !report.gpu.info.vendor || /headless/i.test(report.gpu.browser)) {
    throw Error('无法确认有界面硬件 GPU');
  }
  await call(installCrowdPerformance);
  await call(observePlay, models);
  await measure('cold');
  await measure('warm');
} catch (error) {
  report.failure = String(error);
  process.exitCode = 1;
} finally {
  try {
    if (cdp.sessionId) await cdp.eval('window.__crowdPerf?.dispose()');
  } catch (error) {
    report.cleanupFailure = String(error);
  } finally {
    cdp.sessionId = undefined;
    if (context) {
      await cdp.send('Target.disposeBrowserContext', { browserContextId: context })
        .catch(error => { report.contextFailure = String(error); });
    }
    socket.close();
    report.exceptions = cdp.exceptions;
    report.consoleErrors = cdp.consoleErrors;
    if (report.failure || report.cleanupFailure || report.contextFailure || cdp.exceptions.length || cdp.consoleErrors.length) {
      process.exitCode = 1;
      console.error(report.failure, report.cleanupFailure, report.contextFailure, cdp.exceptions, cdp.consoleErrors);
    }
    report.passed = !process.exitCode;
    save('report', report);
  }
}
