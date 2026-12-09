import { describe, expect, it, vi } from 'vitest';
import type { SceneDocument, Vec3 } from '@aether/scene';
import { loadLevelRuntime, RuntimeSession } from '@aether/zombie-game';
import { ExpeditionHud, ExpeditionSlot, expeditionHint } from '../src/presentation/expedition-hud';
import { gameHudModel } from '../src/presentation/game-hud';
import { RunProfile } from '../src/presentation/run-profile';
import { RunSettlement } from '../src/presentation/run-settlement';

const scenes = import.meta.glob('/assets/scenes/act1/harbour-district.scene.json', { eager: true, import: 'default' });
// 正式港湾默认用于生存压力测试。移除生存声明，继续覆盖原城区行动模式。
const source = structuredClone(Object.values(scenes)[0]) as SceneDocument;
source.nodes = source.nodes.filter(n => !n.id.startsWith('nd_harbour_survival'));
function session(doc = source): RuntimeSession {
  const { desc, diagnostics } = loadLevelRuntime(doc);
  expect(diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return new RuntimeSession({ desc: desc!, seed: 11 });
}

// 直接设置玩家位置以隔离路线状态机。地形连通性由独立导航测试覆盖。
function at(runtime: RuntimeSession, position: Vec3): void {
  const i = runtime.playerEntityId;
  runtime.table.posX[i] = position[0];
  runtime.table.posY[i] = position[1];
  runtime.table.posZ[i] = position[2];
  runtime.step();
}

function clearEncounter(runtime: RuntimeSession): void {
  for (let i = 0; i < runtime.table.capacity; i++) {
    if (i !== runtime.playerEntityId && runtime.table.isAlive(i)) runtime.applyDamage(i, 100000, runtime.playerEntityId);
    const choice = runtime.progress?.choices[0];
    if (choice) runtime.chooseTalent(choice.id);
  }
  runtime.step();
}

function storage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

function readyToLeave(): RuntimeSession {
  const rt = session();
  rt.startExpedition('free', 'same-checkpoint');
  for (const objective of rt.expedition!.plan.objectives.filter(o => o.order === 1 || o.order === 2)) {
    at(rt, objective.position);
    expect(rt.interact()).toBe(true);
  }
  at(rt, rt.expedition!.plan.exits[0]!.position);
  return rt;
}

describe('港湾城区行动', () => {
  it('广场起步安全，巷口补给可领取，两座球场分波投放并在清理后计入自由撤离', () => {
    const rt = session();
    rt.startExpedition('free', 'open-spaces');
    rt.step();
    expect(rt.countNpc()).toBe(0);
    const objective = (name: string) => rt.expedition!.plan.objectives.find(o => o.id === 'nd_harbour_mission_' + name)!;
    const scrap = rt.progress!.scrap;
    at(rt, objective('alley').position);
    expect(rt.interact()).toBe(true);
    expect(rt.progress!.scrap).toBe(scrap + rt.progress!.rules.eventScrap);
    for (const [id, first, second] of [['basketball', 12, 16], ['futsal', 24, 32]] as const) {
      const room = objective(id);
      at(rt, room.position);
      expect(rt.countNpc()).toBe(first);
      clearEncounter(rt);
      expect(rt.clearedRooms()).not.toContain(room.id);
      for (let step = 0; step < 180 && !rt.countNpc(); step++) rt.step();
      expect(rt.countNpc()).toBe(second);
      clearEncounter(rt);
      expect(rt.clearedRooms()).toContain(room.id);
    }
    expect(rt.diagnostics().filter(d => d.code === 'W_SPAWN_CAPACITY' || d.code === 'W_SPAWN_NAVIGATION')).toEqual([]);
    at(rt, rt.expedition!.plan.exits[0]!.position);
    expect(rt.interact()).toBe(true);
    expect(rt.outcome).toBe('floor-clear');
  });

  it('球场四向入场均能触发，两场并行不超容量，后续出生点被占用时腾空后整波重试', () => {
    const entries: [Vec3, Vec3][] = [
      [[45, 0, -50], [25, 0, 30]], [[75, 0, -30], [75, 0, 50]],
      [[70, 0, -57], [50, 0, 23]], [[50, 0, -23], [50, 0, 57]],
    ];
    for (const [basketball, futsal] of entries) {
      const rt = session();
      rt.startExpedition('free', 'entries');
      at(rt, basketball);
      expect(rt.countNpc()).toBe(12);
      at(rt, futsal);
      expect(rt.countNpc()).toBe(36);
      clearEncounter(rt);
      // 篮球场第二波北侧编队首个位置。
      at(rt, [50.25, 0, -53.25]);
      for (let step = 0; step < 130; step++) rt.step();
      expect(rt.countNpc()).toBe(32);
      expect(rt.diagnostics().some(d => d.code === 'W_SPAWN_NAVIGATION')).toBe(true);
      at(rt, [-60, 0, 0]);
      for (let step = 0; step < 130 && rt.countNpc() < 48; step++) rt.step();
      expect(rt.countNpc()).toBe(48);
      for (const id of ['warehouse', 'relay']) {
        const room = rt.expedition!.plan.objectives.find(o => o.id === 'nd_harbour_mission_' + id)!;
        at(rt, room.position);
      }
      expect(rt.countNpc()).toBe(52);
      expect(rt.diagnostics().some(d => d.code === 'W_SPAWN_CAPACITY')).toBe(false);
    }
  }, 30_000);

  it('普通关卡沿用原流程，城区行动断链时在装载阶段拒绝', () => {
    const floors = import.meta.glob('/assets/scenes/act1/floor-1.scene.json', { eager: true, import: 'default' });
    const original = session(Object.values(floors)[0] as SceneDocument);
    expect(original.expedition).toBeNull();
    original.step();
    expect(original.tick).toBe(1);
    const broken = structuredClone(source);
    for (const node of broken.nodes) for (const c of node.components) if (c.kind === 'WorldMap') c.links = [];
    const result = loadLevelRuntime(broken);
    expect(result.desc).toBeNull();
    expect(result.diagnostics.some(d => d.code === 'E_EXPEDITION' && d.message.includes('跨区连接'))).toBe(true);
  });

  it('自由路线允许先跨区，提前撤离被拒绝，任意两处完成后可撤离且仅结算一次', () => {
    const rt = session(), plan = rt.expedition!.plan;
    rt.step();
    expect(rt.tick).toBe(0);
    rt.startExpedition('free', 'free-run');
    const crossing = plan.crossings.find(c => c.position[0] === 110)!;
    at(rt, crossing.position);
    expect(gameHudModel(rt).canInteract).toBe(true);
    expect(rt.interact()).toBe(true);
    expect(rt.expeditionPosition).toEqual(crossing.target.position);
    const exit = plan.exits.find(e => e.district === crossing.target.district)!;
    at(rt, exit.position);
    expect(rt.interact()).toBe(false);
    expect(expeditionHint(rt)).toContain('还需完成');
    expect(rt.progress!.essence).toBe(0);
    at(rt, plan.objectives.find(o => o.order === 3)!.position);
    expect(rt.countNpc()).toBe(2);
    expect(rt.expeditionCheckpoint()).toBeNull();
    clearEncounter(rt);
    at(rt, crossing.target.position);
    expect(rt.interact()).toBe(true);
    at(rt, plan.objectives.find(o => o.order === 2)!.position);
    expect(rt.interact()).toBe(true);
    at(rt, plan.exits.find(e => e.district === crossing.district)!.position);
    expect(rt.interact()).toBe(true);
    expect(rt.outcome).toBe('floor-clear');
    expect(rt.interact()).toBe(false);
    expect(rt.progress!.essence).toBe(rt.progress!.rules.floorEssence);
  });

  it('剧情顺序控制房间和跨区，存读后往返保留布局、探索、奖励、已清遭遇', () => {
    const rt = session(), plan = rt.expedition!.plan;
    const objective = (order: number) => plan.objectives.find(o => o.order === order)!;
    const crossing = plan.crossings.find(c => c.position[0] === 110)!;
    rt.startExpedition('story', 'story-run');
    at(rt, objective(2).position);
    expect(rt.interact()).toBe(false);
    at(rt, crossing.position);
    expect(rt.interact()).toBe(false);
    expect(expeditionHint(rt)).toContain(objective(1).name);
    for (const order of [1, 2]) {
      at(rt, objective(order).position);
      expect(rt.interact()).toBe(true);
    }
    at(rt, crossing.position);
    expect(rt.interact()).toBe(true);
    at(rt, objective(3).position);
    clearEncounter(rt);
    expect(rt.outcome).toBe('running');
    const saved = rt.expeditionCheckpoint()!;
    const disk = storage(), slot = new ExpeditionSlot(disk, plan.scene);
    slot.write(saved);
    const resumed = session();
    resumed.resumeExpedition(new ExpeditionSlot(disk, plan.scene).read());
    expect(resumed.expedition!.runId).toBe('story-run');
    expect(resumed.expedition!.visited).toEqual(rt.expedition!.visited);
    expect(resumed.expedition!.plan.layout).toBe(saved.layout);
    expect(resumed.expeditionPosition).toEqual(saved.position);
    at(resumed, objective(3).position);
    expect(resumed.countNpc()).toBe(0);
    expect(expeditionHint(resumed)).toContain(plan.exits.find(e => e.district === crossing.target.district)!.name);
    at(resumed, crossing.target.position);
    expect(resumed.interact()).toBe(true);
    at(resumed, objective(1).position);
    expect(resumed.interact()).toBe(false);
    expect(resumed.progress!.scrap).toBe(saved.carry.scrap);
    at(resumed, crossing.position);
    expect(resumed.interact()).toBe(true);
    at(resumed, plan.exits.find(e => e.district === crossing.target.district)!.position);
    expect(resumed.interact()).toBe(true);
    expect(resumed.outcome).toBe('floor-clear');
    resumed.reset();
    expect(resumed.expedition!.mode).toBeNull();
    expect(resumed.clearedRooms()).toEqual([]);
  });

  it('拒绝错版、布局漂移、非法进度、无效落脚点与外部覆盖，死亡后不能继续或领取', () => {
    const rt = session();
    rt.startExpedition('story', 'invalid-save');
    const save = rt.expeditionCheckpoint()!;
    const fresh = session();
    for (const patch of [{ version: 2 }, { layout: 'changed' }, { visited: ['missing'] },
      { cleared: ['missing'] }, { position: [-9999, 0, 0] }, { carry: { ...save.carry, hp: -1 } }]) {
      expect(() => fresh.resumeExpedition({ ...save, ...patch })).toThrow();
      expect(fresh.expedition!.mode).toBeNull();
      expect(fresh.clearedRooms()).toEqual([]);
    }
    const disk = storage(), first = new ExpeditionSlot(disk, save.scene), stale = new ExpeditionSlot(disk, save.scene);
    first.write(save);
    expect(() => stale.write(null)).toThrow('其他页面');
    expect(first.read()).toEqual(save);
    fresh.resumeExpedition(save);
    fresh.applyDamage(fresh.playerEntityId, 100000);
    expect(fresh.outcome).toBe('game-over');
    expect(fresh.expeditionCheckpoint()).toBeNull();
    expect(fresh.interact()).toBe(false);
    expect(fresh.progress!.essence).toBe(0);
  });

  it('同一撤离前检查点重复恢复只产生一笔永久奖励', () => {
    const rt = readyToLeave();
    const save = rt.expeditionCheckpoint()!;
    const disk = storage();
    for (let attempt = 0; attempt < 2; attempt++) {
      const restored = session();
      restored.resumeExpedition(JSON.parse(JSON.stringify(save)));
      expect(restored.interact()).toBe(true);
      const progress = restored.progress!;
      const profile = new RunProfile(disk).credit(progress.rules.campaign, restored.expedition!.runId, progress.essence);
      expect(profile.essence).toBe(progress.rules.floorEssence);
      expect(Object.keys(profile.credited)).toEqual(['same-checkpoint']);
    }
  });

  it('撤离入账失败时保留可读检查点，重试成功后清理，死亡仍直接结束行动', () => {
    const rt = readyToLeave(), disk = storage(), scene = rt.desc.sceneId;
    const elements: { textContent: string; onclick?: () => void }[] = [];
    const element = () => {
      const el = { textContent: '', append() {}, replaceChildren() {}, setAttribute() {}, classList: { toggle() {} } };
      elements.push(el);
      return el;
    };
    vi.stubGlobal('document', { createElement: element, getElementById: element });
    vi.stubGlobal('localStorage', disk);
    try {
      const hud = new ExpeditionHud(), profile = new RunProfile(disk);
      const settlement = new RunSettlement(profile, () => 'ordinary');
      hud.update(rt, settlement.update(rt));
      const map = elements.find(el => el.textContent === '城区地图')!;
      expect(hud.dismissMap()).toBe(false);
      map.onclick!();
      expect(hud.dismissMap()).toBe(true);
      map.onclick!();
      hud.update(rt, false, true);
      expect(hud.root.hidden).toBe(true);
      expect(hud.dismissMap()).toBe(false);
      hud.update(rt, false);
      expect(hud.root.hidden).toBe(false);
      expect(map.textContent).toBe('城区地图');
      const saved = new ExpeditionSlot(disk, scene).read();
      expect(saved).toEqual(rt.expeditionCheckpoint());
      const fault = vi.spyOn(disk, 'setItem').mockImplementation(() => { throw new Error('quota'); });
      expect(rt.interact()).toBe(true);
      hud.update(rt, settlement.update(rt), true);
      expect(settlement.root.hidden).toBe(false);
      expect(hud.root.hidden).toBe(false);
      hud.flush(rt, settlement.update(rt));
      const resumed = session();
      resumed.resumeExpedition(new ExpeditionSlot(disk, scene).read());
      expect(resumed.expeditionPosition).toEqual(rt.expeditionPosition);
      fault.mockRestore();
      elements.find(el => el.textContent === '重试结算')!.onclick!();
      hud.update(rt, settlement.update(rt));
      expect(hud.root.hidden).toBe(true);
      expect(profile.read(rt.progress!.rules.campaign).essence).toBe(rt.progress!.rules.floorEssence);
      expect(new ExpeditionSlot(disk, scene).exists).toBe(false);

      hud.update(resumed, false);
      expect(new ExpeditionSlot(disk, scene).exists).toBe(true);
      resumed.applyDamage(resumed.playerEntityId, 100000);
      hud.flush(resumed, false);
      expect(new ExpeditionSlot(disk, scene).exists).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('跨区目标不可通行时保留当前位置，修正后可以重试', () => {
    const rt = session(), crossing = rt.expedition!.plan.crossings[0]!;
    rt.startExpedition('free', 'retry');
    at(rt, crossing.position);
    const original = crossing.target.position;
    crossing.target.position = [-9999, 0, 0];
    expect(rt.interact()).toBe(false);
    expect(rt.expeditionPosition).toEqual(crossing.position);
    crossing.target.position = original;
    expect(rt.interact()).toBe(true);
    expect(rt.expeditionPosition).toEqual(original);
  });
});
