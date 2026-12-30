/** Serialized into the capture realm. All IDs are local to one recording and one thread. */
export function installDeepProfiler() {
  const realm = globalThis, previous = Object.getOwnPropertyDescriptor(realm, '__aetherProfile');
  const restores = [], methods = [], owners = new Map();
  const stack = [], markers = [];
  const maxSpans = 180000, maxDepth = 64;
  let active = false, spans = [], issues, pendingBoundary = false, frame = () => null, nativeSubmit = null;
  const ownerId = (kind, name, source) => {
    const key = kind + ':' + name;
    let id = owners.get(key);
    if (id === undefined) {
      id = methods.length;
      owners.set(key, id);
      methods.push({ kind, name, source });
    }
    return id;
  };
  const enter = method => {
    if (stack.length >= maxDepth || spans.length >= maxSpans) { issues.dropped++; return null; }
    const index = spans.length;
    spans.push([stack.at(-1) ?? -1, method, performance.now(), null, frame()?.frameId ?? null]);
    stack.push(index);
    return index;
  };
  const abandon = () => {
    const index = stack.pop();
    const marker = markers.findLastIndex(entry => entry.index === index);
    if (marker !== -1) markers.length = marker;
    issues.unclosed++;
  };
  const finish = index => {
    const end = performance.now();
    while (stack.at(-1) !== index) abandon();
    while (markers.at(-1)?.boundary === index && markers.at(-1).index === null) markers.pop();
    stack.pop();
    spans[index][3] = end;
  };
  const profile = {
    start(name) {
      if (!active) return;
      if (markers.length >= maxDepth) { issues.dropped++; issues.markerOverflow++; return; }
      const boundary = stack.at(-1);
      const index = enter(ownerId('marker', name, '自定义 profile.start / end'));
      markers.push({ index, boundary });
      if (!pendingBoundary) {
        pendingBoundary = true;
        const recording = spans;
        queueMicrotask(() => {
          if (recording !== spans || !active) return;
          pendingBoundary = false;
          while (stack.length) abandon();
          markers.length = 0;
          issues.markerOverflow = 0;
        });
      }
    },
    end() {
      if (!active) return;
      if (issues.markerOverflow) { issues.markerOverflow--; return; }
      if (!markers.length) { issues.unmatched++; return; }
      const { index } = markers.at(-1);
      if (index !== null && stack.at(-1) !== index) { issues.unmatched++; return; }
      markers.pop();
      if (index !== null) finish(index);
    },
  };
  Object.defineProperty(realm, '__aetherProfile', { configurable: true, value: profile });
  const timer = {
    begin() {
      stack.length = markers.length = 0;
      spans = []; issues = { dropped: 0, unmatched: 0, unclosed: 0, markerOverflow: 0 };
      pendingBoundary = false; nativeSubmit = null; active = true;
    },
    end() {
      active = false;
      while (stack.length) abandon();
      markers.length = 0;
      return { methods: [...methods], spans, issues, maxSpans, maxDepth };
    },
    current: () => stack.at(-1) ?? null,
    nativeSubmit: () => nativeSubmit && nativeSubmit.frame === frame() ? nativeSubmit.index : null,
    useFrame: lookup => { frame = lookup; },
    wrap(owner, method, name, source, submitBoundary = false, observe) {
      if (!owner || typeof owner[method] !== 'function') return;
      const descriptor = Object.getOwnPropertyDescriptor(owner, method), original = owner[method];
      const methodId = ownerId('function', name, source);
      const wrapped = function (...args) {
        if (!active) return Reflect.apply(original, this, args);
        const facts = observe?.before(this, args);
        const index = enter(methodId);
        let result, completed = false;
        try {
          result = Reflect.apply(original, this, args);
          completed = true;
          return result;
        }
        finally {
          if (index !== null) finish(index);
          if (submitBoundary) nativeSubmit = { index, frame: frame() };
          if (completed && observe) observe.after(this, args, result, index, facts);
        }
      };
      Object.defineProperty(owner, method, { configurable: true, writable: true, enumerable: descriptor?.enumerable ?? false, value: wrapped });
      restores.push(() => { if (descriptor) Object.defineProperty(owner, method, descriptor); else delete owner[method]; });
    },
    dispose() {
      active = false;
      for (const restore of restores.reverse()) restore();
      if (previous) Object.defineProperty(realm, '__aetherProfile', previous); else delete realm.__aetherProfile;
      delete realm.__frameDeep;
    },
  };
  Object.defineProperty(realm, '__frameDeep', { configurable: true, value: timer });
  if (typeof document === 'undefined') return;
  const hooks = [
    [GPUQueue.prototype, 'writeBuffer', 'GPUQueue.writeBuffer'],
    [GPUQueue.prototype, 'submit', 'GPUQueue.submit', true],
    [GPUDevice.prototype, 'createCommandEncoder', 'GPUDevice.createCommandEncoder'],
    [GPUCommandEncoder.prototype, 'beginRenderPass', 'GPUCommandEncoder.beginRenderPass'],
    [GPUCommandEncoder.prototype, 'beginComputePass', 'GPUCommandEncoder.beginComputePass'],
    [GPUCommandEncoder.prototype, 'finish', 'GPUCommandEncoder.finish'],
  ];
  for (const [owner, method, name, submit] of hooks) timer.wrap(owner, method, name, 'WebGPU 原生 API', submit);
}

export function installDeepEditorFunctions() {
  const e = window.__editor, perf = window.__crowdPerf, timer = window.__frameDeep;
  const play = e.playCtl, session = play.session, runtime = session.runtime;
  const navigation = runtime?.navigation;
  const renderer = e.renderer, core = renderer.core;
  const hooks = [
    [session, 'PlaySession', 'packages/zombie-game/src/play-session.ts', ['advance']],
    [runtime && Object.getPrototypeOf(runtime), 'RuntimeSession', 'packages/zombie-game/src/session.ts', ['step', 'moveNpcs', 'combatStep', 'movePlayer']],
    [navigation && Object.getPrototypeOf(navigation), navigation?.constructor.name, navigation?.constructor.name === 'ZombieSurfaceCrowdNavigation' ?
      'packages/zombie-game/src/surface-crowd-navigation.ts' : 'packages/zombie-game/src/crowd-navigation.ts', ['step']],
    [renderer, 'LabRenderer', 'apps/editor/src/renderer.ts', ['render']],
    [core, 'RendererCore', 'packages/render/src/renderer-core.ts', ['drawFrame', 'encodeFrame', 'drawDynamicBatches', 'uploadDynamicInstances', 'encodeDynamic', 'setDynamicPaletteParts']],
  ];
  for (const [owner, type, source, names] of hooks) for (const name of names) timer.wrap(owner, name, type + '.' + name, source);
  timer.useFrame(() => perf.current);
  // Bootstrap and GPU inspection wrap the same methods. Unwind their wrappers first.
  perf.restores.unshift(() => timer.dispose());
}
