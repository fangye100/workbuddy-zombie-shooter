import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { calibratedOrigin, locateProfileNodes, joinProfile, compareGpuTarget } from './frame-profiler-model.mjs';
import { renderFrameProfiler } from './frame-profiler-report.mjs';

const clock = { before: 8, after: 9, timeOriginBefore: 1770000000, timeOriginAfter: 1770000000, navigationStartUs: 1000000, timestampUs: 1008500 };
const nodes = [
  { id: 1, children: [2], callFrame: { scriptId: '0', functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 } },
  { id: 2, children: [3], callFrame: { scriptId: '5', functionName: 'update', url: 'http://localhost:5100/update.ts', lineNumber: 0, columnNumber: 0 } },
  { id: 3, callFrame: { scriptId: '5', functionName: 'update', url: 'http://localhost:5100/update.ts', lineNumber: 0, columnNumber: 0 } },
];

test('逐帧时间窗裁掉空档；递归 inclusive 只计一次；同名 Pass 按序号关联', () => {
  const frames = [{ frameId: 8, callbackStart: 5.5, callbackEnd: 7, passes: [{ passIndex: 0 }, { passIndex: 1 }] },
    { frameId: 9, callbackStart: 8, callbackEnd: 10, passes: [] }];
  const profile = { nodes, startTime: 1004000, samples: [1, 3, 2, 3, 2], timeDeltas: [1000, 1000, 1000, 2000, 1000] };
  const page = { frames, gpu: [{ frameId: 8, totalMs: 2, samples: [{ passIndex: 1, ms: 2 }] }] };
  const locations = locateProfileNodes(nodes, {});
  const joined = joinProfile({ profile, page, clocks: [clock, clock], locations });
  assert.deepEqual(joined.frames.map(f => [f.cpuSamples, f.cpuEstimateMs]), [[1, .5], [1, 1]]);
  assert.deepEqual(joined.frames[0].functions.find(f => f.selfSamples), { id: 2, selfSamples: 1, totalSamples: 1, selfMs: .5, totalMs: .5 });
  assert.deepEqual(joined.stackLocations[3], [1, 2, 3]);
  assert.deepEqual(joined.frames[0].passes.map(p => p.ms), [null, 2]);
  assert.throws(() => calibratedOrigin([clock, { ...clock, timestampUs: 1050000 }]), /时钟/);
  assert.throws(() => calibratedOrigin([clock, { ...clock, timeOriginAfter: 9 }]), /时钟/);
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
