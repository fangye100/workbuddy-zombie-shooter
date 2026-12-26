import { expect, test } from 'vitest';
import type { SceneDocument } from '@aether/scene';
import { PlaySession, type ArenaMove } from '../src';
import stormgate from '../../../assets/scenes/act1/stormgate-horde.scene.json';

test('零号潮闸正式场景自动驶入战斗、选天赋、连招与真实击杀大招，暂停和接管共用 Play', () => {
  const play = new PlaySession({ seed: 2 });
  expect(play.play(stormgate as SceneDocument)).toMatchObject({ ok: true, errors: [] });
  const world = play.runtime!, arena = world.arena!;
  expect(world.countNpc()).toBe(1100);
  const types = new Set(world.view().filter(e => e.kind === 'npc').map(e => e.characterId));
  expect([...types].sort()).toEqual(['E-01', 'E-02', 'E-03', 'E-04']);
  expect(arena.request('ultimate')).toBe(false);
  const seen = new Set<ArenaMove>();
  let demonstratedSlowMotion = false, largestUltimate = 0, first = null;
  for (let i = 0; i < 620; i++) {
    play.advance(1 / 30);
    const cast = arena.casts.at(-1);
    if (cast) {
      seen.add(cast.move);
      if (cast.move === 'ultimate') largestUltimate = Math.max(cast.kills, largestUltimate);
      first ??= cast;
    }
    demonstratedSlowMotion ||= arena.timeScale < 1;
    if (seen.size === 4 && largestUltimate > 0 && world.progress!.stacks.size > 0 && demonstratedSlowMotion) break;
  }
  expect([...seen]).toEqual(expect.arrayContaining(['first', 'second', 'finisher', 'ultimate']));
  expect(first?.hits).toBeGreaterThan(0);
  expect(largestUltimate).toBeGreaterThan(0);
  expect(world.progress!.stacks.size).toBeGreaterThan(0);
  expect(demonstratedSlowMotion).toBe(true);
  expect(Math.hypot(world.player()!.x, world.player()!.z)).toBeGreaterThan(.25);
  expect(world.countNpc()).toBeGreaterThanOrEqual(1000);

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
