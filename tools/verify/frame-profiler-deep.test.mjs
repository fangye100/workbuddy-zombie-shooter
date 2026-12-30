import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildCallTree, rangeStats, sampleSeries, sampleWindow, timingPath, timingSeries, timingWindow, workerClock } from './frame-profiler-analysis.mjs';
import { installDeepProfiler } from './frame-profiler-probes.mjs';
import { installDeepCrowdDiagnostics } from './frame-profiler-crowd.mjs';
import { joinProfile, locateProfileNodes } from './frame-profiler-model.mjs';
import { deepWorkers } from './frame-profiler-workers.mjs';

test('按原始节点区分同名 caller 和递归；idle、GC 与未知样点分别记账', () => {
  const frame = functionName => ({ functionName, scriptId: '3', url: '/module.js', lineNumber: 0, columnNumber: 0 });
  const nodes = [
    { id: 1, children: [2, 5, 7, 8], callFrame: frame('(root)') },
    { id: 2, children: [3], callFrame: frame('caller') }, { id: 3, children: [4], callFrame: frame('writeBuffer') },
    { id: 4, callFrame: frame('writeBuffer') }, { id: 5, children: [6], callFrame: frame('caller') },
    { id: 6, callFrame: frame('writeBuffer') }, { id: 7, callFrame: frame('(idle)') }, { id: 8, callFrame: frame('(garbage collector)') },
  ];
  const profile = { nodes, startTime: 100000, endTime: 105000, samples: [4, 6, 7, 8, 99], timeDeltas: [250, 250, 250, 250, 1000] };
  const series = sampleSeries(profile, 100000, 250, locateProfileNodes(nodes, {}));
  const observed = sampleWindow(series, [.125, 3]);
  assert.deepEqual([observed.count, observed.idle, observed.gc, observed.unknown], [4, 1, 1, 1]);
  assert.equal(observed.estimateMs, .875);
  assert.equal(observed.uncoveredMs, 2);
  const tree = buildCallTree(observed.rows, false, false);
  assert.equal(tree.byChain.get('1/2/3').self, 0);
  assert.equal(tree.byChain.get('1/2/3/4').self, 1);
  assert.equal(tree.byChain.get('1/5/6').self, 1);
  assert.equal(buildCallTree(observed.rows, true, false).byChain.get('4/3/2/1').count, 1);
});

test('负间距按原始绝对时间稳定排序并重算间距，回调、提交分段与新调用链一致', () => {
  const nodes = [{ id: 1, children: [2, 3, 4, 5] }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]
    .map(node => ({ ...node, callFrame: { functionName: 'fn' + node.id } }));
  const raw = { nodes, startTime: 100000, endTime: 104000,
    samples: [2, 3, 4, 5, 2], timeDeltas: [1000, 1100, -200, 200, 900] };
  const original = structuredClone(raw);
  const clock = { before: 4, after: 4, timeOriginBefore: 1770000000, timeOriginAfter: 1770000000, navigationStartUs: 100000, timestampUs: 104000 };
  const frame = (frameId, callbackStart, callbackEnd, renderStart, renderEnd, encodeStart, start, end) => ({
    frameId, callbackStart, callbackEnd, passes: [], visible: true, focused: true, foreground: true, focusContinuous: true, focusEpoch: 0,
    canvasGpuSubmissions: 1, canvasSubmitWindows: [{ encodeStart, start, end }], renderWindows: [{ start: renderStart, end: renderEnd }],
  });
  const page = { frames: [frame(1, 0, 2, .3, 1.9, .5, 1.3, 1.7), frame(2, 2, 4, 2.2, 3.6, 2.3, 2.7, 2.9)], gpu: [] };
  const { frames, tracks: [{ series }] } = joinProfile({ profile: raw, page, clocks: [clock, clock] });
  assert.deepEqual(raw, original);
  assert.equal(series.outOfOrderDeltas, 1);
  assert.deepEqual(series.times, [1, 1.9, 2.1, 2.1, 3]);
  assert.deepEqual(series.gaps, [1, .9, .2, 0, .9]);
  assert.deepEqual(series.leaves, [2, 4, 3, 5, 2]);
  assert.deepEqual(frames.map(f => f.cpuSamples), [2, 3]);
  assert.deepEqual(frames[1].submitSpan.segments.map(part => part.samples), [1, 0, 2, 0, 0, 0]);
  for (const f of frames) {
    const window = sampleWindow(series, [f.callbackStart, f.callbackEnd]);
    assert.equal(window.count, f.cpuSamples);
    assert.equal(window.estimateMs, f.cpuEstimateMs);
  }
  for (const malformed of [{ timeDeltas: [1000] }, { timeDeltas: [1000, 1100, 'bad', 200, 900] },
    { timeDeltas: [1000, 1100, -2300, 200, 900] }, { endTime: 102500 }, { startTime: NaN }]) {
    assert.throws(() => sampleSeries({ ...raw, ...malformed }, 100000, 1000, {}), /时钟缺失或不完整/);
  }
});

test('同步函数探针对区间裁剪、递归标记、错配恢复和恢复 descriptor', async () => {
  const raw = await runInNewContext(`(async()=>{
    (${installDeepProfiler})();
    let n=0;
    const timer=__frameDeep, p=__aetherProfile, object={
      leaf(){ n+=3; },
      call(){ p.start('nested'); n+=1; p.start('nested'); object.leaf(); p.end(); n+=1; p.end(); n+=1; },
      unclosed(){ p.start('lost'); n++; },
    };
    const originals={...object};
    globalThis.performance={now:()=>n};
    for(const name of Object.keys(object)) timer.wrap(object,name,name,'fixture');
    timer.begin();
    object.call(); object.unclosed();
    p.end();
    p.start('cross-turn'); n++;
    await Promise.resolve();
    object.leaf();
    const result=timer.end(); timer.dispose();
    if(!Object.keys(object).every(k=>originals[k]===object[k]) || '__aetherProfile' in globalThis) throw Error('cleanup');
    return JSON.stringify(result);
  })()`, { queueMicrotask });
  const timing = timingSeries(JSON.parse(raw));
  const names = id => timing.methods[id].name;
  assert.deepEqual(timingPath(timing, 3).map(names), ['call', 'nested', 'nested', 'leaf']);
  assert.deepEqual(timingPath(timing, 5), []);
  assert.equal(timing.issues.unclosed, 2);
  assert.equal(timing.issues.unmatched, 1);
  const window = timingWindow(timing, [2, 10]);
  const path = window.rows.find(row => row.path.map(names).join('/') === 'call/nested');
  assert.deepEqual([path.count, path.totalMs, path.selfMs], [0, 3, 1]);
  assert.equal(window.rows.some(row => row.path.some(id => names(id) === 'lost')), false);
  assert.equal(window.rows.find(row => row.path.map(names).join('/') === 'leaf').count, 1);
});

test('Deep 对每次 solve 读取独立指标，保存更新条件和接管来源并排除未录制段', () => {
  const raw = runInNewContext(`(() => {
    let now = 0, snapshots = 0;
    const document = { body: { classList: { contains: () => true } } };
    class GPUQueue {}
    class GPUDevice {}
    class GPUCommandEncoder {}
    (${installDeepProfiler})();
    const window = Object.assign(new EventTarget(), { __frameDeep });
    globalThis.performance = { now: () => ++now };
    class Solver {
      solve(buffers, options, dt) { this.metrics = { agents: 1001, candidateChecks: buffers, contactPairs: buffers - 1 }; }
      snapshot() { snapshots++; return { ...this.metrics }; }
    }
    class Arena {
      auto = true;
      timeScale = .4;
      takeControl() { this.auto = false; }
      toggleDemo() { if (this.auto) this.takeControl(); else this.auto = true; }
    }
    const solver = new Solver(), arena = new Arena();
    const world = { runId: 9, tick: 17, arena, navigation: { solver }, inputX: 1, inputZ: 0, firing: false };
    const play = { state: 'playing', observing: false, session: { runtime: world, fixedStep: 1 / 30 },
      update() { solver.solve(3, {}, 1 / 30); world.tick++; solver.solve(5, {}, 1 / 30); world.tick++; return 2; } };
    const perf = { current: null, active: false, restores: [] };
    window.__crowdPerf = perf;
    window.__editor = { playCtl: play, renderer: { getDocument: () => ({ playNpcMeshes: 'original' }) } };
    (__frameDeep).useFrame(() => perf.current);
    (${installDeepCrowdDiagnostics})();
    solver.solve(1, {}, 1 / 30);
    __frameDeep.begin(); perf.crowdDiagnostics.begin(); perf.active = true;
    window.event = { type: 'keydown', code: 'KeyQ', timeStamp: 12, isTrusted: true };
    arena.takeControl(); arena.takeControl();
    delete window.event;
    const frame = perf.current = { frameId: 3 };
    play.update(.032);
    perf.current = null;
    arena.toggleDemo();
    solver.solve(7, {}, 1 / 30);
    const capture = { timing: __frameDeep.end(), frame, diagnostics: perf.crowdDiagnostics.snapshot(), snapshots };
    __frameDeep.dispose();
    for (const restore of perf.restores) restore();
    solver.solve(10, {}, 1 / 30);
    if(snapshots!==3) throw Error('非活动期仍读指标');
    return JSON.stringify(capture);
  })()`, { EventTarget });
  const { timing, frame, diagnostics, snapshots } = JSON.parse(raw);
  assert.equal(snapshots, 3);
  assert.deepEqual(frame.crowdSolves.map(row => [row.tick, row.metrics.candidateChecks, row.metrics.contactPairs]), [[17, 3, 2], [18, 5, 4]]);
  assert.equal(diagnostics.outsideCallbacks.crowdSolves[0].metrics.candidateChecks, 7);
  assert.deepEqual(diagnostics.transitions.map(row => [row.method, row.arenaAuto, row.arenaAutoAfter, row.input?.code ?? null]),
    [['takeControl', true, false, 'KeyQ'], ['toggleDemo', false, true, null]]);
  assert.equal(diagnostics.transitions[0].input.trusted, true);
  const [update] = frame.playUpdates;
  assert.deepEqual([update.tick, update.tickAfter, update.steps, update.arenaAuto, update.scale, update.npcMeshes, update.gameView],
    [17, 19, 2, false, .4, 'original', true]);
  for (const row of frame.crowdSolves) assert.equal(timing.spans[row.spanId][0], update.spanId);
});

test('Worker 的两次 V8 事件括测缺失或不一致时拒绝对齐', () => {
  const worker = { profile: { startTime: 1020500, endTime: 1030500 }, startClock: [[0, 7020], [1, 7020]], stopClock: [[10, 7020], [11, 7020]] };
  const clocks = [{ timeOriginBefore: 7000 }];
  assert.equal(workerClock(worker, clocks, 1000000), 20);
  assert.throws(() => workerClock({ ...worker, stopClock: [[110, 7020], [112, 7020]] }, clocks, 1000000), /未通过/);
  assert.throws(() => workerClock({ ...worker, startClock: null }, clocks, 1000000), /未通过/);
});

test('通过同一页面会话管理真实协议 Worker 生命周期所用的路由', async () => {
  const ws = new EventTarget(), sent = [];
  const dispatch = (sessionId, method, params) => ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ sessionId, method, params }) }));
  const cdp = { sessionId: 'page-owned', async send(method, params, sessionId) {
    sent.push({ method, params, sessionId });
    if (method === 'Runtime.evaluate') return { result: { value: params.expression.startsWith('[performance') ? [1, 100] : undefined } };
    if (method === 'Profiler.stop') return { profile: { nodes: [], startTime: 1, endTime: 2 } };
    return {};
  } };
  const monitor = deepWorkers(cdp, ws, 250);
  await monitor.discover();
  const worker = (sessionId, type = 'worker') => ({ sessionId, targetInfo: { targetId: sessionId, type, url: sessionId + '.js' } });
  dispatch('other-page', 'Target.attachedToTarget', worker('external'));
  dispatch('page-owned', 'Target.attachedToTarget', worker('shared', 'shared_worker'));
  dispatch('page-owned', 'Target.attachedToTarget', worker('initial'));
  await monitor.begin();
  dispatch('page-owned', 'Target.attachedToTarget', worker('late'));
  dispatch('page-owned', 'Target.detachedFromTarget', { sessionId: 'late' });
  const { rows } = await monitor.end();
  assert.deepEqual(rows.map(row => [row.targetId, row.joinedDuring, row.status]), [['initial', false, 'captured'], ['late', true, 'detached']]);
  assert.equal(sent.some(row => ['external', 'shared'].includes(row.sessionId)), false);
  assert.deepEqual(sent.filter(row => row.method === 'Profiler.start').map(row => row.sessionId), ['initial']);
  assert.equal(sent[0].params.waitForDebuggerOnStart, false);
});

test('连续帧统计保留实际零值和极值的原始帧，排除无测量的空白', () => {
  const frames = [{ frameId: 5, ms: 0 }, { frameId: 6, ms: null }, { frameId: 7, ms: 6 }, { frameId: 8, ms: 3 }];
  const { count, missing, min, mean, max, nearest } = rangeStats(frames, 0, 3, f => f.ms);
  assert.deepEqual([count, missing, min.value, min.frameId, mean, max.frameId, nearest.frameId], [3, 1, 0, 5, 3, 7, 8]);
});
