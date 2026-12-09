import { describe, expect, it, vi } from 'vitest';
import { UNREACHABLE } from '@aether/ai';
import type { SceneDocument } from '@aether/scene';
import { loadLevelRuntime, RuntimeSession, type FlowDiagnosticCell } from '../src/index';

const scenes = import.meta.glob<SceneDocument>([
  '/assets/scenes/act1/harbour-district.scene.json',
  '/assets/scenes/sandbox/navigation-3d-whitebox.scene.json',
], { eager: true, import: 'default' });

function session(path = 'act1/harbour-district') {
  const doc = structuredClone(scenes['/assets/scenes/' + path + '.scene.json']!);
  const { desc, diagnostics } = loadLevelRuntime(doc);
  if (!desc) throw Error(JSON.stringify(diagnostics));
  return new RuntimeSession({ desc, seed: 31, capacity: doc.playCapacity ?? 512 });
}

function cell(): FlowDiagnosticCell {
  return { x: 0, z: 0, blocked: false, reachable: false, cost: 0, integration: 0, flowX: 0, flowZ: 0 };
}

describe('会话只读流场诊断', () => {
  it('港湾区分墙、隔离街区与可达道路，按格复用输出且不泄漏底层数组', () => {
    const game = session(), flow = game.flowDiagnostics()!, out = cell();
    const street = flow.cellIndexAtWorld(-57, 0);
    expect(flow.readCell(street, out)).toBe(true);
    expect(flow.cellIndexAtWorld(out.x, out.z)).toBe(street);
    expect(out).toMatchObject({ blocked: false, reachable: true, flowX: -1, flowZ: 0 });
    expect(out.integration).toBeGreaterThan(0);
    const streetCost = out.cost;
    out.flowX = 99;
    flow.readCell(street, out);
    expect(out.flowX).toBe(-1);
    flow.readCell(flow.cellIndexAtWorld(-44, -10), out);
    expect(out.cost).toBeGreaterThan(streetCost);
    flow.readCell(flow.cellIndexAtWorld(-42, -10), out);
    expect(out).toMatchObject({ blocked: true, reachable: false, integration: UNREACHABLE });
    flow.readCell(flow.cellIndexAtWorld(170, -10), out);
    expect(out).toMatchObject({ blocked: false, reachable: false, integration: UNREACHABLE, flowX: 0, flowZ: 0 });
    const saved = { ...out };
    for (const index of [-1, .5, NaN, flow.width * flow.height]) expect(flow.readCell(index, out)).toBe(false);
    expect(out).toEqual(saved);
    expect(flow.occluded([-60, 1, -10], [1, 0, 0], 19)).toBe(true);
    expect(flow.occluded([-60, 1, -10], [1, 0, 0], 10)).toBe(false);
    expect(flow.occluded([-60, 10, -10], [1, 0, 0], 19)).toBe(false);
    expect(game.tick).toBe(0);
  });

  it('玩家先换格，预算未完成时继续读取上次发布的方向、累计代价与目标', () => {
    const game = session(), flow = game.flowDiagnostics()!, out = cell();
    const oldGoal = flow.publishedGoal, version = flow.version;
    expect(oldGoal).toBe(flow.playerCell);
    const next = flow.cellIndexAtWorld(-57, 0);
    flow.readCell(next, out);
    const before = { ...out };
    game.table.posX[game.playerEntityId] = -57;
    game.step();
    expect(flow.playerCell).toBe(next);
    expect(flow.pending).toBe(true);
    expect(flow.version).toBe(version);
    expect(flow.publishedGoal).toBe(oldGoal);
    flow.readCell(next, out);
    expect(out).toEqual(before);
    for (let i = 0; i < 200 && flow.pending; i++) game.step();
    expect(flow.pending).toBe(false);
    expect(flow.version).toBeGreaterThan(version);
    expect(flow.publishedGoal).toBe(next);
    expect(flow.publishedGoal).toBe(game.navigationSnapshot().flow.publishedGoal);
    flow.readCell(next, out);
    expect(out).toMatchObject({ reachable: true, integration: 0, flowX: 0, flowZ: 0 });
    expect(flow.tick).toBe(game.tick);
  });

  it('按运行代次、槽位和代数读取单个存活 NPC，击败、复用和重开均使旧引用失效', () => {
    const game = session(), flow = game.flowDiagnostics()!;
    game.setReinforcementVisibility(() => true);
    game.run(39);
    const npc = game.view().find(v => v.kind === 'npc' && Math.hypot(game.table.velX[v.id]!, game.table.velZ[v.id]!) > 0)!;
    expect(flow.npc(game.player()!)).toBeNull();
    const current = flow.npc(npc)!;
    expect(current).toMatchObject({
      id: npc.id, generation: npc.generation, runId: game.runId, x: npc.x, y: npc.y, z: npc.z,
      yaw: npc.yaw, radius: game.table.radius[npc.id], cell: flow.cellIndexAtWorld(npc.x, npc.z),
    });
    expect(current.height).toBeGreaterThan(0);
    expect(Math.hypot(current.flowX, current.flowZ)).toBeCloseTo(1);
    // 靠近墙格边界，周边虽有可插值的开放格，当前格仍无有效方向。
    game.table.posX[npc.id] = -43.19;
    game.table.posZ[npc.id] = -10;
    expect(flow.npc(npc)).toMatchObject({ flowX: 0, flowZ: 0 });
    game.applyDamage(npc.id, npc.hp);
    expect(flow.npc(npc)).toBeNull();
    game.run(36);
    const replacement = game.view().find(v => v.id === npc.id)!;
    expect(replacement.generation).not.toBe(npc.generation);
    expect(flow.npc(replacement)).not.toBeNull();
    expect(flow.npc(npc)).toBeNull();
    game.reset();
    game.run(39);
    const restarted = game.view().find(v => v.id === npc.id)!;
    expect(restarted.generation).toBe(npc.generation);
    expect(flow.runId).not.toBe(npc.runId);
    expect(flow.npc(npc)).toBeNull();
    expect(flow.npc(restarted)?.x).toBe(restarted.x);
  });

  it('导航之后同一步又被推开时，箭头依据最终净位移，保留模拟速度', () => {
    const game = session(), flow = game.flowDiagnostics()!;
    game.setReinforcementVisibility(() => true);
    game.run(39);
    const before = game.view().find(v => v.kind === 'npc')!;
    const { id } = before, table = game.table;
    // 只控制外力发生的时机，仍走会话本身的碰撞约束与位置写回。
    const displacement = vi.spyOn(game.weaponCombat, 'step').mockImplementationOnce((_tick, _dt, world) => {
      world.displace(id, [table.posX[id]! + 1, 0, table.posZ[id]!], .4);
    });
    try {
      game.step();
    } finally {
      displacement.mockRestore();
    }
    const simulationVelocity = table.velX[id]!;
    const after = flow.npc(before)!;
    expect(simulationVelocity).toBeGreaterThan(0);
    expect(after.vx).toBeLessThan(0);
    expect(after.vx).toBe((after.x - before.x) / game.fixedStep);
    expect(after.vz).toBe((after.z - before.z) / game.fixedStep);
    expect(table.velX[id]).toBe(simulationVelocity);
    game.run(2);
    const previous = game.view().find(v => v.id === id)!;
    game.step();
    const latest = flow.npc(before)!;
    expect(latest.vx).toBe((latest.x - previous.x) / game.fixedStep);
    expect(latest.vz).toBe((latest.z - previous.z) / game.fixedStep);
  });

  it('多层表面导航明确返回不可用', () => {
    expect(session('sandbox/navigation-3d-whitebox').flowDiagnostics()).toBeNull();
  });
});
