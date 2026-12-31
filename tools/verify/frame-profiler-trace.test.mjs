import assert from 'node:assert/strict';
import test from 'node:test';
import { Script } from 'node:vm';
import { filterFrameTrace, recordBrowserTrace } from './frame-profiler-trace.mjs';
import { joinFrameTrace } from './frame-profiler-trace-model.mjs';
import { joinProfile } from './frame-profiler-model.mjs';
import { renderFrameProfiler } from './frame-profiler-report.mjs';

const prefix = 'aether-fixture:', origin = 1000000;
const point = (name, ms, tts, pid = 10, tid = 20) => ({ name: prefix + name, cat: 'blink.user_timing', ph: 'I', pid, tid, ts: origin + ms * 1000, tts });
const event = (name, from, to, args, pid = 10, tid = 20) => ({ name, cat: 'toplevel', ph: to === null ? 'I' : 'X', pid, tid,
  ts: origin + from * 1000, dur: to === null ? undefined : (to - from) * 1000, args });
const previousSolve = { tick: 900, runId: 1, metrics: { agents: 1185 }, traceId: 1, traceClock: { start: 4.5, end: 5.5 } };
const currentSolves = [
  { tick: 901, runId: 1, metrics: { agents: 1189 }, traceId: 2, traceClock: { start: 13.5, end: 14.5 } },
  { tick: 902, runId: 1, metrics: { agents: 1189 }, traceId: 3, traceClock: { start: 17.25, end: 18.25 } },
];
function makeFrames() {
  const frame = (frameId, from, to, renderStart, encodeStart, submitStart, submitEnd, renderEnd, crowdSolves) => ({
    frameId, callbackStart: from, callbackEnd: to, traceClock: { start: from, end: to }, passes: [], crowdSolves,
    visible: true, focused: true, foreground: true, focusContinuous: true, focusEpoch: 1, canvasGpuSubmissions: 1,
    renderWindows: [{ start: renderStart, end: renderEnd }], canvasSubmitWindows: [{ encodeStart, start: submitStart, end: submitEnd }],
  });
  return [frame(1, 1, 7, 2, 2.5, 3, 4, 5, [previousSolve]), frame(2, 13, 20, 15, 15.25, 15.5, 16, 17, currentSolves)];
}
function makeEvents() {
  const native = { src_func: 'ScheduledActionSendBeginMainFrame', src_file: 'cc/trees/proxy_impl.cc', src_line: 42, url: 'private' };
  const repeated = event('ThreadControllerImpl::RunTask', 6, 9, { src_func: 'prior callback' });
  return [point('frame:1:start', 1, 1000), point('frame:1:end', 7, 4000), point('frame:2:start', 13, 6800), point('frame:2:end', 20, 10000),
    point('solve:1:start', 4.5, 2900), point('solve:1:end', 5.5, 3600), point('solve:2:start', 13.5, 6900), point('solve:2:end', 14.5, 7500),
    point('solve:3:start', 17.25, null), point('solve:3:end', 18.25, null),
    repeated, repeated, event('ThreadControllerImpl::RunTask', 8, 11, native), event('RunTask', 12, 14),
    event('V8.GC_MC_INCREMENTAL', 8.5, 9, {}), event('V8.DeoptimizeCode', 9.5, null, { reason: 'wrong map' }),
    event('ThreadControllerImpl::RunTask', 7, 13, { src_func: 'Foreign browser renderer' }, 99, 20),
    event('V8.DeoptimizeCode', 5, null, {}, 10, 90), event('RunTask', 23, 24, {}, 10, 20)];
}
const chromeReceipt = events => ({ status: 'captured', prefix, dataLossOccurred: false, events: filterFrameTrace(events, prefix) });
const clock = { before: 8, after: 9, timeOriginBefore: 1770000000, timeOriginAfter: 1770000000, navigationStartUs: origin, timestampUs: origin + 8500 };
const section = trace => ({ trace, clocks: [clock, clock], page: { frames: makeFrames(), gpu: [] }, profile: { nodes: [], startTime: origin } });

test('Trace 只留目标线程，核对墙钟、线程时钟、多次求解和裁剪去重的空档任务', () => {
  const raw = chromeReceipt(makeEvents());
  assert.ok(!JSON.stringify(raw).includes('private'));
  assert.equal(raw.events.filter(row => row.pid !== 10 || row.tid !== 20).length, 0);
  assert.ok(!raw.events.some(row => row.ts === origin + 23000));
  const joined = joinProfile(section(raw));
  assert.deepEqual([joined.trace.callbacks, joined.trace.measuredCallbacks], [2, 2]);
  const { callback, gap, tailSolves, solves, solveCpuUs } = joined.frames[1].trace;
  assert.deepEqual([callback.wallUs, callback.threadUs, callback.deltaUs], [7000, 3200, 3800]);
  assert.deepEqual([gap.wallUs, gap.threadUs, gap.deltaUs, gap.coveredUs, gap.uncoveredUs, gap.taskCount], [6000, 2800, 3200, 5000, 1000, 3]);
  assert.deepEqual([gap.longest.source, gap.longest.file, gap.longest.wallUs], ['ScheduledActionSendBeginMainFrame', 'cc/trees/proxy_impl.cc', 3000]);
  assert.deepEqual(gap.longest.children.map(row => row.name), ['V8.GC_MC_INCREMENTAL', 'V8.DeoptimizeCode']);
  assert.deepEqual(tailSolves.map(row => [row.order, row.tick, row.span.threadUs]), [['after', 900, 700]]);
  assert.deepEqual(solves.map(row => [row.order, row.tick, row.span.threadUs, row.previousAgents]), [['before', 901, 600, 1185], ['after', 902, null, 1189]]);
  assert.equal(solveCpuUs, null);
  assert.match(solves[1].span.clockIssue, /tts/);
  assert.match(joined.frames[0].trace.gap.reason, /首个/);
  const html = renderFrameProfiler({ options: { trace: true }, sections: [{ page: {} }] }, [joined], null);
  assert.match(html, /Chrome Trace · 主线程/);
  assert.doesNotThrow(() => new Script(html.match(/<script>(.*?)<\/script>/s)[1]));
});

test('Trace 丢失、跨线程、时钟异常、缺少任务和跨段均保留缺项', () => {
  const raw = chromeReceipt(makeEvents());
  const lost = joinProfile(section({ ...raw, status: 'loss', dataLossOccurred: true }));
  assert.equal(lost.frames[1].trace.gap.coveredUs, 5000);
  assert.equal(lost.frames[1].trace.gap.uncoveredUs, null);
  const noTasks = joinProfile(section({ ...raw, events: raw.events.filter(row => row.kind !== 'task') }));
  assert.equal(noTasks.frames[1].trace.gap.uncoveredUs, null);
  assert.match(noTasks.frames[1].trace.gap.coverageIssue, /没有可辨识/);
  const crossThread = { ...raw, events: raw.events.map(row => row.name === prefix + 'frame:2:end' ? { ...row, tid: 21 } : row) };
  const invalid = joinProfile(section(crossThread));
  assert.match(invalid.frames[1].trace.callback.reason, /跨进程或线程/);
  assert.match(invalid.frames[1].trace.gap.reason, /回调边界/);
  const shifted = { ...raw, events: raw.events.map(row => row.kind === 'mark' ? { ...row, ts: row.ts + 3000 } : row) };
  assert.match(joinProfile(section(shifted)).frames[1].trace.callback.reason, /未对齐/);
  const unit = section(raw), expectFrames = unit.page.frames;
  expectFrames[1].frameId += 1;
  expectFrames[1].submitSpan = { reason: '两次提交之间缺少回调' };
  joinFrameTrace(raw, expectFrames, origin, unit.page);
  assert.match(expectFrames[1].trace.gap.reason, /缺少连续回调/);
});

test('缺 GPU 提交或 render 边界时仍保留可确证的回调空档，提交尾段留空', () => {
  for (const index of [0, 1]) {
    for (const missing of [{ canvasGpuSubmissions: 0, canvasSubmitWindows: [] }, { renderWindows: [] }]) {
      const recording = section(chromeReceipt(makeEvents()));
      Object.assign(recording.page.frames[index], missing);
      const [, frame] = joinProfile(recording).frames;
      assert.match(frame.submitSpan.reason, /缺少主画布提交或 render 边界/);
      assert.equal(frame.trace.tailSolves, null);
      assert.equal(frame.trace.tailEvents, undefined);
      assert.deepEqual([frame.trace.gap.wallUs, frame.trace.gap.coveredUs, frame.trace.gap.uncoveredUs], [6000, 5000, 1000]);
      assert.equal(frame.trace.gap.longest.source, 'ScheduledActionSendBeginMainFrame');
    }
  }
});

test('缺连续前台、原始回调顺序无效或相邻回调 Trace 跨线程时不推断空档', () => {
  const raw = chromeReceipt(makeEvents());
  for (const override of [{ visible: false }, { focused: false }, { foreground: false }, { focusContinuous: false },
    { focusEpoch: 2 }, { callbackStart: 5 }, { frameId: 3 }]) {
    const recording = section(raw);
    Object.assign(recording.page.frames[1], override);
    const [, frame] = joinProfile(recording).frames;
    assert.match(frame.trace.gap.reason, /失焦|焦点|顺序|缺少连续回调/);
    assert.equal(frame.trace.gap.coveredUs, undefined);
  }
  const cross = chromeReceipt(makeEvents().map(row => row.name.startsWith(prefix + 'frame:2:') ? { ...row, tid: 21 } : row));
  assert.match(joinProfile(section(cross)).frames[1].trace.gap.reason, /跨进程或线程/);
});

test('回调外求解只在同线程的完整空档内归属', () => {
  const raw = chromeReceipt([...makeEvents(), point('solve:4:start', 10, 5500), point('solve:4:end', 11, 6200),
    point('solve:5:start', 11.5, 6400, 10, 21), point('solve:5:end', 12.5, 6700, 10, 21)]);
  const recording = section(raw);
  recording.page.crowdDiagnostics = { outsideCallbacks: { crowdSolves: [
    { traceId: 4, traceClock: { start: 10, end: 11 }, tick: 903 },
    { traceId: 5, traceClock: { start: 11.5, end: 12.5 }, tick: 904 },
  ] } };
  const joined = joinProfile(recording);
  assert.equal(joined.trace.unplacedSolves, 1);
  assert.deepEqual(joined.frames[1].trace.gap.solves.map(row => [row.tick, row.span.threadUs]), [[903, 700]]);
});

test('Major GC 在后继帧空档保留原因、堆大小及未被标记步挤掉的开始证据', () => {
  const task = event('ThreadControllerImpl::RunTask', 10, 12, { src_func: 'IncrementalMarkingJob::ScheduleTask', src_file: 'v8/mark.cc' });
  const marking = event('V8.GCIncrementalMarkingStart', 6, 6.4, { value: {
    reason: 'global allocation limit', gc_reason: 'task', global_allocation_limit: 1000, global_consumed_bytes: 1100,
    old_gen_allocation_limit: 500, old_gen_consumed_bytes: 650, irrelevant: 'private',
  } });
  const pulses = Array.from({ length: 8 }, (_, i) => event('V8.GCIncrementalMarking', 8 + i / 8, 8 + (i + 1) / 8, { epoch: 77 }));
  const major = { ...event('MajorGC', 10.1, 11.5, { type: 'finalize incremental marking via task',
    usedHeapSizeBefore: 1000, usedHeapSizeAfter: 800 }), dur: 1400, tdur: 950 };
  const minor = event('MinorGC', 15, 15.5, {});
  const foreign = event('MajorGC', 12, 12.5, {}, 10, 22);
  const raw = chromeReceipt([...makeEvents(), task, marking, ...pulses, major, minor, foreign]);
  assert.ok(!JSON.stringify(raw).includes('private'));
  const [first, second] = joinProfile(section(raw)).frames;
  assert.equal(first.trace.gc.length, 0);
  assert.deepEqual(second.trace.gc.map(row => [row.name, row.area, row.startMs, row.wallUs, row.threadUs]),
    [['MajorGC', 'gap', 10.1, 1400, 950], ['MinorGC', 'callback', 15, 500, null]]);
  const [gc, missing] = second.trace.gc;
  assert.deepEqual([gc.reason, gc.heapBefore, gc.heapAfter], ['finalize incremental marking via task', 1000, 800]);
  assert.equal(gc.task.source, 'IncrementalMarkingJob::ScheduleTask');
  assert.deepEqual(gc.markingStart, { reason: 'global allocation limit', trigger: 'task', globalLimit: 1000, globalUsed: 1100,
    oldLimit: 500, oldUsed: 650, beforeMs: 4.1, epoch: undefined });
  assert.equal(gc.marking.length, 4);
  assert.equal(missing.heapBefore, undefined);
  assert.equal(missing.markingStart, null);
});

class TestSocket extends EventTarget {
  closed = false;
  close() { this.closed = true; }
  reply(method, params) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); }
}

test('Trace 已被占用时单列失败且不会结束别人的会话', async () => {
  const ws = new TestSocket(), calls = [];
  const cdp = { async send(method) { calls.push(method); throw Error('Tracing already started'); } };
  const controller = await recordBrowserTrace(cdp, ws, { prefix });
  const receipt = await controller.finish();
  assert.equal(controller.prefix, null);
  assert.equal(receipt.status, 'unavailable');
  assert.match(receipt.error, /already started/);
  assert.deepEqual(calls, ['Tracing.start']);
  assert.equal(ws.closed, true);
});

test('仅结束自身的 Trace，分块读取后关闭流，延迟或读取失败仍返回回执', async () => {
  for (const failure of [false, true]) {
    const ws = new TestSocket(), calls = [], json = Buffer.from(JSON.stringify({ traceEvents: makeEvents() }));
    let reads = 0;
    const cdp = { async send(method) {
      calls.push(method);
      if (method === 'Tracing.end') ws.reply('Tracing.tracingComplete', { stream: 'handle', dataLossOccurred: false });
      if (method === 'IO.read') {
        if (failure) throw Error('broken stream');
        const part = reads++ ? json.subarray(170) : json.subarray(0, 170);
        return { data: part.toString('base64'), base64Encoded: true, eof: reads === 2 };
      }
      return {};
    } };
    const controller = await recordBrowserTrace(cdp, ws, { prefix, timeoutMs: 100 });
    assert.equal(controller.prefix, prefix);
    const receipt = await controller.finish();
    assert.equal(await controller.finish(), receipt);
    assert.equal(receipt.status, failure ? 'unavailable' : 'captured');
    assert.deepEqual(calls, ['Tracing.start', 'Tracing.end', 'IO.read', ...failure ? [] : ['IO.read'], 'IO.close']);
    assert.equal(ws.closed, true);
    if (!failure) assert.deepEqual(receipt.events, filterFrameTrace(makeEvents(), prefix));
  }
});
