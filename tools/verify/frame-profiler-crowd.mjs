/** Capture only at the already observed solver, update and arena transition boundaries. */
export function installDeepCrowdDiagnostics() {
  const { __editor: editor, __crowdPerf: perf, __frameDeep: timer } = window;
  const play = editor.playCtl, runtime = () => play.session.runtime;
  const solver = runtime()?.navigation?.solver, arena = runtime()?.arena;
  const movement = new Map(), movementKeys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
  let section;
  const eventFact = event => ({ type: event.type, code: event.code || null, pointer: event.pointerType || null,
    button: event.button ?? null, at: event.timeStamp, trusted: event.isTrusted });
  const keydown = event => {
    if (perf.active && !event.repeat && movementKeys.has(event.code)) movement.set(event.code, eventFact(event));
  };
  const keyup = event => movement.delete(event.code), clear = () => movement.clear();
  for (const [type, listener] of [['keydown', keydown], ['keyup', keyup], ['blur', clear]]) {
    window.addEventListener(type, listener, true);
    perf.restores.push(() => window.removeEventListener(type, listener, true));
  }
  const runtimeFact = r => ({ runId: r?.runId ?? null, tick: r?.tick ?? null, arenaAuto: r?.arena?.auto ?? null });
  const wrap = (object, name, owner, source, before, after) => timer.wrap(object, name, owner + '.' + name, source, false, { before, after });
  const append = (key, row) => {
    const current = perf.current;
    if (current) (current[key] ??= []).push(row);
    else (section.outsideCallbacks[key] ??= []).push(row);
  };
  wrap(play, 'update', 'PlayController', 'apps/editor/src/services/play-controller.ts', (owner, [dtSec]) => {
    const r = runtime();
    return { ...runtimeFact(r), dtSec, fixedStepSec: play.session.fixedStep, scale: r?.arena?.timeScale ?? null,
      move: r ? [r.inputX, r.inputZ] : null, firing: r?.firing ?? null,
      playState: owner.state, outcome: r?.outcome ?? null, choosing: r?.progress?.choosing ?? null,
      observing: owner.observing, gameView: document.body.classList.contains('game-view'),
      npcMeshes: editor.renderer.getDocument()?.playNpcMeshes ?? null, preparingMobileDebris: owner.preparingMobileDebris,
      preparingFractureVfx: owner.preparingFractureVfx };
  }, (owner, args, result, spanId, before) => append('playUpdates', {
    ...before, spanId, steps: result, tickAfter: runtime()?.tick ?? null,
  }));
  if (solver) wrap(Object.getPrototypeOf(solver), 'solve', 'PredictiveCrowdSolver', 'packages/ai/src/crowd-avoidance.ts',
    owner => {
      const r = runtime();
      if (owner !== r?.navigation?.solver) return null;
      const facts = runtimeFact(r), trace = perf.frameTrace;
      if (trace) {
        facts.traceId = ++trace.solveId;
        facts.traceClock = { start: trace.mark('solve', facts.traceId, 'start') };
      }
      return facts;
    },
    (owner, args, result, spanId, before) => {
      if (!before) return;
      if (before.traceClock) before.traceClock.end = perf.frameTrace?.mark('solve', before.traceId, 'end');
      append('crowdSolves', { ...before, spanId, dtSec: args[2], metrics: owner.snapshot() });
    });
  if (arena) for (const [method, from] of [['takeControl', true], ['toggleDemo', false]]) {
    wrap(Object.getPrototypeOf(arena), method, 'ArenaCombat', 'packages/zombie-game/src/arena-combat.ts', owner => {
      const r = runtime();
      if (owner !== r?.arena || owner.auto !== from) return null;
      const event = window.event;
      return { ...runtimeFact(r), at: performance.now(), frameId: perf.current?.frameId ?? null, method,
        input: event && ['keydown', 'pointerdown', 'click'].includes(event.type) ? eventFact(event) : null,
        heldMovement: [...movement.values()] };
    }, (owner, args, result, spanId, before) => {
      if (before && owner.auto !== from) section.transitions.push({ ...before, spanId, arenaAutoAfter: owner.auto });
    });
  }
  perf.crowdDiagnostics = {
    begin() {
      section = { initial: { ...runtimeFact(runtime()), seed: play.session.seed, fixedStepSec: play.session.fixedStep },
        solverProbe: Boolean(solver), arenaProbe: Boolean(arena), transitions: [], outsideCallbacks: {} };
      movement.clear();
    },
    snapshot: () => section,
  };
}
