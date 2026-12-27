import type { CombatEvent, EntityView } from '../session';
export interface NpcMotionCue { state: string; phase: number }
const identity = (e: { runId: number; id: number; generation: number }) => `${e.runId}:${e.id}:${e.generation}`;
type RecentHit = Pick<CombatEvent, 'tick' | 'slot' | 'generation' | 'arenaCast'>;
const impactSeconds = (hit: RecentHit) => hit.arenaCast === 'ultimate' ? .24 : hit.arenaCast === 'finisher' ? .19 : hit.arenaCast ? .14 : .18;
/** 游戏表现策略；死亡立即从模拟移除，仅保留有界渲染快照，不参与碰撞、伤害或选取。 */
export class NpcMotionPresentation {
  private run = -1;
  private cursor = 0;
  private previous = new Map<number, EntityView>();
  private current = new Map<number, EntityView>();
  private hits = new Map<string, RecentHit & { variant: string }>();
  private impacts = new Map<string, RecentHit>();
  private deaths = new Map<string, { tick: number; entity: EntityView }>();
  private readonly liveKeys: { generation: number; key: string }[] = [];
  clear(): void { this.run = -1; this.cursor = 0; this.previous.clear(); this.current.clear(); this.hits.clear(); this.impacts.clear(); this.deaths.clear(); this.liveKeys.length = 0; }
  /** 当前存活槽位的标识跨帧复用，旧代尸体与新代角色仍可同时呈现。 */
  key(entity: EntityView): string {
    if (entity.runId !== this.run || !entity.alive) return identity(entity);
    const cached = this.liveKeys[entity.id];
    if (cached?.generation === entity.generation) return cached.key;
    const key = identity(entity);
    this.liveKeys[entity.id] = { generation: entity.generation, key };
    return key;
  }
  frames(live: readonly EntityView[], events: readonly CombatEvent[], tick: number, step: number, run: number): EntityView[] {
    if (run !== this.run || events.length < this.cursor) { this.clear(); this.run = run; }
    const current = this.current;
    current.clear();
    for (const e of live) if (e.kind === 'npc') current.set(e.id, e);
    for (; this.cursor < events.length; this.cursor++) {
      const ev = events[this.cursor]!;
      if (ev.runId !== run) continue;
      const key = `${ev.runId}:${ev.slot}:${ev.generation}`;
      const liveEntity = current.get(ev.slot);
      const entity = ev.defeated ?? (liveEntity?.generation === ev.generation && liveEntity.runId === ev.runId
        ? liveEntity : this.previous.get(ev.slot));
      // A player damage event or an unobserved target cannot create a corpse.
      if (!entity || entity.kind !== 'npc' || entity.runId !== ev.runId || entity.id !== ev.slot || entity.generation !== ev.generation) continue;
      if(ev.damageKind!=='burn')this.impacts.set(key,ev);
      if (ev.type === 'damage') this.hits.set(key, { tick: ev.tick, slot: ev.slot, generation: ev.generation, variant: (ev.slot + ev.tick) % 2 ? 'hit_b' : 'hit' });
      else {
        this.hits.delete(key);
        this.deaths.set(key, { tick: ev.tick, entity: { ...entity, x: ev.x ?? entity.x, z: ev.z ?? entity.z, alive: false, hp: 0, hitFlash: 0 } });
        if (this.deaths.size > 32) this.deaths.delete(this.deaths.keys().next().value!);
      }
    }
    for (const [key, hit] of this.hits) if ((tick - hit.tick) * step >= .3 || !this.isCurrent(hit)) this.hits.delete(key);
    for (const [key, dead] of this.deaths) if ((tick - dead.tick) * step >= 3.3) this.deaths.delete(key);
    for (const [key, hit] of this.impacts) if ((tick-hit.tick)*step>=impactSeconds(hit) || (!this.isCurrent(hit) && !this.deaths.has(key))) this.impacts.delete(key);
    this.current = this.previous;
    this.previous = current;
    const frames = live.slice();
    for (const dead of this.deaths.values()) frames.push(dead.entity);
    return frames;
  }
  private isCurrent(hit: RecentHit): boolean {
    const entity = this.current.get(hit.slot);
    return entity?.generation === hit.generation && entity.runId === this.run;
  }
  cue(entity: EntityView, tick: number, step: number): NpcMotionCue | null {
    if (entity.kind !== 'npc') return null;
    const key = this.deaths.size || this.hits.size ? this.key(entity) : '';
    const dead = this.deaths.get(key);
    if (dead) return { state: 'death', phase: Math.min(.999, Math.max(0, (tick - dead.tick) * step / 3.3)) };
    if (entity.motionCue) return { ...entity.motionCue, phase: Math.min(.999,Math.max(0,entity.motionCue.phase)) };
    // 攻击计时始终优先，受击姿态不把前摇/收势重置，不额外施加硬直。
    if (entity.behavior === 2 || entity.behavior === 4) return null;
    const hit = this.hits.get(key);
    return hit ? { state: hit.variant, phase: Math.min(.999, Math.max(0, (tick - hit.tick) * step / .3)) } : null;
  }
  /** Mesh flash includes the first corpse frame without interrupting its death clip. */
  impact(entity:EntityView,tick:number,step:number):number {
    if (this.impacts.size === 0) return 0;
    const hit=this.impacts.get(this.key(entity));
    if (!hit) return 0;
    const strength = 1-(tick-hit.tick)*step/impactSeconds(hit);
    if (strength <= 0) return 0;
    return hit.arenaCast ? -strength : strength;
  }
  /** WU-07：碎裂成功接管后按身份移除该尸体的死亡尾部展示（失败保底 = 不调用）。 */
  suppress(entity: { runId: number; id: number; generation: number }): boolean {
    return this.deaths.delete(identity(entity));
  }
}
export function behaviorClipName(behavior: number): string {
  switch (behavior) {
    case 1: return 'walk';
    case 2: return 'attack';
    case 4: return 'recover';
    default: return 'idle';
  }
}

export function behaviorClipIndex(clips: readonly { name: string }[], behavior: number): number {
  if (!clips.length) return -1;
  let index = clips.findIndex(c => c.name === behaviorClipName(behavior));
  if (index < 0 && behavior === 4) index = clips.findIndex(c => c.name === 'idle');
  return index < 0 ? 0 : index;
}
