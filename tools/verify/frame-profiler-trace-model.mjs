import { lowerBound } from './frame-profiler-analysis.mjs';

const threadKey = event => event.pid + ':' + event.tid;
const duration = event => event.dur ?? 0;
const boundaryToleranceUs = 2000;

function interval(start, end) {
  if (!start || !end) return { reason: '缺少成对的 Chrome 时间标记' };
  if (threadKey(start) !== threadKey(end)) return { reason: '起止标记跨进程或线程' };
  if (end.ts < start.ts) return { reason: 'Chrome 墙钟标记顺序异常' };
  const wallUs = end.ts - start.ts;
  const threadUs = Number.isFinite(start.tts) && Number.isFinite(end.tts) ? end.tts - start.tts : NaN;
  const clockIssue = !Number.isFinite(threadUs) ? '起止标记缺少线程时钟 tts' :
    threadUs < 0 || threadUs > wallUs ? '线程时钟与墙钟范围不一致' : null;
  return { pid: start.pid, tid: start.tid, startUs: start.ts, endUs: end.ts, wallUs,
    startThreadUs: start.tts ?? null, endThreadUs: end.tts ?? null,
    threadUs: clockIssue ? null : threadUs, deltaUs: clockIssue ? null : wallUs - threadUs, clockIssue };
}

function boundary(marks, prefix, scope, id, clock, originUs) {
  const key = prefix + scope + ':' + id + ':';
  const start = marks.get(key + 'start') ?? [], end = marks.get(key + 'end') ?? [];
  if (start.length > 1 || end.length > 1) return { reason: 'Chrome 时间标记重名，无法确认唯一范围' };
  const span = interval(start[0], end[0]);
  if (span.reason) return span;
  if (!Number.isFinite(clock?.start) || !Number.isFinite(clock?.end) ||
      Math.abs(span.startUs - originUs - clock.start * 1000) > boundaryToleranceUs ||
      Math.abs(span.endUs - originUs - clock.end * 1000) > boundaryToleranceUs) return { reason: 'Chrome trace 与页面标记时钟未对齐' };
  return span;
}

function timeIndex(events) {
  const items = [...events].sort((a, b) => a.ts - b.ts);
  let last = -Infinity;
  return { items, end: items.map(event => last = Math.max(last, event.ts + duration(event))) };
}

function intersect(index, start, end) {
  if (!index || end <= start) return [];
  const selected = [];
  for (let i = lowerBound(index.end, start); i < index.items.length; i++) {
    const event = index.items[i];
    if (event.ts >= end) break;
    const from = Math.max(start, event.ts), until = Math.min(end, event.ts + duration(event));
    if (until > from || !duration(event) && event.ts >= start) {
      selected.push({ event, from, until });
    }
  }
  return selected;
}

function detail({ event, from, until }) {
  return { name: event.name, source: event.source, file: event.file, line: event.line, reason: event.reason,
    startUs: from, endUs: until, wallUs: until - from, clipped: from !== event.ts || until !== event.ts + duration(event) };
}

function focusEvents(items) {
  const relevant = items.filter(({ event }) => /GC|Garbage|Deopt|Compil|Optimiz/i.test(event.name));
  const ranked = [...relevant].sort((a, b) => (b.until - b.from) - (a.until - a.from));
  return { total: relevant.length, rows: ranked.slice(0, 6).map(detail) };
}

function frameCollections(trace, events, tasks, originUs) {
  const { callback, gap } = trace;
  if (callback.reason || !events?.collections) return [];
  const start = gap?.reason ? callback.startUs : gap.startUs;
  return intersect(events.collections, start, callback.endUs)
    .map(row => row.event).filter(row => row.ts >= start)
    .map(row => {
      const end = row.ts + row.dur;
      const enclosing = intersect(tasks, row.ts, end).map(hit => hit.event)
        .filter(task => task.ts <= row.ts && task.ts + task.dur >= end && (task.source || task.file))
        .sort((a, b) => a.dur - b.dur)[0];
      const nearbyMarking = row.name === 'MajorGC' ? intersect(events.marking, row.ts - 1e6, row.ts + 1)
        .map(hit => hit.event).filter(event => event.ts <= row.ts).slice(-4) : [];
      const lastStart = events.starts.items[lowerBound(events.starts.times, row.ts + 1) - 1];
      const lastMajor = events.major.items[lowerBound(events.major.times, row.ts) - 1];
      const markingStart = row.name === 'MajorGC' && lastStart && (!lastMajor || lastStart.ts >= lastMajor.ts + lastMajor.dur) ?
        { ...lastStart.markingStart, beforeMs: (row.ts - lastStart.ts) / 1000, epoch: lastStart.gcEpoch } : null;
      return { name: row.name, area: row.ts < callback.startUs ? 'gap' : 'callback', pid: row.pid, tid: row.tid,
        startMs: (row.ts - originUs) / 1000, endMs: (end - originUs) / 1000, wallUs: row.dur,
        threadUs: Number.isFinite(row.tdur) && row.tdur >= 0 ? row.tdur : null,
        reason: row.gcReason ?? row.reason, heapBefore: row.heapBefore, heapAfter: row.heapAfter,
        task: enclosing && { source: enclosing.source, file: enclosing.file, line: enclosing.line },
        markingStart,
        marking: nearbyMarking.map(mark => ({ name: mark.name, epoch: mark.gcEpoch, beforeMs: (row.ts - mark.ts) / 1000 })),
      };
    });
}

function gapWork(tasks, events, start, end, complete) {
  const matches = intersect(tasks, start, end), seen = new Set();
  let coveredUs = 0, right = start, longest = null, taskCount = 0;
  for (const row of matches) {
    const id = JSON.stringify([row.event.ts, row.event.dur, row.event.source, row.event.file, row.event.line]);
    if (seen.has(id)) continue;
    seen.add(id); taskCount++;
    if (row.until > right) coveredUs += row.until - Math.max(right, row.from);
    right = Math.max(right, row.until);
    if (!longest || row.until - row.from > longest.until - longest.from) longest = row;
  }
  const observed = focusEvents(intersect(events, start, end));
  const children = longest ? intersect(events, longest.from, longest.until)
    .sort((a, b) => (b.until - b.from) - (a.until - a.from)).slice(0, 8).map(detail) : [];
  return { taskCount, coveredUs: tasks ? coveredUs : null, uncoveredUs: complete && tasks ? end - start - coveredUs : null,
    longest: longest && { ...detail(longest), children }, observed,
    coverageIssue: !tasks ? '此 renderer 线程没有可辨识的 RunTask 证据' : !complete ? 'Trace 覆盖不完整，未覆盖墙钟无法确定' : null };
}

function solveOrder(frame, solve) {
  const submit = frame.canvasSubmitWindows?.length === 1 ? frame.canvasSubmitWindows[0] : null;
  const mark = solve.traceClock;
  if (!Number.isFinite(mark?.start) || !Number.isFinite(mark?.end) || !Number.isFinite(submit?.start) || !Number.isFinite(submit?.end)) return 'unknown';
  if (mark.end <= submit.start) return 'before';
  if (mark.start >= submit.end) return 'after';
  return 'crossing';
}

function callbackGap(previous, frame) {
  if (!previous) return { reason: '该段首个回调没有相邻前帧' };
  if (!Number.isSafeInteger(previous.frameId) || previous.frameId + 1 !== frame.frameId) return { reason: '两帧之间缺少连续回调' };
  for (const current of [previous, frame]) {
    if (current.foreground !== true || current.visible !== true || current.focused !== true || current.focusContinuous !== true ||
        !Number.isFinite(current.focusEpoch)) return { reason: '失焦、隐藏或缺少连续前台证据' };
  }
  if (previous.focusEpoch !== frame.focusEpoch) return { reason: '相邻回调之间发生焦点或可见性变化' };
  const bounds = [previous.callbackStart, previous.callbackEnd, frame.callbackStart, frame.callbackEnd];
  if (bounds.some((time, i) => !Number.isFinite(time) || i > 0 && time < bounds[i - 1])) {
    return { reason: '相邻回调时间缺失或顺序异常' };
  }
  const start = previous.trace.callback, end = frame.trace.callback;
  if (start.reason || end.reason) return { reason: '缺少前后两个可关联的回调边界' };
  return interval({ pid: start.pid, tid: start.tid, ts: start.endUs, tts: start.endThreadUs },
    { pid: end.pid, tid: end.tid, ts: end.startUs, tts: end.startThreadUs });
}

/** Derive per-frame trace evidence once. Raw Chrome events stay in capture.json. */
export function joinFrameTrace(raw, frames, originUs, page) {
  if (!raw) return null;
  const { status, prefix, dataLossOccurred, error, peakUsage } = raw;
  const receipt = { status, dataLossOccurred, error, peakUsage, markFailures: page.traceMarkFailures ?? 0, malformedEvents: 0,
    callbacks: 0, measuredCallbacks: 0, unplacedSolves: 0 };
  if (typeof prefix !== 'string' || !prefix || !Array.isArray(raw.events)) return receipt;
  const marks = new Map(), eventLists = new Map(), taskLists = new Map();
  for (const event of raw.events) {
    if (!event || !['mark', 'task', 'event'].includes(event.kind) || typeof event.name !== 'string' ||
        ![event.ts, event.pid, event.tid].every(Number.isFinite) || event.dur !== undefined && (!Number.isFinite(event.dur) || event.dur < 0) ||
        event.kind === 'task' && !(event.dur > 0)) {
      receipt.malformedEvents++; continue;
    }
    const index = event.kind === 'mark' ? marks : event.kind === 'task' ? taskLists : eventLists;
    const key = event.kind === 'mark' ? event.name : threadKey(event);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(event);
  }
  const eventTime = new Map([...eventLists].map(([key, rows]) => [key, timeIndex(rows)]));
  const startsOf = (rows, condition) => {
    const items = rows.filter(condition).sort((a, b) => a.ts - b.ts);
    return { items, times: items.map(row => row.ts) };
  };
  const gcTime = new Map([...eventLists].map(([key, rows]) => [key, {
    collections: timeIndex(rows.filter(row => (row.name === 'MajorGC' || row.name === 'MinorGC') && row.dur > 0)),
    marking: timeIndex(rows.filter(row => /GCIncrementalMarking/.test(row.name) && row.name !== 'V8.GCIncrementalMarkingStart')),
    starts: startsOf(rows, row => row.name === 'V8.GCIncrementalMarkingStart'),
    major: startsOf(rows, row => row.name === 'MajorGC' && row.dur > 0),
  }]));
  const taskTime = new Map([...taskLists].map(([key, rows]) => [key, timeIndex(rows)]));
  const lastAgents = new Map();
  const missing = '缺少可对齐的当前回调标记';
  for (const frame of frames) {
    const callback = boundary(marks, prefix, 'frame', frame.frameId, frame.traceClock, originUs);
    if (!callback.reason) receipt.callbacks++;
    if (Number.isFinite(callback.threadUs)) receipt.measuredCallbacks++;
    const solves = (frame.crowdSolves ?? []).map(row => {
      let span = boundary(marks, prefix, 'solve', row.traceId, row.traceClock, originUs);
      if (!span.reason && (callback.reason || threadKey(callback) !== threadKey(span) ||
          span.startUs < callback.startUs || span.endUs > callback.endUs)) span = { reason: callback.reason ? missing : 'solve 标记与该回调线程或边界不符' };
      const agents = row.metrics?.agents, previousAgents = lastAgents.get(row.runId);
      if (row.runId != null && Number.isFinite(agents)) lastAgents.set(row.runId, agents);
      return { tick: row.tick, agents, previousAgents, order: solveOrder(frame, row), span };
    });
    const events = callback.reason ? null : focusEvents(intersect(eventTime.get(threadKey(callback)), callback.startUs, callback.endUs));
    let solveCpuUs = solves.length ? 0 : null, previousEnd = -Infinity;
    for (const { span } of solves) {
      if (!Number.isFinite(span.threadUs) || span.startUs < previousEnd) { solveCpuUs = null; break; }
      solveCpuUs += span.threadUs; previousEnd = span.endUs;
    }
    frame.trace = { callback, solves, solveCpuUs, events };
  }
  const complete = status === 'captured' && dataLossOccurred === false && receipt.malformedEvents === 0;
  for (const [i, frame] of frames.entries()) {
    const { trace, submitSpan } = frame;
    const previousFrame = frames[i - 1];
    const gap = callbackGap(previousFrame, frame);
    trace.gap = gap.reason ? gap : { ...gap,
      ...gapWork(taskTime.get(threadKey(gap)), eventTime.get(threadKey(gap)), gap.startUs, gap.endUs, complete) };
    const thread = threadKey(trace.callback);
    trace.gc = frameCollections(trace, gcTime.get(thread), taskTime.get(thread), originUs);
    const prior = submitSpan?.segments && previousFrame?.frameId === submitSpan.previousFrameId ? previousFrame : null;
    const previous = prior?.trace?.callback;
    trace.previousFrameId = prior?.frameId ?? null;
    trace.tailSolves = prior?.trace?.solves.filter(row => row.order !== 'before') ?? null;
    const tailStartMs = submitSpan?.segments?.[0]?.start;
    if (!previous?.reason && Number.isFinite(previous?.endUs) && Number.isFinite(tailStartMs)) {
      trace.tailStartUs = originUs + tailStartMs * 1000;
      trace.tailEvents = focusEvents(intersect(eventTime.get(threadKey(previous)), trace.tailStartUs, previous.endUs));
    }
  }
  const outside = page.crowdDiagnostics?.outsideCallbacks?.crowdSolves ?? [];
  if (outside.length) {
    const gaps = frames.map(frame => frame.trace.gap).filter(gap => !gap.reason).sort((a, b) => a.endUs - b.endUs);
    const ends = gaps.map(gap => gap.endUs);
    for (const row of outside) {
      const span = boundary(marks, prefix, 'solve', row.traceId, row.traceClock, originUs);
      const gap = span.reason ? null : gaps[lowerBound(ends, span.endUs)];
      if (!gap || span.startUs < gap.startUs || threadKey(span) !== threadKey(gap)) { receipt.unplacedSolves++; continue; }
      (gap.solves ??= []).push({ tick: row.tick, agents: row.metrics?.agents, span, order: 'gap' });
    }
  }
  return receipt;
}
