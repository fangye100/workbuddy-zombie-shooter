/** Offline join and statistics; all original browser values are kept in capture.json. */
import { profileFunctionKey, sampleSeries, timingSeries, workerClock } from './frame-profiler-analysis.mjs';
import { joinFrameTrace } from './frame-profiler-trace-model.mjs';
import { joinAllocations } from './frame-profiler-allocation-model.mjs';

export const CPU_SAMPLE_INTERVAL_US = 1000;

export function calibratedOrigin(clocks) {
  if (clocks.length < 2) throw Error('需要录制前后两次 CPU 时钟校准');
  for (const clock of clocks) {
    const { before, after, timeOriginBefore, timeOriginAfter, navigationStartUs, timestampUs } = clock;
    const monotonicPageMs = (timestampUs - navigationStartUs) / 1000;
    if (![before, after, timeOriginBefore, timeOriginAfter, navigationStartUs, timestampUs].every(Number.isFinite) ||
        timeOriginBefore !== timeOriginAfter || timeOriginBefore !== clocks[0].timeOriginBefore || before > after ||
        monotonicPageMs < before - 1 || monotonicPageMs > after + 1 || Math.abs(navigationStartUs - clocks[0].navigationStartUs) > 100) {
      throw Error('CPU profile 单调时钟无法与页面回调对齐');
    }
  }
  return clocks[0].navigationStartUs;
}

function decodeMappings(map) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let source = 0, originalLine = 0, originalColumn = 0, name = 0;
  return map.mappings.split(';').map(line => {
    let column = 0;
    return line.split(',').filter(Boolean).map(segment => {
      let value = 0, place = 1;
      const fields = [];
      for (const char of segment) {
        const digit = alphabet.indexOf(char);
        if (digit < 0) throw Error('无效的 Source Map VLQ');
        value += (digit & 31) * place;
        if (digit & 32) place *= 32;
        else { fields.push(value & 1 ? -Math.floor(value / 2) : Math.floor(value / 2)); value = 0; place = 1; }
      }
      column += fields[0];
      if (fields.length < 4) return { column };
      source += fields[1]; originalLine += fields[2]; originalColumn += fields[3];
      if (fields.length > 4) name += fields[4];
      return { column, source, originalLine, originalColumn, name: fields.length > 4 ? name : undefined };
    });
  });
}

/** CDP Debugger.scriptParsed supplies Vite's inline map. No per-script network calls. */
export function locateProfileNodes(nodes, scripts) {
  const maps = new Map(), locations = {};
  for (const node of nodes) {
    const f = node.callFrame;
    const raw = { name: f.functionName || '(匿名)', url: f.url || '', line: f.lineNumber >= 0 ? f.lineNumber + 1 : null,
      column: f.columnNumber >= 0 ? f.columnNumber + 1 : null, mapped: false };
    const script = scripts[f.scriptId];
    if (!maps.has(f.scriptId)) {
      let decoded = null;
      try {
        const [head, body] = script?.sourceMapURL?.startsWith('data:') ? script.sourceMapURL.split(/,(.*)/s) : [];
        if (body) {
          const map = JSON.parse(head.includes(';base64') ? Buffer.from(body, 'base64').toString() : decodeURIComponent(body));
          if (map.version === 3 && map.mappings) decoded = { map, lines: decodeMappings(map) };
        }
      } catch { /* Raw CDP location remains available if map parsing fails. */ }
      maps.set(f.scriptId, decoded);
    }
    const decoded = maps.get(f.scriptId), line = decoded?.lines[f.lineNumber];
    const pos = line?.findLast(x => x.column <= f.columnNumber);
    if (pos?.source !== undefined) {
      const source = decoded.map.sources[pos.source];
      if (source) {
        let url = source;
        try { url = new URL(source, decoded.map.sourceRoot ? new URL(decoded.map.sourceRoot.replace(/\/?$/, '/'), script.url) : script.url).href; } catch { /* Retain relative path. */ }
        locations[node.id] = { name: f.functionName || decoded.map.names?.[pos.name] || '(匿名)', url,
          line: pos.originalLine + 1, column: pos.originalColumn + 1, mapped: true, generated: raw };
        continue;
      }
    }
    locations[node.id] = raw;
  }
  return locations;
}

const submitSegments = [
  ['previousTail', '上一帧提交后尾段'],
  ['callbackGap', '回调间空档'],
  ['beforeRender', '本帧渲染前'],
  ['beforeEncode', '渲染内编码前'],
  ['encodeToSubmit', '主编码至提交前'],
  ['submit', '原生 submit 调用'],
];

function canvasTiming(frame) {
  if (frame.canvasGpuSubmissions > 1 || frame.canvasSubmitWindows?.length > 1 || frame.renderWindows?.length > 1) {
    return { reason: '有多次主画布提交或 render，边界不唯一' };
  }
  if (frame.canvasGpuSubmissions !== 1 || frame.canvasSubmitWindows?.length !== 1 || frame.renderWindows?.length !== 1) {
    return { reason: '缺少主画布提交或 render 边界' };
  }
  if (!Number.isFinite(frame.focusEpoch) || !frame.focusContinuous || !frame.foreground || !frame.visible || !frame.focused) {
    return { reason: '失焦、隐藏或缺少连续前台证据' };
  }
  const [submit] = frame.canvasSubmitWindows, [render] = frame.renderWindows;
  const times = [frame.callbackStart, render.start, submit.encodeStart, submit.start, submit.end, render.end, frame.callbackEnd];
  if (times.some((time, i) => !Number.isFinite(time) || i > 0 && time < times[i - 1])) return { reason: '时间戳缺失或顺序异常' };
  return { submit, render };
}

function submitSpan(previous, frame, previousTiming, timing, longFrames) {
  if (!previous) return { reason: '该段首个回调没有上一帧提交' };
  if (previous.frameId + 1 !== frame.frameId) return { reason: '两次提交之间缺少回调' };
  if (timing.reason) return { reason: '本帧' + timing.reason };
  if (previousTiming.reason) return { reason: '上一帧' + previousTiming.reason };
  if (previous.focusEpoch !== frame.focusEpoch) return { reason: '两次提交之间发生焦点或可见性变化' };
  if (previous.callbackEnd > frame.callbackStart || previousTiming.submit.end >= timing.submit.end) {
    return { reason: '相邻回调重叠或提交返回时间未前进' };
  }
  const { submit, render } = timing;
  const bounds = [previousTiming.submit.end, previous.callbackEnd, frame.callbackStart, render.start, submit.encodeStart, submit.start, submit.end];
  const settlements = [
    ...(previous.settlements ?? []).filter(cast => cast.phase === 'afterSubmit'),
    ...(frame.settlements ?? []).filter(cast => cast.phase === 'betweenCallbacks' || cast.phase === 'throughSubmit'),
  ];
  return { previousFrameId: previous.frameId, totalMs: bounds.at(-1) - bounds[0], settlements,
    longFrames: longFrames.filter(row => row.startTime < bounds.at(-1) && row.startTime + row.duration > bounds[0]),
    segments: submitSegments.map(([key, label], i) => ({ key, label, start: bounds[i], end: bounds[i + 1],
      ms: bounds[i + 1] - bounds[i], samples: 0, estimateMs: 0, longestSampleGapMs: null, stacks: [] })) };
}

function skillContext(frame) {
  const { pendingCast, renderTick, cast, renderRunId } = frame;
  if (!Number.isFinite(renderTick) || !Number.isFinite(renderRunId)) return null;
  if (pendingCast && cast?.sequence === pendingCast.sequence && Number.isFinite(cast.tick)) {
    return { move: pendingCast.move, sequence: pendingCast.sequence, phase: 'recovery', offset: renderTick - cast.tick };
  }
  if (pendingCast && Number.isFinite(pendingCast.impactTick)) {
    const offset = renderTick - pendingCast.impactTick;
    return { move: pendingCast.move, sequence: pendingCast.sequence, phase: offset < 0 ? 'windup' : 'impact-due', offset };
  }
  const settled = frame.submitSpan.settlements?.filter(row => row.runId === renderRunId);
  if (!pendingCast && settled?.length === 1) {
    const [event] = settled;
    return { move: event.move, sequence: event.sequence, phase: 'settlement', offset: renderTick - event.tick };
  }
  return null;
}

export function framePairMismatch(frame, baseline) {
  const reasons = [];
  if (frame.frameId === baseline.frameId) reasons.push('同一帧');
  if (!frame.submitSpan?.segments || !baseline.submitSpan?.segments) reasons.push('缺少完整提交区间');
  const a = frame.skill, b = baseline.skill;
  if (!a || !b) reasons.push('缺少可匹配的当前技能阶段');
  else if (a.move !== b.move || a.phase !== b.phase || a.offset !== b.offset) reasons.push('招式、阶段或结算相对 tick 不同');
  if (frame.state !== 'playing' || baseline.state !== 'playing' || frame.outcome !== baseline.outcome ||
      frame.renderRunId !== baseline.renderRunId || frame.variant !== baseline.variant || String(frame.raster) !== String(baseline.raster)) {
    reasons.push('运行代次、Play 状态、测量组或分辨率不同');
  }
  const signature = value => (value.submitSpan?.settlements ?? []).map(row => row.move + ':' + row.phase).join(',');
  if (signature(frame) !== signature(baseline)) reasons.push('区间内实际技能结算记录不同');
  const near = (x, y) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= Math.max(1, Math.max(x, y) * .05);
  if (!near(frame.dynamicInstances, baseline.dynamicInstances) || !near(frame.drawDispatchCount, baseline.drawDispatchCount)) {
    reasons.push('动态实例或绘制／调度条数差距超过门槛，或缺少计数');
  }
  return reasons;
}

export function suggestFrameComparison(frames, frame, submitCadenceMs) {
  if (!frame.skill || !frame.submitSpan?.segments || !Number.isFinite(submitCadenceMs)) return null;
  const tolerance = submitCadenceMs * .15;
  let closest = null, candidates = 0;
  for (const candidate of frames) {
    const ms = candidate.submitSpan?.totalMs;
    if (!Number.isFinite(ms) || ms >= frame.submitSpan.totalMs || Math.abs(ms - submitCadenceMs) > tolerance ||
        framePairMismatch(frame, candidate).length) continue;
    candidates++;
    if (!closest || Math.abs(ms - submitCadenceMs) < Math.abs(closest.submitSpan.totalMs - submitCadenceMs)) closest = candidate;
  }
  return closest ? { frameId: closest.frameId, candidates } : null;
}

export function compareSubmitSpans(frame, baseline) {
  const a = frame.submitSpan, b = baseline.submitSpan;
  if (!a?.segments || !b?.segments) return null;
  return { totalMs: a.totalMs - b.totalMs,
    segments: a.segments.map((segment, i) => ({ segment, baseline: b.segments[i], deltaMs: segment.ms - b.segments[i].ms })) };
}

export function joinProfile(section) {
  const { profile, page, clocks } = section;
  const locations = section.locations ?? locateProfileNodes(profile.nodes, {});
  const originUs = calibratedOrigin(clocks);
  const intervalUs = section.intervalUs ?? CPU_SAMPLE_INTERVAL_US;
  const series = sampleSeries(profile, originUs, intervalUs, locations);
  const tracks = [{ id: 'main', label: '主线程', status: 'captured', intervalUs, series, timing: timingSeries(page.timing) }];
  for (const [index, worker] of (section.workers?.rows ?? []).entries()) {
    const { targetId, url, status, error, markerError, nestedError, detached, joinedDuring } = worker;
    const track = { id: targetId, label: 'Worker ' + (index + 1) + (url ? ' · ' + url : ''), status, error, markerError, nestedError, detached, joinedDuring, intervalUs };
    if (worker.profile) try {
      const offset = workerClock(worker, clocks, originUs);
      track.series = sampleSeries(worker.profile, originUs, intervalUs, worker.locations ?? locateProfileNodes(worker.profile.nodes, {}));
      track.timing = timingSeries(worker.timing, offset);
    } catch (error) { track.error = error.message; track.status = 'unaligned'; }
    tracks.push(track);
  }
  const byId = new Map(page.gpu.map(gpu => [gpu.frameId, gpu]));
  const stackLocations = series.paths;
  const frames = page.frames.map(frame => {
    const gpu = byId.get(frame.frameId), passMs = new Map(gpu?.samples?.map(p => [p.passIndex, p.ms]));
    const longFrames = (page.longFrames ?? []).filter(row => row.startTime < frame.callbackEnd && row.startTime + row.duration > frame.callbackStart);
    return { ...frame, passes: frame.passes.map(pass => ({ ...pass, ms: passMs.get(pass.passIndex) ?? null })),
      gpuMs: gpu?.samples?.length === 0 ? null : gpu?.totalMs ?? null, cpuSamples: 0, cpuEstimateMs: 0, functions: [], stacks: [], longFrames };
  });
  const timing = frames.map(canvasTiming);
  const segmentRows = [];
  for (const [i, frame] of frames.entries()) {
    frame.submitSpan = submitSpan(frames[i - 1], frame, timing[i - 1], timing[i], page.longFrames ?? []);
    frame.skill = skillContext(frame);
    frame.drawDispatchCount = frame.passes.reduce((n, pass) =>
      n + (pass.events ?? []).reduce((count, event) => count + Number(event.count !== undefined && !event.skipped), 0), 0);
    for (const segment of frame.submitSpan.segments ?? []) segmentRows.push({ segment, stacks: new Map() });
  }
  const rows = frames.map(() => ({ functions: new Map(), stacks: new Map() }));
  const functionKeys = Object.fromEntries(Object.entries(locations).map(([id, meta]) => [id, profileFunctionKey(meta)]));
  let cursor = 0, segmentCursor = 0;
  const ids = series.leaves;
  for (const [i, leaf] of ids.entries()) {
    const time = series.times[i], gap = series.gaps[i];
    const estimateStart = time - Math.min(gap, intervalUs / 1000);
    const stack = stackLocations[leaf];
    if (!stack) continue;
    while (segmentCursor < segmentRows.length && time >= segmentRows[segmentCursor].segment.end) segmentCursor++;
    const part = segmentRows[segmentCursor];
    if (part && time >= part.segment.start) {
      const { segment, stacks } = part;
      const estimateMs = time - Math.max(estimateStart, segment.start);
      const row = stacks.get(leaf) ?? { leaf, samples: 0, estimateMs: 0 };
      row.samples++; row.estimateMs += estimateMs; stacks.set(leaf, row);
      segment.samples++; segment.estimateMs += estimateMs;
      segment.longestSampleGapMs = Math.max(segment.longestSampleGapMs ?? 0, gap);
    }
    while (cursor < frames.length && time >= frames[cursor].callbackEnd) cursor++;
    const frame = frames[cursor];
    if (!frame || time < frame.callbackStart) continue;
    const weight = Math.max(0, time - Math.max(estimateStart, frame.callbackStart));
    frame.cpuSamples++; frame.cpuEstimateMs += weight;
    const { functions, stacks } = rows[cursor];
    const stackRow = stacks.get(leaf) ?? { leaf, samples: 0, estimateMs: 0 };
    stackRow.samples++; stackRow.estimateMs += weight; stacks.set(leaf, stackRow);
    const seen = new Set();
    for (const id of stack) {
      const key = functionKeys[id], row = functions.get(key) ?? { id, selfSamples: 0, totalSamples: 0, selfMs: 0, totalMs: 0 };
      if (!seen.has(key)) { row.totalSamples++; row.totalMs += weight; seen.add(key); }
      if (id === leaf) { row.selfSamples++; row.selfMs += weight; }
      functions.set(key, row);
    }
  }
  for (const { segment, stacks } of segmentRows) {
    segment.stacks = [...stacks.values()].sort((a, b) => b.estimateMs - a.estimateMs);
    segment.unsampledMs = Math.max(0, segment.ms - segment.estimateMs);
  }
  for (const [i, frame] of frames.entries()) {
    const { functions, stacks } = rows[i];
    frame.functions = [...functions.values()].sort((a, b) => b.selfMs - a.selfMs || b.totalMs - a.totalMs || b.totalSamples - a.totalSamples);
    frame.stacks = [...stacks.values()].sort((a, b) => b.estimateMs - a.estimateMs || b.samples - a.samples);
  }
  const submitCadenceMs = quantile(frames.filter(f => f.state === 'playing' && f.outcome === 'running' && f.submitSpan.segments)
    .map(f => f.submitSpan.totalMs), .5);
  const trace = joinFrameTrace(section.trace, frames, originUs, page);
  return { frames, locations, stackLocations, originUs, profileSamples: ids.length, submitCadenceMs, tracks, trace,
    allocations: joinAllocations(section.allocations, page),
    workerDiscoveryErrors: section.workers?.discoveryErrors, workerCapture: Boolean(section.workers), crowdDiagnostics: page.crowdDiagnostics };
}

const quantile = (values, percentile) => {
  const sorted = [...values].sort((a, b) => a - b), idx = (sorted.length - 1) * percentile;
  const low = Math.floor(idx), high = Math.ceil(idx);
  return sorted.length ? sorted[low] + (sorted[high] - sorted[low]) * (idx - low) : null;
};

/** Adjacent AB / BA pairs from ABBA blocks. Compare a pass occurrence only if the selected draw signature matches. */
export function compareGpuTarget(frames, target) {
  const groups = new Map(), pairs = [];
  let hits = 0, misses = 0, skippedDraws = 0, incompatible = 0;
  const inspect = frame => {
    const occurrences = new Map(), selected = new Map();
    for (const pass of frame.passes) {
      const name = pass.kind + ':' + pass.label, ordinal = (occurrences.get(name) ?? 0) + 1;
      occurrences.set(name, ordinal);
      const draws = pass.events.filter(e => e.target?.key === target);
      if (!draws.length) continue;
      const key = name + ' #' + ordinal;
      selected.set(key, { pass, draws: draws.length, skipped: draws.filter(d => d.skipped).length,
        signature: JSON.stringify(draws.map(d => [d.op, d.pipeline, d.subMesh, d.count, d.instances, d.args, d.bundles?.length, d.indirectBuffer])) });
    }
    if (selected.size) hits++; else misses++;
    for (const item of selected.values()) skippedDraws += item.skipped;
    return selected;
  };
  const selected = frames.map(inspect);
  for (let i = 0; i + 1 < frames.length; i += 2) {
    const flip = frames[i].variant === 'B', ai = i + Number(flip), bi = i + Number(!flip), a = frames[ai], b = frames[bi];
    if (a.variant !== 'A' || b.variant !== 'B' || Math.abs(a.frameId - b.frameId) !== 1 ||
        [a, b].some(f => !f.visible || !f.focused || f.state !== 'playing' || !f.mainEncoderSubmitted) ||
        String(a.raster) !== String(b.raster) || a.outcome !== b.outcome) { incompatible++; continue; }
    for (const key of new Set([...selected[ai].keys(), ...selected[bi].keys()])) {
      const ap = selected[ai].get(key), bp = selected[bi].get(key);
      if (!ap || !bp || !Number.isFinite(ap.pass.ms) || !Number.isFinite(bp.pass.ms) || ap.signature !== bp.signature || ap.skipped || bp.skipped !== bp.draws) { incompatible++; continue; }
      const row = { pass: key, aFrame: a.frameId, bFrame: b.frameId, direction: flip ? 'BA' : 'AB',
        aMs: ap.pass.ms, bMs: bp.pass.ms, deltaMs: ap.pass.ms - bp.pass.ms };
      pairs.push(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
  }
  const passes = [...groups.entries()].map(([pass, rows]) => {
    const ds = rows.map(r => r.deltaMs), p10 = quantile(ds, .1), median = quantile(ds, .5), p90 = quantile(ds, .9);
    const ab = rows.filter(r => r.direction === 'AB'), ba = rows.filter(r => r.direction === 'BA');
    return { pass, pairs: ds.length, median, p10, p90, ab: ab.length, ba: ba.length,
      aP50: quantile(rows.map(r => r.aMs), .5), bP50: quantile(rows.map(r => r.bMs), .5),
      verdict: ds.length < 8 || !ab.length || !ba.length ? 'insufficient' : p10 <= 0 && p90 >= 0 ? 'overlaps-zero' : 'observed' };
  });
  return { target, hitFrames: hits, missedFrames: misses, skippedDraws, incompatible, pairs, passes };
}
