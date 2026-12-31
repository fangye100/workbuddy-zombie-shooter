/** Convert only ordinal ranges bracketed by sampled, uniquely named allocation marks. */
export function joinAllocations(raw, page) {
  if (!raw) return null;
  const result = { status: raw.status, error: raw.error, samplingInterval: raw.samplingInterval, cadenceMs: raw.cadenceMs,
    markerElements: raw.markerElements, startMs: page.start, endMs: page.start + page.elapsedMs,
    markers: [], missed: 0, invalid: 0, outside: 0, markerSamples: 0, windows: [], nodes: {} };
  const { profile, markers, markerPrefix } = raw;
  if (!profile?.head || !Array.isArray(profile.samples) || !Array.isArray(markers) || !markerPrefix) return result;
  const pins = new Map();
  let priorIndex = -1, priorTime = -Infinity;
  for (const { name, edge, beforeMs, afterMs } of markers) {
    const index = typeof name === 'string' && name.startsWith(markerPrefix) ? Number(name.slice(markerPrefix.length)) : NaN;
    if (!Number.isSafeInteger(index) || index <= priorIndex ||
        !['start', 'pulse', 'end'].includes(edge) || ![beforeMs, afterMs].every(Number.isFinite) ||
        beforeMs < priorTime || beforeMs > afterMs || edge === 'start' && priorIndex >= 0) {
      result.invalid++;
      continue;
    }
    pins.set(name, { name, index, edge, beforeMs, afterMs, first: Infinity, last: -Infinity });
    priorIndex = index; priorTime = afterMs;
  }

  const byId = new Map(), pending = [[profile.head, null, null]], locations = raw.locations ?? {};
  while (pending.length) {
    const [rawNode, parent, owner] = pending.pop();
    const { id, callFrame: f } = rawNode;
    if (!f || !Number.isSafeInteger(id) || byId.has(id)) { result.invalid++; continue; }
    const mark = pins.get(f.functionName) ?? owner?.mark;
    const meta = locations[id] ?? { name: f.functionName || '(匿名)', url: f.url,
      line: f.lineNumber >= 0 ? f.lineNumber + 1 : null, column: f.columnNumber >= 0 ? f.columnNumber + 1 : null };
    const node = { id, meta, mark, synthetic: Boolean(mark || owner?.synthetic || f.functionName?.startsWith(markerPrefix)) };
    byId.set(id, node);
    result.nodes[id] = { parent, ...meta };
    for (const child of rawNode.children ?? []) pending.push([child, id, node]);
  }

  const allocated = [], ordinals = new Set();
  for (const sample of profile.samples) {
    const { ordinal, nodeId, size } = sample, node = byId.get(nodeId);
    if (!node || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinals.has(ordinal) || !Number.isFinite(size) || size < 0) {
      result.invalid++; continue;
    }
    ordinals.add(ordinal);
    if (node.mark) {
      node.mark.first = Math.min(node.mark.first, ordinal);
      node.mark.last = Math.max(node.mark.last, ordinal);
    }
    if (node.synthetic) result.markerSamples++; else allocated.push(sample);
  }
  result.markers = Array.from(pins.values(), marker => ({
    ...marker, first: Number.isFinite(marker.first) ? marker.first : null, last: Number.isFinite(marker.last) ? marker.last : null,
  }));
  const usable = result.markers.filter(marker => marker.first !== null);
  result.missed = result.markers.length - usable.length;
  if (usable.some((marker, i) => i && marker.first <= usable[i - 1].last)) {
    result.invalid++;
    result.outside = allocated.length;
    return result;
  }

  allocated.sort((a, b) => a.ordinal - b.ordinal);
  let cursor = 0;
  for (let i = 1; i < usable.length; i++) {
    const left = usable[i - 1], right = usable[i], groups = new Map();
    let bytes = 0, samples = 0;
    while (cursor < allocated.length && allocated[cursor].ordinal <= left.last) { cursor++; result.outside++; }
    while (cursor < allocated.length && allocated[cursor].ordinal < right.first) {
      const { nodeId, size } = allocated[cursor++], { meta } = byId.get(nodeId);
      const key = JSON.stringify([meta.name, meta.url, meta.line, meta.column, !meta.url && nodeId]);
      const row = groups.get(key) ?? { ...meta, bytes: 0, samples: 0, stacks: new Map() };
      const chain = row.stacks.get(nodeId) ?? { nodeId, bytes: 0, samples: 0 };
      chain.bytes += size; chain.samples++;
      row.bytes += size; row.samples++; bytes += size; samples++;
      row.stacks.set(nodeId, chain); groups.set(key, row);
    }
    const rows = Array.from(groups.values(), row => ({ ...row, stacks: [...row.stacks.values()].sort((a, b) => b.bytes - a.bytes) }))
      .sort((a, b) => b.bytes - a.bytes);
    result.windows.push({ startMs: left.beforeMs, endMs: right.afterMs, afterOrdinal: left.last, beforeOrdinal: right.first,
      missed: right.index - left.index - 1, bytes, samples, rows });
  }
  result.outside += allocated.length - cursor;
  return result;
}

/** A time bound is an envelope. Do not split a straddling bucket or assign samples to one frame. */
export function selectAllocationWindows(windows, frame, gc) {
  if (gc) {
    // Same tolerance as the renderer Trace marker join.
    const marginMs = 2;
    const nearest = windows.findLast(row => row.endMs <= gc.startMs - marginMs);
    const crossing = windows.filter(row => row.startMs < gc.endMs + marginMs && row.endMs > gc.startMs - marginMs);
    return [...(nearest ? [{ kind: 'before', window: nearest }] : []), ...crossing.map(window => ({ kind: 'crossing', window }))];
  }
  const trace = frame.trace, gapMs = trace?.gap?.wallUs;
  const start = frame.callbackStart - (Number.isFinite(gapMs) ? gapMs / 1000 : 0);
  return windows.filter(row => row.startMs < frame.callbackEnd && row.endMs > start).map(window => ({ kind: 'frame', window }));
}
