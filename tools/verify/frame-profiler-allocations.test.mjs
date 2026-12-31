import assert from 'node:assert/strict';
import test from 'node:test';
import { Script, runInNewContext } from 'node:vm';
import { installAllocationClock, startFrameAllocations } from './frame-profiler-allocations.mjs';
import { joinAllocations, selectAllocationWindows } from './frame-profiler-allocation-model.mjs';

const node = (id, functionName, children = [], url = '') => ({
  id, callFrame: { functionName, scriptId: '4', url, lineNumber: url ? 4 : -1, columnNumber: 0 }, children,
});
const markerPrefix = 'probe_';
const markers = Array.from({ length: 5 }, (_, i) => ({ name: markerPrefix + i, edge: i === 0 ? 'start' : i === 4 ? 'end' : 'pulse',
  beforeMs: i * 750, afterMs: i * 750 + .2 }));
const head = node(1, '(root)', [
  node(2, 'draw', [node(3, 'sample', [], '/effect.ts')], '/pass.ts'),
  node(4, 'probe_0', [node(5, 'allocate')]), node(6, 'probe_1'), node(7, 'probe_3'), node(8, 'probe_4'),
  node(9, 'probe_missing_receipt', [node(10, 'fill')]),
]);
const data = (ordinal, nodeId, size = 20) => ({ ordinal, nodeId, size });
const samples = [
  data(31, 3), data(28, 3), data(26, 8), data(23, 3, 40), data(22, 9), data(21, 10), data(20, 7), data(18, 3, 80),
  data(16, 2), data(12, 6), data(10, 6), data(9, 3, 60), data(8, 3, 100), data(4, 5), data(3, 4), data(1, 2),
];
const raw = { markerPrefix, markers, profile: { head, samples }, status: 'captured', samplingInterval: 16384 };
const page = { start: 0, elapsedMs: 3000 };

test('分配窗口只统计已证实的 ordinal 夹段，缺标扩窗并保留完整根栈', () => {
  const joined = joinAllocations(raw, page);
  assert.equal(joined.missed, 1);
  assert.equal(joined.markerSamples, 8);
  assert.equal(joined.outside, 3);
  assert.deepEqual(joined.windows.map(w => [w.startMs, w.endMs, w.afterOrdinal, w.beforeOrdinal, w.missed, w.bytes, w.samples]),
    [[0, 750.2, 4, 10, 0, 160, 2], [750, 2250.2, 12, 20, 1, 100, 2], [2250, 3000.2, 20, 26, 0, 40, 1]]);
  assert.deepEqual(joined.windows[0].rows[0].stacks, [{ nodeId: 3, bytes: 160, samples: 2 }]);
  assert.deepEqual([joined.nodes[3].name, joined.nodes[3].parent, joined.nodes[2].parent], ['sample', 2, 1]);
  assert.deepEqual(selectAllocationWindows(joined.windows, {}, { startMs: 1200, endMs: 1207 }).map(row => row.kind), ['before', 'crossing']);
  assert.deepEqual(selectAllocationWindows(joined.windows, { callbackStart: 1310, callbackEnd: 1320 }).map(row => row.window.missed), [1]);
  assert.deepEqual(selectAllocationWindows(joined.windows, {}, { startMs: 750.1, endMs: 757 }).map(row => row.kind), ['crossing', 'crossing']);
});

test('无采样与乱序标记保留缺项，不将整段估算冒充选帧数据', () => {
  assert.equal(joinAllocations(undefined, page), null);
  const noPins = joinAllocations({ ...raw, profile: { head, samples: [data(1, 2)] } }, page);
  assert.equal(noPins.outside, 1);
  assert.equal(noPins.missed, 5);
  assert.deepEqual(noPins.windows, []);
  const disorder = joinAllocations({ ...raw, profile: { head, samples: [data(16, 2), data(20, 4), data(10, 7)] } }, page);
  assert.equal(disorder.invalid, 1);
  assert.deepEqual(disorder.windows, []);
});

test('页面时标串行生成独立名称，停止后清掉定时器和最后一份数组', () => {
  const result = runInNewContext(`(() => {
    let time = 0, next;
    const queued = [];
    globalThis.performance = { now: () => time++ };
    globalThis.setTimeout = callback => { queued.push(callback); next = callback; return callback; };
    globalThis.clearTimeout = timer => { if (timer === next) next = null; };
    globalThis.window = { __crowdPerf: { active: false, restores: [] } };
    (${installAllocationClock})([function pulse0(){return [0]}, function pulse1(){return [1]}, function pulse2(){return [2]}], 750);
    const perf = window.__crowdPerf;
    perf.allocationClock.begin(); perf.active = true; next(); perf.active = false; perf.allocationClock.end();
    const result = { markers: perf.allocationClock.snapshot(), anchor: perf.allocationClock.anchor, pending: Boolean(next), scheduled: queued.length };
    perf.restores[0](); result.removed = !perf.allocationClock;
    return JSON.stringify(result);
  })()`);
  assert.deepEqual(JSON.parse(result), { markers: [
    { name: 'pulse0', edge: 'start', beforeMs: 0, afterMs: 1 },
    { name: 'pulse1', edge: 'pulse', beforeMs: 2, afterMs: 3 },
    { name: 'pulse2', edge: 'end', beforeMs: 4, afterMs: 5 },
  ], anchor: null, pending: false, scheduled: 2, removed: true });
});

test('主页面仅结束一次自有堆采样，不在录制中读取或启动失败后停止', async () => {
  for (const failure of [false, true]) {
    const calls = [];
    const cdp = {
      async eval(source) {
        if (source === '__crowdPerf.allocationClock.snapshot()') return markers;
        calls.push(source.startsWith('delete') ? 'cleanup' : 'install');
        assert.doesNotThrow(() => new Script(source));
      },
      async send(name, params) {
        calls.push(name);
        if (name === 'HeapProfiler.startSampling') {
          assert.deepEqual(params, { samplingInterval: 16384, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
          if (failure) throw Error('不可用');
        }
        if (name === 'HeapProfiler.stopSampling') return { profile: { head, samples } };
      },
    };
    const capture = await startFrameAllocations(cdp, {});
    assert.equal(calls.includes('HeapProfiler.stopSampling'), false);
    const [first, second] = await Promise.all([capture.finish(), capture.finish()]);
    assert.equal(first, second);
    assert.equal(first.status, failure ? 'unavailable' : 'captured');
    assert.deepEqual(calls, ['install', 'HeapProfiler.enable', 'HeapProfiler.startSampling', failure ? 'cleanup' : 'HeapProfiler.stopSampling']);
  }
});
