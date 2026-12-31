/** Evaluated only in the isolated profiling tab. Resolves actual renderer inputs rather than draw order guesses. */
export function installFrameProfilerGpu() {
  const perf = window.__crowdPerf, e = window.__editor, core = e.renderer.core;
  const deep = window.__frameDeep;
  const pipelines = new WeakMap(), restorers = perf.restores;
  let staticByGroup, staticByVertex, staticBatch = false, dynamic, longFrames = [], activeTarget = null, index = 0;
  let settlementCursor = null;
  const templates = [], passSlots = [];
  const sameArgs = (a, b) => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
  };
  const sameTarget = (a, b) => a === b ||
    a.key === b.key && a.kind === b.kind && a.name === b.name && a.nodeId === b.nodeId &&
    a.asset === b.asset && a.meshId === b.meshId && a.geometryKey === b.geometryKey;
  const observeSettlements = (frame, phase) => {
    const runtime = e.playCtl.session.runtime, casts = runtime?.arena?.casts;
    if (!casts) return;
    const last = casts.at(-1)?.sequence ?? 0;
    if (settlementCursor) {
      const after = settlementCursor.runId === runtime.runId ? settlementCursor.sequence : 0;
      for (const cast of casts) if (cast.sequence > after) {
        const { move, sequence, tick, hits, kills, damage } = cast;
        frame.settlements.push({ phase, runId: runtime.runId, move, sequence, tick, hits, kills, damage });
      }
    }
    settlementCursor = { runId: runtime.runId, sequence: last };
  };
  const wrap = (owner, name, run) => {
    const original = owner[name];
    owner[name] = function (...args) { return run.call(this, original, args); };
    restorers.push(() => { owner[name] = original; });
  };
  const observer = new PerformanceObserver(list => longFrames.push(...list.getEntries().map(entry => entry.toJSON())));
  for (const type of ['longtask', 'long-animation-frame']) if (PerformanceObserver.supportedEntryTypes.includes(type)) observer.observe({ type });
  restorers.push(() => observer.disconnect());
  const rememberPipelines = () => {
    const visit = (owner, prefix) => {
      if (!owner) return;
      for (const [key, value] of Object.entries(owner)) {
        if (value instanceof GPURenderPipeline || value instanceof GPUComputePipeline) pipelines.set(value, prefix + key);
      }
    };
    visit(core, 'core.'); visit(core.vfx, 'vfx.'); visit(core.vfx?.compute, 'vfx.compute.');
    visit(core.contactPass, 'contact.'); visit(core.skyPass, 'sky.'); visit(core.decalPass, 'decal.');
    visit(core.actorAttributePipelines, 'actor.attributes.'); visit(core.unitActorPipelines, 'actor.unit.');
  };
  const add = (map, key, value) => {
    if (!key) return;
    const rows = map.get(key);
    if (rows) rows.push(value); else map.set(key, [value]);
  };
  const batchIdentity = b => ({ key: 'mesh:' + b.meshId, kind: b.prepared ? 'prepared-bundle' : 'dynamic-mesh',
    name: b.meshId, meshId: b.meshId, geometryKey: b.geometryKey ?? null });
  wrap(core, 'drawFrame', function (original, args) {
    if (!perf.active) return original.apply(this, args);
    const input = args[0], author = e.renderer.state.objects, runtime = e.playCtl.session.runtime;
    const cast = runtime?.arena?.casts.at(-1);
    const pending = runtime?.arena?.pending;
    perf.current.renderRunId = runtime?.runId ?? null;
    perf.current.renderTick = runtime?.tick ?? null;
    perf.current.cast = cast ? { move: cast.move, sequence: cast.sequence, tick: cast.tick } : null;
    perf.current.pendingCast = pending ? { move: pending.move, sequence: pending.sequence, startTick: pending.start,
      impactTick: pending.impact, endTick: pending.end } : null;
    perf.current.dynamicInstances = e.renderer.debugDynamicInstanceCount();
    perf.current.raster = [core.width, core.height];
    staticByGroup = new WeakMap(); staticByVertex = new WeakMap();
    for (const [i, obj] of input.objects.entries()) {
      if (!obj.visible) continue;
      const source = author[i], prototype = author[source?.prototypeIndex] ?? source;
      const id = (obj.instance ? prototype : source)?.nodeId, path = (obj.instance ? prototype : source)?.loadedAssetPath;
      const kind = obj.instance ? 'static-batch' : 'scene-object';
      for (const [sub, mesh] of obj.subMeshes.entries()) {
        if (!mesh.visible || !mesh.bindGroup) continue;
        const row = { target: { key: id ? (obj.instance ? 'static-batch:' : 'object:') + id : path ? kind + ':' + path : null,
          name: (obj.instance ? prototype : source)?.name ?? path ?? '未标识场景网格', kind, nodeId: id ?? null, asset: path ?? null },
          sub, first: mesh.indexStart, count: mesh.indexCount, indexBuffer: obj.indexBuffer };
        add(staticByGroup, mesh.bindGroup, row);
        for (const sel of [input.highlight.primary, input.highlight.secondary]) if (sel?.objIndex === i && (sel.sub === null || sel.sub === sub)) add(staticByGroup, sel.bindGroup, row);
        add(staticByVertex, obj.vertexBuffer, row);
      }
    }
    try { return original.apply(this, args); }
    finally { staticByGroup = staticByVertex = null; }
  });
  wrap(core, 'encodeDynamic', function (original, args) {
    if (!perf.active || !perf.inMainDraw) return original.apply(this, args);
    const before = dynamic;
    dynamic = batchIdentity(args[1]);
    try { return original.apply(this, args); } finally { dynamic = before; }
  });
  wrap(core.staticStream, 'draw', function (original, args) {
    if (!perf.active) return original.apply(this, args);
    staticBatch = true;
    try { return original.apply(this, args); } finally { staticBatch = false; }
  });
  // Prepared snapshots execute a render bundle, not individual JS draw calls. Keep that boundary visible.
  wrap(core, 'drawDynamicBatches', function (original, args) {
    if (!perf.active) return original.apply(this, args);
    const patched = [];
    for (const b of args[1]) if (b?.prepared && !patched.some(row => row.prepared === b.prepared)) {
      const prepared = b.prepared, draw = prepared.draw;
      prepared.draw = function (...argv) {
        const before = dynamic; dynamic = batchIdentity(b);
        try { return draw.apply(this, argv); } finally { dynamic = before; }
      };
      patched.push({ prepared, draw });
    }
    try { return original.apply(this, args); }
    finally { for (const row of patched) row.prepared.draw = row.draw; }
  });
  function recordPass(pass, kind, label, passIndex) {
    const frame = perf.current, record = { passIndex, kind, label, events: [] };
    if (deep) record.cpuSpan = deep.current();
    frame.passes.push(record);
    // Compare a single hint. Earlier frames retain their original templates.
    let slot = passSlots[passIndex];
    if (!slot || slot.kind !== kind || slot.label !== label) passSlots[passIndex] = slot = { kind, label, hints: [] };
    const hints = slot.hints;
    let position = 0;
    const recordEvent = (templateId, template) => {
      if (template) {
        templateId = templates.length;
        templates.push(template);
        hints[position] = templateId;
      }
      position++;
      record.events.push(templateId);
      if (deep) record.events.push(deep.current() ?? -1);
    };
    let pipeline = null, vertex = null, indexBuffer = null, group = null;
    const on = (name, fn) => {
      if (typeof pass[name] !== 'function') return;
      const original = pass[name].bind(pass);
      pass[name] = (...args) => fn(original, args);
    };
    on('setPipeline', (call, args) => {
      pipeline = args[0].label || pipelines.get(args[0]) || '未命名管线';
      const templateId = hints[position], previous = templates[templateId];
      if (previous?.op === 'setPipeline' && previous.pipeline === pipeline) recordEvent(templateId);
      else recordEvent(undefined, { op: 'setPipeline', pipeline, ...(deep && { cpuSpan: null }) });
      return call(...args);
    });
    on('setVertexBuffer', (call, args) => { if (args[0] === 0) vertex = args[1]; return call(...args); });
    on('setIndexBuffer', (call, args) => { indexBuffer = args[0]; return call(...args); });
    on('setBindGroup', (call, args) => { if (args[0] === 0) group = args[1]; return call(...args); });
    const vfxTextures = new Map();
    if (label === 'vfx') for (const [guid, value] of core.vfx?.textures ?? []) vfxTextures.set(value.group, guid);
    const match = (rows, args) => {
      const candidates = rows?.filter(row => row.indexBuffer === indexBuffer && row.first === (args[2] ?? 0) && row.count === args[0] &&
        row.target.kind === (staticBatch ? 'static-batch' : 'scene-object'));
      if (!candidates?.length || !candidates.every(row => row.target.key === candidates[0].target.key && row.sub === candidates[0].sub)) return null;
      return candidates[0];
    };
    for (const op of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect', 'executeBundles', 'dispatchWorkgroups', 'dispatchWorkgroupsIndirect']) on(op, (call, args) => {
      const indirect = op.endsWith('Indirect'), bundle = op === 'executeBundles', dispatch = op.startsWith('dispatch');
      const staticRow = !dynamic && op === 'drawIndexed' && (match(staticByGroup?.get(group), args) ?? match(staticByVertex?.get(vertex), args));
      const texture = vfxTextures.get(group);
      const target = dynamic ?? (staticRow ? staticRow.target : texture ? { key: 'vfx-texture:' + texture, kind: 'vfx-texture', name: texture } :
        { key: pipeline && pipeline !== '未命名管线' && !dispatch ? 'pipeline:' + label + ':' + pipeline : null, kind: 'pipeline', name: pipeline ?? label });
      const payload = bundle ? Array.from(args[0], b => b.label || null) : indirect ? args[0]?.label || null : args;
      const skipped = frame.variant === 'B' && target.key === activeTarget && !dispatch;
      const eventPipeline = bundle ? null : pipeline;
      const templateId = hints[position], previous = templates[templateId];
      if (previous?.op === op && previous.pipeline === eventPipeline && previous.skipped === skipped &&
          previous.subMesh === staticRow?.sub && sameTarget(previous.target, target) &&
          (bundle ? sameArgs(previous.bundles, payload) : indirect ?
            previous.indirectBuffer === payload && Object.is(previous.offset, args[1]) : sameArgs(previous.args, args))) {
        recordEvent(templateId);
      } else {
        const evidence = staticRow ? { subMesh: staticRow.sub } : {};
        const argsRecord = bundle ? { bundles: payload } : indirect ? { indirectBuffer: payload, offset: args[1] } : { args };
        recordEvent(undefined, { op, pipeline: eventPipeline, target, ...evidence, ...argsRecord, skipped,
          ...(deep && { cpuSpan: null }),
          count: indirect || bundle || dispatch ? null : args[0], instances: indirect || bundle || dispatch ? null : args[1] ?? 1 });
      }
      if (bundle) {
        pipeline = vertex = indexBuffer = group = null;
        // Even empty executeBundles resets the pass binding state per WebGPU.
        return call(skipped ? [] : args[0]);
      }
      if (!skipped) return call(...args);
    });
    return pass;
  }
  perf.frameProfiler = {
    configure(target) {
      activeTarget = target; index = 0; longFrames = []; settlementCursor = null;
      templates.length = passSlots.length = 0;
      observer.takeRecords(); rememberPipelines();
    },
    restoreEventRecords(frames) {
      const stride = deep ? 2 : 1;
      for (const frame of frames) for (const pass of frame.passes) {
        const packed = pass.events;
        if (typeof packed[0] !== 'number') continue;
        const events = new Array(packed.length / stride);
        for (let i = 0; i < packed.length; i += stride) {
          const template = templates[packed[i]];
          events[i / stride] = deep ? { ...template, cpuSpan: packed[i + 1] < 0 ? null : packed[i + 1] } : template;
        }
        pass.events = events;
      }
      templates.length = passSlots.length = 0;
    },
    startFrame(frame) {
      if (perf.frameTrace) frame.traceClock = { start: perf.frameTrace.mark('frame', frame.frameId, 'start') };
      frame.passes = []; frame.settlements = [];
      frame.variant = activeTarget ? ['A', 'B', 'B', 'A'][index++ % 4] : 'baseline';
      observeSettlements(frame, 'betweenCallbacks');
    },
    canvasSubmitted(frame) {
      if (deep) frame.canvasSubmitWindows.at(-1).cpuSpan = deep.nativeSubmit();
      observeSettlements(frame, 'throughSubmit');
    },
    endFrame(frame) {
      if (perf.frameTrace && frame.traceClock) frame.traceClock.end = perf.frameTrace.mark('frame', frame.frameId, 'end');
      observeSettlements(frame, frame.canvasGpuSubmissions ? 'afterSubmit' : 'withoutSubmit');
      const r = e.playCtl.session.runtime;
      frame.actualTick = r?.tick ?? null;
      frame.state = e.playCtl.state;
      frame.outcome = r?.outcome ?? null;
      frame.raster ??= [core.width, core.height];
    },
    recordPass,
    longFrames(start, end) {
      longFrames.push(...observer.takeRecords().map(entry => entry.toJSON()));
      return longFrames.filter(row => row.startTime < end && row.startTime + row.duration > start);
    },
  };
}
