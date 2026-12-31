import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { installFrameProfilerGpu } from './frame-profiler-page.mjs';

function recordFixture(deep) {
  const result = runInNewContext(`(() => {
    let span = null;
    globalThis.PerformanceObserver = class {
      static supportedEntryTypes = [];
      takeRecords() { return []; }
    };
    globalThis.GPURenderPipeline = class {};
    globalThis.GPUComputePipeline = class {};
    const core = { drawFrame() {}, encodeDynamic() {}, drawDynamicBatches() {}, staticStream: { draw() {} } };
    const perf = { restores: [] };
    globalThis.window = { __crowdPerf: perf, __editor: { renderer: { core }, playCtl: { session: {} } } };
    if (${deep}) window.__frameDeep = { current: () => span };
    (${installFrameProfilerGpu})();
    const profiler = perf.frameProfiler;
    profiler.configure('pipeline:scene:solid');
    const frames = [], native = [];
    const call = (f, name) => (...args) => {
      native.push([f, name, ...args]);
      return name;
    };
    const passFor = (f, kind, label, index) => profiler.recordPass({
      setPipeline: call(f, 'pipeline'), draw: call(f, 'draw'), executeBundles: call(f, 'bundles'),
      drawIndexedIndirect: call(f, 'indirect'), dispatchWorkgroups: call(f, 'dispatch'),
    }, kind, label, index);
    for (let f = 0; f < 4; f++) {
      const frame = perf.current = { frameId: f + 1 };
      profiler.startFrame(frame);
      span = f ? null : 0;
      const pass = passFor(f, 'render', 'scene', 0);
      pass.setPipeline({ label: 'solid' });
      span = f + 10;
      pass.draw(3, undefined, f ? 0 : -0);
      pass.drawIndexedIndirect({ label: 'positions' }, f === 3 ? 16 : 0);
      pass.executeBundles([{ label: 'prepared' }, {}]);
      const compute = passFor(f, 'compute', 'update', 1);
      compute.setPipeline({ label: 'sim' });
      compute.dispatchWorkgroups(4);
      frames.push(frame);
    }
    const packed = frames.every(f => f.passes.every(p => p.events.every(Number.isInteger)));
    profiler.restoreEventRecords(frames);
    const signedZero = Object.is(frames[0].passes[0].events[1].args[2], -0);
    const hasScope = Object.hasOwn(frames[0].passes[0].events[0], 'cpuSpan');
    return JSON.stringify({ packed, signedZero, hasScope, frames, native });
  })()`);
  return JSON.parse(result);
}

for (const deep of [false, true]) test('紧凑 Pass 事件保持导出身份、次序和原生 ABBA 调用 · ' + (deep ? 'Deep' : '普通'), () => {
  const { packed, signedZero, hasScope, frames, native } = recordFixture(deep);
  assert.equal(packed, true);
  assert.equal(signedZero, true);
  assert.equal(hasScope, deep);
  assert.deepEqual(frames.map(frame => frame.variant), ['A', 'B', 'B', 'A']);
  for (const [i, frame] of frames.entries()) {
    const skipped = frame.variant === 'B', cpuScope = value => deep ? { cpuSpan: value } : {};
    const target = { key: 'pipeline:scene:solid', kind: 'pipeline', name: 'solid' };
    assert.deepEqual(frame.passes[0].events, [
      { op: 'setPipeline', pipeline: 'solid', ...cpuScope(i ? null : 0) },
      { op: 'draw', pipeline: 'solid', target, args: [3, null, 0], skipped, ...cpuScope(i + 10), count: 3, instances: 1 },
      { op: 'drawIndexedIndirect', pipeline: 'solid', target, indirectBuffer: 'positions', offset: i === 3 ? 16 : 0,
        skipped, ...cpuScope(i + 10), count: null, instances: null },
      { op: 'executeBundles', pipeline: null, target, bundles: ['prepared', null], skipped, ...cpuScope(i + 10), count: null, instances: null },
    ]);
    assert.deepEqual(frame.passes[1].events, [
      { op: 'setPipeline', pipeline: 'sim', ...cpuScope(i + 10) },
      { op: 'dispatchWorkgroups', pipeline: 'sim', target: { key: null, kind: 'pipeline', name: 'sim' },
        args: [4], skipped: false, ...cpuScope(i + 10), count: null, instances: null },
    ]);
  }
  assert.deepEqual(native.filter(call => call[1] === 'draw'), [[0, 'draw', 3, null, 0], [3, 'draw', 3, null, 0]]);
  assert.deepEqual(native.filter(call => call[1] === 'bundles'), [
    [0, 'bundles', [{ label: 'prepared' }, {}]], [1, 'bundles', []], [2, 'bundles', []], [3, 'bundles', [{ label: 'prepared' }, {}]],
  ]);
  assert.deepEqual(native.filter(call => call[1] === 'dispatch').length, 4);
});
