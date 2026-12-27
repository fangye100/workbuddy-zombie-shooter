import { expect, it, vi } from 'vitest';
import { RuntimeSession, loadLevelRuntime, type ArenaCast } from '@aether/zombie-game';
import type { SceneDocument } from '@aether/scene';
import { arenaPointerFocus, drawArenaImpact, visibleImpacts, damageBurstVisible } from "../../src/presentation/combat-ink";

const files = import.meta.glob("../../../../assets/scenes/act1/floor-1.scene.json", { eager: true, import: 'default' });
const runtime = () => new RuntimeSession({ desc: loadLevelRuntime(structuredClone(Object.values(files)[0]) as SceneDocument).desc!, seed: 7 });
it('burn damage/kill labels remain while only decorative bursts are suppressed, even with missing GPU particles',()=>{
 const s=runtime(),npc=s.view().find(e=>e.kind==='npc')!;s.applyDamage(npc.id,1,s.playerEntityId,{weaponId:'flame',damageKind:'burn'});s.applyDamage(npc.id,npc.maxHp,s.playerEntityId,{weaponId:'flame',damageKind:'burn'});
 const labels=visibleImpacts(s.combatEvents,s.runId,s.tick,s.fixedStep);expect(labels.map(e=>e.type)).toEqual(['damage','kill']);expect(labels.every(e=>!damageBurstVisible(e,false) && !damageBurstVisible(e,true))).toBe(true);
 const {damageKind:_burn,...direct}=labels[0]!;expect(damageBurstVisible(direct,false)).toBe(true);expect(damageBurstVisible(direct,true)).toBe(false);
});

it('keeps the actual hit position and damage after an enemy is despawned', () => {
  const s = runtime(); s.step();
  const target = s.view().find(e => e.id !== s.playerEntityId)!;
  s.applyDamage(target.id,target.maxHp,s.playerEntityId);
  expect(s.table.isAlive(target.id)).toBe(false);
  const before = structuredClone(s.combatEvents);
  const cues = visibleImpacts(s.combatEvents,s.runId,s.tick,s.fixedStep);
  expect(cues).toHaveLength(1);
  expect(cues[0]).toMatchObject({type:'kill',x:target.x,z:target.z,amount:target.maxHp,generation:target.generation});
  expect(s.combatEvents).toEqual(before);
  // Pausing keeps the exact frame; elapsed simulation time removes the cue.
  expect(visibleImpacts(s.combatEvents,s.runId,s.tick,s.fixedStep)).toEqual(cues);
  expect(visibleImpacts(s.combatEvents,s.runId,s.tick + 60,s.fixedStep)).toEqual([]);
});

it('does not show old-run, future, positionless or zero-damage events', () => {
  const s = runtime(); s.applyDamage(s.playerEntityId,1);
  const e = s.combatEvents[0]!;
  const { x: _x, ...positionless } = e;
  const invalid = [{...e,runId:e.runId+1},{...e,tick:s.tick+1},positionless,{...e,z:NaN},{...e,amount:0}];
  expect(visibleImpacts(invalid,s.runId,s.tick,s.fixedStep)).toEqual([]);
  s.reset();
  expect(visibleImpacts([e],s.runId,s.tick,s.fixedStep)).toEqual([]);
});

it('keeps the real cast result while moving its backing outside the active direction marker', () => {
  const fillRect = vi.fn<(x: number, y: number, width: number, height: number) => void>();
  const fillText = vi.fn();
  const context = { save() {}, restore() {}, measureText: () => ({ width: 140 }), fillRect, fillText } as unknown as CanvasRenderingContext2D;
  const cast: ArenaCast = { move: 'ultimate', tick: 19, sequence: 1, origin: [0, 0, 0], yaw: 0, radius: 11.5, ground: null, hits: 34, kills: 16, damage: 3070 };
  const focus = arenaPointerFocus(430, 358, -Math.PI / 4);
  drawArenaImpact(context, 380, 380, .45, cast, 1000, 700, 380, focus);
  const [left, top, width, height] = fillRect.mock.calls[0]!;
  expect(left + width <= focus.x - focus.radius || left >= focus.x + focus.radius || top + height <= focus.y - focus.radius || top >= focus.y + focus.radius).toBe(true);
  expect(fillText).toHaveBeenCalledWith('雷暴过载 · −3070 / 34 中 / 16 击杀', expect.any(Number), expect.any(Number));
});

it('原技能结果到达显示步后用同一步绘制余量连续移动和衰减', () => {
  const fills: [number,number][] = [];
  const canvas = {
    globalAlpha: 1, save() {}, restore() {}, measureText: () => ({ width: 140 }),
    fillRect(_x:number,y:number) { fills.push([y,this.globalAlpha]); }, fillText() {},
  };
  const context = canvas as unknown as CanvasRenderingContext2D;
  const cast: ArenaCast = { move:'ultimate',tick:19,sequence:1,origin:[0,0,0],yaw:0,radius:11.5,ground:null,hits:34,kills:16,damage:3070 };
  drawArenaImpact(context,380,380,.1,cast,1000,700,380,undefined,.026);
  expect(fills).toHaveLength(0);
  drawArenaImpact(context,380,380,.5,cast,1000,700,380,undefined,0);
  drawArenaImpact(context,380,380,.5,cast,1000,700,380,undefined,.012);
  expect(fills[1]![0]).toBeLessThan(fills[0]![0]);
  expect(fills[1]![1]).toBeLessThan(fills[0]![1]);
});
