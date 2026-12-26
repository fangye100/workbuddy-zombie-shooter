import { expect, test } from 'vitest';
import type { SceneDocument } from '@aether/scene';
import { PlaySession, type ArenaMove } from '../src';
import { lookAt, mat4, multiply, orbitEye, perspective } from '@aether/core';
import { visibleImpacts } from '../src/presentation/combat-ink';
import stormgate from '../../../assets/scenes/act1/stormgate-horde.scene.json';

function stageFrustum(doc: SceneDocument) {
  const node = doc.nodes.find(n => n.id === doc.entryCamera)!, camera = node.components.find(c => c.kind === 'Camera')!;
  const target = node.transform.position, view = mat4(), proj = mat4(), m = mat4();
  lookAt(view, orbitEye(target,camera.distance,camera.yawOffsetDeg*Math.PI/180,camera.pitchDeg),target,[0,1,0]);
  perspective(proj,Math.PI/4,1379/742,.1,camera.far); multiply(m,proj,view);
  const clip = (x:number,y:number,z:number) => {
    const q = (i:number) => m[i]! * x + m[i+4]! * y + m[i+8]! * z + m[i+12]!;
    const [u,v,w] = [q(0),q(1),q(3)];
    return (u < -w ? 1 : 0) | (u > w ? 2 : 0) | (v < -w ? 4 : 0) | (v > w ? 8 : 0);
  };
  return { clip, outside(x:number,y:number,z:number,r:number,h:number) {
    let sides=15;
    for(const sx of [-1,1]) for(const sz of [-1,1]) for(const dy of [-r,h+r]) sides &= clip(x+sx*r,y+dy,z+sz*r);
    return sides!==0;
  } };
}

test('零号潮闸正式场景自动驶入战斗、选天赋、连招与真实击杀大招，暂停和接管共用 Play', () => {
  const play = new PlaySession({ seed: 2 });
  const doc = stormgate as SceneDocument, frustum = stageFrustum(doc);
  expect(play.play(doc)).toMatchObject({ ok: true, errors: [] });
  const world = play.runtime!, arena = world.arena!;
  world.setReinforcementVisibility(frustum.outside);
  expect(world.countNpc(), JSON.stringify(world.diagnostics())).toBe(1100);
  const types = new Set(world.view().filter(e => e.kind === 'npc').map(e => e.characterId));
  expect([...types].sort()).toEqual(['E-01', 'E-02', 'E-03', 'E-04']);
  expect(arena.request('ultimate')).toBe(false);
  const seen = new Set<ArenaMove>();
  let demonstratedSlowMotion = false, largestUltimate = 0, first = null, draftCount = 0, wasChoosing = false;
  for (let i = 0; i < 1000; i++) {
    play.advance(1 / 30);
    const cast = arena.casts.at(-1);
    if (cast) {
      seen.add(cast.move);
      if (cast.move === 'ultimate') largestUltimate = Math.max(cast.kills, largestUltimate);
      first ??= cast;
    }
    demonstratedSlowMotion ||= arena.timeScale < 1;
    if (world.progress!.choosing && !wasChoosing) draftCount++;
    wasChoosing = world.progress!.choosing;
  }
  expect([...seen]).toEqual(expect.arrayContaining(['first', 'second', 'finisher', 'ultimate']));
  expect(first?.hits).toBeGreaterThan(0);
  expect(largestUltimate).toBeGreaterThan(0);
  expect(world.progress!.stacks.size).toBeGreaterThan(0);
  expect(demonstratedSlowMotion).toBe(true);
  expect(draftCount).toBeLessThanOrEqual(3);
  expect(world.tick).toBeGreaterThan(820);
  expect(Math.hypot(world.player()!.x, world.player()!.z)).toBeGreaterThan(.25);
  expect(world.countNpc()).toBeGreaterThanOrEqual(1000);
  expect(world.view().filter(e => e.kind === 'npc' && !frustum.clip(e.x,(e.y??0)+.85,e.z)).length).toBeGreaterThanOrEqual(1050);
  expect([...world.arenaAttackers()!].length).toBeLessThanOrEqual(6);
  expect(arena.casts.some(c => c.hits > 0 && c.damage > 0)).toBe(true);
  const lastArenaImpact = [...world.combatEvents].reverse().find(e => e.arenaCast)!;
  expect(visibleImpacts(world.combatEvents,world.runId,lastArenaImpact.tick,world.fixedStep,true).every(e => !e.arenaCast)).toBe(true);

  arena.takeControl();
  expect(arena.auto).toBe(false);
  play.pause();
  const tick = play.tick, factor = arena.timeScale;
  play.advance(3);
  expect(play.tick).toBe(tick);
  expect(arena.timeScale).toBe(factor);
  play.stop();
  expect(play.runtime).toBeNull();
}, 30_000);

test('接管后以同一真实会话移动和释放技能，自动序列不继续排招', () => {
  const play = new PlaySession({ seed: 7 });
  expect(play.play(stormgate as SceneDocument).ok).toBe(true);
  const world = play.runtime!, arena = world.arena!;
  expect(world.countNpc(), JSON.stringify(world.diagnostics())).toBe(1100);
  for (let i = 0; i < 12; i++) play.advance(1/30);
  arena.toggleDemo();
  const from = world.player()!;
  world.setInput(0,1); world.setAim(from.x,from.z+5);
  expect(arena.request('combo')).toBe(true);
  for (let i = 0; i < 30; i++) play.advance(1/30);
  expect(arena.auto).toBe(false);
  expect(world.player()!.z).toBeGreaterThan(from.z+.2);
  expect(arena.casts.map(c => c.move)).toEqual(['first']);
  expect(world.outcome).toBe('running');
});
