import { expect, it } from 'vitest';
import { NpcMotionPresentation } from '../src/presentation/npc-motion';
import type { EntityView, CombatEvent } from '../src/session';
const npc: EntityView = { id: 1, generation: 1, runId: 2, characterId: 'E-01', kind: 'npc', x: 3, z: 4, yaw: .5, alive: true, sourceNodeId: null, targetId: 0, behavior: 1, hp: 50, maxHp: 50, hitFlash: 0, lodTier: 0 };
const event = (type: 'damage'|'kill', tick = 1): CombatEvent => ({ type, tick, runId: 2, generation: 1, slot: 1, characterId: 'E-01', amount: 20, hpAfter: type==='kill'?0:30, sourceSlot: 0, sourceGeneration: 1, x: 3, z: 4 });
it('burn ticks preserve hit/death animation but do not refresh strong mesh flashes; direct hits on burning actors remain strong',()=>{
 const p=new NpcMotionPresentation(),events:CombatEvent[]=[event('damage',1)];p.frames([npc],events,1,1/30,2);expect(p.impact(npc,1,1/30)).toBe(1);
 for(let tick=2;tick<=8;tick++){events.push({...event('damage',tick),damageKind:'burn'});p.frames([npc],events,tick,1/30,2);}
 expect(p.impact(npc,8,1/30)).toBe(0);expect(p.cue(npc,8,1/30)?.phase).toBe(0);
 events.push(event('damage',9));p.frames([npc],events,9,1/30,2);expect(p.impact(npc,9,1/30)).toBe(1);p.frames([npc],events,9,1/30,2);expect(p.impact(npc,9,1/30)).toBe(1);
 events.push({...event('kill',20),damageKind:'burn',defeated:npc});const dead=p.frames([],events,20,1/30,2)[0]!;expect(p.cue(dead,20,1/30)?.state).toBe('death');expect(p.impact(dead,20,1/30)).toBe(0);
 p.frames([{...npc,generation:2}],events,21,1/30,2);expect(p.impact({...npc,generation:2},21,1/30)).toBe(0);p.clear();expect(p.impact(npc,9,1/30)).toBe(0);
});
it('受击只影响表现，攻击优先；死亡不复活实体，暂停不重播，代次与 Stop 隔离', () => {
 const p = new NpcMotionPresentation(); p.frames([npc], [], 0, 1/30, 2);
 const strike = {...event('damage'), arenaCast:'ultimate' as const};
 p.frames([npc], [strike], 1, 1/30, 2);
 expect(p.cue(npc, 1, 1/30)?.phase).toBe(0);
 expect(p.impact(npc,1,1/30)).toBe(-1);
 expect(p.impact(npc,6,1/30)).toBeCloseTo(-.306,2);
 expect(p.impact(npc,9,1/30)).toBe(0);
 expect(p.impact({...npc,generation:2},1,1/30)).toBe(0);
 expect(p.cue({...npc,behavior:2},1,1/30)).toBeNull();
 expect(p.cue({...npc,motionCue:{state:'slam',phase:.4}},1,1/30)).toEqual({state:'slam',phase:.4});
 const dead=p.frames([], [event('damage'),event('kill',2)],2,1/30,2)[0]!;
 expect(p.impact(dead,2,1/30)).toBe(1);expect(p.impact(dead,8,1/30)).toBe(0);
 expect(dead.alive).toBe(false); expect(npc.alive).toBe(true);
 expect(p.cue(dead,2,1/30)).toEqual({state:'death',phase:0});
 expect(p.frames([], [event('damage'),event('kill',2)],32,1/30,2)).toHaveLength(1);
 expect(p.cue(dead,32,1/30)?.phase).toBeCloseTo(1/3.3);
 const replacement={...npc,generation:2};p.frames([replacement],[event('damage'),event('kill',2)],33,1/30,2);
 expect(p.cue(replacement,33,1/30)).toBeNull();
 expect(p.frames([],[],134,1/30,2)).toHaveLength(0);
 p.clear();expect(p.frames([],[],0,1/30,3)).toHaveLength(0);
});
it('尸体尾部最多 32 个，无法观察的目标和旧事件不伪造实体', () => {
 const p=new NpcMotionPresentation();expect(p.frames([], [event('kill')],1,1/30,2)).toEqual([]);
 p.clear();const live=Array.from({length:50},(_,i)=>({...npc,id:i+1}));p.frames(live,[],0,1/30,2);
 const ev=live.map(e=>({...event('kill'),slot:e.id}));expect(p.frames([],ev,1,1/30,2)).toHaveLength(32);
 expect(p.frames([],ev,1,1/30,3)).toHaveLength(0);
});
it('同一 tick 中生成又死亡的 NPC 使用击杀快照，玩家死亡不派生 NPC 尾部', () => {
 const p=new NpcMotionPresentation();
 expect(p.frames([], [{...event('kill'),defeated:npc}],1,1/30,2)[0]?.alive).toBe(false);
 p.clear();expect(p.frames([], [{...event('kill'),defeated:{...npc,kind:'player'}}],1,1/30,2)).toEqual([]);
 p.clear();expect(p.frames([], [{...event('kill'),defeated:{...npc,generation:2}}],1,1/30,2)).toEqual([]);
 p.clear();expect(p.frames([], [{...event('kill'),defeated:{...npc,runId:3}}],1,1/30,2)).toEqual([]);
});

it('双缓冲覆盖旧的活体行时，死亡尾部仍保留上一代的姿态数据', () => {
  const presentation = new NpcMotionPresentation();
  const previous: (EntityView | undefined)[] = [], current: (EntityView | undefined)[] = [];
  const out: EntityView[] = [];
  const original: EntityView = { ...npc, motionCue: { state: 'slam', phase: .7 } };
  previous[npc.id] = original;
  presentation.framesInto(previous, [], 0, 1 / 30, npc.runId, out);
  const replacement = { ...npc, generation: npc.generation + 1 };
  current[npc.id] = replacement;
  const events = [event('kill')];
  presentation.framesInto(current, events, 1, 1 / 30, npc.runId, out);
  expect(out).toHaveLength(2);
  expect(out[0]).toBe(replacement);
  const corpse = out[1]!;
  original.generation = replacement.generation;
  original.motionCue!.phase = .2;
  presentation.framesInto(previous, events, 2, 1 / 30, npc.runId, out);
  expect(corpse).toMatchObject({ generation: npc.generation, alive: false, motionCue: { state: 'slam', phase: .7 } });
  expect(out[1]).toBe(corpse);
});
