// 正式港湾长局。例：node tools/verify/harbour-wall-route.mjs --port 9473 --left 3848 --top 0 --route corner --out .workbuddy/tmp/harbour-corner
// 独立运行 --diagnose 会额外记录 CPU 采样、长任务、阶段和 GPU 时间。按 frameId 关联阶段与 GPU，
// profile 的 (startTime + 累计 timeDeltas - clockStart.navigationStartUs) / 1000 对齐 callbackStart/End。
// --baseline-ai 在独立页重放 eb790fbb 的两个 AI 模块。aiSha256 为工作树版本，实际重放见 overrides.json。
// --navigation 在固定墙角路线验证导航叠层和点选交互，单独记录开关前后的实际画布提交。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Cdp, cdpTargets, isHardwareGpu, sleep, waitForEditorReady } from './editor-smoke-lib.mjs';
import { crowdPerformanceBootstrap, installCrowdPerformance } from './crowd-performance-page.mjs';
import { crowdCanvasCadence } from './crowd-canvas-cadence.mjs';

const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    left: { type: 'string' },
    top: { type: 'string' },
    route: { type: 'string' },
    diagnose: { type: 'boolean', default: false },
    navigation: { type: 'boolean', default: false },
    'baseline-ai': { type: 'boolean', default: false },
    out: { type: 'string' },
  },
});
const { route, out, diagnose } = values;
if (values.navigation && (route !== 'corner' || diagnose || values['baseline-ai'])) {
  throw Error('--navigation 使用独立的 --route corner 正式场景');
}
const port = Number(values.port),
  left = Number(values.left),
  top = Number(values.top);
if (!['plaza', 'corner'].includes(route) || !out || ![port, left, top].every(Number.isInteger)) {
  throw Error('请指定 --port --left --top --route plaza|corner --out');
}
const scene = 'assets/scenes/act1/harbour-district.scene.json';
const query = new URLSearchParams();
if (!values.navigation) query.set('game', '1');
query.set('runMode', 'test');
query.set('scene', scene);
const url = 'https://fangye-win11-office.tail6b29a2.ts.net:5100/?' + query;
mkdirSync(out, { recursive: true });
const save = (name, value) => writeFileSync(out + '/' + name + '.json', JSON.stringify(value, null, 2) + '\n');
const fileSha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const report = {
  route,
  diagnose,
  navigation: values.navigation,
  baselineAi: values['baseline-ai'],
  url,
  date: new Date().toISOString(),
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  collisionSha256: fileSha256('packages/runtime/src/disc-collision.ts'),
  sceneSha256: fileSha256(scene),
  fpsSha256: Object.fromEntries(
    [
      'apps/editor/index.html',
      'apps/editor/src/main.ts',
      'apps/editor/src/services/viewport-fps.ts',
      'apps/editor/src/services/viewport-fps.css',
    ].map((path) => [path, fileSha256(path)]),
  ),
  aiSha256: Object.fromEntries(
    [
      'packages/ai/src/navigation.ts',
      'packages/ai/src/crowd-avoidance.ts',
      'packages/ai/src/nearest-order.ts',
    ].map((path) => [path, fileSha256(path)]),
  ),
};

if (values.navigation) {
  const sources = [
    'apps/editor/src/i18n.ts',
    'apps/editor/src/services/flow-debug-overlay.css',
    'apps/editor/src/services/flow-debug-overlay.ts',
    'apps/editor/src/services/picking.ts',
    'apps/editor/src/services/play-observation-navigation.ts',
    'apps/editor/src/services/runtime-bridge.ts',
    'packages/zombie-game/src/crowd-navigation.ts',
    'packages/zombie-game/src/flow-diagnostics.ts',
    'packages/zombie-game/src/session.ts',
    'tools/verify/harbour-navigation-overlay.mjs',
    'tools/verify/harbour-wall-route.mjs',
  ];
  report.navigationSha256 = Object.fromEntries(sources.map((path) => [path, fileSha256(path)]));
}

// 限独立诊断局。rAF 参数是浏览器的帧时间，回调实际进入/返回另记页面单调时钟。
function observeCallbacks() {
  const raf = window.requestAnimationFrame;
  window.requestAnimationFrame = (callback) =>
    raf.call(window, (now) => {
      const perf = window.__crowdPerf;
      if (!perf?.active) return callback(now);
      const count = perf.frames.length;
      const start = performance.now();
      callback(now);
      const end = performance.now();
      if (perf.frames.length > count) {
        const frame = perf.frames[count];
        frame.callbackStart = start;
        frame.callbackEnd = end;
      }
    });
  const tasks = (window.__wallTasks = []);
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) tasks.push(entry.toJSON());
  });
  observer.observe({ entryTypes: ['longtask', 'long-animation-frame'] });
}

async function profileClock() {
  const before = await c.eval('performance.now()');
  const { metrics } = await c.send('Performance.getMetrics');
  const after = await c.eval('performance.now()');
  const seconds = (name) => metrics.find((m) => m.name === name).value;
  const navigationStartUs = seconds('NavigationStart') * 1e6;
  const pageMs = seconds('Timestamp') * 1000 - navigationStartUs / 1000;
  if (!(pageMs >= before - 1 && pageMs <= after + 1)) throw Error('CPU profile 与页面时钟未对齐');
  return { navigationStartUs, before, pageMs, after };
}

// 仅在独立测试页提高生命，保留正式刷入、镜头、碰撞、伤害和固定步进。
function begin(route) {
  const e = window.__editor,
    perf = window.__crowdPerf;
  document.querySelector('#btn-play').click();
  const r = e.playCtl.session.runtime,
    table = r.table,
    player = r.playerEntityId;
  table.health[player] = table.maxHp[player] = 100000;
  const original = r.step;
  const samples = (window.__routeSamples = []);
  r.step = function () {
    const tick = this.tick;
    const moving = route === 'corner' && tick < 170;
    this.setInput(moving ? 1 : 0, moving ? -1 : 0);
    const result = original.call(this);
    if ((tick <= 180 && tick % 36 === 0) || [389, 599, 1199, 1799, 2190, 2249].includes(tick)) {
      // 同一模拟步的全部坐标校验，区分输入偏移与实际玩法差异。
      let hash = 2166136261;
      for (const axis of [table.posX, table.posZ]) {
        for (const byte of new Uint8Array(axis.buffer, axis.byteOffset, axis.byteLength))
          hash = Math.imul(hash ^ byte, 16777619);
      }
      samples.push({
        tick: this.tick,
        x: table.posX[player],
        z: table.posZ[player],
        hp: table.health[player],
        npc: this.countNpc(),
        hash: hash >>> 0,
        viewProj: Array.from(e.renderer.core.viewProj),
      });
    }
    return result;
  };
  const update = e.playCtl.update;
  e.playCtl.update = function (...args) {
    const result = update.apply(this, args);
    if (perf.active && perf.current) {
      perf.current.running = r.outcome === 'running' && this.state === 'playing';
      perf.current.hp = table.health[player];
      perf.current.x = table.posX[player];
      perf.current.z = table.posZ[player];
    }
    return result;
  };
  perf.begin();
  return {
    seed: r.initialSeed,
    fixedStep: r.fixedStep,
    viewport: [innerWidth, innerHeight],
    dpr: devicePixelRatio,
    radius: table.radius[player],
    walls: r.desc.obstacles.filter((o) => /p_2_5_box_[16]$/.test(o.nodeId)),
  };
}
function finish() {
  const e = window.__editor,
    p = window.__crowdPerf;
  p.end();
  return {
    ...p.snapshot(),
    samples: window.__routeSamples,
    camera: e.camera,
    elevation: e.elevation(),
    error: e.renderer.core.dynamicError,
    diagnostics: e.actorLib.diagnostics,
  };
}
function quantify(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const q = (p) => sorted[Math.ceil(sorted.length * p) - 1];
  return {
    p50: q(0.5),
    p95: q(0.95),
    p99: q(0.99),
    max: q(1),
    gt33: sorted.filter((x) => x > 33.34).length,
    gt50: sorted.filter((x) => x > 50).length,
    gt100: sorted.filter((x) => x > 100).length,
  };
}
function summarizeWindow(frames) {
  const gaps = frames.slice(1).map((f) => f.intervalMs);
  const cadence = crowdCanvasCadence(frames);
  // 主成绩包含截图。另按真实提交区间，剔除与截图及紧随其后的 250ms 重叠的间隔。
  let cleanMs = 0;
  const submissionGaps = [];
  const cleanSubmissionGaps = [];
  const cleanGaps = [];
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1].canvasSubmittedAt,
      b = frames[i].canvasSubmittedAt;
    submissionGaps.push(b - a);
    if (report.screenshots.some((s) => a <= s.end + 250 && b >= s.begin)) continue;
    cleanMs += b - a;
    cleanSubmissionGaps.push(b - a);
    cleanGaps.push(frames[i].intervalMs);
  }
  const withoutScreenshot = {
    spanMs: cleanMs,
    intervals: cleanSubmissionGaps.length,
    fps: (1000 * cleanSubmissionGaps.length) / cleanMs,
    submissionMs: quantify(cleanSubmissionGaps),
    raf: quantify(cleanGaps),
  };
  return {
    withoutScreenshot,
    ticks: [frames[0].tick, frames.at(-1).tick],
    cadence,
    submissionMs: quantify(submissionGaps),
    raf: quantify(gaps),
    cpu: quantify(frames.map((f) => f.cpuMs)),
    // 主循环即使本帧没有固定步也会更新表现，按整段实际步数摊销。
    simulationAndPresentationMsPerTick:
      frames.slice(1).reduce((sum, frame) => sum + frame.simulationAndPresentationMs, 0) /
      (frames.at(-1).tick - frames[0].tick),
  };
}
const chrome = await cdpTargets(port);
if (/headless/i.test(chrome.Browser)) throw Error('需要有界面 Chrome');
const ws = new WebSocket(chrome.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
const c = new Cdp(ws, undefined, { timeoutMs: 75000 });
async function screenshot(name) {
  const reading = await c.eval(`(()=>{
    const el=document.querySelector('#play-fps'),box=el?.getBoundingClientRect()
    if(!el?.checkVisibility({visibilityProperty:true,opacityProperty:true}) || !box.width || !box.height ||
       box.left<0 || box.top<0 || box.right>innerWidth || box.bottom>innerHeight ||
       !/^\\d+(?:\\.\\d+)?\\s*FPS$/i.test(el.textContent.trim())) throw Error('实时 FPS 读数不可见')
    const {fontSize, color, backgroundColor, pointerEvents} = getComputedStyle(el)
    return {fps:el.textContent,begin:performance.now(),tick:__editor.playCtl.tick,rect:box.toJSON(),
      canvas:document.querySelector('#gpu').getBoundingClientRect().toJSON(),
      screen:{x:screenX,y:screenY,width:screen.width,height:screen.height},fontSize,color,backgroundColor,pointerEvents}
  })()`);
  const { data } = await c.send('Page.captureScreenshot', { format: 'png' });
  const end = await c.eval('performance.now()');
  writeFileSync(out + '/' + name + '.png', Buffer.from(data, 'base64'));
  report.screenshots.push({ name, ...reading, end });
  console.log(name, reading.tick, reading.fps);
}
let context;
try {
  context = (await c.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
  const bounds = { left, top, width: 1920, height: 1120 };
  const { targetId } = await c.send('Target.createTarget', {
    url: 'about:blank',
    newWindow: true,
    browserContextId: context,
    ...bounds,
  });
  const { windowId } = await c.send('Browser.getWindowForTarget', { targetId });
  await c.send('Browser.setWindowBounds', { windowId, bounds });
  report.bounds = (await c.send('Browser.getWindowBounds', { windowId })).bounds;
  if (Math.abs(report.bounds.left - left) > 16 || Math.abs(report.bounds.top - top) > 16)
    throw Error('窗口位置不匹配');
  c.sessionId = (await c.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await c.send('Runtime.enable');
  await c.send('Page.enable');
  await c.send('Page.bringToFront');
  await c.send('Page.addScriptToEvaluateOnNewDocument', {
    source:
      (diagnose ? `(${observeCallbacks})();` : '') + `(${crowdPerformanceBootstrap})(${diagnose},false,true)`,
  });
  async function loadPage() {
    await c.send('Page.navigate', { url });
    await waitForEditorReady(c, { expectedScene: scene, timeout: 90000 });
  }
  if (report.baselineAi) {
    const { loadBaselineAi } = await import('./harbour-wall-route-cross.mjs');
    save('overrides', await loadBaselineAi(c, new URL(url).origin, loadPage));
  } else {
    await loadPage();
  }
  report.gpu = await c.eval(
    `(()=>{const a=__editor.renderer.device.adapterInfo;return {secure:isSecureContext,info:{vendor:a.vendor,architecture:a.architecture},fallback:a.isFallbackAdapter,browser:navigator.userAgent}})()`,
  );
  if (!isHardwareGpu(report.gpu) || !report.gpu.info.vendor) throw Error('需要硬件 GPU');
  await c.eval('(' + installCrowdPerformance + ')()');
  let installStages = '';
  if (diagnose) {
    const { install } = await import('./harbour-corner-stages.mjs');
    installStages = `(${install})();`;
    await c.send('Performance.enable');
    await c.send('Profiler.enable');
    await c.send('Profiler.setSamplingInterval', { interval: 1000 });
    report.clockStart = await profileClock();
    await c.send('Profiler.start');
  }
  report.settings = await c.eval(
    `(()=>{const settings=(${begin})(${JSON.stringify(route)});${installStages}return settings})()`,
  );
  console.log(report.settings);
  report.screenshots = [];
  if (values.navigation) {
    const { verifyNavigation } = await import('./harbour-navigation-overlay.mjs');
    await verifyNavigation(c, report, screenshot, summarizeWindow);
  } else {
    await measureRoute();
  }
} catch (error) {
  report.failure = String(error);
  process.exitCode = 1;
  console.error(error);
} finally {
  try {
    if (c.sessionId) {
      await c.eval("if(__editor.playCtl.isPlaying)document.querySelector('#btn-stop').click();true");
      await sleep(450);
      report.stop = await c.eval('({state:__editor.playCtl.state,ledger:__editor.playCtl.ledger})');
      await c.eval('__crowdPerf?.dispose()');
      if (
        report.stop.state !== 'stopped' ||
        report.stop.ledger.pending ||
        report.stop.ledger.registered !== report.stop.ledger.disposed
      )
        throw Error('Stop 未完整释放');
    }
  } catch (error) {
    report.cleanup = String(error);
    process.exitCode = 1;
  } finally {
    c.sessionId = undefined;
    if (context)
      await c.send('Target.disposeBrowserContext', { browserContextId: context }).catch((error) => {
        report.cleanup = String(error);
        process.exitCode = 1;
      });
    ws.close();
    report.errors = [...c.exceptions, ...c.consoleErrors];
    if (report.errors.length) process.exitCode = 1;
    report.passed = !process.exitCode;
    save('report', report);
  }
}

async function measureRoute() {
  const deadline = Date.now() + 180000;
  report.readings = [];
  while (Date.now() < deadline) {
    await sleep(500);
    const { ready, ...progress } =
      await c.eval(`(()=>{const r=__editor.playCtl.session.runtime,frames=__crowdPerf.frames
      if (!r || r.outcome!=='running') throw Error('长局意外中止')
      const first=frames.find(f=>f.tick>=390)
      const fps=document.querySelector('#play-fps')
      return {tick:r.tick,npc:r.countNpc(),fps:fps?.textContent,shown:fps?.checkVisibility({visibilityProperty:true,opacityProperty:true}),
        editorFps:__editor.fps(),submittedFrames:__editor.renderer.core.submittedFrames,
        ready:r.tick>=2255 && first && frames.at(-1).canvasSubmittedAt-first.canvasSubmittedAt>62100}
    })()`);
    const previous = report.readings.at(-1);
    report.readings.push(progress);
    if (
      !progress.shown ||
      !Number.isSafeInteger(progress.submittedFrames) ||
      (previous && progress.submittedFrames <= previous.submittedFrames)
    ) {
      throw Error('FPS 未显示或主画布提交数未持续增长');
    }
    if (
      progress.tick >= 390 &&
      (!Number.isFinite(progress.editorFps) ||
        progress.editorFps <= 0 ||
        progress.fps !== `${progress.editorFps.toFixed(1)} FPS`)
    ) {
      throw Error('稳态 FPS 读数缺失或与编辑器实际读数不一致');
    }
    if (progress.tick >= 280 && !report.screenshots.length) await screenshot('start');
    if (progress.tick >= 1300 && report.screenshots.length === 1) await screenshot('middle');
    if (ready) break;
  }
  if (diagnose) {
    await c.eval(`window.__wallCapture = (${finish})(); window.__stageCapture = __harbourStages.finish(); true`);
    const { profile } = await c.send('Profiler.stop');
    writeFileSync(out + '/main.cpuprofile', JSON.stringify(profile));
    report.clockEnd = await profileClock();
    save('tasks', await c.eval('__wallTasks'));
    const stages = await c.eval('__stageCapture');
    save('stages', stages);
    if (!stages.complete) throw Error('诊断步窗口不完整');
  }
  const capture = await c.eval(diagnose ? '__wallCapture' : `(${finish})()`);
  await screenshot('play');
  save('frames', capture);
  const frames = capture.frames.filter((f) => f.tick >= 390);
  if (!frames.length) throw Error('未进入稳态');
  const aligned = frames.filter((frame) => frame.tick <= 2250);
  if (aligned.length < 2) throw Error('缺少固定步窗口');
  if (diagnose) {
    const ids = new Set(aligned.map((frame) => frame.frameId));
    const gpu = capture.gpu.filter((sample) => ids.has(sample.frameId));
    if (
      !gpu.length ||
      aligned.some(
        (frame) =>
          !(frame.callbackStart <= frame.canvasSubmittedAt && frame.canvasSubmittedAt <= frame.callbackEnd),
      )
    )
      throw Error('缺少 GPU 时间或回调时钟');
    report.diagnosticGpu = {
      samples: gpu.length,
      dropped: capture.droppedGpu,
      passMs: quantify(gpu.map((sample) => sample.totalMs)),
    };
  }
  Object.assign(report, {
    ...summarizeWindow(frames),
    aligned: summarizeWindow(aligned),
    longSubmissions: frames.slice(1).flatMap((frame, i) => {
      const previous = frames[i];
      const gap = frame.canvasSubmittedAt - previous.canvasSubmittedAt;
      if (gap <= 50) return [];
      return [
        {
          frameId: frame.frameId,
          tick: frame.tick,
          steps: frame.tick - previous.tick,
          gap,
          rafMs: frame.intervalMs,
          previousCpuMs: previous.cpuMs,
          cpuMs: frame.cpuMs,
        },
      ];
    }),
    longFrames: frames
      .slice(1)
      .filter((f) => f.intervalMs > 50)
      .map((f) => ({ tick: f.tick, gap: f.intervalMs })),
    samples: capture.samples,
    raster: capture.raster,
    camera: capture.camera,
    elevation: capture.elevation,
    batches: capture.batches,
    foreground: frames.every((f) => f.focused && f.visible),
  });
  const { cadence } = report;
  console.log(route, cadence, report.raf, report.ticks);
  const [x, z] = route === 'corner' ? [-43.35, -16.65] : [-60, 0];
  const models = capture.batches
    .map((b) => b.meshId)
    .sort()
    .join();
  if (
    report.settings.seed !== 1 ||
    report.settings.fixedStep !== 1 / 30 ||
    !report.foreground ||
    capture.error ||
    models !== 'actor:E-01,actor:E-02,actor:E-03,actor:E-04' ||
    report.camera.distance !== 26 ||
    report.camera.yaw !== 0 ||
    Math.abs(report.elevation - 70) > 0.01 ||
    report.settings.viewport.join() !== '1906,1026' ||
    report.settings.dpr !== 1.25 ||
    report.raster.join() !== '1379,742' ||
    capture.errors.length ||
    capture.diagnostics.length ||
    capture.npc !== 1000 ||
    capture.outcome !== 'running' ||
    frames.some((f) => !f.running || !(f.hp > 0) || Math.hypot(f.x - x, f.z - z) > 0.01) ||
    capture.samples.some((s) => s.tick > 180 && s.npc !== 1000) ||
    capture.batches.reduce((n, b) => n + b.count, 0) !== 1000 ||
    report.screenshots.length !== 3 ||
    !report.readings.some((r) => r.tick >= 390) ||
    report.readings.some((r) => r.tick >= 390 && r.npc !== 1000) ||
    report.withoutScreenshot.spanMs < 60000 ||
    cadence.spanMs < 60000 ||
    frames.at(-1).tick - frames[0].tick < 1800 ||
    cadence.invalid ||
    cadence.duplicate ||
    cadence.missing
  ) {
    throw Error('长局状态、路线或有效画布提交不满足要求');
  }
}
