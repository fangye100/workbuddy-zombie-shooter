import type { RibbonHistory, VfxPoint } from '@aether/runtime';
import type { VfxEffectDefinition } from '@aether/scene';
import type { RuntimeSession } from '../session';

export const ARENA_RIBBON_TAGS = ['arena.ribbon.first', 'arena.ribbon.second', 'arena.ribbon.finisher'] as const;
export interface ArenaTrailArms { left: readonly [VfxPoint, VfxPoint]; right: readonly [VfxPoint, VfxPoint] }
const reach = { first: 2.05, second: 2.25, finisher: 2.7 };
const distance = (a: VfxPoint, b: VfxPoint) => Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);

function tip([hand, forearm]: readonly [VfxPoint, VfxPoint], meters: number): VfxPoint {
  const length = distance(hand, forearm);
  if (length < .001) return hand;
  const scale = meters/length;
  return [hand[0]+(hand[0]-forearm[0])*scale, hand[1]+(hand[1]-forearm[1])*scale, hand[2]+(hand[2]-forearm[2])*scale];
}

/** Visual blade only. The authoritative action supplies phase and identity; the drawn pose supplies positions. */
export class ArenaTrailPlanner {
  private frame: { key: string; nodeId: string; tick: number; step: number; effect: VfxEffectDefinition; reach: number } | null = null;
  private previous: { tick: number; left: VfxPoint; right: VfxPoint } | null = null;
  private hand: 'left' | 'right' | null = null;
  readonly stats = { sampled: 0, discontinuities: 0, rejected: 0 };
  constructor(private readonly history: RibbonHistory, private readonly bindings: ReadonlyMap<string,VfxEffectDefinition>) {}

  get nodeId(): string | undefined { return this.frame?.nodeId; }
  get sampleNodeId(): string | undefined {
    return this.frame && this.previous?.tick !== this.frame.tick ? this.frame.nodeId : undefined;
  }

  sync(runtime: RuntimeSession): void {
    const action = runtime.arena?.animation(runtime.tick);
    let frame: ArenaTrailPlanner['frame'] = null;
    if (action && action.move !== 'ultimate') {
      const effect = this.bindings.get('arena.ribbon.'+action.move);
      const tick = Math.max(0,runtime.tick-1);
      // The same fixed clock as hit/animation; never write beyond the real release window.
      if (effect?.kind === 'ribbon' && tick >= Math.max(action.startTick,action.impactTick-4) &&
          tick < Math.min(action.endTick,action.impactTick+5)) {
        const actor = runtime.player();
        if (actor?.sourceNodeId) frame = { key: runtime.runId+':arena-ribbon:'+actor.generation+':'+action.sequence,
          nodeId: actor.sourceNodeId, tick, step: runtime.fixedStep, effect, reach: reach[action.move] };
      }
    }
    if (this.frame?.key !== frame?.key) {
      if (this.frame) this.history.stop(this.frame.key);
      this.previous = null;
      this.hand = null;
    }
    this.frame = frame;
  }

  sample(arms: ArenaTrailArms): boolean {
    const f = this.frame, previous = this.previous;
    if (!f || previous?.tick === f.tick) return false;
    const next = { tick: f.tick, left: tip(arms.left,f.reach), right: tip(arms.right,f.reach) };
    this.previous = next;
    if (!previous) return false;
    if (f.tick !== previous.tick + 1) {
      this.history.disconnect(f.key);
      this.stats.discontinuities++;
      return false;
    }
    if (!this.hand) {
      // Pick the actual leading hand once. A reverse hook may lead with the other arm.
      this.hand = distance(previous.left,next.left) > distance(previous.right,next.right) ? 'left' : 'right';
      this.append(previous[this.hand],previous.tick);
    }
    return this.append(next[this.hand],f.tick);
  }

  private append(point: VfxPoint, tick: number): boolean {
    const f = this.frame!;
    const ok = this.history.push(f.key,f.effect,point,tick,f.step,f.tick);
    if (ok) this.stats.sampled++; else this.stats.rejected++;
    return ok;
  }

  clear(): void { this.frame = null; this.previous = null; this.hand = null; this.stats.sampled = this.stats.rejected = this.stats.discontinuities = 0; }
}
