import { expect, it } from 'vitest';
import { DiscCollisionWorld } from '@aether/runtime';
import type { SceneDocument } from '@aether/scene';
import { loadLevelRuntime } from '../src/loader';
import { BEHAVIOR_RECOVER, BEHAVIOR_WINDUP, RuntimeSession } from '../src/session';

const scenes = import.meta.glob('/assets/scenes/act1/harbour-district.scene.json', { eager: true, import: 'default' });
const harbour = () => structuredClone(Object.values(scenes)[0]) as SceneDocument;

// 用原港湾的街墙、流场、补员和战斗时钟。隔离一只游荡者，便于逐步核对同一来源的伤害。
function encounter(doc: SceneDocument, playerX: number, playerZ: number, spawnX: number, spawnZ: number) {
  const desc = loadLevelRuntime(doc).desc!;
  const room = desc.rooms.find(r => r.enabled && r.survival)!;
  room.reinforcements = { ...room.reinforcements!, maxAlive: 1 };
  room.survival = { ...room.survival!, batchSize: 1, minDistanceM: 0 };
  const source = desc.spawns.find(s => s.enabled && s.roomNodeId === room.nodeId && s.characterId === 'E-01')!;
  desc.spawns = [{ ...source, x: spawnX, z: spawnZ, count: 1 }];
  desc.playerStart = { ...desc.playerStart, x: playerX, z: playerZ };
  const game = new RuntimeSession({ desc, capacity: doc.playCapacity!, seed: 1 });
  game.setReinforcementVisibility(() => true);

  // 独立按完整障碍表检查直接移动的终点，避免复用导航的候选筛选。
  const world = new DiscCollisionWorld(desc.nav!, desc.obstacles.filter(o => o.maxY === undefined || o.maxY > 0));
  game.run(37);
  const npc = game.view().find(v => v.kind === 'npc')!;
  const table = game.table;
  const radius = table.radius[npc.id]!;
  expect(world.canOccupy(playerX, playerZ, table.radius[game.playerEntityId]!)).toBe(true);
  expect(world.canOccupy(npc.x, npc.z, radius)).toBe(true);
  function advanceTo(tick: number) {
    for (let step = game.tick; step < tick; step++) {
      const x = table.posX[npc.id]!, z = table.posZ[npc.id]!;
      game.step();
      const nextX = table.posX[npc.id]!, nextZ = table.posZ[npc.id]!;
      expect(world.canOccupy(nextX, nextZ, radius), `第 ${step} 步落入障碍`).toBe(true);
      expect(Math.hypot(nextX - x, nextZ - z)).toBeLessThanOrEqual(table.maxSpeed[npc.id]! * game.fixedStep + 1e-5);
    }
    expect(game.tick).toBe(tick);
  }
  function distanceLeft() {
    const player = game.player()!;
    const end = { x: 0, z: 0 };
    expect(world.move(table.posX[npc.id]!, table.posZ[npc.id]!, player.x, player.z, radius, end)).toBe(true);
    return Math.hypot(end.x - player.x, end.z - player.z);
  }
  return { game, npc, advanceTo, distanceLeft };
}

it('游荡者绕过海关高楼，跟随移动后的玩家，完成前摇后实际扣血', () => {
  const { game, npc, advanceTo, distanceLeft } = encounter(harbour(), -50, -60, -32.4, -50);
  expect(distanceLeft()).toBeGreaterThan(6);
  advanceTo(100);
  game.setInput(0, .35);
  advanceTo(115);
  game.setInput(0, 0);
  expect(game.player()!.z).toBeGreaterThan(-59.3);
  advanceTo(330);
  expect(distanceLeft()).toBeGreaterThan(5);
  advanceTo(360);
  expect(game.table.posX[npc.id]).toBeLessThan(-46.34);
  expect(distanceLeft()).toBeLessThan(.01);
  advanceTo(480);
  expect(game.table.behavior[npc.id]).toBe(BEHAVIOR_WINDUP);
  expect(game.player()!.hp).toBe(100);
  advanceTo(496);
  expect(game.combatEvents).toEqual([expect.objectContaining({
    type: 'damage', tick: 495, sourceSlot: npc.id, sourceGeneration: npc.generation,
    slot: game.playerEntityId, amount: 8, hpAfter: 92,
  })]);
  expect(game.player()!.hp).toBe(92);
  expect(game.diagnostics()).toEqual([]);
});

it('相距 1.8 米时薄墙挡下两次近战，玩家走出墙角后同一游荡者绕到墙端命中', () => {
  // 在广场空地放一段独立测试墙，让场景装载器同时生成移动碰撞和攻击遮挡。
  const doc = harbour();
  const wall = structuredClone(doc.nodes.find(n => n.id === 'nd_harbour_edge_harbour')!);
  wall.id = 'nd_test_wall';
  wall.transform.position = [-60, 1, 0];
  wall.components.find(c => c.kind === 'Collider')!.shape = { type: 'box', halfExtents: [.25, 2, 1.5] };
  doc.nodes.push(wall);
  const { game, npc, advanceTo, distanceLeft } = encounter(doc, -60.9, 0, -59.1, 0);
  expect(distanceLeft()).toBeGreaterThan(1);
  for (const [tick, phase] of [
    [60, BEHAVIOR_WINDUP], [90, BEHAVIOR_RECOVER],
    [150, BEHAVIOR_WINDUP], [180, BEHAVIOR_RECOVER],
  ] as const) {
    advanceTo(tick);
    expect(game.table.behavior[npc.id]).toBe(phase);
    expect(game.player()!.hp).toBe(100);
    expect(game.combatEvents).toEqual([]);
  }
  game.setInput(0, 1);
  advanceTo(203);
  game.setInput(0, 0);
  advanceTo(240);
  expect(distanceLeft()).toBeLessThan(.01);
  advanceTo(265);
  expect(game.combatEvents).toEqual([expect.objectContaining({
    type: 'damage', tick: 264, sourceSlot: npc.id, sourceGeneration: npc.generation,
    slot: game.playerEntityId, amount: 8, hpAfter: 92,
  })]);
  expect(game.diagnostics()).toEqual([]);
});
