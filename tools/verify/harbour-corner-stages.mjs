// 仅用于独立诊断轮。在 harbour-wall-route 的 begin() 后注入，Stop 前调用
// window.__harbourStages.finish()。所有引用都在页面内解析，支持 CDP 字符串执行。
export function install(first = 390, last = 2250) {
  const ctl = window.__editor.playCtl;
  const runtime = ctl.session.runtime;
  const solver = runtime.navigation.solver;
  const perf = window.__crowdPerf;
  if (window.__harbourStages || !perf?.active || runtime.tick >= first || last < first)
    throw Error('请在路线 begin 后、采样窗口前安装一次');
  const stepStages = ['moveNpcs', 'solve', 'contacts', 'combat', 'enemyEffects', 'motionCapture'];
  const frameStages = [
    'advance',
    'refresh',
    'rebuild',
    'viewInRebuild',
    'motionFrames',
    'sharedMotions',
    'vfx',
    'batches',
    'refreshLod',
  ];
  const metrics = [
    'moving',
    'candidateChecks',
    'velocityConstraints',
    'infeasibleVelocities',
    'contactPairs',
    'residualOverlapPairs',
    'blockedMoves',
    'maxPenetrationM',
    'stuckAgents',
  ];
  const stageColumns = (names) => names.flatMap((name) => [name + 'Ms', name + 'Calls']);
  const stepColumns = [
    'frameId',
    'tick',
    'startMs',
    'endMs',
    'stepMs',
    'intentAndTransferMs',
    'solveExceptContactsMs',
    'otherStepMs',
    ...stageColumns(stepStages),
    ...metrics,
    'projectionCalls',
  ];
  const frameColumns = [
    'frameId',
    'tick',
    'startMs',
    'endMs',
    'steps',
    'updateMs',
    'updateExceptAdvanceMs',
    ...stageColumns(frameStages),
  ];
  const steps = [],
    frames = [],
    restore = [],
    absent = [];
  let step,
    frame,
    rebuilding = 0;
  // 帧可能先经过 refreshLod 或 batches，再推进固定步。按已有帧号归并。
  function currentFrame() {
    const id = perf.current?.frameId;
    if (!id || runtime.tick > last) return;
    if (frame?.[0] !== id) {
      frame = new Float64Array(frameColumns.length);
      frame[0] = id;
      frame[1] = runtime.tick;
      frames.push(frame);
    }
    return frame;
  }
  function wrap(target, key, decorate) {
    if (typeof target?.[key] !== 'function') throw Error('缺少阶段方法 ' + key);
    const own = Object.getOwnPropertyDescriptor(target, key);
    const original = target[key];
    const wrapped = decorate(original);
    target[key] = wrapped;
    restore.push(() => {
      if (target[key] !== wrapped) return;
      if (own) Object.defineProperty(target, key, own);
      else delete target[key];
    });
  }
  function restoreAll() {
    for (const undo of restore.reverse()) undo();
    delete window.__harbourStages;
  }
  function measure(target, key, name, perStep = false) {
    const index = (perStep ? stepColumns : frameColumns).indexOf(name + 'Ms');
    if (index < 0) throw Error('缺少列 ' + name);
    wrap(
      target,
      key,
      (original) =>
        function (...args) {
          if (name === 'viewInRebuild' && !rebuilding) return original.apply(this, args);
          const row = perStep ? step : currentFrame();
          if (!row) return original.apply(this, args);
          if (name === 'rebuild') rebuilding++;
          const start = performance.now();
          try {
            return original.apply(this, args);
          } finally {
            row[index] += performance.now() - start;
            row[index + 1]++;
            if (name === 'rebuild') rebuilding--;
          }
        },
    );
  }
  try {
    measure(runtime, 'moveNpcs', 'moveNpcs', true);
    measure(solver, 'solve', 'solve', true);
    measure(solver, 'resolveContacts', 'contacts', true);
    measure(runtime, 'combatStep', 'combat', true);
    measure(runtime.enemyAttacks, 'step', 'enemyEffects', true);
    measure(runtime.motionVfxFrames, 'capture', 'motionCapture', true);
    measure(ctl.session, 'advance', 'advance');
    for (const key of ['refresh', 'batches', 'refreshLod']) measure(ctl.bridge, key, key);
    measure(ctl.bridge, 'rebuildSlots', 'rebuild');
    measure(runtime, 'view', 'viewInRebuild');
    measure(ctl.bridge.npcMotion, 'frames', 'motionFrames');
    if (ctl.sharedMotions) measure(ctl.sharedMotions, 'sync', 'sharedMotions');
    else absent.push('sharedMotions');
    measure(ctl.vfx, 'update', 'vfx');
    wrap(
      runtime,
      'step',
      (original) =>
        function (...args) {
          if (this.tick + 1 < first || this.tick >= last) return original.apply(this, args);
          const row = (step = new Float64Array(stepColumns.length));
          row[0] = perf.current.frameId;
          row[2] = performance.now();
          let result;
          try {
            result = original.apply(this, args);
          } finally {
            row[3] = performance.now();
            step = undefined;
          }
          row[1] = this.tick;
          row[4] = row[3] - row[2];
          const ms = (name) => row[stepColumns.indexOf(name + 'Ms')];
          row[5] = ms('moveNpcs') - ms('solve');
          row[6] = ms('solve') - ms('contacts');
          row[7] = row[4] - ms('moveNpcs') - ms('combat') - ms('enemyEffects') - ms('motionCapture');
          const snapshot = this.navigationSnapshot().crowd;
          const offset = stepColumns.indexOf(metrics[0]);
          for (let i = 0; i < metrics.length; i++) row[offset + i] = snapshot[metrics[i]];
          row[row.length - 1] = snapshot.moving + 9 * snapshot.infeasibleVelocities;
          steps.push(row);
          return result;
        },
    );
    wrap(
      ctl,
      'update',
      (original) =>
        function (...args) {
          const row = currentFrame();
          if (!row) return original.apply(this, args);
          if (!row[2]) row[2] = performance.now();
          const start = performance.now();
          const n = original.apply(this, args);
          row[3] = performance.now();
          row[1] = runtime.tick;
          row[4] += n;
          row[5] += row[3] - start;
          row[6] = row[5] - row[frameColumns.indexOf('advanceMs')];
          return n;
        },
    );
  } catch (error) {
    restoreAll();
    throw error;
  }
  function summary(columns, rows) {
    const stats = {};
    for (const [i, key] of columns.entries()) {
      if (['frameId', 'tick', 'startMs', 'endMs'].includes(key) || !rows.length) continue;
      const sorted = rows.map((row) => row[i]).sort((a, b) => a - b);
      const sum = sorted.reduce((a, b) => a + b, 0);
      const q = (p) => sorted[Math.ceil(sorted.length * p) - 1];
      stats[key] = { sum, mean: sum / rows.length, p50: q(0.5), p95: q(0.95), max: q(1) };
    }
    return { count: rows.length, stats };
  }
  function finish() {
    restoreAll();
    const selected = frames.filter((row) => row[1] >= first && row[1] <= last && row[2] > 0);
    const complete =
      steps.length === last - first + 1 &&
      steps.every((row, i) => row[1] === first + i && row.every(Number.isFinite));
    // 收集结束后才估计计时器成本与排序分位，避免污染采样窗口。
    const pairs = 20000;
    const start = performance.now();
    for (let i = 0; i < pairs; i++) {
      performance.now();
      performance.now();
    }
    const clockPairUs = ((performance.now() - start) * 1000) / pairs;
    return {
      first,
      last,
      complete,
      absent,
      clockPairUs,
      method: [
        '诊断轮含包装、每个被计方法两次读钟、每步一次导航快照和行写入。clockPairUs 是结束后空循环双读均值，仅估计读钟量级。正式 FPS 使用同路线无阶段探针轮，诊断帧按 frameId 关联画布提交。',
        '时间为 performance.now 毫秒，步用完成后的 tick。帧起止包围 update，batches、refreshLod 等可在其外。按帧结束 tick 选窗，边界帧可能跨步。列值按步或帧累加，父项包含子项。',
        'intentAndTransfer=moveNpcs−solve，含流场、直达、装卸。solveExceptContacts=solve−contacts，含邻居、投影和首次移动。细分取独立 CPU profile。projectionCalls 从实际不可行次数推算。',
        'otherStep 扣除移动、近身状态、持续效果和动作采集，保留路线输入与少数坐标采样。updateExceptAdvance 包含步后表现。rebuild 可在 refresh 之外调用，viewInRebuild 只累计其中的 view。',
      ],
      stepColumns,
      steps: steps.map((row) => Array.from(row)),
      frameColumns,
      frames: selected.map((row) => Array.from(row)),
      summary: {
        steps: summary(stepColumns, steps),
        frames: summary(frameColumns, selected),
        idle: summary(
          frameColumns,
          selected.filter((r) => r[4] === 0),
        ),
        single: summary(
          frameColumns,
          selected.filter((r) => r[4] === 1),
        ),
        catchUp: summary(
          frameColumns,
          selected.filter((r) => r[4] > 1),
        ),
      },
    };
  }
  window.__harbourStages = { finish };
  return { first, last, absent };
}
