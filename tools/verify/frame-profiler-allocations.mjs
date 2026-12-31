import { randomUUID } from 'node:crypto';
import { locateProfileNodes } from './frame-profiler-model.mjs';

const cadenceMs = 750;
const samplingInterval = 16 * 1024;
const markerElements = 32768;
const maxMarkers = 42;

/** Runs in the recording page. Each writer has its own V8 function name and runs once. */
export function installAllocationClock(writers, interval) {
  const perf = window.__crowdPerf;
  const markers = [];
  let timer, current = 0;
  function mark(edge) {
    const write = writers[current++];
    const beforeMs = performance.now();
    // Publish to the page so the allocation cannot be eliminated. Keep only the latest array.
    perf.allocationClock.anchor = write();
    const afterMs = performance.now();
    markers.push({ name: write.name, edge, beforeMs, afterMs });
  }
  function pulse() {
    if (!perf.active || current >= writers.length - 1) return;
    mark('pulse');
    timer = setTimeout(pulse, interval);
  }
  perf.allocationClock = {
    anchor: null,
    begin() {
      mark('start');
      timer = setTimeout(pulse, interval);
    },
    end() {
      clearTimeout(timer);
      mark('end');
      this.anchor = null;
    },
    snapshot: () => markers,
  };
  perf.restores.push(() => { clearTimeout(timer); delete perf.allocationClock; });
}

/** CDP sampling profile requests can force GC. Retrieve only once, after page recording ends. */
export async function startFrameAllocations(cdp, scripts) {
  const markerPrefix = 'aetherAllocationClock_' + randomUUID().replaceAll('-', '') + '_';
  const receipt = { status: 'unavailable', samplingInterval, cadenceMs, markerElements, markerPrefix };
  const writers = Array.from({ length: maxMarkers }, (_, i) =>
    'function ' + markerPrefix + i + '(){return new Array(' + markerElements + ').fill(0)}');
  try {
    await cdp.eval('(' + installAllocationClock + ')([' + writers.join(',') + '],' + cadenceMs + ')' +
      '\n//# sourceURL=aether-profiler://allocation-clock.js');
    await cdp.send('HeapProfiler.enable');
    await cdp.send('HeapProfiler.startSampling', { samplingInterval,
      includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  } catch (error) {
    receipt.error = error.message;
    await cdp.eval('delete __crowdPerf.allocationClock').catch(() => {});
    return { finish: async () => receipt };
  }
  let done;
  return {
    finish: () => done ??= (async () => {
      try {
        const { profile } = await cdp.send('HeapProfiler.stopSampling');
        if (!profile?.head || !Array.isArray(profile.samples)) throw Error('Chrome 未返回有效的堆采样');
        receipt.profile = profile;
        const nodes = [], pending = [profile.head];
        while (pending.length) {
          const node = pending.pop();
          nodes.push(node);
          for (const child of node.children) pending.push(child);
        }
        receipt.locations = locateProfileNodes(nodes, scripts);
      } catch (error) { receipt.error = error.message; }
      try { receipt.markers = await cdp.eval('__crowdPerf.allocationClock.snapshot()'); }
      catch (error) { receipt.error = [receipt.error, error.message].filter(Boolean).join('；'); }
      if (receipt.profile) receipt.status = receipt.error ? 'partial' : 'captured';
      return receipt;
    })(),
  };
}
