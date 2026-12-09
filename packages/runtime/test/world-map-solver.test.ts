import { describe, expect, it } from 'vitest';
import {
  rotateWorldMapUnit, validateWorldMapLayout,
  type WorldMapGrid, type WorldMapPlacement, type WorldMapPort,
  type WorldMapRegion, type WorldMapRotation, type WorldMapUnit,
} from '@aether/scene';
import { sceneFingerprint, solveWorldMap, worldMapCandidates } from '@aether/runtime';

function port(side: WorldMapPort['side'], x = 0, z = 0, socket = 'path'): WorldMapPort {
  return { x, z, side, socket };
}

function unit(id: string, sides: WorldMapPort['side'][], rotations: WorldMapRotation[] = [0]): WorldMapUnit {
  return {
    id, name: id, width: 1, height: 1, cellSize: 20, weight: 1, rotations,
    ports: sides.map(side => port(side)),
    model: { path: `assets/models/${id}.glb`, guid: `as_test_${id}` }, colliders: [],
  };
}

function pin(id: string, unitId: string, x: number, z: number, rotation: WorldMapRotation = 0): WorldMapPlacement {
  return { id, unitId, x, z, rotation, locked: true };
}

function district(width = 6, height = 6): WorldMapGrid {
  return {
    width, height, seed: 0, placements: [],
    ports: [port('W'), port('E', width - 1, height - 1)],
    units: [
      unit('empty', []), unit('end', ['N'], [0, 1, 2, 3]),
      unit('straight', ['N', 'S'], [0, 1]), unit('bend', ['N', 'E'], [0, 1, 2, 3]),
      unit('junction', ['N', 'E', 'S'], [0, 1, 2, 3]), unit('cross', ['N', 'E', 'S', 'W']),
    ],
  };
}

function solved(map: WorldMapGrid, region?: WorldMapRegion) {
  const result = solveWorldMap(map, region ? { region } : {});
  if (!result.ok) throw new Error(result.message);
  return result.placements;
}

// 单格夹具用独立的邻接遍历复核，避免求解器和场景校验共享同一旋转错误。
function checkStreetNetwork(map: WorldMapGrid, placements: WorldMapPlacement[]) {
  const sides = ['N', 'E', 'S', 'W'];
  const offsets = [-map.width, 1, map.width, -1];
  const roads = new Map<number, number[]>();
  for (const p of placements) {
    const source = map.units.find(u => u.id === p.unitId)!;
    const exits = source.ports.map(port => (sides.indexOf(port.side) + p.rotation) % 4);
    if (exits.length) roads.set(p.z * map.width + p.x, exits);
  }
  const last = map.width * map.height - 1;
  expect(roads.get(0)).toContain(3);
  expect(roads.get(last)).toContain(1);
  const seen = new Set([0]);
  for (const index of seen) {
    for (const side of roads.get(index)!) {
      if ((index === 0 && side === 3) || (index === last && side === 1)) continue;
      const next = index + offsets[side]!;
      if (!roads.get(next)?.includes((side + 2) % 4)) throw new Error(`断路 ${index} → ${next}`);
      if (side % 2 && Math.floor(next / map.width) !== Math.floor(index / map.width)) {
        throw new Error(`越界横穿 ${index} → ${next}`);
      }
      seen.add(next);
    }
  }
  expect(seen.size).toBe(roads.size);
}

describe('世界地图 WFC', () => {
  it('未设置约束的旧种子保留原落位、顺序和回溯结果', () => {
    const map = district();
    map.placements = [pin('landmark', 'cross', 2, 2)];
    expect(sceneFingerprint(solveWorldMap(map))).toBe('97f76112');
    expect(solveWorldMap({ ...map, constraints: {} })).toEqual(solveWorldMap(map));
  });

  it('骨架可从任一端指定，强制实际接缝，手工单元可选可锁且不会自动抽取', () => {
    const map = district(2, 1);
    map.units.push({ ...unit('landmark', ['W', 'E']), weight: 1e9 });
    map.constraints = { roads: [port('W', 1)], manualOnly: ['landmark'] };
    expect(solved(map).map(p => p.unitId)).toEqual(['straight', 'straight']);
    const manual = worldMapCandidates(map, 0, 0).find(p => p.unitId === 'landmark')!;
    map.placements = [{ ...manual, locked: true }];
    expect(solved(map)[0]).toEqual(map.placements[0]);
    map.constraints.roads!.push(port('E'));
    expect(solveWorldMap(map)).toMatchObject({ ok: false, code: 'invalid-input' });
    map.constraints.roads = [port('E', 0, 0, 'canal')];
    expect(solveWorldMap(map)).toMatchObject({ ok: false, code: 'contradiction' });
    map.placements = [{ ...manual, locked: false }, pin('east', 'straight', 1, 0, 1)];
    expect(validateWorldMapLayout(map, true).join()).toContain('骨架');
  });

  it('道路占比按格计，精确界限与多格占地一致，过低、过高及不可满足的区间均拒绝', () => {
    const map = district(3, 1);
    map.ports = [port('W')];
    map.units = [unit('empty', []), { ...unit('span', ['W']), width: 2 }];
    map.constraints = { minRoadRatio: 2 / 3, maxRoadRatio: 2 / 3 };
    map.placements = solved(map);
    expect(map.placements.map(p => p.unitId)).toEqual(['span', 'empty']);
    for (const constraints of [{ minRoadRatio: .7 }, { maxRoadRatio: .6 }]) {
      const bad = { ...map, constraints };
      expect(solveWorldMap(bad)).toMatchObject({ ok: false, code: 'contradiction' });
      expect(validateWorldMapLayout(bad, true).join()).toContain('占地');
    }
    for (const constraints of [{ minRoadRatio: .8, maxRoadRatio: .1 }, { maxRoadRatio: NaN },
      { roads: [port('W')] }, { targets: [{ x: 3, z: 0 }] }, { manualOnly: ['missing'] }]) {
      expect(solveWorldMap({ ...map, constraints })).toMatchObject({ ok: false, code: 'invalid-input' });
    }
  });

  it('多路目标必须同处可绕行的环，单桥和只共享一个路口的双环均拒绝', () => {
    const map = district(3, 3);
    map.ports = [];
    map.constraints = { targets: [{ x: 0, z: 0 }, { x: 2, z: 2 }] };
    expect(validateWorldMapLayout({ ...map, placements: solved(map) }, true)).toEqual([]);
    map.placements = [
      pin('a', 'bend', 0, 0, 1), pin('b', 'bend', 1, 0, 2), pin('c', 'empty', 2, 0),
      pin('d', 'bend', 0, 1, 0), pin('e', 'cross', 1, 1), pin('f', 'bend', 2, 1, 2),
      pin('g', 'empty', 0, 2), pin('h', 'bend', 1, 2, 0), pin('i', 'bend', 2, 2, 3),
    ];
    expect(validateWorldMapLayout({ ...map, constraints: {} }, true)).toEqual([]);
    expect(validateWorldMapLayout(map, true).join()).toContain('两条');
    expect(solveWorldMap(map)).toMatchObject({ ok: false, code: 'disconnected', backtracks: 0 });
    const bridge = district(2, 1);
    bridge.constraints = { targets: [{ x: 0, z: 0 }, { x: 1, z: 0 }] };
    expect(solveWorldMap(bridge)).toMatchObject({ ok: false, code: 'disconnected' });
  });

  it('100 个种子均铺满，跨区口连通，布局有差异，同一输入逐项可重现', () => {
    const map = district();
    const landmark = pin('landmark', 'cross', 2, 2);
    map.placements = [landmark];
    const layouts = new Set<string>();
    for (let seed = 0; seed < 100; seed++) {
      const input = { ...map, seed };
      const result = solved(input);
      expect(result).toEqual(solved(input));
      expect(result).toHaveLength(map.width * map.height);
      expect(result).toContainEqual(landmark);
      expect(validateWorldMapLayout({ ...input, placements: result }, true)).toEqual([]);
      checkStreetNetwork(input, result);
      layouts.add(JSON.stringify(result));
    }
    expect(layouts.size).toBeGreaterThan(90);
    expect(map.placements).toEqual([landmark]);
  });

  it('非方形单元旋转时翻转边格顺序，多格内部占位整体坍塌', () => {
    const large = { ...unit('hall', [], [1]), width: 2, height: 3,
      ports: [port('W', 0, 2), port('E', 1, 0)] };
    expect(rotateWorldMapUnit(large, 1)).toEqual({
      width: 3, height: 2, ports: [port('N', 0, 0), port('S', 2, 1)],
    });
    const map = { ...district(3, 2), units: [large], ports: [port('N'), port('S', 2, 1)] };
    expect(worldMapCandidates(map, 0, 0)).toMatchObject([{ unitId: 'hall', rotation: 1 }]);
    expect(worldMapCandidates(map, 1, 0)).toEqual([]);
    expect(solved(map)).toEqual([{ ...pin('p_0_0', 'hall', 0, 0, 1), locked: false }]);
  });

  it('框外和跨框多格原样保留，允许修复框内未锁定接口，沿用稳定身份', () => {
    const map = district(5, 1);
    map.units.push({ ...unit('span', []), width: 2, ports: [port('W'), port('E', 1)] });
    map.placements = [
      pin('p_3_0', 'straight', 0, 0, 1),
      { ...pin('crossing', 'span', 1, 0), locked: false },
      { ...pin('replace', 'empty', 3, 0), locked: false },
      { ...pin('outside', 'straight', 4, 0, 1), locked: false },
    ];
    const before = structuredClone(map);
    const region = { x: 2, z: 0, width: 2, height: 1 };
    expect(worldMapCandidates(map, 2, 0, region)).toEqual([]);
    expect(worldMapCandidates(map, 3, 0, region)).toMatchObject([{ id: 'replace', unitId: 'straight', rotation: 1 }]);
    expect(solved(map, region)).toEqual(map.placements.map(p =>
      p.id === 'replace' ? { ...p, unitId: 'straight', rotation: 1 } : p));
    expect(map).toEqual(before);
  });

  it('重排局部能改变内部街网，同时保留框外与选中区域内的锁', () => {
    const map = district();
    map.placements = [pin('landmark', 'cross', 2, 2)];
    map.placements = solved(map);
    const region = { x: 1, z: 1, width: 4, height: 4 };
    const retained = (p: WorldMapPlacement) => p.locked || p.x < 1 || p.x > 4 || p.z < 1 || p.z > 4;
    const layouts = new Set<string>();
    for (let seed = 10; seed < 15; seed++) {
      const result = solved({ ...map, seed }, region);
      expect(result.filter(retained)).toEqual(map.placements.filter(retained));
      checkStreetNetwork(map, result);
      layouts.add(JSON.stringify(result));
    }
    expect(layouts.size).toBeGreaterThan(1);
  });

  it('多格候选与单格竞争时没有半块、悬空或重叠', () => {
    const map = district(4, 4);
    map.units.push({ ...unit('span', [], [0, 1]), width: 2, weight: 25,
      ports: [port('W'), port('E', 1)] });
    const turns = new Set<number>();
    for (let seed = 0; seed < 20; seed++) {
      const result = solved({ ...map, seed });
      expect(validateWorldMapLayout({ ...map, placements: result }, true)).toEqual([]);
      const spans = result.filter(p => p.unitId === 'span');
      expect(result.length + spans.length).toBe(16);
      for (const span of spans) turns.add(span.rotation);
    }
    expect(turns).toEqual(new Set([0, 1]));
  });

  it('锁定、框选与身份冲突不会隐式覆盖其他单元', () => {
    const map = district(2, 1);
    map.placements = [pin('p_1_0', 'straight', 0, 0, 1)];
    expect(solved(map)).toEqual([map.placements[0], { ...pin('p_1_0_1', 'straight', 1, 0, 1), locked: false }]);
    expect(solveWorldMap(map, { region: { x: 0, z: 0, width: 1, height: 1 } }))
      .toMatchObject({ ok: false, code: 'contradiction', x: 1, z: 0 });
    map.placements.push(pin('other', 'end', 0, 0, 3));
    expect(solveWorldMap(map)).toMatchObject({ ok: false, code: 'contradiction', x: 0, z: 0 });
  });

  it('边界和邻边需逐段匹配，失败包含冲突位置并保留输入', () => {
    const map = district(2, 1);
    map.placements = [pin('a', 'straight', 0, 0, 1), pin('b', 'end', 1, 0, 1)];
    const original = structuredClone(map);
    expect(validateWorldMapLayout(map, false).join()).toContain('不匹配');
    expect(solveWorldMap(map)).toMatchObject({ ok: false, code: 'contradiction', z: 0 });
    expect(map).toEqual(original);
    map.ports[0]!.socket = 'canal';
    expect(worldMapCandidates(map, 0, 0)).toEqual([]);
    expect(solveWorldMap(map)).toMatchObject({ ok: false, x: 0, z: 0 });
  });

  it('两个彼此隔绝的路段即使邻边相容也被拒绝', () => {
    const map = district(3, 1);
    map.placements = [pin('west', 'end', 0, 0, 3), pin('block', 'empty', 1, 0), pin('east', 'end', 2, 0, 1)];
    expect(validateWorldMapLayout(map, false)).toEqual([]);
    expect(validateWorldMapLayout(map, true).join()).toContain('不连通');
    expect(solveWorldMap(map)).toMatchObject({ ok: false, code: 'disconnected' });
  });

  it('权重使全封闭优先，零回溯预算明确失败，允许回溯后找到通路', () => {
    const map = district(2, 1);
    map.ports = [];
    map.units = [{ ...unit('empty', []), weight: 1e12 }, unit('end', ['E'], [0, 2])];
    expect(solveWorldMap(map, { maxBacktracks: 0 })).toMatchObject({ ok: false, code: 'budget', backtracks: 0 });
    expect(solveWorldMap(map, { maxBacktracks: 1 })).toMatchObject({
      ok: true, backtracks: 1, placements: [{ unitId: 'end', rotation: 0 }, { unitId: 'end', rotation: 2 }],
    });
    map.units[0]!.weight = 1e-12;
    expect(solveWorldMap(map, { maxBacktracks: 0 })).toMatchObject({ ok: true, backtracks: 0 });
  });

  it('字段、矩形和预算非法时拒绝，候选查询对越界坐标安全', () => {
    const map = district();
    expect(solveWorldMap({ ...map, seed: -1 })).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(solveWorldMap(map, { region: { x: 5, z: 0, width: 2, height: 1 } })).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(solveWorldMap(map, { maxBacktracks: -1 })).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(worldMapCandidates(map, -1, 0)).toEqual([]);
  });
});
