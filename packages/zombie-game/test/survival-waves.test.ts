import { describe, expect, it } from 'vitest';
import type { SceneDocument } from '@aether/scene';
import { loadLevelRuntime } from '../src/loader';
import { RuntimeSession } from '../src/session';
import { orderSurvivalCandidates } from '../src/survival-waves';
import { gameHudModel } from '../src/presentation/game-hud';
import { ZombieCrowdNavigation } from '../src/crowd-navigation';

const scenes = import.meta.glob('/assets/scenes/act1/harbour-district.scene.json', { eager: true, import: 'default' });
const scene = () => structuredClone(Object.values(scenes)[0]) as SceneDocument;
const config = { batchSize: 200, minDistanceM: 20, maxDistanceM: 90, burstWaves: 5, restSec: 5 };

describe('港湾千人生存测试', () => {
  it('正常场景入口装载持续遭遇和原始网格，旧城区行动按需启用，非法节奏拒绝加载', () => {
    const doc = scene();
    const result = loadLevelRuntime(doc);
    expect(result.diagnostics).toEqual([]);
    expect(result.desc!.expedition).toBeUndefined();
    expect(result.desc!.rooms.filter(r => r.enabled)).toHaveLength(1);
    expect(result.desc!.rooms.find(r => r.survival)!.survival).toEqual(config);
    expect(doc.playCapacity).toBe(1024);
    expect(doc.playNpcMeshes).toBe('original');
    const script = doc.nodes.find(n => n.id === 'nd_harbour_survival')!.components.find(c => c.kind === 'Script')!;
    script.params.batchSize = -1;
    expect(loadLevelRuntime(doc).diagnostics).toContainEqual(expect.objectContaining({ code: 'E_SURVIVAL_WAVES' }));
    script.enabled = false;
    doc.nodes.find(n => n.id === 'nd_harbour_survival')!.components.find(c => c.kind === 'RoomVolume')!.enabled = false;
    expect(loadLevelRuntime(doc).desc!.expedition!.objectives.length).toBeGreaterThan(0);
    doc.nodes = doc.nodes.filter(n => !n.id.startsWith('nd_harbour_survival'));
    expect(loadLevelRuntime(doc).desc!.expedition!.objectives.length).toBeGreaterThan(0);
  });

  it('四向交错、距离筛选和玩家移动重排均确定，地图边缘使用剩余合法方向', () => {
    const candidates = [[0,0,-30],[30,0,0],[0,0,30],[-30,0,0],[1,0,1],[0,0,100]]
      .map((point, source) => ({ point: point as [number,number,number], source }));
    expect(orderSurvivalCandidates(candidates,[0,0,0],0,config).map(c => c.source)).toEqual([0,1,2,3]);
    expect(orderSurvivalCandidates(candidates,[0,0,0],1,config).map(c => c.source)).toEqual([1,2,3,0]);
    const moved = orderSurvivalCandidates(candidates,[80,0,0],2,config);
    expect(moved.some(c => c.source === 3)).toBe(false);
    expect(moved.every(c => Math.hypot(c.point[0]-80,c.point[2]) <= 90)).toBe(true);
  });

  it('广场、两座球场和工业区均从附近合法入口持续投放，屏内入口全部拒绝时保留重试', () => {
    const doc = scene(), { desc } = loadLevelRuntime(doc);
    for (const [x,z] of [[-60,0],[60,-40],[50,40],[210,-50]]) {
      const input = { ...desc!, playerStart: { ...desc!.playerStart, x: x!, z: z! } };
      const runtime = new RuntimeSession({ desc: input, capacity: 1024, seed: 31 });
      runtime.setReinforcementVisibility(() => false);
      runtime.run(37);
      expect(runtime.countNpc()).toBe(0);
      runtime.setReinforcementVisibility((px,_y,pz)=>Math.abs(px-x!)>20||Math.abs(pz-z!)>20);
      runtime.run(36);
      const npcs = runtime.view().filter(n=>n.kind==='npc');
      expect(npcs).toHaveLength(200);
      expect(npcs.every(n=>Math.hypot(n.x-x!,n.z-z!)<91)).toBe(true);
      expect(runtime.diagnostics()).toEqual([]);
    }
  },30000);

  it('实际港湾分批到千人、喘息、满员限流、击杀补员和 Reset 均经过同一模拟路径', () => {
    const doc = scene(), result = loadLevelRuntime(doc);
    expect(result.diagnostics).toEqual([]);
    const runtime = new RuntimeSession({ desc: result.desc!, capacity: doc.playCapacity!, seed: 31 });
    const nav = new ZombieCrowdNavigation(result.desc!.nav!, result.desc!.obstacles, doc.playCapacity!, -60, 0);
    // 压测断言覆盖到补员，单独延长玩家生命以避免死亡提前冻结。
    runtime.table.health[runtime.playerEntityId] = 100000;
    runtime.setReinforcementVisibility((x,_y,z) => Math.abs(x+60)>19 || Math.abs(z)>18);
    expect(runtime.countNpc()).toBe(0);
    expect(runtime.expedition).toBeNull();
    const births: Array<{tick:number; count:number}> = [];
    let previous = new Set<number>();
    const advance = (ticks:number) => {
      for(let t=0;t<ticks;t++) {
        const report = runtime.step();
        if (!report.spawned) continue;
        births.push({tick:report.tick,count:report.spawned});
        for(const npc of runtime.view().filter(n=>n.kind==='npc' && !previous.has(n.id))) {
          expect(Math.abs(npc.x+60)>18 || Math.abs(npc.z)>17).toBe(true);
          expect(nav.world.canOccupy(npc.x,npc.z,runtime.table.radius[npc.id]!)).toBe(true);
        }
        previous = new Set(runtime.view().filter(n=>n.kind==='npc').map(n=>n.id));
      }
    };
    advance(181);
    expect(births.map(b=>b.count)).toEqual([200,200,200,200,200]);
    expect(births.slice(1).map((b,i)=>b.tick-births[i]!.tick)).toEqual([36,36,36,36]);
    expect(runtime.countNpc()).toBe(1000);
    expect(runtime.survivalStatus()!.nextSec).toBeGreaterThan(5);
    expect(gameHudModel(runtime).progress).toBe('1000 / 1000');
    const victim = runtime.view().find(n=>n.kind==='npc')!;
    runtime.applyDamage(victim.id,victim.hp,runtime.playerEntityId);
    const due = runtime.survivalStatus()!.nextSec;
    advance(Math.floor(due/runtime.fixedStep));
    expect(runtime.countNpc()).toBe(999);
    advance(2);
    expect(runtime.countNpc()).toBe(1000);
    expect(births.at(-1)!.count).toBe(1);
    expect(runtime.diagnostics()).toEqual([]);
    runtime.reset();
    expect(runtime.countNpc()).toBe(0);
    expect(runtime.survivalStatus()!.wave).toBe(0);
  }, 60000);

  it('屏外远敌释放名额并在玩家附近补员，屏内远敌保留，回收不发击杀或奖励', () => {
    const doc = scene();
    const { desc } = loadLevelRuntime(doc);
    const runtime = new RuntimeSession({ desc: desc!, capacity: doc.playCapacity!, seed: 31 });
    runtime.table.health[runtime.playerEntityId] = 100000;
    runtime.setReinforcementVisibility(() => true);
    runtime.run(37);
    expect(runtime.countNpc()).toBe(200);
    const victim = runtime.view().find(n => n.kind === 'npc')!;
    runtime.table.posX[victim.id] = 200;
    runtime.table.posZ[victim.id] = -50;
    const generation = runtime.table.generation[victim.id];
    runtime.setReinforcementVisibility(() => false);
    runtime.run(36);
    expect(runtime.table.isAlive(victim.id)).toBe(true);
    expect(runtime.table.generation[victim.id]).toBe(generation);
    expect(runtime.countNpc()).toBe(200);
    const events = runtime.combatEvents.length;
    runtime.setReinforcementVisibility(() => true);
    runtime.run(36);
    expect(runtime.countNpc()).toBe(399);
    expect(runtime.table.generation[victim.id]).not.toBe(generation);
    expect(runtime.progress!.kills).toBe(0);
    expect(runtime.progress!.scrap).toBe(0);
    expect(runtime.combatEvents).toHaveLength(events);
    expect(runtime.diagnostics()).toEqual([]);
  });

  it('同一局从港湾切换至工业区后，旧敌回收并由新位置周围的入口继续补波', () => {
    const doc = scene();
    const { desc } = loadLevelRuntime(doc);
    const runtime = new RuntimeSession({ desc: desc!, capacity: doc.playCapacity!, seed: 31 });
    runtime.setReinforcementVisibility(() => true);
    runtime.run(37);
    const previous = runtime.view().filter(n => n.kind === 'npc');
    // 受控位置输入覆盖跨区后的调度。随后通过正常移动步骤更新导航目标。
    runtime.table.posX[runtime.playerEntityId] = 210;
    runtime.table.posZ[runtime.playerEntityId] = -50;
    runtime.setInput(1, 0);
    runtime.run(1);
    runtime.setInput(0, 0);
    runtime.run(36);
    // 跨区后的流场按场景预算发布，可达性检查允许等待下一次合法补波。
    for (let ticks = 0; ticks < 300 && runtime.countNpc() === 0; ticks++) runtime.step();
    const player = runtime.player()!;
    const current = runtime.view().filter(n => n.kind === 'npc');
    expect(current).toHaveLength(200);
    expect(current.every(n => Math.hypot(n.x - player.x, n.z - player.z) < 91)).toBe(true);
    expect(previous.every(n => !runtime.table.isAlive(n.id) || runtime.table.generation[n.id] !== n.generation)).toBe(true);
    expect(runtime.survivalStatus()!.wave).toBe(2);
    expect(runtime.progress!.kills).toBe(0);
  });
});
