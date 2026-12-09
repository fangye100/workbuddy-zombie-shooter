// 在 harbour-wall-route.mjs --route corner --navigation 的独立编辑器 Play 页执行。
import assert from 'node:assert/strict';
import { sleep, waitFor, waitForEditorReady } from './editor-smoke-lib.mjs';
import { ProbeInput, visiblePoint } from './weapon-assembly.mjs';

// 只在取证时读取透明叠层像素。由运行时格心与角色方向独立投影，验证画面上的符号位置。
function inspectPixels() {
  const e = window.__editor,
    runtime = e.playCtl.session.runtime,
    flow = runtime.flowDiagnostics();
  const canvas = document.querySelector('#flow-debug-overlay'),
    rect = canvas.getBoundingClientRect();
  const width = canvas.width,
    height = canvas.height;
  const data = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  const palette = {
    flow: 0x55e5ef,
    move: 0xff9a45,
    blocked: 0xff6873,
    unreachable: 0xd6a2ff,
    player: 0xffffff,
    goal: 0xffe16d,
  };
  function painted(p, ink, fillAlpha) {
    const cx = Math.round(((p.x - rect.left) * width) / rect.width),
      cy = Math.round(((p.y - rect.top) * height) / rect.height);
    for (let y = Math.max(0, cy - 2); y <= Math.min(height - 1, cy + 2); y++) {
      for (let x = Math.max(0, cx - 2); x <= Math.min(width - 1, cx + 2); x++) {
        const i = 4 * (y * width + x);
        if (
          (fillAlpha === undefined ? data[i + 3] > 100 : Math.abs(data[i + 3] - fillAlpha) <= 2) &&
          Math.abs(data[i] - (ink >> 16)) < 18 &&
          Math.abs(data[i + 1] - ((ink >> 8) & 255)) < 18 &&
          Math.abs(data[i + 2] - (ink & 255)) < 18
        )
          return true;
      }
    }
    return false;
  }
  const project = (x, z, y = 0) => e.renderer.worldToScreen([x, y, z]);
  function symbol(index, ink, offsets) {
    const cell = {};
    if (!flow.readCell(index, cell)) return null;
    const p = project(cell.x, cell.z);
    const hits = offsets.filter(([x, y]) => painted({ x: p.x + x, y: p.y + y }, ink)).length;
    return { index, cell, hits };
  }
  const cardinal = (d) => [
    [0, d],
    [0, -d],
    [d, 0],
    [-d, 0],
  ];
  const player = symbol(flow.playerCell, palette.player, cardinal(8));
  const goal = symbol(flow.publishedGoal, palette.goal, cardinal(14));
  function arrowHits(origin, tip, ink, distances) {
    const dx = tip.x - origin.x,
      dy = tip.y - origin.y,
      length = Math.hypot(dx, dy);
    if (!length) return 0;
    return distances.filter((d) =>
      painted({ x: origin.x + (d * dx) / length, y: origin.y + (d * dy) / length }, ink),
    ).length;
  }
  const selected = e.bridge.selectedEntity;
  const npc = selected && flow.npc(selected);
  let arrows = null;
  if (npc) {
    const { x, y, z, flowX, flowZ, vx, vz } = npc,
      origin = project(x, z, y);
    arrows = {
      npc,
      guideHits: arrowHits(origin, project(x + flowX, z + flowZ, y), palette.flow, [16, 24, 36, 47]),
      moveHits: arrowHits(origin, project(x + vx, z + vz, y), palette.move, [8, 16, 24, 31]),
      orangeCenter: painted(origin, palette.move),
    };
  }
  const [x, , z] = e.camera.target;
  const center = flow.cellIndexAtWorld(x, z),
    examples = {},
    filled = { blocked: 0, unreachable: 0 },
    counts = { blocked: 0, unreachable: 0, flow: 0 };
  for (let dz = -20; dz <= 20; dz++)
    for (let dx = -20; dx <= 20; dx++) {
      const i = center + dz * flow.width + dx,
        cell = {};
      if (!flow.readCell(i, cell)) continue;
      const p = project(cell.x, cell.z);
      if (p.behind || p.x < rect.left || p.x >= rect.right || p.y < rect.top || p.y >= rect.bottom) continue;
      let kind, hits;
      if (cell.blocked) {
        kind = 'blocked';
        hits = symbol(i, palette.blocked, [
          [-3, -3],
          [-3, 3],
          [3, -3],
          [3, 3],
        ]).hits;
      } else if (!cell.reachable) {
        kind = 'unreachable';
        hits = symbol(i, palette.unreachable, cardinal(5)).hits;
      } else {
        kind = 'flow';
        hits = arrowHits(p, project(cell.x + cell.flowX, cell.z + cell.flowZ), palette.flow, [-6, -2, 2, 6]);
      }
      if (hits === 4) {
        counts[kind]++;
        examples[kind] ??= { index: i, cell };
        if (kind !== 'flow') {
          // 格心符号之外、格界之内，核对实际投影位置上的半透明底色。
          const inside = project(cell.x + 0.35 * flow.cellSize, cell.z);
          if (painted(inside, palette[kind], kind === 'blocked' ? 56 : 66)) filled[kind]++;
        }
      }
    }
  return { tick: runtime.tick, width, height, counts, filled, examples, player, goal, arrows };
}

function trackMovement() {
  const e = window.__editor,
    r = e.playCtl.session.runtime,
    step = r.step;
  // 仅在交互阶段保留前一步位置，暂停后改选也能独立核实位移。
  const x = r.table.posX.slice();
  const z = r.table.posZ.slice();
  r.step = function () {
    x.set(r.table.posX);
    z.set(r.table.posZ);
    const result = step.call(this);
    return result;
  };
  window.__flowMotion = (id) => ({
    tick: r.tick,
    id,
    vx: (r.table.posX[id] - x[id]) / r.fixedStep,
    vz: (r.table.posZ[id] - z[id]) / r.fixedStep,
  });
}

function inspectView() {
  const e = window.__editor;
  const runtime = e.playCtl.session?.runtime;
  const flow = runtime?.flowDiagnostics();
  const button = document.querySelector('#btn-flow-debug');
  const overlay = document.querySelector('#flow-debug-overlay');
  const legend = document.querySelector('#flow-debug-legend');
  const fps = document.querySelector('#play-fps');
  const visible = (el) =>
    !!el?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
    el.getBoundingClientRect().width > 0;
  const selected = e.bridge.selectedEntity;
  const npc = selected && flow?.npc(selected);
  const box = legend?.getBoundingClientRect();
  const host = document.querySelector('#editor-tools');
  const hostBox = host.getBoundingClientRect();
  return {
    state: e.playCtl.state,
    observing: e.playCtl.observing,
    pureGame: document.body.classList.contains('game-view'),
    mounted: !!(overlay || legend),
    tick: e.playCtl.tick,
    runId: flow?.runId,
    alive: runtime?.countNpc(),
    fps: fps.textContent,
    validFps: visible(fps) && fps.textContent === e.fps().toFixed(1) + ' FPS' && e.fps() > 0,
    submitted: e.renderer.core.submittedFrames,
    foreground: document.hasFocus() && !document.hidden,
    pressed: button?.getAttribute('aria-pressed'),
    button: button?.textContent,
    overlay: visible(overlay),
    legend: visible(legend) ? legend.innerText : null,
    legendVisible:
      visible(legend) &&
      box.top >= hostBox.top - 1 &&
      box.bottom <= hostBox.bottom + 1 &&
      box.left >= hostBox.left - 1 &&
      box.right <= hostBox.right + 1 &&
      legend.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)),
    legendBox: visible(legend) ? [box.left, box.top, box.width, box.height] : null,
    tools: [hostBox.left, hostBox.top, hostBox.width, hostBox.height, host.scrollTop, host.scrollLeft],
    playerCell: flow?.playerCell,
    playerPositionCell: flow?.cellIndexAtWorld(
      runtime.table.posX[runtime.playerEntityId],
      runtime.table.posZ[runtime.playerEntityId],
    ),
    publishedGoal: flow?.publishedGoal,
    pending: flow?.pending,
    version: flow?.version,
    npc: npc ?? null,
  };
}

// 选在画布上实际可点、射线首先命中的实体。点击时再核一次当下身份，避免移动导致误判。
function pickPoint(stationary = false) {
  const e = window.__editor,
    runtime = e.playCtl.session.runtime,
    flow = runtime.flowDiagnostics();
  const canvas = document.querySelector('#gpu'),
    rect = canvas.getBoundingClientRect();
  const candidates = [];
  for (const entity of runtime.view()) {
    if (entity.id === runtime.playerEntityId) continue;
    const npc = flow.npc(entity);
    if (!npc || Math.hypot(npc.flowX, npc.flowZ) < 0.05) continue;
    const speed = Math.hypot(npc.vx, npc.vz);
    if (stationary ? speed >= 0.02 : speed < 0.25) continue;
    const p = e.renderer.worldToScreen([npc.x, npc.y + npc.height * 0.55, npc.z]);
    if (
      p.behind ||
      p.x < rect.left + 120 ||
      p.x > rect.right - 120 ||
      p.y < rect.top + 100 ||
      p.y > rect.bottom - 110
    )
      continue;
    const difference = stationary
      ? 0
      : 1 -
        (npc.vx * npc.flowX + npc.vz * npc.flowZ) /
          (Math.hypot(npc.vx, npc.vz) * Math.hypot(npc.flowX, npc.flowZ));
    const distance = Math.hypot(p.x - rect.left - rect.width / 2, p.y - rect.top - rect.height / 2);
    if (distance < 80) continue;
    candidates.push({ npc, p, score: difference - distance / rect.height });
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const { npc, p } of candidates) {
    const x = Math.round(p.x),
      y = Math.round(p.y);
    if (document.elementFromPoint(x, y) !== canvas) continue;
    const ray = e.renderer.pointerRay(x, y);
    if (!ray || e.bridge.pickRay(ray.o, ray.d, (d) => flow.occluded(ray.o, ray.d, d))?.id !== npc.id) continue;
    window.__flowHit = null;
    window.addEventListener(
      'pointerdown',
      (event) => {
        const ray = e.renderer.pointerRay(event.clientX, event.clientY);
        const hit = ray && e.bridge.pickRay(ray.o, ray.d, (d) => flow.occluded(ray.o, ray.d, d));
        window.__flowHit = {
          trusted: event.isTrusted,
          id: hit?.id,
          runId: hit?.runId,
          generation: hit?.generation,
        };
      },
      { capture: true, once: true },
    );
    return { x, y };
  }
  return null;
}

export async function verifyNavigation(c, report, screenshot, summarizeWindow) {
  assert.equal(report.settings.seed, 1);
  assert.equal(report.settings.fixedStep, 1 / 30);
  const input = new ProbeInput(c);
  const checks = (report.checks = []);
  const read = async (label) => {
    const state = await c.eval(`(${inspectView})()`);
    if (label.endsWith('采样')) {
      const { tick, alive, fps, submitted, overlay, validFps, foreground } = state;
      checks.push({ label, tick, alive, fps, submitted, overlay, validFps, foreground });
    } else checks.push({ label, ...state });
    assert(state.validFps && state.foreground, label + ' 需要前台和可见实际 FPS');
    if (state.overlay) {
      assert(state.legendVisible, label + ' 图例超出可见范围');
      assert.equal(state.playerCell, state.playerPositionCell);
    }
    return state;
  };
  const click = async (target) => {
    const point = typeof target === 'string' ? await visiblePoint(c, target) : target;
    await input.move(point);
    await input.pointer(point, true);
    await input.pointer(point, false);
    return point;
  };
  const wait = async (expression, label) =>
    assert(await waitFor(() => c.eval(expression), { label, timeout: 30000, interval: 80 }), label);
  const toggle = async (enabled) => {
    await click('#btn-flow-debug');
    await wait(
      `document.querySelector('#btn-flow-debug').getAttribute('aria-pressed')==='${enabled}'`,
      '导航开关',
    );
    await sleep(120);
    const state = await read(enabled ? '打开' : '关闭');
    assert.equal(state.overlay, enabled);
    assert.equal(!!state.legend, enabled);
    return state;
  };
  const measure = async (label) => {
    const first = await read(label);
    for (let i = 0; i < 31; i++) {
      await sleep(500);
      const state = await read(label);
      assert.equal(state.alive, 1000);
      assert.equal(state.overlay, first.overlay);
      assert(state.submitted > checks.at(-2).submitted);
    }
    const frames = await c.eval(`__crowdPerf.frames.filter(f=>f.tick>${first.tick})`);
    assert(frames.every((f) => f.visible && f.focused && f.hp > 0 && Math.hypot(f.x + 43.35, f.z + 16.65) < 0.01));
    const result = summarizeWindow(frames);
    const { cadence } = result;
    assert(cadence.spanMs >= 15000 && !cadence.missing && !cadence.duplicate && !cadence.invalid);
    return result;
  };
  const initial = await read('启动');
  assert.equal(initial.overlay, false);
  const pixels = () => c.eval(`(${inspectPixels})()`);
  await toggle(true);
  await wait(
    '(()=>{const f=__editor.playCtl.session.runtime.flowDiagnostics();return f?.publishedGoal>=0&&f.playerCell!==f.publishedGoal})()',
    '移动时目标发布延迟',
  );
  await click('#btn-pause');
  await wait("__editor.playCtl.state==='paused'", '保留移动中两个分离的格');
  await sleep(200);
  report.moving = await read('当前格与发布目标分离');
  report.separated = await pixels();
  assert.notEqual(report.moving.playerCell, report.moving.publishedGoal);
  assert(report.separated.player.hits >= 3 && report.separated.goal.hits >= 3, '移动中两个格的投影标记');
  await screenshot('moving');
  await toggle(false);
  await click('#btn-play');
  await wait('__editor.playCtl.tick>=390', '墙角稳态');
  report.scene = await c.eval(`(()=>{
    const e=__editor,core=e.renderer.core;
    return {raster:[core.width,core.height],camera:e.camera,elevation:e.elevation(),
      models:e.bridge.batches().map(b=>({id:b.meshId,count:b.count})),diagnostics:e.actorLib.diagnostics};
  })()`);
  assert.deepEqual(report.scene.models.map((m) => m.id).sort(), [
    'actor:E-01',
    'actor:E-02',
    'actor:E-03',
    'actor:E-04',
  ]);
  assert.equal(
    report.scene.models.reduce((n, m) => n + m.count, 0),
    1000,
  );
  assert.deepEqual(report.scene.diagnostics, []);
  report.off = await measure('关闭采样');
  await screenshot('off');
  await toggle(true);
  report.on = await measure('打开采样');
  await screenshot('field');
  report.field = await pixels();
  assert(report.field.counts.blocked > 0 && report.field.counts.flow > 0, '格心障碍与流向');
  assert(report.field.filled.blocked > 0, '障碍格半透明底色');
  assert(report.field.player.hits >= 3 && report.field.goal.hits >= 3, '玩家与已发布目标');
  await sleep(1000);
  await c.eval(`(${trackMovement})()`);
  const point = await waitFor(() => c.eval(`(${pickPoint})()`), { label: '可见的移动僵尸' });
  assert(point, '没有可见移动角色');
  report.point = await click(point);
  await wait('!!__editor.bridge.selectedEntity', '实际选中');
  report.hit = await c.eval('window.__flowHit');
  const selected = await read('点选');
  assert(report.hit?.trusted && selected.npc);
  for (const key of ['id', 'runId', 'generation']) assert.equal(selected.npc[key], report.hit[key]);
  await screenshot('selected');

  await click('#btn-pause');
  await wait("__editor.playCtl.state==='paused'", '暂停');
  await sleep(650);
  report.selection = await pixels();
  if (!report.selection.arrows || report.selection.arrows.moveHits < 3) {
    const moving = await c.eval(`(${pickPoint})()`);
    assert(moving, '暂停后没有可见移动角色');
    await click(moving);
    await sleep(150);
    report.selection = await pixels();
  }
  report.motion = await c.eval('window.__flowMotion(__editor.bridge.selectedEntity.id)');
  await screenshot('paused-selection');
  const { arrows } = report.selection;
  assert(arrows && arrows.guideHits >= 2 && arrows.moveHits >= 3, '选中角色的两支方向箭头');
  assert.equal(report.motion.id, arrows.npc.id);
  assert.equal(report.motion.tick, report.selection.tick);
  assert(
    Math.hypot(report.motion.vx - arrows.npc.vx, report.motion.vz - arrows.npc.vz) < 0.001,
    '实移与上一步位移不一致',
  );
  assert((await read('移动方向')).legend.includes('#' + arrows.npc.id));
  const still = await c.eval(`(${pickPoint})(true)`);
  if (still) {
    await click(still);
    await sleep(150);
    report.stationary = await pixels();
    assert(report.stationary.arrows?.orangeCenter && (await read('静止')).legend.includes('静止'));
    await screenshot('stationary');
  }
  await toggle(false);
  await toggle(true);
  await click('#btn-observation-camera');
  await wait('__editor.playCtl.observing', '暂停观察');
  // 只在临时观察镜头移到同一地图的工业区，验证与主区隔开的不可达道路。
  await c.eval('__editor.camera.target=[170,0,-10];true');
  await sleep(350);
  report.island = await pixels();
  await screenshot('unreachable');
  assert(report.island.counts.unreachable > 0, '未读到不可达格标记');
  assert(report.island.filled.unreachable > 0, '不可达格半透明底色');
  await click('#btn-observation-camera');
  await c.eval('__crowdPerf.end();true');
  await click('#btn-stop');
  await wait("__editor.playCtl.state==='stopped'", 'Stop');
  const stopped = await read('停止');
  assert(!stopped.overlay && !stopped.npc);
  report.firstStop = await c.eval('__editor.playCtl.ledger');
  assert.equal(report.firstStop.pending, 0);
  assert.equal(report.firstStop.registered, report.firstStop.disposed);
  await click('#btn-play');
  await wait('__editor.playCtl.tick>10', '重新启动');
  const restarted = await read('重开');
  assert(
    !restarted.overlay && !restarted.npc && restarted.pressed === 'false' && restarted.runId !== selected.runId,
  );
  await toggle(true);
  await screenshot('reopened');
  await toggle(false);
  await click('#btn-stop');
  await wait("__editor.playCtl.state==='stopped'", '再次 Stop');
  report.secondStop = await c.eval('__editor.playCtl.ledger');
  assert.equal(report.secondStop.pending, 0);
  assert.equal(report.secondStop.registered, report.secondStop.disposed);
  const afterTimeOrigin = await c.eval('performance.timeOrigin');
  await click('[data-lang-toggle]');
  await waitForEditorReady(c, { afterTimeOrigin, timeout: 90000 });
  await click('#btn-play');
  await wait('__editor.playCtl.tick>10', '英文 Play');
  const english = await toggle(true);
  assert.equal(english.button, 'Flow field');
  assert(english.legend.includes('Published goal') && !/[\u3400-\u9fff]/.test(english.legend), '英文图例不完整');
  await screenshot('english');
  await click('#btn-observation-camera');
  await wait('__editor.playCtl.observing', '进入观察');
  await click('.game-settings > summary');
  const gameView = await c.eval(`(()=>{
    const button=[...document.querySelectorAll('.game-settings-panel button')].find(el=>['游戏视图','Game view'].includes(el.textContent.trim()));
    if(!button)return null;
    button.scrollIntoView({block:'nearest'});
    const rect=button.getBoundingClientRect(),x=rect.left+rect.width/2,y=rect.top+rect.height/2;
    return button.contains(document.elementFromPoint(x,y))?{x,y}:null;
  })()`);
  assert(gameView, '游戏视图菜单项不可点');
  await click(gameView);
  await wait("document.body.classList.contains('game-view')", '切换到纯游戏');
  const pure = await read('观察切纯游戏');
  assert(!pure.observing && !pure.mounted && pure.pressed === 'false', '切纯游戏未退出观察或清理图层');
  await input.tap('v');
  await sleep(650);
  const afterKey = await read('纯游戏中按 V');
  assert(afterKey.pureGame && !afterKey.observing && !afterKey.mounted && afterKey.submitted > pure.submitted);
  await screenshot('pure-game');
}
