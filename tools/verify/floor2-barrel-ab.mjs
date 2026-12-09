import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Cdp, waitForEditorReady } from './editor-smoke-lib.mjs';
import { crowdPerformanceBootstrap, installCrowdPerformance, prepareCrowdCapacity, configureCrowdPopulation } from './crowd-performance-page.mjs';
import { prepareBarrelTrial } from './floor2-barrel-ab-page.mjs';

const [port, tabId, origin, countText, order, directory, option] = process.argv.slice(2);
const usage = 'node tools/verify/floor2-barrel-ab.mjs <ADB forward port> <test tab ID> <HTTPS origin> <NPC count> <e.g. ABBA> <output directory> [--visual]';
if (!/^[0-9]+$/.test(port) || !tabId || !/^[0-9]+$/.test(countText) || !/^[AB]+$/.test(order) || !directory || (option && option !== '--visual')) throw Error(usage);
const count = Number(countText), base = new URL(origin), visual = option === '--visual';
if (base.protocol !== 'https:' || base.pathname !== '/' || base.search || base.hash || base.username || base.password || count < 1) throw Error(usage);
const scene = 'assets/scenes/act1/floor-2.scene.json';
const route = new URL(base);
route.searchParams.set('scene', scene);
const ep = await fetch('http://127.0.0.1:' + port + '/json/list');
if (!ep.ok) throw Error('ADB CDP HTTP ' + ep.status);
const target = (await ep.json()).find(x => x.id === tabId && x.type === 'page' && new URL(x.url).origin === base.origin);
if (!target) throw Error('已授权同源测试标签不存在');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
const cdp = new Cdp(ws, undefined, { timeoutMs: 100000, testAppUrl: base.href });
const evaluate = (fn, ...args) => cdp.eval('(' + fn.toString() + ')(' + args.map(a => JSON.stringify(a)).join(',') + ')');
await mkdir(directory, { recursive: true });
const output = (label, name) => resolve(directory, label + '-' + name);
const save = (label, name, data) => writeFile(output(label, name + '.json'), JSON.stringify(data), { flag: 'wx' });
const shot = async (label, name) => writeFile(output(label, name + '.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true })).data, 'base64'), { flag: 'wx' });

function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const q = p => sorted[Math.ceil(p * sorted.length) - 1];
  const total = sorted.reduce((sum, ms) => sum + ms, 0);
  return { n: sorted.length, mean: total / sorted.length, p50: q(.5), p95: q(.95), p99: q(.99), max: sorted.at(-1),
    fpsEquivalent: sorted.length * 1000 / total, over25: sorted.filter(n => n > 25).length, atLeast50: sorted.filter(n => n >= 50).length };
}

try {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.bringToFront');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + crowdPerformanceBootstrap.toString() + ')()' });
  const navigation = await cdp.send('Page.navigate', { url: route.href });
  if (navigation.errorText) throw Error(navigation.errorText);
  await waitForEditorReady(cdp, { timeout: 90000, expectedScene: scene });
  await evaluate(installCrowdPerformance);
  await cdp.eval('window.__crowdPerf.configure = (' + configureCrowdPopulation.toString() + '); true');
  const full = await cdp.send('Runtime.evaluate', { expression: 'document.getElementById("center").requestFullscreen({navigationUI:"hide"})',
    userGesture: true, awaitPromise: true });
  if (full.exceptionDetails) throw Error('无法进入全屏: ' + full.exceptionDetails.exception?.description);
  console.log('Ready', route.href);
  for (const [i, variant] of [...order].entries()) {
    const label = (i + 1) + variant, exceptionAt = cdp.exceptions.length, consoleAt = cdp.consoleErrors.length;
    try {
      await evaluate(prepareCrowdCapacity, count);
      console.log(label, 'setup', JSON.stringify(await evaluate(prepareBarrelTrial, variant, count, visual)));
      await delay(1800);
      if (visual) await shot(label, 'before');
      await cdp.eval('window.__floor2AB.begin(); true');
      await delay(1300);
      await cdp.eval('window.__floor2AB.fire(); true');
      // Never take screenshots during a timing trial. Pause on first recorded draw only in a visual trial.
      if (visual) {
        for (let i = 0; i < 50 && !(await cdp.eval('!!window.__floor2AB.trace.firstDraw')); i++) await delay(150);
        if (!(await cdp.eval('!!window.__floor2AB.trace.firstDraw'))) throw Error('未检测到首个碎片绘制帧');
        await shot(label, 'action');
        await cdp.eval('window.__editor.playCtl.resume(); true');
        await delay(1600);
        await shot(label, 'flight');
        await delay(5600);
      } else await delay(8500);
      let state = await cdp.eval('window.__floor2AB.status()');
      const expires = Date.now() + 30000;
      while (Date.now() < expires && (state.breakTime == null || state.now - state.breakTime < 5200 || state.tick - state.breakTick < 146)) {
        if (state.breakTime == null && state.steps >= 120) break;
        await delay(700);
        state = await cdp.eval('window.__floor2AB.status()');
      }
      const data = await cdp.eval('window.__floor2AB.finish()');
      data.cdp = { exceptions: cdp.exceptions.slice(exceptionAt), consoleErrors: cdp.consoleErrors.slice(consoleAt) };
      await save(label, 'raw', data);
      if (visual) await shot(label, 'settled');
      const beforeMs = data.break?.time;
      const phase = (lo, hi) => data.capture.frames.filter(f => f.now >= beforeMs + lo && f.now < beforeMs + hi);
      const explosionFrame = data.capture.frames.find(f => f.tick >= data.firstDraw?.tick);
      const interval = rows => stats(rows.map(f => f.intervalMs));
      const initialActors = data.initialBatches ?? [];
      const vfxFirst = data.end.render.firstFrames.find(f => f.particles.length >= 2 && f.particles.every(p => p.age === 0 && p.drawable));
      const finalActors = data.capture.batches.filter(b => b.meshId.startsWith('actor:'));
      const sum = (batches, f) => batches.reduce((n, b) => n + f(b), 0);
      const summary = { label, before: interval(phase(-1200, 0).filter(f => f.now >= data.resumeTime)), firstSecond: interval(phase(0, 1000)), debris: interval(phase(1000, 5000)),
        explosionCpuMs: explosionFrame?.cpuMs, explosionIntervalMs: explosionFrame?.intervalMs,
        gpuPassMs: stats(data.capture.gpu.map(r => r.totalMs)), gpuSamplesDropped: data.capture.droppedGpu,
        initialActors, initialRendered: sum(initialActors, b => b[1]), initialTriangles: sum(initialActors, b => b[1] * b[2]),
        finalRendered: sum(finalActors, b => b.count), startNpc: data.capture.startNpc, endNpc: data.capture.npc,
        impactNpc: data.break?.living, affected: data.damage.length, kills: data.break?.kills, firstDraw: data.firstDraw, vfxFirst, preloadFailure: data.preloadFailure,
        clockSeconds: (data.capture.tick - data.break?.tick) * data.gameStep, solved: data.end.solved,
        solverCallMs: stats(data.solver.map(x => x[2])), longFrames: data.longFrames.length, error: data.end.error, gpuError: data.end.gpuError, cdp: data.cdp };
      await save(label, 'summary', summary);
      console.log(JSON.stringify(summary));
      if (data.break?.fact?.source?.weaponId !== 'pistol' || !data.break?.colliderRemoved || data.end.error || data.end.gpuError
        || !data.damage.some(d => d.attacker === data.playerId && d.before > d.after) || !data.firstDraw || !vfxFirst || !summary.before || !summary.debris
        || summary.initialRendered !== count || summary.finalRendered !== data.capture.npc || summary.startNpc !== count || summary.clockSeconds < 4.5
        || data.end.fullscreen !== 'center' || data.capture.frames.some(f => !f.visible || !f.focused) || data.capture.errors.length || data.cdp.exceptions.length
        || (variant === 'B' ? !summary.solved : summary.solved !== 0)) throw Error(label + ': 验收门禁未通过，原始数据已保留');
    } finally {
      const cleanup = await evaluate(async () => {
        const e = window.__editor, k = e.playCtl;
        if (k.isPlaying) document.getElementById('btn-stop').click();
        await e.renderer.device.queue.onSubmittedWorkDone();
        return { state: k.state, ledger: k.ledger, batches: k.fractureBatches.length, hook: !!window.__floor2AB,
          documentBarrel: e.renderer.getDocument().nodes.some(n => n.id === 'nd_f2_oil_barrel_entry' && n.visible) };
      });
      await save(label, 'cleanup', cleanup);
      if (cleanup.state !== 'stopped' || cleanup.ledger.pending || cleanup.batches || cleanup.hook || !cleanup.documentBarrel) throw Error('Stop 未还原 ' + JSON.stringify(cleanup));
    }
    await delay(1600);
  }
} finally {
  try { await cdp.eval('(async()=>{await window.__crowdPerf?.dispose?.();if(document.fullscreenElement?.id==="center")await document.exitFullscreen();})()'); } finally { ws.close(); }
}
