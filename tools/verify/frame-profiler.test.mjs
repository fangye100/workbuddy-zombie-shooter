import test from 'node:test';
import assert from 'node:assert/strict';
import { Script, runInNewContext } from 'node:vm';
import { calibratedOrigin, locateProfileNodes, joinProfile, compareGpuTarget, compareSubmitSpans, framePairMismatch,
  suggestFrameComparison } from './frame-profiler-model.mjs';
import { crowdPerformanceBootstrap, installCrowdPerformance } from './crowd-performance-page.mjs';
import { frameFunctionRanking, frameGpuRanking, gpuPassDifferences, rankingDifferences, timingSeries } from './frame-profiler-analysis.mjs';
import { settlementPhaseLabel } from './frame-profiler-ranking-view.mjs';
import { renderFrameProfiler } from './frame-profiler-report.mjs';

const clock = { before: 8, after: 9, timeOriginBefore: 1770000000, timeOriginAfter: 1770000000, navigationStartUs: 1000000, timestampUs: 1008500 };
const nodes = [
  { id: 1, children: [2], callFrame: { scriptId: '0', functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 } },
  { id: 2, children: [3], callFrame: { scriptId: '5', functionName: 'update', url: 'http://localhost:5100/update.ts', lineNumber: 0, columnNumber: 0 } },
  { id: 3, callFrame: { scriptId: '5', functionName: 'update', url: 'http://localhost:5100/update.ts', lineNumber: 0, columnNumber: 0 } },
];

test('技能结算展示区分提交前后、无主画布提交与未知时点', () => {
  assert.deepEqual(['afterSubmit', 'betweenCallbacks', 'throughSubmit', 'withoutSubmit', 'future', undefined].map(phase => settlementPhaseLabel(phase)),
    ['提交后', '回调间', '至提交返回', '无主画布提交', '时点未知', '时点未知']);
  assert.deepEqual(['afterSubmit', 'betweenCallbacks', 'throughSubmit', 'withoutSubmit', 'constructor'].map(phase => settlementPhaseLabel(phase, true)),
    ['上一帧提交后尾段', '回调间空档', '本帧回调进入至提交返回', '无主画布提交', '时点未知']);
});

test('逐帧时间窗裁掉空档；递归 inclusive 只计一次；同名 Pass 按序号关联', () => {
  const frames = [{ frameId: 8, callbackStart: 5.5, callbackEnd: 7, passes: [{ passIndex: 0 }, { passIndex: 1 }] },
    { frameId: 9, callbackStart: 8, callbackEnd: 10, passes: [] }];
  const profile = { nodes, startTime: 1004000, samples: [1, 3, 2, 3, 2], timeDeltas: [1000, 1000, 1000, 2000, 1000] };
  const page = { frames, gpu: [{ frameId: 8, totalMs: 2, samples: [{ passIndex: 1, ms: 2 }] }] };
  const locations = locateProfileNodes(nodes, {});
  const joined = joinProfile({ profile, page, clocks: [clock, clock], locations });
  assert.deepEqual(joined.frames.map(f => [f.cpuSamples, f.cpuEstimateMs]), [[1, .5], [1, 1]]);
  assert.deepEqual(joined.frames[0].functions.find(f => f.selfSamples), { id: 2, selfSamples: 1, totalSamples: 1, selfMs: .5, totalMs: .5 });
  const rank = frameFunctionRanking(joined.frames[0], joined.tracks[0]);
  assert.deepEqual([rank.evidence, rank.wallMs, rank.rows.length], ['sample', 1.5, 1]);
  assert.deepEqual([rank.hotspot.name, rank.hotspot.calls, rank.hotspot.totalMs, rank.hotspot.selfMs], ['update', null, .5, .5]);
  assert.deepEqual(joined.stackLocations[3], [1, 2, 3]);
  assert.deepEqual(joined.frames[0].passes.map(p => p.ms), [null, 2]);
  assert.throws(() => calibratedOrigin([clock, { ...clock, timestampUs: 1050000 }]), /时钟/);
  assert.throws(() => calibratedOrigin([clock, { ...clock, timeOriginAfter: 9 }]), /时钟/);
});

test('本帧同步排行裁剪回调边界并按递归方法合并，保留实际进入次数与自身耗时', () => {
  const timing = timingSeries({ methods: [{ name: 'outer' }, { name: 'helper' }], spans: [
    [-1, 0, 0, 8], [0, 1, 2, 7], [1, 0, 3, 5], [-1, 0, 8, 12],
  ] });
  const frame = { callbackStart: 1, callbackEnd: 11, cpuMs: 10, gpuMs: 3, submitSpan: { totalMs: 20 } };
  const rank = frameFunctionRanking(frame, { timing });
  assert.equal(rank.evidence, 'timing');
  assert.equal(rank.wallMs, 10);
  assert.deepEqual(rank.rows, [
    { name: 'outer', key: 'timing/0', calls: 2, totalMs: 10, selfMs: 7 },
    { name: 'helper', key: 'timing/1', calls: 1, totalMs: 5, selfMs: 3 },
  ]);
  assert.equal(rank.hotspot, rank.rows[0]);
  assert.equal(rank.unattributedMs, 0);

  const fallback = { timing, series: { locations: { 2: { name: 'sampled' } } } };
  const empty = { callbackStart: 20, callbackEnd: 25 };
  assert.deepEqual(frameFunctionRanking(empty, fallback), { wallMs: 5, evidence: null, rows: [], hotspot: null, estimateMs: null, unattributedMs: 5 });
  assert.equal(frameFunctionRanking({ ...empty, functions: [{ id: 2, totalMs: .5, selfMs: .5, selfSamples: 1 }] }, fallback).evidence, 'sample');
  assert.equal(frameFunctionRanking({ ...empty, callbackEnd: 20 }, fallback).wallMs, 0);
  assert.equal(frameFunctionRanking({ callbackStart: 20 }, fallback).wallMs, null);
});

test('Worker 采样排行以同一回调窗口裁剪，递归归组并保留未归因墙钟', () => {
  const main = { frameId: 1, callbackStart: 4, callbackEnd: 8 };
  const meta = { name: 'update', url: '/worker.ts', line: 8, column: 1 };
  const track = { id: 'worker', series: { start: 0, end: 10, intervalUs: 1000,
    paths: { 3: [1, 2, 3], 4: [1, 4] }, times: [4.5, 6, 8], gaps: [1, 1.5, 2], leaves: [3, 4, 3],
    locations: { 1: { name: '(root)' }, 2: meta, 3: meta, 4: { name: '(idle)' } } } };
  const report = frameFunctionRanking(main, track, 'sample');
  assert.deepEqual([report.wallMs, report.estimateMs, report.unattributedMs, report.rows.length], [4, 1.5, 3.5, 1]);
  assert.deepEqual([report.hotspot.name, report.hotspot.calls, report.hotspot.totalMs, report.hotspot.selfMs], ['update', null, .5, .5]);
  assert.equal(frameFunctionRanking(main, track, 'timing').evidence, null);
});

test('GPU 排行使用已读回 Pass 合计并保留缺测，重名以可唯一识别的管线对齐', () => {
  const p = (passIndex, kind, label, ms, pipeline, events = []) => ({
    passIndex, kind, label, ms, events: [{ op: 'setPipeline', pipeline }, ...events],
  });
  const a = frameGpuRanking({ passes: [
    p(0, 'render', 'scene', 4, 'mesh', [{ op: 'drawIndexed' }, { op: 'drawIndirect', skipped: true }, { op: 'executeBundles', bundles: ['prepared'] }]),
    p(1, 'render', 'repeat', 1, 'first'), p(2, 'render', 'repeat', 0, 'second'),
    p(3, 'compute', 'repeat', null, 'compute', [{ op: 'dispatchWorkgroupsIndirect' }]),
    p(4, 'render', 'ambiguous', 3, 'shared'), p(5, 'render', 'ambiguous', 5, 'shared'),
  ] });
  const b = frameGpuRanking({ passes: [
    p(0, 'render', 'scene', 2, 'mesh'), p(1, 'render', 'repeat', 4, 'second'), p(2, 'render', 'repeat', 2, 'first'),
    p(3, 'compute', 'repeat', 0, 'compute'), p(4, 'render', 'ambiguous', 9, 'shared'),
  ] });
  assert.deepEqual([a.measuredMs, a.missing, b.measuredMs], [13, 1, 17]);
  assert.deepEqual(a.rows.map(row => row.commands), [1, 0, 0, 1, 0, 0]);
  assert.equal(a.rows[0].bundles, 1);
  assert.deepEqual(gpuPassDifferences(a.rows, b.rows).map(row => [row.a?.index, row.b?.index, row.delta]), [
    [2, 1, 4], [0, 0, -2], [1, 2, 1], [3, 3, null], [4, undefined, null], [5, undefined, null], [undefined, 4, null],
  ]);
});

test('函数差值只按录制身份和证据口径配对，同名和未观测列留空', () => {
  const entry = (key, selfMs) => ({ key, selfMs, name: 'update' });
  const a = [entry('timing/1', 4), entry('timing/2', 0), entry(null, 3)];
  const b = [entry('sample/1', 6), entry('timing/2', 2), entry(null, 1)];
  assert.deepEqual(rankingDifferences(a, b, row => row.key, row => row.selfMs).map(row => row.delta), [2, null, null, null, null]);
});

test('GPU 合计区分无有效读回、实测零毫秒和未保存逐 Pass 样本的旧记录', () => {
  const frames = [1, 2, 3].map((frameId, i) => ({ frameId, callbackStart: i, callbackEnd: i + 1, passes: [{ passIndex: 0 }] }));
  const page = { frames, gpu: [
    { frameId: 1, totalMs: 0, samples: [] },
    { frameId: 2, totalMs: 0, samples: [{ passIndex: 0, ms: 0 }] },
    { frameId: 3, totalMs: 1.5, passes: { scene: 1.5 } },
  ] };
  const profile = { nodes, startTime: 1000000 };
  const joined = joinProfile({ profile, page, clocks: [clock, clock] });
  assert.deepEqual(joined.frames.map(f => [f.gpuMs, f.passes[0].ms]), [[null, null], [0, 0], [1.5, null]]);
});

function measuredFrame(frameId, callbackStart, callbackEnd, renderStart, renderEnd, encodeStart, start, end) {
  return { frameId, callbackStart, callbackEnd, visible: true, focused: true, foreground: true, focusContinuous: true, focusEpoch: 0,
    canvasGpuSubmissions: 1, canvasSubmitWindows: [{ encodeStart, start, end }], renderWindows: [{ start: renderStart, end: renderEnd }],
    renderRunId: 100, state: 'playing', outcome: 'running', raster: [100, 100], dynamicInstances: 1000, variant: 'baseline',
    renderTick: frameId * 100, pendingCast: { move: 'ultimate', sequence: frameId, impactTick: frameId * 100 + 4 },
    cast: { move: 'first', sequence: frameId - 1, tick: frameId * 100 - 20 }, passes: [] };
}

const measuredFrames = () => [measuredFrame(1, 1, 14, 3, 12, 4, 8, 10), measuredFrame(2, 16, 35, 19, 30, 21, 25, 27),
  measuredFrame(3, 50, 70, 55, 66, 58, 62, 65)];
function joinMeasuredSection(frames, timeDeltas = []) {
  return joinProfile({ clocks: [clock, clock], page: { frames, gpu: [] },
    profile: { nodes, startTime: 1000000, samples: timeDeltas.map(() => 3), timeDeltas } });
}
const joinMeasured = (...args) => joinMeasuredSection(...args).frames;

test('原生 submit 返回之间六段恰好相接；有符号差值回加；超长采样间距留空洞', () => {
  const raw = measuredFrames();
  raw[1].settlements = [{ phase: 'afterSubmit', move: 'first', sequence: 9, tick: 202, runId: 100 }];
  raw[2].settlements = [{ phase: 'afterSubmit', move: 'second', sequence: 10, tick: 302, runId: 100 }];
  const [first, baseline, slow] = joinMeasured(raw, [3000, 9000, 7500, 16000, 11000, 2500]);
  assert.match(first.submitSpan.reason, /首个/);
  assert.equal(baseline.submitSpan.totalMs, 17);
  assert.equal(baseline.cpuEstimateMs, 1);
  assert.deepEqual(baseline.submitSpan.segments.map(part => part.ms), [4, 2, 3, 2, 4, 2]);
  assert.equal(slow.submitSpan.totalMs, 38);
  assert.deepEqual(slow.submitSpan.segments.map(part => part.ms), [8, 15, 5, 3, 4, 3]);
  assert.deepEqual(slow.submitSpan.settlements.map(row => row.move), ['first']);
  assert.equal(baseline.submitSpan.settlements.length, 0);
  const comparison = compareSubmitSpans(slow, baseline);
  assert.deepEqual(comparison.segments.map(part => part.deltaMs), [4, 13, 2, 1, 0, 1]);
  assert.equal(comparison.segments.reduce((sum, part) => sum + part.deltaMs, 0), comparison.totalMs);
  assert.equal(compareSubmitSpans(baseline, slow).totalMs, -21);
  const [tail, gap] = slow.submitSpan.segments;
  assert.equal(tail.samples, 0);
  assert.equal(tail.unsampledMs, 8);
  assert.deepEqual([gap.samples, gap.estimateMs, gap.unsampledMs, gap.longestSampleGapMs], [3, 2.5, 12.5, 16]);
});

test('失焦、回调缺失、重复提交与无序时间不跨帧补值', () => {
  for (const [override, reason] of [
    [{ canvasGpuSubmissions: 0 }, /缺少/],
    [{ canvasGpuSubmissions: 2 }, /多次/],
    [{ canvasSubmitWindows: [{ encodeStart: 26, start: 25, end: 27 }] }, /时间戳/],
    [{ visible: false }, /失焦/],
  ]) {
    const raw = measuredFrames();
    Object.assign(raw[1], override);
    const [, invalid, next] = joinMeasured(raw);
    assert.match(invalid.submitSpan.reason, reason);
    assert.match(next.submitSpan.reason, reason);
    assert.equal(compareSubmitSpans(invalid, next), null);
  }
  const [first, second, third] = measuredFrames();
  assert.match(joinMeasured([first, third])[1].submitSpan.reason, /缺少回调/);
  assert.match(joinMeasured([first, { ...second, focusEpoch: 1 }])[1].submitSpan.reason, /焦点或可见性变化/);
});

test('较快对照按正在施放的大招及相对 tick、负载匹配，忽略历史结算标签', () => {
  const frames = joinMeasured(measuredFrames());
  const [, baseline, slow] = frames;
  assert.deepEqual(slow.skill, { move: 'ultimate', sequence: 3, phase: 'windup', offset: -4 });
  assert.deepEqual(suggestFrameComparison(frames, slow, 17), { frameId: baseline.frameId, candidates: 1 });
  assert.equal(suggestFrameComparison(frames, baseline, 17), null);
  assert.equal(suggestFrameComparison([slow, { ...baseline, skill: null }], slow, 17), null);
  assert.match(framePairMismatch(slow, { ...baseline, skill: { ...baseline.skill, offset: -3 } }).join(), /相对 tick/);
  assert.match(framePairMismatch(slow, { ...baseline, dynamicInstances: 800 }).join(), /动态实例/);
});

test('已到计划 tick 的当前技能要等同序号的真实结算，才进入结算后阶段', () => {
  const raw = measuredFrames();
  raw[1].pendingCast.impactTick = raw[1].renderTick;
  raw[2].pendingCast.impactTick = raw[2].renderTick;
  raw[2].cast = { move: 'ultimate', sequence: raw[2].pendingCast.sequence, tick: raw[2].renderTick };
  const [, due, settled] = joinMeasured(raw);
  assert.deepEqual(due.skill, { move: 'ultimate', sequence: 2, phase: 'impact-due', offset: 0 });
  assert.deepEqual(settled.skill, { move: 'ultimate', sequence: 3, phase: 'recovery', offset: 0 });
  assert.match(framePairMismatch(due, settled).join(), /阶段/);
});

test('自动对照使用本段提交中位附近的较快帧，手动仍可比较追赶或慢帧', () => {
  const { frames: [, base, slow], submitCadenceMs } = joinMeasuredSection(measuredFrames());
  assert.equal(submitCadenceMs, 27.5);
  for (const cadence of [8.3, 16.7]) {
    const frame = (frameId, ratio) => ({ ...base, frameId, submitSpan: { ...base.submitSpan, totalMs: cadence * ratio } });
    const selected = frame(slow.frameId, 1.5), short = frame(4, .25), long = frame(5, 1.3), normal = frame(6, .98), close = frame(7, 1);
    assert.equal(suggestFrameComparison([selected, short, long], selected, cadence), null);
    assert.deepEqual(suggestFrameComparison([selected, short, long, normal], selected, cadence), { frameId: 6, candidates: 1 });
    assert.deepEqual(suggestFrameComparison([selected, short, long, normal, close], selected, cadence), { frameId: 7, candidates: 2 });
    assert.deepEqual(framePairMismatch(selected, short), []);
  }
});

test('详细采集只在真实画布命令 submit 的原生调用两侧打点，并记住回调间失焦', () => {
  const frames = runInNewContext(`
    let clock = 0, queued;
    const performance = { now: () => clock };
    const document = new EventTarget();
    document.visibilityState = 'visible';
    document.hasFocus = () => true;
    const window = new EventTarget();
    window.requestAnimationFrame = callback => { queued = callback; };
    class GPUQueue { submit(list) { clock += list[0].cost; } }
    class GPUDevice {
      queue = new GPUQueue();
      createCommandEncoder() {
        clock += 2;
        return { beginRenderPass: () => ({ draw() {}, end() {} }), finish: () => ({ cost: 3 }) };
      }
    }
    class GPUTexture { createView() { return {}; } }
    class GPUCanvasContext { getCurrentTexture() { return new GPUTexture(); } }
    const device = new GPUDevice(), ctx = new GPUCanvasContext(), depth = {};
    const core = { device, ctx, sceneDepth: { view: depth }, drawDynamicBatches() {}, drawFrame() {
      device.queue.submit([{ cost: 4 }]);
      const encoder = device.createCommandEncoder({ label: 'frame' });
      encoder.beginRenderPass({ label: 'scene', depthStencilAttachment: { view: depth } }).end();
      const pass = encoder.beginRenderPass({ label: 'post', colorAttachments: [{ view: ctx.getCurrentTexture().createView() }] });
      pass.draw(3); pass.end();
      device.queue.submit([encoder.finish()]);
      clock += 2;
    } };
    const renderer = { core, render() { clock += 1; core.drawFrame(); clock += 1; } };
    window.__editor = { renderer, bridge: { batches() {} }, playCtl: { update() {} } };
    (${crowdPerformanceBootstrap})(false, false, true, true);
    (${installCrowdPerformance})();
    window.__crowdPerf.active = true;
    function frame() { clock += 2; renderer.render(); clock += 4; }
    window.requestAnimationFrame(frame); queued(clock);
    window.dispatchEvent(new Event('blur'));
    clock += 5;
    window.requestAnimationFrame(frame); queued(clock);
    JSON.stringify(window.__crowdPerf.frames);
  `, { EventTarget, Event });
  const [first, second] = JSON.parse(frames);
  assert.deepEqual(first.renderWindows, [{ start: 2, end: 15 }]);
  assert.deepEqual(first.canvasSubmitWindows, [{ encodeStart: 7, start: 9, end: 12 }]);
  assert.deepEqual([first.callbackStart, first.callbackEnd, first.canvasGpuSubmissions], [0, 19, 1]);
  assert.notEqual(first.focusEpoch, second.focusEpoch);
});

test('脚本内联映射还原定义地址；离线 HTML 对嵌入元数据转义', () => {
  const map = { version: 3, mappings: 'AAEE', sources: ['./original.ts'] };
  const scripts = { 5: { url: nodes[1].callFrame.url, sourceMapURL: 'data:application/json;base64,' + Buffer.from(JSON.stringify(map)).toString('base64') } };
  const result = locateProfileNodes(nodes, scripts);
  assert.deepEqual([result[2].url, result[2].line, result[2].column, result[2].mapped], ['http://localhost:5100/original.ts', 3, 3, true]);
  const html = renderFrameProfiler({ scene: '</script><script>alert(1)</script>', sections: [{ page: {} }] }, [{}], null);
  assert.equal(html.includes('</script><script>alert(1)'), false);
  const embedded = html.match(/id="capture-data">(.*?)<\/script>/s)[1];
  assert.equal(JSON.parse(embedded).scene, '</script><script>alert(1)</script>');
  const script = html.match(/<script>(.*?)<\/script>/s)[1];
  assert.doesNotThrow(() => new Script(script));
});

test('ABBA 区分无命中、变动的批次、未读回和正确配对', () => {
  const target = 'mesh:E-01', frames = Array.from({ length: 24 }, (_, i) => {
    const variant = ['A', 'B', 'B', 'A'][i % 4];
    const events = i === 20 ? [] : [{ op: 'drawIndexed', target: { key: target }, count: i === 18 ? 30 : 20,
      instances: 16, skipped: variant === 'B' }];
    return { frameId: i + 1, visible: true, focused: true, mainEncoderSubmitted: true, state: 'playing', outcome: 'running',
      raster: [100, 100], variant, passes: [{ kind: 'render', label: 'scene', events, ms: i === 16 ? null : (variant === 'A' ? 4 : 2) }] };
  });
  const result = compareGpuTarget(frames, target);
  assert.equal(result.missedFrames, 1);
  assert.equal(result.incompatible, 3);
  assert.equal(result.pairs.length, 9);
  assert.deepEqual(result.passes.map(p => [p.median, p.p10, p.p90, p.verdict]), [[2, 2, 2, 'observed']]);
  assert.equal(compareGpuTarget(frames, 'mesh:absent').pairs.length, 0);
});
