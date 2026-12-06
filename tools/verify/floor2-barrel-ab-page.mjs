// 只注入已授权的 Android Chrome 压测标签，不被产品导入。
export async function prepareBarrelTrial(variant, count, visual) {
  const e = window.__editor, k = e.playCtl, perf = window.__crowdPerf;
  const nodeId = 'nd_f2_oil_barrel_entry', support = 'nd_f2_oil_barrel_support';
  const adapter = e.renderer.device.adapterInfo;
  if (!isSecureContext || document.hidden || !document.hasFocus() || !/Android/.test(navigator.userAgent)
    || adapter.vendor !== 'qualcomm' || adapter.isFallbackAdapter !== false
    || e.renderer.getSceneSource()?.url !== 'assets/scenes/act1/floor-2.scene.json') throw Error('非目标 Android 硬件或场景');
  if (document.fullscreenElement?.id !== 'center') throw Error('3D View 没有进入全屏');
  document.getElementById('btn-play').click();
  if (!k.isPlaying) throw Error(k.error ?? 'Play 未启动');
  k.pause();
  const r = k.session.runtime, mobile = k.mobileDebris, source = k.fractureRenderer;
  const nodes = performance.getEntriesByType('resource').map(entry => entry.name);
  const loaded = tail => {
    const url = nodes.find(n => new URL(n).pathname.endsWith(tail));
    if (!url) throw Error('未加载模块 ' + tail);
    return import(url);
  };
  const [{ ensureRapier, RapierFractureBackend }, { syncStaticMirrorsFromScene }, { SceneGraph }] = await Promise.all([
    loaded('/runtime/src/fracture-rapier.ts'), loaded('/runtime/src/fracture-scene-mirror.ts'), loaded('/scene/src/index.ts'),
  ]);
  const api = await ensureRapier(); // 两组同样预载 WASM，统计稳态爆炸而非冷启动。
  const until = performance.now() + 75000;
  const actors = ['E-01', 'E-02', 'E-03', 'E-04'];
  const waitForAssets = async () => {
    while (k.preparingMobileDebris || k.preparingFractureVfx || !actors.every(id => e.actorLib.get(id))) {
      if (performance.now() > until) throw Error('资产预载超时 ' + JSON.stringify({ debris: k.mobileDebrisStats, actors: actors.map(id => !!e.actorLib.get(id)), errors: e.actorLib.diagnostics }));
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    return k.vfx.snapshot().fractureComposition;
  };
  const preloadFailure = [];
  let composition = await waitForAssets();
  // A VFX resource timeout invalidates steady-state A/B. Log it and retry admission before firing.
  for (let i = 0; i < 2 && composition.profiles.some(p => p.status === 'failed'); i++) {
    preloadFailure.push(k.fractureVfxError);
    k.prepareFractureVfx();
    composition = await waitForAssets();
  }
  const asset = [...mobile.profiles.values()].find(p => p.asset)?.asset;
  const meshes = asset && source.prepareDebris(asset.path, asset.motion);
  if (composition.quality !== 'mobile' || composition.profiles.length !== 1 || composition.profiles[0].status !== 'ready'
    || k.mobileDebrisStats.ready !== 1 || meshes?.length !== 3
    || !meshes.every(b => e.renderer.core.staticDynamicPreloads.get(b.meshId)?.ready === true)) throw Error('正式移动碎片/VFX 未预热');
  const spawned = perf.configure(count);
  const doc = e.renderer.getDocument(), barrel = doc.nodes.find(n => n.id === nodeId);
  const [cx, , cz] = barrel.transform.position, scale = barrel.transform.scale[0];
  if (scale !== 2 || barrel.transform.scale.some(s => s !== scale) || String(barrel.transform.rotation) !== '0,0,0,1') throw Error('场景变换已改变，请重新校准配方');
  const player = r.player();
  // 从路侧近距离瞄准。只重排探针中可能挡住枪口的初始站位，让两枪先打中桶，AI 照常运行。
  r.table.posX[player.id] = cx;
  r.table.posZ[player.id] = cz - 1.45;
  let movedForClearLane = 0;
  for (const npc of r.view()) {
    if (npc.kind !== 'npc' || npc.sourceNodeId !== null || Math.abs(npc.x - cx) > 2 || npc.z < cz - 3.4 || npc.z > cz + 1.9) continue;
    r.table.posZ[npc.id] = cz + 2.75 + (npc.id % 7) * .09;
    movedForClearLane++;
  }
  e.bridge.notifyActorsChanged();
  const graph = SceneGraph.fromDocument(doc);
  graph.updateWorldTransforms();
  const fixedStep = 1 / 120, gravity = -9.81 * scale;
  const world = new RapierFractureBackend(api, { fixedStepSec: fixedStep, gravity: [0, gravity, 0] });
  k.session.registerResource('floor2-ab-rapier-world', () => world.destroy());
  const mirror = syncStaticMirrorsFromScene(graph, world), mirrors = world.staticKeys();
  if (mirror.rejected.length || !mirrors.includes('scene-mirror:' + support)) throw Error('正式场景物理镜像缺失 ' + JSON.stringify(mirror));
  const recipe = meshes.map((mesh, i) => {
    const part = asset.motion.pieces[i], points = [], seen = new Set();
    const start = mesh.indexStart ?? 0, end = start + (mesh.indexCount ?? mesh.indices.length);
    for (let j = start; j < end; j++) {
      const v = mesh.indices[j] * 15;
      if (seen.has(v)) continue;
      seen.add(v);
      for (let a = 0; a < 3; a++) points.push((mesh.vertices[v + a] - part.pivot[a]) * .99 * scale);
    }
    // 和 P-01 离线配方相同的起始冲量、凸体和有效重力。
    const angle = (i + .5) * 2 * Math.PI / 3, x = Math.cos(angle), z = Math.sin(angle);
    return { part, points, linear: [x * 1.25 * (1 + .12 * i), 2.15 * (1 - .10 * i), z * 1.25 * (1 + .12 * i)].map(v => v * scale),
      angular: [z * 7, (i - 1) * 7 * .34, -x * 7] };
  });
  const trace = { variant, requestedNpc: count, seed: k.session.seed, spawned, scene: e.renderer.getSceneSource().url,
    gpu: { vendor: adapter.vendor, architecture: adapter.architecture, fallback: adapter.isFallbackAdapter },
    ua: navigator.userAgent, dpr: devicePixelRatio, screen: [screen.width, screen.height], gpuCanvas: [e.renderer.core.width, e.renderer.core.height], viewport: [innerWidth, innerHeight], fullscreen: document.fullscreenElement?.id,
    quality: composition.quality, vfx: composition.profiles, preloadFailure, mirrors: [...mirrors], gravity, fixedStep, gameStep: r.fixedStep,
    asset: asset.path, player: [r.player().x, r.player().z], movedForClearLane, damage: [], shots: [], upgrades: [], solver: [], poses: [], longFrames: [] };
  const oldStep = r.step, oldTake = r.takeDestructibleEvents, oldDamage = r.applyDamage, oldPose = source.syncPoses;
  const mainDraw = e.renderer.core.drawDynamicBatches;
  let firstTick, initialPoses, bodies, solved = 0, steps = 0, observer, capturePhase = false, firstInput = 0;
  k.session.registerResource('floor2-ab-probe-hooks', () => {
    observer?.disconnect(); r.step = oldStep; r.takeDestructibleEvents = oldTake; r.applyDamage = oldDamage;
    source.syncPoses = oldPose; e.renderer.core.drawDynamicBatches = mainDraw; delete window.__floor2AB;
  });
  if (PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
    observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) trace.longFrames.push([entry.startTime, entry.duration, entry.blockingDuration]);
    });
    observer.observe({ type: 'long-animation-frame' });
  }
  r.step = function (...args) {
    steps++;
    // The UI rewrites input before each render; feed identical input at each game tick.
    if (steps === 2) trace.fireTick = r.tick;
    if (steps >= 2 && steps <= 45 && !trace.break && !r.destructibleSnapshot().find(p => p.nodeId === nodeId)?.broken) {
      r.setAim(cx, cz); r.setFire(true);
    } else r.setFire(false);
    if (r.progress.choosing) {
      const id = r.progress.choices[0].id;
      r.progress.choose(id);
      trace.upgrades.push([r.tick, id]);
    }
    const shot = r.lastShot, out = oldStep.apply(this, args);
    if (r.lastShot && r.lastShot !== shot) trace.shots.push(r.lastShot);
    return out;
  };
  r.applyDamage = function (id, amount, attacker, cause) {
    // 武器直接命中带有命中事实；仅采集油桶范围伤害传入的归属和结果。
    if (cause?.weaponId !== 'pistol' || cause.vfxSequence !== undefined || amount !== barrel.components.find(c => c.kind === 'Destructible').blast.damage) {
      return oldDamage.apply(this, arguments);
    }
    const before = r.table.health[id], result = oldDamage.apply(this, arguments);
    trace.damage.push({ id, attacker, tick: r.tick, amount, before, after: result.hpAfter, x: r.table.posX[id], z: r.table.posZ[id], result });
    return result;
  };
  r.takeDestructibleEvents = function (...args) {
    const events = oldTake.apply(this, args);
    for (const fact of events) if (fact.target?.nodeId === nodeId) {
      if (trace.break) throw Error('油桶重复破坏');
      trace.break = { fact, time: performance.now(), tick: k.tick, runtimeTick: r.tick, living: r.countNpc(), kills: r.progress.kills,
        colliderRemoved: !r.collisionSnapshot().solids.includes(nodeId) };
    }
    return events;
  };
  source.syncPoses = function (poses, lazy) {
    const input = [...poses];
    if (!trace.break || input.length !== 3) return oldPose.call(this, input, lazy);
    if (!initialPoses) {
      firstTick = k.tick;
      initialPoses = input;
      if (variant === 'B') {
        world.removeStatic('scene-mirror:' + nodeId);
        bodies = input.map(pose => {
          const seed = recipe.find(row => row.part.name === pose.piece);
          if (!seed) throw Error('碎片形状与正式网格不符');
          const body = { key: pose.piece, chunkId: pose.piece, layer: 'rigid' };
          world.addBody(body, { position: pose.position, rotation: pose.rotation, linearVelocity: seed.linear, angularVelocity: seed.angular,
            shape: { type: 'convex', points: Float32Array.from(seed.points) }, mass: .5, friction: .86, restitution: .56,
            collisionGroup: 'environment', ccd: true });
          return body;
        });
      }
    }
    let sample = input;
    if (bodies) {
      const target = Math.round((k.tick - firstTick) * r.fixedStep / fixedStep), begin = performance.now(), n = target - solved;
      while (solved < target) world.step(solved++);
      if (n) trace.solver.push([k.tick, n, performance.now() - begin]);
      sample = bodies.map((body, i) => { const q = world.snapshot(body); return { ...initialPoses[i], position: q.position, rotation: q.rotation }; });
      mobile.hasMotion = true;
    }
    trace.poses.push({ tick: k.tick, pieces: sample.map(p => ({ piece: p.piece, position: p.position, rotation: p.rotation })) });
    return oldPose.call(this, sample, lazy);
  };
  e.renderer.core.drawDynamicBatches = function (...args) {
    const out = mainDraw.apply(this, args);
    if (firstInput && !trace.break && (!trace.initialBatches || trace.initialBatches.reduce((n, b) => n + b[1], 0) < count)) {
      trace.initialBatches = args[1].filter(b => b.meshId.startsWith('actor:'))
        .filter(b => b.count > 0 && e.renderer.core.dynamicBatchState([b]) === 'ready')
        .map(b => [b.meshId, b.count, (b.indexCount ?? b.indices.length) / 3]);
    }
    if (capturePhase && !trace.firstDraw && k.fractureBatches.length === 3
      && e.renderer.core.dynamicBatchState(k.fractureBatches) === 'ready') {
      trace.firstDraw = { time: performance.now(), tick: k.tick, gameTick: r.tick, state: 'ready' };
      if (visual) queueMicrotask(() => k.pause());
    }
    return out;
  };
  window.__floor2AB = {
    trace,
    begin() {
      trace.camera = { target: [...e.camera.target], distance: e.camera.distance, yaw: e.camera.yaw };
      perf.begin(); capturePhase = true;
    },
    fire() {
      firstInput = 1;
      trace.resumeTime = performance.now();
      k.resume();
    },
    status() { return { steps, now: performance.now(), breakTime: trace.break?.time, breakTick: trace.break?.tick, tick: k.tick, firstDraw: trace.firstDraw }; },
    finish() {
      perf.end(); capturePhase = false; k.pause(); observer?.disconnect();
      return { ...trace, startTime: perf.start, capture: perf.snapshot(), playerId: player.id,
        end: { broken: r.destructibleSnapshot(), error: k.destructibleError, gpuError: e.renderer.core.dynamicError,
          render: k.vfx.snapshot().fractureComposition, solved, audit: k.ledger, fullscreen: document.fullscreenElement?.id } };
    },
  };
  return { variant, spawned, adapter: trace.gpu, asset: asset.path, gpuCanvas: trace.gpuCanvas, player: trace.player };
}
