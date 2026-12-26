// 有界面桌面验证。只在本次独立标签载入的港湾副本中布置压力编队。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Cdp, cdpTargets, waitFor, waitForEditorReady, isHardwareGpu, sleep, visibleGameHudRects } from './editor-smoke-lib.mjs';
import { crowdPerformanceBootstrap, installCrowdPerformance, summarizeCrowdCapture } from './crowd-performance-page.mjs';
import { crowdCanvasCadence } from './crowd-canvas-cadence.mjs';
import { recordCrowdIdInputs, measureCrowdSceneVisibility } from './crowd-scene-visibility.mjs';

const { values: options } = parseArgs({ options: {
  port: { type: 'string', default: '9473' },
  url: { type: 'string', default: 'https://fangye-win11-office.tail6b29a2.ts.net:5100/' },
  out: { type: 'string' }, left: { type: 'string' }, top: { type: 'string' },
  profile: { type: 'boolean' },
  'fixed-cohort': { type: 'boolean' },
  endurance: { type: 'boolean' },
  seconds: { type: 'string', default: '6' }, stormgate: { type: 'boolean' }, reference: { type: 'boolean' }, follow: { type: 'boolean' },
} });
const left = Number(options.left), top = Number(options.top), seconds = Number(options.seconds);
if (!options.out || ![left, top, seconds].every(Number.isFinite) || seconds < 0 || seconds > 45) {
  throw Error('指定 --out 证据目录 --left DISPLAY1左边界 --top 上边界，可选 --seconds 0..45、--reference、--follow、--stormgate');
}
const arena = 'assets/scenes/sandbox/crowd-open-1000.scene.json';
if (options.stormgate && (options.reference || options['fixed-cohort'] || options.endurance || options.follow)) throw Error('零号潮闸验收不允许覆盖正式场景、相机或生命');
const scene = options.stormgate ? 'assets/scenes/act1/stormgate-horde.scene.json' : options.reference ? arena : 'assets/scenes/act1/harbour-district.scene.json';
const source = readFileSync(scene), template = JSON.parse(readFileSync(arena, 'utf8'));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const output = resolve(options.out);
mkdirSync(output, { recursive: true });
const save = (name, value) => writeFileSync(resolve(output, name + '.json'), JSON.stringify(value, null, 2) + '\n');
const report = { date: new Date().toISOString(), revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  scene, sceneHash: sha256(source), templateHash: sha256(readFileSync(arena)), options };

function fixture(doc, template, follow) {
  const center = [-60, 0, 0], spacing = .98;
  const room = template.nodes.find(n => n.id === 'nd_co_room');
  room.transform.position = [...center];
  const volume = room.components.find(c => c.kind === 'RoomVolume');
  volume.bounds = { center: [...center], size: [34, 4, 34] };
  delete volume.reinforcements;
  const models = template.nodes.filter(n => n.id.startsWith('nd_co_wave_')).slice(0, 4);
  const waves = [];
  // 32×32 的正中留 24 个空位。大小体型交错，每四列同型，交由正式碰撞预检。
  for (let row = 0; row < 32; row++) {
    const spans = row === 15 || row === 16 ? [[0, 10], [22, 32]] : [[0, 32]];
    const order = row % 2 ? [0, 2, 1, 3] : [2, 0, 3, 1];
    for (const [start, end] of spans) for (let x = start; x < start + 4; x++) {
      const wave = structuredClone(models[order[x % 4]]);
      const spawn = wave.components.find(c => c.kind === 'SpawnPoint');
      spawn.count = Math.ceil((end - x) / 4);
      spawn.formation = { columns: spawn.count, spacingM: spacing * 4 };
      wave.id = 'nd_qa_' + row + '_' + x;
      wave.name = spawn.characterId + ' × ' + spawn.count;
      wave.transform.position = [(x + 2 * (spawn.count - 1) - 15.5) * spacing, 0, (row - 15.5) * spacing];
      waves.push(wave);
    }
  }
  doc.nodes.push(room, ...waves);
  doc.playCapacity = template.playCapacity;
  doc.playNpcMeshes = template.playNpcMeshes;
  if (!follow) {
    const camera = doc.nodes.find(n => n.id === doc.entryCamera);
    const wide = template.nodes.find(n => n.id === template.entryCamera);
    camera.transform.position = [-60, 0, 6];
    camera.components = wide.components;
    Object.assign(camera.components.find(c => c.kind === 'Camera'), { distance: 76, pitchDeg: 67, yawOffsetDeg: 0 });
  }
  return doc;
}

function inspectFrame() {
  const e = window.__editor, runtime = e.playCtl.session.runtime, core = e.renderer.core;
  const m = core.viewProj;
  const actors = runtime.view().filter(a => a.kind === 'npc' && a.alive);
  const inside = actors.filter(({ x, y, z }) => {
    const clip = i => m[i] * x + m[4 + i] * ((y ?? 0) + .85) + m[8 + i] * z + m[12 + i];
    const w = clip(3);
    return w > 0 && Math.abs(clip(0)) <= w && Math.abs(clip(1)) <= w && clip(2) >= 0 && clip(2) <= w;
  });
  return { tick: runtime.tick, npc: runtime.countNpc(), centersInFrustum: inside.length,
    hp: runtime.player()?.hp, outcome: runtime.outcome, choosing: runtime.progress?.choosing,
    viewProjection: [...m], camera: e.camera, elevation: e.elevation(), raster: [core.width, core.height],
    viewport: [innerWidth, innerHeight], dpr: devicePixelRatio, focused: document.hasFocus(), visibility: document.visibilityState,
    batches: e.bridge.batches().map(b => ({ id: b.meshId, count: b.count, triangles: b.indices.length / 3 })),
    arena: runtime.arena ? { auto: runtime.arena.auto, casts: runtime.arena.casts, scale: runtime.arena.timeScale, talents: [...runtime.progress.stacks] } : null,
    climate: e.renderer.climateFrame && { hour:e.renderer.climateFrame.hour, rain:e.renderer.climateFrame.rain, wetness:e.renderer.climateFrame.wetness },
    errors: core.dynamicError, position: runtime.player() && [runtime.player().x, runtime.player().z] };
}

const version = await cdpTargets(Number(options.port));
if (/headless/i.test(version.Browser)) throw Error('必须使用有界面 Chrome');
const socket = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail; });
const c = new Cdp(socket, undefined, { timeoutMs: 75000, testAppUrl: options.url });
const call = (fn, ...args) => c.eval('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')');
const shot = async name => writeFileSync(resolve(output, name + '.png'),
  Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
const hudMask = `(() => {
      const {width, height} = __editor.renderer.core, canvas = document.querySelector('#gpu').getBoundingClientRect();
      const panels = (${visibleGameHudRects.toString()})();
      const x = value => Math.max(0, Math.min(width, (value - canvas.left) * width / canvas.width));
      const y = value => Math.max(0, Math.min(height, (value - canvas.top) * height / canvas.height));
      return __crowdPerf.hudRects = panels.filter(b => b.right > canvas.left && b.left < canvas.right && b.bottom > canvas.top && b.top < canvas.bottom).map(b => {
        return [Math.floor(x(b.left-6)), Math.floor(y(b.top-6)), Math.ceil(x(b.right+6)), Math.ceil(y(b.bottom+6))];
      });
    })`;
let context, target;
try {
  // 独立浏览器上下文隔离项目检查点和永久账本。只销毁自己创建的上下文。
  context = (await c.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
  target = (await c.send('Target.createTarget', { url: 'about:blank', browserContextId: context,
    newWindow: true, left, top, width: 1920, height: 1120 })).targetId;
  const { windowId } = await c.send('Browser.getWindowForTarget', { targetId: target });
  await c.send('Browser.setWindowBounds', { windowId, bounds: { left, top, width: 1920, height: 1120 } });
  report.bounds = (await c.send('Browser.getWindowBounds', { windowId })).bounds;
  if (Math.abs(report.bounds.left - left) > 16 || Math.abs(report.bounds.top - top) > 16) throw Error('测试窗口未在指定位置');
  c.sessionId = (await c.send('Target.attachToTarget', { targetId: target, flatten: true })).sessionId;
  await c.send('Runtime.enable');
  await c.send('Page.enable');
  await c.send('Page.bringToFront');
  const url = new URL(options.url);
  url.searchParams.set('scene', scene);
  url.searchParams.set('game', '1');
  const testDoc = options.reference || options.stormgate ? JSON.parse(source) : fixture(JSON.parse(source), template, options.follow);
  // The open arena normally replenishes up to 1,023. Only cap its test copy when measuring a fixed cohort.
  if (options.reference && options['fixed-cohort']) {
    testDoc.nodes.find(n => n.id === 'nd_co_room').components.find(c => c.kind === 'RoomVolume').reinforcements.maxAlive = 1000;
  }
  report.fixtureHash = sha256(JSON.stringify(testDoc));
  const init = '(' + crowdPerformanceBootstrap + ')(false,false,true);(' + recordCrowdIdInputs + ')(true);';
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: init });
  if (!options.stormgate && (!options.reference || options['fixed-cohort'])) {
    await c.send('Fetch.enable', { patterns: [{ urlPattern: url.origin + '/__fs/file?path=' + encodeURIComponent(scene) + '*' }] });
    socket.addEventListener('message', event => {
      const msg = JSON.parse(event.data);
      if (msg.sessionId !== c.sessionId || msg.method !== 'Fetch.requestPaused') return;
      const { requestId, request } = msg.params;
      const matches = request.method === 'GET' && new URL(request.url).searchParams.get('path') === scene;
      const action = matches ? c.send('Fetch.fulfillRequest', { requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Cache-Control', value: 'no-store' }],
        body: Buffer.from(JSON.stringify(testDoc)).toString('base64') }) : c.send('Fetch.continueRequest', { requestId });
      action.catch(error => c.exceptions.push(String(error)));
    });
  }
  await c.send('Page.navigate', { url: url.href });
  await waitForEditorReady(c, { expectedScene: scene, timeout: 90000 });
  report.gpu = await c.eval(`(() => {
    const {vendor,architecture,device,description,isFallbackAdapter} = __editor.renderer.device.adapterInfo;
    return { secure:isSecureContext, info:{vendor,architecture,device,description}, fallback:isFallbackAdapter, browser:navigator.userAgent };
  })()`);
  if (!isHardwareGpu(report.gpu) || !report.gpu.info.vendor) throw Error('无法确认真实 GPU');
  await call(installCrowdPerformance);
  if (options.stormgate) {
    const auto = await waitFor(() => c.eval(`(() => {
      const e=window.__editor,k=e.playCtl,r=k.session.runtime;
      return k.state==='playing' && r?.arena?.auto && r.tick>0 && document.body.classList.contains('game-view');
    })()`), { timeout: 30000 });
    if (!auto) throw Error('正式零号潮闸 URL 没有自动启动 Play');
    report.autoLaunched = true;
    await c.eval(hudMask + '();__editor.playCtl.pause();true');
  } else await c.eval(`(() => {
    document.querySelector('#btn-play').click();
    const k=__editor.playCtl;
    if (!k.isPlaying) throw Error(k.error || 'Play 未启动');
    k.pause();
    if (k.session.runtime.expedition) {
      const mode=[...document.querySelectorAll('.expedition-hud button')].find(b=>b.textContent==='自由扫荡');
      if(mode)mode.click();
    }
  })()`);
  if (!await waitFor(() => c.eval(`(() => {
    const e=__editor,k=e.playCtl,r=k.session.runtime;
    if(r.expedition && !r.expedition.mode) [...document.querySelectorAll('.expedition-hud button')].find(b=>b.textContent==='自由扫荡')?.click();
    return (r.arena ? r.countNpc()>=1000 : r.countNpc()===1000) && ['E-01','E-02','E-03','E-04'].every(id=>e.actorLib.get(id))
      && !k.preparingMobileDebris && !k.preparingFractureVfx;
  })()`), { timeout: 60000 })) throw Error('未获得完整千人编队及四套角色');
  if (options.follow) await c.eval('__editor.playCtl.step();true');
  await sleep(1200);
  report.initial = await call(inspectFrame);
  console.log('就绪', JSON.stringify(report.initial));
  await shot('open');
  const measure = async name => {
    const hudRects = await c.eval(options.stormgate ? '__crowdPerf.hudRects' : hudMask + '()');
    const result = await call(measureCrowdSceneVisibility, [await c.eval('__editor.playCtl.tick')]);
    save(name + '-pixels', result);
    const { live, visible, pixels, perActor, digest } = result.rows[0];
    return { live, visible, pixels, digest, hudRects, outsideHud: perActor.filter(a => a.outsideHud > 0).length,
      minOutsideHud: Math.min(...perActor.map(a => a.outsideHud)), minPixels: Math.min(...perActor.map(a => a.pixels)),
      atLeastTenPixels: perActor.filter(a => a.pixels >= 10).length };
  };
  report.firstPixels = await measure('open');
  console.log('开局像素', report.firstPixels);
  if (seconds > 0) {
    // 长时样本单独标记。只提高本轮测试角色生命，主场景和两轮常规对照使用原值。
    if (options.endurance) {
      report.testHealth = await c.eval(`(() => {
        const r=__editor.playCtl.session.runtime, i=r.playerEntityId;
        return r.table.health[i]=r.table.maxHp[i]=100000;
      })()`);
    }
    await c.eval('__editor.playCtl.resume();true');
    await sleep(800);
    if (options.profile) {
      await c.send('Profiler.enable');
      await c.send('Profiler.start');
    }
    await c.eval('__crowdPerf.begin();true');
    await sleep(seconds * 1000);
    const capture = await c.eval('__crowdPerf.end();' + (options.stormgate ? hudMask + '();' : '') + '__editor.playCtl.pause();__crowdPerf.snapshot()');
    if (options.profile) {
      const { profile } = await c.send('Profiler.stop');
      writeFileSync(resolve(output, 'simulation.cpuprofile'), JSON.stringify(profile));
      await c.send('Profiler.disable');
    }
    save('frames', capture);
    report.cadence = crowdCanvasCadence(capture.frames);
    report.performance = summarizeCrowdCapture(capture);
    report.final = await call(inspectFrame);
    await shot('after');
    report.finalPixels = await measure('after');
    if (capture.tick <= capture.startTick || capture.outcome !== 'running' || (options.stormgate ? capture.npc < 1000 : capture.npc !== 1000) ||
        capture.frames.some(f => !f.visible || !f.focused) || !report.cadence.submissions ||
        report.cadence.invalid || report.cadence.missing || report.cadence.duplicate || capture.errors.length) {
      throw Error('采样期间模拟、前台或命令提交异常，请检查原始记录');
    }
  }
  if (options.stormgate && ([report.firstPixels, report.finalPixels].filter(Boolean).some(sample => sample.outsideHud < 1000)
      || (seconds > 0 && !(report.cadence?.fps >= 60 && report.cadence?.slowestWindowFps >= 60)))) {
    throw Error('零号潮闸未达到 1000 个活 NPC 在 HUD 外的主面像素或画布提交 60 FPS 门槛');
  }
} catch (error) {
  report.failure = String(error);
  if (c.sessionId) {
    await shot('failure').catch(() => {});
    report.last = await call(inspectFrame).catch(() => null);
  }
  throw error;
} finally {
  try {
    if (c.sessionId) {
      report.stop = await c.eval(`(async()=>{
        const e=window.__editor;
        if(e?.playCtl.isPlaying)document.querySelector('#btn-stop').click();
        await window.__crowdPerf?.dispose();
        return {state:e?.playCtl.state,ledger:e?.playCtl.ledger};
      })()`).catch(error => ({ error: String(error) }));
    }
    report.exceptions = c.exceptions;
    report.consoleErrors = c.consoleErrors;
    if (!report.failure && (report.stop?.state !== 'stopped' || report.stop.ledger?.pending !== 0 ||
        c.exceptions.length || c.consoleErrors.length)) {
      report.failure = 'Stop、资源释放或浏览器错误检查未通过';
      process.exitCode = 1;
    }
    save('report', report);
    console.log(JSON.stringify({ failure:report.failure, cadence:report.cadence, final:report.finalPixels, stop:report.stop,
      errors:[...c.exceptions,...c.consoleErrors] }).slice(0,1800));
  } finally {
    c.sessionId = undefined;
    if (context) await c.send('Target.disposeBrowserContext', { browserContextId: context }).finally(() => socket.close());
    else socket.close();
  }
}
