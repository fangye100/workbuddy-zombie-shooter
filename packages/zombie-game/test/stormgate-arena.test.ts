import { expect, test } from 'vitest';
import { migrateVfxAsset, resolveVfxBindings, type SceneDocument } from '@aether/scene';
import { DiscCollisionWorld, RibbonHistory, VfxPool } from '@aether/runtime';
import { PlaySession, type ArenaCast, type ArenaMove } from '../src';
import { lookAt, mat4, multiply, orbitEye, perspective } from '@aether/core';
import { visibleImpacts } from '../src/presentation/combat-ink';
import { ArenaVfxPlanner, arenaFlash } from '../src/presentation/vfx-planner';
import { RibbonVfxPlanner, type ArenaTrailArms } from '../src/presentation/ribbon-vfx-planner';
import { arenaScore, arenaStageTick } from '../src/arena-score';
import stormgate from '../../../assets/scenes/act1/stormgate-horde.scene.json';
import stormgateVfx from '../../../assets/vfx/stormgate-combat.vfx.json';
import softVfx from '../../../assets/vfx/comic-gameplay-soft.vfx.json';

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

test('潮刃尾迹消费真实出手时钟，不在暂停、漏采样和重开时连接假轨迹', () => {
  const doc = stormgate as SceneDocument, play = new PlaySession({ seed: 7 });
  expect(play.play(doc).ok).toBe(true);
  const world = play.runtime!, arena = world.arena!, history = new RibbonHistory();
  const planner = new RibbonVfxPlanner(history);
  const binding = resolveVfxBindings(doc).bindings['arena.ribbon.first']!;
  planner.bindings.set('arena.ribbon.first', migrateVfxAsset(stormgateVfx).effects[binding.effectKey]!);
  arena.takeControl();
  expect(arena.request('combo')).toBe(true);
  const arms = (tick: number): ArenaTrailArms => ({left:[[0,1,0],[-.5,1,0]], right:[[tick*.08,1,tick*.06],[tick*.08-.5,1,tick*.06]]});
  const update = (draw = true) => {
    planner.update(world,[],()=>true);
    if (draw && planner.arena.nodeId) planner.arena.sample(arms(world.tick));
  };
  for (let i=0; i<6; i++) { play.advance(play.fixedStep); update(); }
  expect(planner.arena.nodeId).toBe(doc.playerStart);
  expect(planner.arena.sampleNodeId).toBeUndefined();
  const trail = history.active.find(t=>t.key.includes(':arena-ribbon:'))!;
  expect(trail.effect.ribbon?.glow).toBeGreaterThan(1);
  expect(trail.points.filter(p=>!p.breakBefore).length).toBeGreaterThan(1);
  expect(trail.points.at(-1)!.position[0]).toBeGreaterThan(trail.points[0]!.position[0]);
  play.pause(); const held = history.snapshot();
  play.advance(2); update(); expect(history.snapshot()).toEqual(held);
  play.stepOnce(); update(false);
  play.stepOnce(); update();
  play.stepOnce(); update();
  expect(planner.arena.stats.discontinuities).toBe(1);
  expect(trail.points.at(-1)!.breakBefore).toBe(true);
  play.stepOnce(); update();
  expect(trail.points.at(-1)!.breakBefore).toBe(false);
  for (let i=0; i<30; i++) { play.stepOnce(); update(); }
  expect(history.active).toEqual([]);
  expect(planner.arena.nodeId).toBeUndefined();
  play.reset();
  planner.update(play.runtime!,[],()=>true);
  expect(history.snapshot().points).toBe(0);
  planner.clear(); play.stop();
  expect(history.snapshot()).toMatchObject({points:0,handles:0});
});

test.each([2, 7, 31])('潮闸布景具有正式实体碰撞，种子 %i 首波完整且离开料堆与棚架', seed => {
  const play = new PlaySession({ seed });
  expect(play.play(stormgate as SceneDocument)).toMatchObject({ ok: true, errors: [] });
  const world = play.runtime!;
  const solids = world.desc.obstacles.filter(obstacle => obstacle.enabled && (obstacle.maxY ?? 1) > 0);
  const dressing = solids.filter(obstacle =>
    /^nd_storm_roadside_(west_(shed_post_|bench_box)|east_(scrap_|light_post_box))/.test(obstacle.nodeId));
  expect(dressing).toHaveLength(11);
  expect(world.desc.shotColliders.map(solid => solid.nodeId)).toEqual(expect.arrayContaining(dressing.map(obstacle => obstacle.nodeId)));
  const collision = new DiscCollisionWorld(world.desc.nav!, solids);
  const blocked = () => world.view().filter(entity =>
    entity.alive && !collision.canOccupy(entity.x, entity.z, world.table.radius[entity.id]!));
  expect(world.countNpc(), JSON.stringify(world.diagnostics())).toBe(1100);
  expect(blocked()).toEqual([]);
  for (let i = 0; i < 45; i++) play.advance(1 / 30);
  expect(blocked()).toEqual([]);
  play.stop();
});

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
  let demonstratedSlowMotion = false, largestUltimate = 0, first = null;
  let decalCursor = 0;
  const groundEvents = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    play.advance(1 / 30);
    const cast = arena.casts.at(-1);
    if (cast) {
      seen.add(cast.move);
      if (cast.move === 'ultimate') largestUltimate = Math.max(cast.kills, largestUltimate);
      first ??= cast;
    }
    demonstratedSlowMotion ||= arena.timeScale < 1;
    expect(world.progress!.choosing).toBe(false);
    if (cast) for (const fact of world.decalEvents.after(decalCursor)) {
      if (fact.event !== 'arena-' + cast.move || fact.tick !== cast.tick) continue;
      expect(cast.ground?.point).toEqual(fact.point);
      expect(cast.ground?.normal[1]).toBeGreaterThan(.9);
      groundEvents.add(fact.event);
    }
    decalCursor = world.decalEvents.latest;
  }
  expect([...seen]).toEqual(expect.arrayContaining(['first', 'second', 'finisher', 'ultimate']));
  expect(first?.hits).toBeGreaterThan(0);
  expect(largestUltimate).toBeGreaterThan(0);
  expect(world.progress!.stacks.size).toBeGreaterThan(0);
  expect(demonstratedSlowMotion).toBe(true);
  expect(arena.lastTalent).toMatchObject({ name: expect.any(String), tick: expect.any(Number) });
  expect([...groundEvents]).toEqual(expect.arrayContaining(['arena-first','arena-second','arena-finisher','arena-ultimate']));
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

  const progress = world.progress!;
  progress.kills = progress.rules.firstChoiceKills - 1;
  const target = world.view().find(e => e.kind === 'npc')!;
  world.applyDamage(target.id, target.hp, world.playerEntityId);
  expect(progress.choices).toHaveLength(3);
  const frozen = world.tick; play.advance(1/30);
  expect(world.tick).toBe(frozen);
  expect(arena.lastTalent).toBeNull();
  expect(world.chooseTalent(progress.choices[0]!.id)).toBe(true);
  play.advance(1/30);
  expect(world.tick).toBeGreaterThan(frozen);
});

test('绘制余量使用过载场景的真实慢动作比例，暂停与恢复相位连续', () => {
  const play = new PlaySession({ seed: 7, maxCatchUpSteps: 100 });
  const doc = stormgate as SceneDocument;
  expect(play.play(doc).ok).toBe(true);
  const arena = play.runtime!.arena!;
  arena.takeControl();
  expect(arena.focus()).toBe(true);
  const dt = 1/100, step = play.fixedStep;
  expect(play.advance(dt)).toBe(0);
  expect(play.presentationOffset).toBeCloseTo(dt * arena.rules.slowScale, 12);
  const paused = play.presentationOffset;
  play.pause();
  expect(play.advance(10)).toBe(0);
  expect(play.presentationOffset).toBe(paused);
  play.resume();
  expect(play.presentationOffset).toBe(paused);
  expect(play.advance(dt)).toBe(0);
  expect(play.presentationOffset).toBeGreaterThan(paused);
  play.pause();
  play.stepOnce();
  expect(play.tick).toBe(1);
  expect(play.presentationOffset).toBe(0);
  play.reset();
  expect(play.runtime!.arena!.focus()).toBe(true);
  play.runtime!.arena!.takeControl();
  play.resume();
  const slow = play.runtime!.arena!.rules;
  play.advance(slow.slowSec + .025);
  expect(play.tick * step + play.presentationOffset).toBeCloseTo(slow.slowSec * slow.slowScale + .025, 10);
  expect(play.runtime!.arena!.timeScale).toBe(1);
  expect(play.presentationOffset).toBeLessThan(step);
  play.stop();
  expect(play.presentationOffset).toBe(0);
  expect(play.play(doc).ok).toBe(true);
  expect(play.presentationOffset).toBe(0);
  play.stop();
});

test('暂停恢复后合成的绘制余量不能舍入到尚未完成的固定步', () => {
  const play = new PlaySession({ seed: 7 });
  expect(play.play(stormgate as SceneDocument).ok).toBe(true);
  const dt = play.fixedStep * (1 - 1e-10);
  expect(play.advance(dt)).toBe(0);
  const previous = play.presentationOffset;
  play.pause();
  play.resume();
  expect(play.presentationOffset).toBe(previous);
  expect(play.advance(dt)).toBe(0);
  expect(play.tick).toBe(0);
  expect(play.presentationOffset).toBeGreaterThanOrEqual(previous);
  expect(play.presentationOffset).toBeLessThan(play.fixedStep);
  const cast:ArenaCast={move:'ultimate',sequence:1,tick:83,origin:[0,0,0],yaw:0,radius:11.5,ground:null,hits:34,kills:24,damage:100};
  const pressureTick = arenaStageTick(cast, arenaScore.ultimate.pressure, play.fixedStep);
  expect(arenaFlash(cast, pressureTick - 1, play.fixedStep, play.presentationOffset)).toBeNull();
  expect(arenaFlash(cast, pressureTick, play.fixedStep)).toMatchObject({color:'#8dceff',intensity:2.5});
  play.stop();
});

test('正式场景碎闸的余焰和暖光留在落点；暂停不衰减，推进至过期后回收', () => {
  const play = new PlaySession({ seed: 7 });
  const doc = stormgate as SceneDocument;
  expect(play.play(doc).ok).toBe(true);
  const world = play.runtime!, pool = new VfxPool(), planner = new ArenaVfxPlanner(pool);
  const { bindings } = resolveVfxBindings(doc);
  const combat = migrateVfxAsset(stormgateVfx);
  for (const key of ['arena.finisher','arena.afterfire','arena.ground-embers']) {
    const { effectKey, resource } = bindings[key]!;
    expect(resource.guid).toBe(combat.id);
    planner.bindings.set(key, combat.effects[effectKey]!);
  }
  const arena = world.arena!;
  arena.takeControl();
  expect(arena.request('combo')).toBe(true);
  let prior = world.tick;
  const update = () => { pool.advance((world.tick - prior)*world.fixedStep); prior = world.tick; planner.update(world); return planner.light(world); };
  for (let i = 0; i < 160 && !arena.casts.some(c => c.move === 'finisher'); i++) {
    play.advance(1/30); update();
    if (arena.comboLevel) arena.request('combo');
  }
  const cast = arena.casts.find(c => c.move === 'finisher')!;
  expect(cast.ground).toBeTruthy();
  const swept = pool.active.find(p=>p.key===world.runId+':arena:'+cast.sequence+':core');
  expect(swept!.position[1]).toBeGreaterThan(cast.origin[1]+2.05);
  expect(planner.snapshot().residue.filter(p => p.key.includes(':flame:'))).toEqual([]);
  play.pause();
  for (let i = 0; i < 15 && !planner.snapshot().residue.some(p => p.key.includes(':flame:')); i++) { play.stepOnce(); update(); }
  expect(planner.snapshot().residue.filter(p => p.key.includes(':flame:'))).toHaveLength(2);
  for (let i = 0; i < 32 && planner.snapshot().light?.source !== 'afterfire'; i++) { play.stepOnce(); update(); }
  const light = planner.snapshot().light!;
  const [x,y,z] = cast.ground!.point;
  expect(light).toMatchObject({ source:'afterfire', position:[x,y+1.23,z] });
  const paused = planner.snapshot();
  play.advance(5); update();
  expect(planner.snapshot()).toEqual(paused);
  play.resume();
  for (let i = 0; i < 120 && planner.snapshot().residue.length > 0; i++) { world.setInput(1,0); play.advance(1/30); update(); }
  expect(planner.snapshot().residue).toEqual([]);
  expect(planner.snapshot().light).toBeNull();
});

test('雷暴过载的实体命中和首光立即生效，压力波与第二次地面受光分开，暂停和补步不复制特效', () => {
  const play = new PlaySession({ seed: 7 });
  const doc = stormgate as SceneDocument;
  expect(play.play(doc).ok).toBe(true);
  const world = play.runtime!, pool = new VfxPool(), planner = new ArenaVfxPlanner(pool);
  const { bindings } = resolveVfxBindings(doc), assets = [stormgateVfx, softVfx].map(asset => migrateVfxAsset(asset));
  for (const [key, { effectKey, resource }] of Object.entries(bindings)) {
    if (key.startsWith('arena.')) planner.bindings.set(key, assets.find(a => a.id === resource.guid)!.effects[effectKey]!);
  }
  let prior = world.tick;
  const update = () => { pool.advance((world.tick - prior) * world.fixedStep); prior = world.tick; planner.update(world); return planner.light(world); };
  for (let i = 0; i < 180 && !world.arena!.casts.some(c => c.move === 'ultimate'); i++) { play.advance(1/30); update(); }
  const hit = world.arena!.casts.find(c => c.move === 'ultimate')!;
  expect(hit.hits).toBeGreaterThan(0);
  expect(hit.ground).toBeTruthy();
  world.arena!.takeControl();
  play.pause();
  const sameCast = (p: { key: string }) => p.key.startsWith(world.runId + ':arena:' + hit.sequence + ':');
  const layers = () => planner.snapshot().layers.filter(sameCast).map(p => p.key.split(':').at(-1));
  const residue = () => planner.snapshot().residue.filter(sameCast);
  expect(layers()).toEqual(['core', 'pillar']);
  expect(pool.active.filter(sameCast).filter(p=>p.key.endsWith(':core') || p.key.endsWith(':pillar'))
    .map(p=>[p.effect.blend,p.effect.orientation])).toEqual([['additive','surface'],['additive','camera']]);
  expect(residue()).toEqual([]);
  const firstLight = planner.snapshot().light!;
  expect(firstLight).toMatchObject({ source: 'cast', sequence: hit.sequence });
  const initialInstances = structuredClone(pool.active);
  const substepLight = planner.light(world, .008)!;
  expect(substepLight.intensity).toBeLessThan(firstLight.intensity);
  expect(substepLight.intensity).toBeGreaterThan(6);
  expect(planner.light(world, .012)!.intensity).toBeLessThan(substepLight.intensity);
  expect(pool.active).toEqual(initialInstances);
  const step = (relativeTick: number) => {
    for (let i = world.tick; i < hit.tick + 1 + relativeTick; i++) play.stepOnce();
    return update();
  };
  step(9);
  expect(layers()).toEqual(expect.arrayContaining(['wave', 'arc-0', 'arc-3']));
  expect(layers()).not.toContain('core');
  expect(layers().some(key=>key?.startsWith('rubble-') || key?.startsWith('dust-'))).toBe(false);
  expect(residue()).toEqual([]);
  const middle = planner.snapshot().light;
  step(14);
  const moved = pool.active.filter(sameCast);
  const rubble = moved.filter(p=>p.key.includes(':rubble-'));
  const dust = moved.filter(p=>p.key.includes(':dust-'));
  expect(rubble).toHaveLength(4);
  expect(dust).toHaveLength(3);
  expect(rubble.every(p=>p.effect.blend==='alpha' && p.position[1] > hit.origin[1]+.5)).toBe(true);
  expect(Math.min(...rubble.map(p=>Math.hypot(p.velocity![0],p.velocity![2]))))
    .toBeGreaterThan(Math.max(...dust.map(p=>Math.hypot(p.velocity![0],p.velocity![2]))));
  expect(dust.every(p=>p.effect.blend==='alpha' && !!p.effect.softParticle)).toBe(true);
  const late = step(25);
  expect(layers()).not.toContain('wave');
  expect(layers()).toContain('peripheral-mist');
  expect(residue().filter(p => p.key.includes(':flame:'))).toHaveLength(4);
  expect(residue().filter(p => p.key.includes(':ember:'))).toHaveLength(4);
  expect(late).toMatchObject({ source: 'afterfire', sequence: hit.sequence });
  expect(late!.intensity).toBeGreaterThan((middle?.intensity ?? 0) + 1);
  expect(late!.intensity).toBeLessThan(firstLight.intensity);
  const held = planner.snapshot(), spawned = pool.stats.spawned;
  play.advance(1); update(); update();
  expect(planner.snapshot()).toEqual(held);
  expect(pool.stats.spawned).toBe(spawned);
});
