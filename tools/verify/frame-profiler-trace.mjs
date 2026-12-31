import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Cdp } from './editor-smoke-lib.mjs';

export const TRACE_CATEGORIES = Object.freeze([
  'toplevel', 'devtools.timeline', 'blink.user_timing', 'v8', 'v8.execute', 'disabled-by-default-v8.gc', 'disabled-by-default-v8.deopt',
]);
const bufferKb = 32768, maxBytes = 96 * 1024 * 1024;
const taskNames = new Set(['ThreadControllerImpl::RunTask', 'RunTask']);
const childNames = new Set([
  'FireAnimationFrame', 'FunctionCall', 'EventDispatch', 'TimerFire', 'RunMicrotasks', 'EvaluateScript', 'UpdateLayoutTree', 'Layout', 'Paint',
]);
const notable = name => /(?:^|[._])(?:GC|[A-Za-z]*GarbageCollect|Deopt|Compile|Optimiz)|^(?:MajorGC|MinorGC)/i.test(name);
const cleanText = value => typeof value === 'string' ? value.slice(0, 240) : undefined;
const byteCount = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;
const threadKey = event => event.pid + ':' + event.tid;
const validEvent = event => event && Number.isFinite(event.ts) && Number.isInteger(event.pid) && Number.isInteger(event.tid) && typeof event.name === 'string';
const instant = event => event.ph === 'I' || event.ph === 'i' || event.ph === 'R';

/** Keep only matching boundary marks and whitelisted observations on the marked renderer threads. */
export function filterFrameTrace(rawEvents, prefix) {
  const ranges = new Map(), saved = [];
  const mark = event => validEvent(event) && instant(event) && event.name.startsWith(prefix) &&
    /^(frame|solve):\d+:(start|end)$/.test(event.name.slice(prefix.length));
  for (const event of rawEvents) {
    if (!mark(event) || !event.name.startsWith(prefix + 'frame:')) continue;
    const key = threadKey(event), extent = ranges.get(key) ?? [event.ts, event.ts];
    extent[0] = Math.min(extent[0], event.ts); extent[1] = Math.max(extent[1], event.ts);
    ranges.set(key, extent);
  }
  for (const event of rawEvents) {
    if (!validEvent(event)) continue;
    const isMark = mark(event), extent = ranges.get(threadKey(event));
    const duration = Number.isFinite(event.dur) && event.dur >= 0 && event.ph === 'X' ? event.dur : null;
    const task = duration > 0 && taskNames.has(event.name);
    const detail = (duration !== null || instant(event)) && (childNames.has(event.name) || notable(event.name));
    if (!isMark && (!extent || !(task || detail) || event.ts >= extent[1] ||
        (duration ? event.ts + duration <= extent[0] : event.ts < extent[0]))) continue;
    const args = event.args ?? {}, source = cleanText(args.src_func), file = cleanText(args.src_file);
    const reason = cleanText(args.deoptReason ?? args.reason ?? args.data?.deoptReason ?? args.data?.reason);
    const gc = event.name === 'MajorGC' || event.name === 'MinorGC';
    const marking = event.name === 'V8.GCIncrementalMarkingStart' ? args.value : undefined;
    saved.push({ kind: isMark ? 'mark' : task ? 'task' : 'event', name: event.name, cat: cleanText(event.cat), ph: event.ph,
      pid: event.pid, tid: event.tid, ts: event.ts, tts: Number.isFinite(event.tts) ? event.tts : undefined,
      dur: duration ?? undefined, tdur: Number.isFinite(event.tdur) ? event.tdur : undefined, source, file,
      line: Number.isInteger(args.src_line) ? args.src_line : undefined, reason,
      gcReason: gc ? cleanText(args.type ?? args.data?.type ?? reason) : undefined,
      heapBefore: gc ? byteCount(args.usedHeapSizeBefore ?? args.data?.usedHeapSizeBefore) : undefined,
      heapAfter: gc ? byteCount(args.usedHeapSizeAfter ?? args.data?.usedHeapSizeAfter) : undefined,
      gcEpoch: /GCIncrementalMarking/.test(event.name) && Number.isSafeInteger(args.epoch) ? args.epoch : undefined,
      markingStart: marking && { reason: cleanText(marking.reason), trigger: cleanText(marking.gc_reason), globalLimit: byteCount(marking.global_allocation_limit),
        globalUsed: byteCount(marking.global_consumed_bytes), oldLimit: byteCount(marking.old_gen_allocation_limit),
        oldUsed: byteCount(marking.old_gen_consumed_bytes) } });
  }
  return saved;
}

function deadline(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The browser-level socket is owned by this recorder. End is only sent after our start succeeds. */
export async function recordBrowserTrace(cdp, ws, { prefix, timeoutMs = 15000 } = {}) {
  const receipt = { status: 'unavailable', prefix, categories: TRACE_CATEGORIES, bufferKb };
  let atComplete, peakUsage = 0;
  const completed = new Promise(resolve => { atComplete = resolve; });
  const onMessage = event => {
    const { method, params } = JSON.parse(event.data);
    if (method === 'Tracing.tracingComplete') atComplete(params);
    if (method === 'Tracing.bufferUsage') peakUsage = Math.max(peakUsage, params.percentFull ?? params.value ?? 0);
  };
  const onClose = () => atComplete(null);
  ws.addEventListener('message', onMessage);
  ws.addEventListener('close', onClose, { once: true });
  const close = () => {
    ws.removeEventListener('message', onMessage);
    ws.removeEventListener('close', onClose);
    ws.close();
  };
  try {
    await cdp.send('Tracing.start', { transferMode: 'ReturnAsStream', streamFormat: 'json', bufferUsageReportingInterval: 1000,
      traceConfig: { includedCategories: TRACE_CATEGORIES, recordMode: 'record-as-much-as-possible', traceBufferSizeInKb: bufferKb } });
  } catch (error) {
    close();
    return { prefix: null, finish: async () => ({ ...receipt, error: error.message }) };
  }
  let finished;
  const finish = async () => {
    let handle;
    try {
      await cdp.send('Tracing.end');
      const result = await deadline(completed, timeoutMs, 'Tracing.tracingComplete 超时');
      if (!result?.stream) throw Error('Chrome 未提供 trace 流');
      handle = result.stream;
      const chunks = [], until = performance.now() + timeoutMs;
      let bytes = 0;
      for (;;) {
        if (performance.now() > until) throw Error('trace 流读取超过限时');
        const part = await cdp.send('IO.read', { handle, size: 262144 });
        const chunk = Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8');
        if (!chunk.byteLength && !part.eof) throw Error('trace 流未返回进度');
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw Error('trace 流超过内存读取上限');
        chunks.push(chunk);
        if (part.eof) break;
      }
      const { traceEvents } = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
      if (!Array.isArray(traceEvents)) throw Error('trace 流缺少 traceEvents');
      const dataLossOccurred = typeof result.dataLossOccurred === 'boolean' ? result.dataLossOccurred : null;
      return { ...receipt, status: dataLossOccurred === null ? 'partial' : dataLossOccurred ? 'loss' : 'captured', dataLossOccurred, bytes, peakUsage,
        events: filterFrameTrace(traceEvents, prefix) };
    } catch (error) {
      return { ...receipt, peakUsage, error: error.message };
    } finally {
      if (handle) await cdp.send('IO.close', { handle }).catch(() => {});
      close();
    }
  };
  return { prefix, finish: () => finished ??= finish() };
}

export async function startFrameTrace(url) {
  let ws;
  try {
    ws = new WebSocket(url);
    await deadline(once(ws, 'open'), 4000, 'trace CDP 连接超时');
    return await recordBrowserTrace(new Cdp(ws, undefined, { timeoutMs: 5000 }), ws, { prefix: 'aether-frame-trace:' + randomUUID() + ':' });
  } catch (error) {
    ws?.close();
    return { prefix: null, finish: async () => ({ status: 'unavailable', error: error.message }) };
  }
}
