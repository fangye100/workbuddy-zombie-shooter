/** Prepare compact, per-thread time indexes once when rebuilding a capture. */
export function sampleSeries(profile, originUs, intervalUs, locations) {
  const parent = new Map(profile.nodes.flatMap(node => (node.children ?? []).map(child => [child, node.id])));
  const nodes = new Set(profile.nodes.map(node => node.id)), paths = {}, times = [], leaves = [], gaps = [];
  const samples = profile.samples ?? [], deltas = profile.timeDeltas ?? [];
  const { startTime, endTime } = profile;
  const invalidClock = () => Error('CPU profile 样本时钟缺失或不完整');
  if (!Array.isArray(samples) || !Array.isArray(deltas) || samples.length !== deltas.length || !Number.isFinite(startTime) ||
      endTime !== undefined && (!Number.isFinite(endTime) || endTime < startTime)) throw invalidClock();
  let absolute = startTime, outOfOrderDeltas = 0;
  const timestamps = deltas.map(delta => {
    if (!Number.isFinite(delta)) throw invalidClock();
    absolute += delta;
    if (!Number.isFinite(absolute) || absolute < startTime || endTime !== undefined && absolute > endTime) throw invalidClock();
    if (delta < 0) outOfOrderDeltas++;
    return absolute;
  });
  // Chrome can emit a small backward jump. Accumulate signed deltas first, then sort sample IDs with their timestamps.
  const order = outOfOrderDeltas ? [...samples.keys()].sort((a, b) => timestamps[a] - timestamps[b] || a - b) : samples.keys();
  let previous = startTime;
  for (const index of order) {
    const timestamp = timestamps[index], leaf = samples[index];
    times.push((timestamp - originUs) / 1000); gaps.push((timestamp - previous) / 1000); leaves.push(leaf);
    previous = timestamp;
    if (paths[leaf] || !nodes.has(leaf)) continue;
    const path = [], visited = new Set();
    for (let id = leaf; nodes.has(id); id = parent.get(id)) {
      if (visited.has(id)) throw Error('CPU profile 调用栈存在循环引用');
      visited.add(id); path.push(id);
    }
    paths[leaf] = path.reverse();
  }
  const end = (endTime ?? previous) - originUs;
  const nonzero = gaps.filter(gap => gap > 0).sort((a, b) => a - b);
  return { paths, times, leaves, gaps, locations, intervalUs, outOfOrderDeltas,
    start: (startTime - originUs) / 1000, end: end / 1000,
    spacing: nonzero.length ? { median: nonzero[Math.floor((nonzero.length - 1) / 2)], max: nonzero.at(-1) } : null };
}

/** Confirm the saved V8 timestamps against monotonic readings bracketing both commands. */
export function workerClock(worker, clocks, originUs) {
  const check = (bracket, eventUs) => {
    if (bracket?.length !== 2 || !Number.isFinite(eventUs)) return null;
    const [[before, base], [after, endBase]] = bracket;
    if (![before, base, after, endBase].every(Number.isFinite) || base !== endBase || after < before) return null;
    const offset = base - clocks[0].timeOriginBefore, mapped = (eventUs - originUs) / 1000 - offset;
    return mapped >= before - 2 && mapped <= after + 2 ? offset : null;
  };
  const start = check(worker.startClock, worker.profile.startTime), end = check(worker.stopClock, worker.profile.endTime);
  if (start === null || start !== end) throw Error('Worker V8 时钟未通过起止括测，逐帧对齐不可用');
  return start;
}

export function timingSeries(timing, offset = 0) {
  if (!timing) return null;
  const maxEnd = [], children = {};
  let end = -Infinity;
  const spans = timing.spans.map(([parent, method, start, finish, frame], i) => {
    if (Number.isFinite(finish)) end = Math.max(end, finish + offset);
    maxEnd.push(Number.isFinite(end) ? end : -Number.MAX_VALUE);
    if (parent >= 0 && Number.isFinite(finish)) (children[parent] ??= []).push(i);
    return [parent, method, start + offset, Number.isFinite(finish) ? finish + offset : null, frame];
  });
  return { methods: timing.methods, spans, maxEnd, children, issues: timing.issues, maxSpans: timing.maxSpans };
}

export function timingPath(series, index) {
  const path = [];
  if (!Number.isInteger(index) || index < 0) return path;
  for (let i = index; i >= 0;) {
    const row = series.spans[i];
    if (!row || !Number.isFinite(row[3]) || row[0] >= i) return [];
    path.push(row[1]); i = row[0];
  }
  return path.reverse();
}

export function lowerBound(values, threshold) {
  let left = 0, right = values.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (values[middle] < threshold) left = middle + 1; else right = middle;
  }
  return left;
}

export function profileWindow(frame, scope) {
  if (scope === 'callback') return [frame.callbackStart, frame.callbackEnd];
  const parts = frame.submitSpan?.segments;
  if (!parts) return null;
  if (scope === 'submit-span') return [parts[0].start, parts.at(-1).end];
  const part = parts.find(row => row.key === scope);
  return part ? [part.start, part.end] : null;
}

export function sampleWindow(series, window) {
  if (!series || !window || !window.every(Number.isFinite)) return null;
  const [start, end] = window, { times, leaves, gaps, paths, locations } = series;
  const rows = new Map(), coverage = { windowMs: Math.max(0, end - start), estimateMs: 0, longestMs: null,
    count: 0, idle: 0, gc: 0, unknown: 0, profileOverlapMs: Math.max(0, Math.min(end, series.end) - Math.max(start, series.start)) };
  for (let i = lowerBound(times, start), stop = lowerBound(times, end); i < stop; i++) {
    const leaf = leaves[i], path = paths[leaf];
    if (!path) { coverage.unknown++; continue; }
    const gap = gaps[i], time = times[i];
    const duration = time - Math.max(start, time - Math.min(gap, series.intervalUs / 1000));
    const row = rows.get(leaf) ?? { path, count: 0, totalMs: 0, selfMs: 0 };
    row.count++; row.totalMs += duration; row.selfMs += duration; rows.set(leaf, row);
    coverage.estimateMs += duration; coverage.count++;
    coverage.longestMs = Math.max(coverage.longestMs ?? 0, gap);
    const name = locations[leaf]?.name;
    if (name === '(idle)') coverage.idle++;
    if (name === '(garbage collector)') coverage.gc++;
  }
  return { rows: [...rows.values()], ...coverage, uncoveredMs: Math.max(0, coverage.windowMs - coverage.estimateMs) };
}

export function timingWindow(series, window) {
  if (!series || !window || !window.every(Number.isFinite)) return null;
  const [start, end] = window, rows = new Map();
  const clip = row => Math.max(0, Math.min(end, row[3]) - Math.max(start, row[2]));
  for (let i = lowerBound(series.maxEnd, start); i < series.spans.length; i++) {
    const span = series.spans[i];
    if (span[2] >= end) break;
    if (!Number.isFinite(span[3]) || span[3] < start) continue;
    const path = timingPath(series, i);
    if (!path.length) continue;
    const id = path.join('/'), totalMs = clip(span), count = Number(span[2] >= start);
    if (!count && !totalMs) continue;
    const childMs = (series.children[i] ?? []).reduce((sum, index) => sum + clip(series.spans[index]), 0);
    const row = rows.get(id) ?? { path, count: 0, totalMs: 0, selfMs: 0 };
    row.count += count; row.totalMs += totalMs; row.selfMs += Math.max(0, totalMs - childMs); rows.set(id, row);
  }
  return { rows: [...rows.values()], windowMs: Math.max(0, end - start) };
}

export function profileFunctionKey(location) {
  return JSON.stringify([location?.name, location?.url, location?.line, location?.column]);
}

/** Collapse one thread's chains within the main callback's wall-clock window. */
export function frameFunctionRanking(frame, track, mode = 'auto') {
  const bounds = profileWindow(frame, 'callback');
  const wallMs = bounds.every(Number.isFinite) && bounds[1] >= bounds[0] ? bounds[1] - bounds[0] : null;
  if (!(wallMs > 0)) return { wallMs, evidence: null, rows: [], hotspot: null };

  const timing = mode === 'sample' ? null : timingWindow(track?.timing, bounds), functions = new Map();
  for (const { path, count, totalMs, selfMs } of timing?.rows ?? []) {
    const id = path.at(-1), meta = track.timing.methods[id];
    if (!meta) continue;
    const row = functions.get(id) ?? { ...meta, key: 'timing/' + id, calls: 0, totalMs: 0, selfMs: 0 };
    row.calls += count;
    // Outer invocations already include nested invocations of the same method.
    if (path.indexOf(id) === path.length - 1) row.totalMs += totalMs;
    row.selfMs += selfMs;
    functions.set(id, row);
  }
  let rows = [...functions.values()], evidence = 'timing';
  let estimateMs = null;
  if (!rows.length && mode !== 'timing') {
    evidence = 'sample';
    const series = track?.series, locations = series?.locations;
    const appendSample = (meta, totalMs, selfMs) => {
      if (!meta || ['(root)', '(idle)', '(program)', '(garbage collector)'].includes(meta.name)) return;
      // A name without a source position is insufficient to pair a sampled symbol across frames.
      const key = meta.url && Number.isFinite(meta.line) && Number.isFinite(meta.column) ? 'sample/' + profileFunctionKey(meta) : null;
      rows.push({ name: meta.name, location: meta, key, calls: null, totalMs, selfMs });
    };
    if (track?.id !== 'main' && track?.id != null) {
      const sample = sampleWindow(series, bounds), sampled = new Map();
      estimateMs = sample?.estimateMs ?? null;
      for (const leaf of sample?.rows ?? []) {
        const seen = new Set();
        for (const id of leaf.path) {
          const meta = locations[id], key = profileFunctionKey(meta);
          const row = sampled.get(key) ?? { meta, totalMs: 0, selfMs: 0 };
          if (!seen.has(key)) row.totalMs += leaf.totalMs;
          if (id === leaf.path.at(-1)) row.selfMs += leaf.selfMs;
          sampled.set(key, row); seen.add(key);
        }
      }
      for (const { meta, totalMs, selfMs } of sampled.values()) appendSample(meta, totalMs, selfMs);
    } else {
      estimateMs = frame.cpuEstimateMs ?? null;
      // joinProfile already groups these main-thread estimates by definition and deduplicates recursion.
      for (const { id, totalMs, selfMs } of frame.functions ?? []) appendSample(locations?.[id], totalMs, selfMs);
    }
  }
  const hotspot = rows.reduce((best, row) => row.selfMs > 0 && (!best || row.selfMs > best.selfMs ||
    row.selfMs === best.selfMs && row.totalMs > best.totalMs) ? row : best, null);
  const unattributedMs = Math.max(0, wallMs - rows.reduce((sum, row) => sum + row.selfMs, 0));
  return { wallMs, evidence: rows.length ? evidence : null, rows, hotspot, estimateMs, unattributedMs };
}

export function frameGpuRanking(frame) {
  let measuredMs = null, missing = 0;
  const rows = frame.passes.map(pass => {
    let draws = 0, dispatches = 0, bundles = 0;
    const pipelines = new Set();
    for (const event of pass.events) {
      if (event.op === 'setPipeline') {
        if (event.pipeline && event.pipeline !== '未命名管线') pipelines.add(event.pipeline);
      } else if (!event.skipped) {
        if (event.op.startsWith('draw')) draws++;
        else if (event.op.startsWith('dispatch')) dispatches++;
        else if (event.op === 'executeBundles') bundles += event.bundles?.length ?? 0;
      }
    }
    const ms = Number.isFinite(pass.ms) ? pass.ms : null;
    if (ms === null) missing++; else measuredMs = (measuredMs ?? 0) + ms;
    return { name: pass.label, kind: pass.kind, index: pass.passIndex, ms, draws, dispatches, bundles,
      commands: draws + dispatches, pipelineKey: pipelines.size ? JSON.stringify([...pipelines].sort()) : null };
  });
  return { rows, measuredMs, missing };
}

export function rankingDifferences(a, b, keyOf, valueOf) {
  const index = rows => {
    const found = new Map();
    for (const row of rows) {
      const key = keyOf(row, rows);
      if (key != null) found.set(key, found.has(key) ? null : row);
    }
    return found;
  };
  const left = index(a), right = index(b), used = new Set();
  const pairs = a.map(row => {
    const key = keyOf(row, a), other = left.get(key) === row && right.get(key) || null;
    if (other) used.add(other);
    return { a: row, b: other };
  });
  for (const row of b) if (!used.has(row)) pairs.push({ a: null, b: row });
  return pairs.map(({ a, b }) => {
    const earlier = a && valueOf(a), later = b && valueOf(b);
    return { a, b, delta: Number.isFinite(earlier) && Number.isFinite(later) ? later - earlier : null };
  }).sort((x, y) => (y.delta === null ? -1 : Math.abs(y.delta)) - (x.delta === null ? -1 : Math.abs(x.delta)));
}

export function gpuPassDifferences(a, b) {
  const base = row => JSON.stringify([row.kind, row.name]);
  const count = rows => {
    const counts = new Map();
    for (const row of rows) counts.set(base(row), (counts.get(base(row)) ?? 0) + 1);
    return counts;
  };
  const aCounts = count(a), bCounts = count(b);
  const key = row => {
    const label = base(row);
    if (row.name && row.name !== 'unnamed' && aCounts.get(label) === 1 && bCounts.get(label) === 1) return label;
    // Repeated or unlabeled passes need unique recorded pipeline evidence on both sides.
    return row.pipelineKey ? JSON.stringify([label, row.pipelineKey]) : null;
  };
  return rankingDifferences(a, b, key, row => row.ms);
}

/** In reverse view each caller refines the same leaf cohort. All keys retain raw scope IDs. */
export function buildCallTree(rows, reverse, timed) {
  const roots = new Map(), byChain = new Map();
  for (const row of rows) {
    const path = reverse ? [...row.path].reverse() : row.path;
    let children = roots, chain = '';
    for (const [i, id] of path.entries()) {
      chain += (i ? '/' : '') + id;
      let node = children.get(id);
      if (!node) {
        node = { id, chain, count: 0, self: 0, totalMs: 0, selfMs: 0, children: new Map() };
        children.set(id, node); byChain.set(chain, node);
      }
      const end = i === path.length - 1;
      if (reverse || !timed || end) { node.count += row.count; node.totalMs += row.totalMs; }
      if (timed && (reverse || end) || !timed && (reverse ? i === 0 : end)) {
        node.self += row.count; node.selfMs += row.selfMs;
      }
      children = node.children;
    }
  }
  return { roots, byChain };
}

export function rangeStats(frames, start, end, value) {
  let count = 0, sum = 0, min = null, max = null;
  const points = [];
  for (let i = start; i <= end; i++) {
    const number = value(frames[i]);
    if (!Number.isFinite(number)) continue;
    const point = { value: number, index: i, frameId: frames[i].frameId };
    points.push(point);
    count++; sum += number;
    if (!min || number < min.value) min = point;
    if (!max || number > max.value) max = point;
  }
  const mean = count ? sum / count : null;
  const nearest = points.reduce((best, point) => !best || Math.abs(point.value - mean) < Math.abs(best.value - mean) ? point : best, null);
  return { count, missing: end - start + 1 - count, mean, min, max, nearest, points };
}
