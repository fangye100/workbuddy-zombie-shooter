import { expect, it } from 'vitest';
import { UNREACHABLE } from '@aether/ai';
import { sceneFingerprint, solveWorldMap } from '@aether/runtime';
import {
  projectWorldMap, rotateWorldMapUnit, validateWorldMapLayout,
  type SceneDocument, type WorldMapCell, type WorldMapComponent,
} from '@aether/scene';
import { ZombieCrowdNavigation } from '../src/crowd-navigation';
import { loadLevelRuntime, type ObstacleDesc } from '../src/loader';

const scenes = import.meta.glob('../../../assets/scenes/act1/harbour-district.scene.json', { eager: true, import: 'default' });
const source = Object.values(scenes)[0] as SceneDocument;
const delta = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] } as const;

// 港湾资产的通道沿接口格心延伸。把实际能走通的跨格路线连成图，再逐个移除单元检查绕行。
function checkDistrict(map: WorldMapComponent, originX: number, originZ: number, nav: ZombieCrowdNavigation) {
  const { grid, cellSize } = map;
  const point = (x: number, z: number) => ({ x: originX + x * cellSize, z: originZ + z * cellSize });
  const index = (x: number, z: number) => x + z * grid.width;
  const fail = (reason: string): never => { throw new Error(`种子 ${grid.seed} · ${reason}`); };
  const trace = (a: WorldMapCell, b: WorldMapCell) => {
    const end = { x: 0, z: 0 };
    nav.world.move(a.x, a.z, b.x, b.z, 0.45, end);
    if (Math.hypot(end.x - b.x, end.z - b.z) > .001) fail(`通道受阻 (${a.x},${a.z}) → (${b.x},${b.z})`);
  };
  const owners = new Map<number, string>();
  const edges: [number, number][] = [];
  for (const p of grid.placements) {
    const unit = grid.units.find(u => u.id === p.unitId)!;
    const shape = rotateWorldMapUnit(unit, p.rotation);
    const centers = new Map<number, WorldMapCell>();
    for (const port of shape.ports) {
      const x = p.x + port.x, z = p.z + port.z;
      const center = point(x, z);
      const cell = index(x, z);
      centers.set(cell, center);
      owners.set(cell, p.id);
      if (!nav.world.canOccupy(center.x, center.z, .45)) fail(`接口格心被遮挡 ${p.id}`);
      const [dx, dz] = delta[port.side];
      if (x + dx < 0 || x + dx >= grid.width || z + dz < 0 || z + dz >= grid.height) continue;
      trace(center, point(x + dx, z + dz));
      edges.push([cell, index(x + dx, z + dz)]);
    }
    // 高楼巷可以绕中心建筑走，码头南半是水面。按实际可站立格心逐段扫掠。
    const first = centers.keys().next().value;
    if (first === undefined || centers.size === 1) continue;
    const reached = new Set([first]);
    for (const cell of reached) {
      const x = cell % grid.width, z = Math.floor(cell / grid.width);
      for (const [dx, dz] of Object.values(delta)) {
        const nx = x + dx, nz = z + dz, next = index(nx, nz);
        if (nx < p.x || nx >= p.x + shape.width || nz < p.z || nz >= p.z + shape.height || reached.has(next)) continue;
        const to = point(nx, nz);
        if (!nav.world.canOccupy(to.x, to.z, .45)) continue;
        trace(point(x, z), to);
        reached.add(next);
      }
    }
    for (const cell of centers.keys()) if (!reached.has(cell)) fail(`单元内部入口不连通 ${p.id}`);
  }
  const links = new Map<string, Set<string>>();
  for (const id of owners.values()) links.set(id, new Set());
  for (const [a, b] of edges) links.get(owners.get(a)!)!.add(owners.get(b)!);
  const targets = grid.constraints!.targets!;
  const ids = targets.map(({ x, z }) => owners.get(index(x, z)) ?? fail(`目标 (${x},${z}) 缺少通行入口`));
  expect(new Set(ids).size).toBe(targets.length);
  expect(ids.length).toBeGreaterThan(2);
  for (const removed of links.keys()) {
    const reached = new Set([ids.find(id => id !== removed)!]);
    for (const id of reached) for (const next of links.get(id)!) if (next !== removed) reached.add(next);
    if (ids.some(id => id !== removed && !reached.has(id))) fail(`移除 ${removed} 后目标间无绕行路径`);
  }
  const entrance = grid.ports[0]!;
  const start = point(entrance.x, entrance.z);
  nav.reset(start.x, start.z);
  for (const { x, z } of targets) {
    const target = point(x, z);
    const cell = nav.field.cellIndexAtWorld(target.x, target.z);
    if (cell < 0 || nav.field.integration[cell] === UNREACHABLE) fail(`导航流场无法从入口抵达 (${x},${z})`);
  }
}

// 在实际装载的世界碰撞中检查整个矩形，包含半径 0.45 米的角色净空。
// 场地边缘各预留 0.5 米，三个矩形允许角色中心自由横穿。
function checkOpenGround(nav: ZombieCrowdNavigation, obstacles: ObstacleDesc[]) {
  const spaces = [
    { name: '广场', x: -60, z: 0, width: 33, depth: 33 },
    { name: '篮球场', x: 60, z: -40, width: 26, depth: 33 },
    { name: '五人制球场', x: 50, z: 40, width: 43, depth: 33 },
  ];
  for (const area of spaces) {
    const blocked = obstacles.filter(o => o.enabled && (o.maxY === undefined || o.maxY > 0)
      && Math.abs(o.x - area.x) < o.halfX + area.width / 2 + .45
      && Math.abs(o.z - area.z) < o.halfZ + area.depth / 2 + .45);
    expect(blocked.map(o => o.nodeId), area.name).toEqual([]);
    // 0.8 米导航格覆盖到障碍边缘时整格封闭。再向内半米检查一米采样网格的流场。
    for (let x = area.x - area.width / 2 + .5; x <= area.x + area.width / 2 - .5; x += 1) {
      for (let z = area.z - area.depth / 2 + .5; z <= area.z + area.depth / 2 - .5; z += 1) {
        const cell = nav.field.cellIndexAtWorld(x, z);
        if (cell < 0 || nav.field.integration[cell] === UNREACHABLE) throw new Error(`${area.name} 无法抵达 (${x},${z})`);
      }
    }
  }
}

// 与指南中的面积统计同口径。只计本区内可达的格心，排除隔海的工业区及区间空地。
function reachableArea(field: ZombieCrowdNavigation['field'], map: WorldMapComponent, originX: number, originZ: number) {
  const west = originX - map.cellSize / 2, north = originZ - map.cellSize / 2;
  const east = west + map.grid.width * map.cellSize, south = north + map.grid.height * map.cellSize;
  const point = { x: 0, z: 0 };
  let cells = 0;
  for (let i = 0; i < field.cellCount; i++) {
    if (field.integration[i] === UNREACHABLE) continue;
    field.cellCenter(i, point);
    if (point.x >= west && point.x < east && point.z >= north && point.z < south) cells++;
  }
  return cells * field.cellSize ** 2;
}

it('首载布局可用原种子再生，广场、球场、桥和高楼巷都在保留的绕行路网上', () => {
  const map = source.nodes.find(n => n.id === 'nd_harbour_district')!.components.find(c => c.kind === 'WorldMap')!;
  const { grid } = map;
  expect(solveWorldMap(grid)).toMatchObject({ ok: true, placements: grid.placements });
  for (const id of ['plaza', 'basketball', 'futsal', 'bridge', 'towers']) {
    const matches = grid.placements.filter(p => p.unitId === id);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.locked).toBe(true);
    const unit = grid.units.find(u => u.id === id)!;
    const shape = rotateWorldMapUnit(unit, matches[0]!.rotation);
    expect(shape.ports.length).toBe(id === 'bridge' ? 2 : 4);
    expect(shape.ports.some(port => grid.constraints!.targets!.some(t =>
      t.x === matches[0]!.x + port.x && t.z === matches[0]!.z + port.z))).toBe(true);
  }
});

it('正式港湾路肩含五类资产，换种子可生成新布置且局部重排保护框外', () => {
  const owner = source.nodes.find(n => n.id === 'nd_harbour_district')!;
  const map = structuredClone(owner.components.find(c => c.kind === 'WorldMap')!);
  const props = (m: WorldMapComponent) => projectWorldMap(owner.id, m).filter(n => n.category === '地图路肩');
  const before = props(map);
  expect(new Set(before.map(n => n.name))).toEqual(new Set(['barrel-blue','barrel-rust','bin','lamp','barrier','car','wreck','pavement-a','pavement-b']));
  const first = map.grid.placements;
  const region = { x: 3, z: 4, width: 6, height: 6 };
  map.grid.seed = 787;
  const partial = solveWorldMap(map.grid, { region });
  if (!partial.ok) throw new Error(partial.message);
  map.grid.placements = partial.placements;
  const after = props(map), stable = new Set(first.filter(p => p.locked || p.x < 3 || p.x >= 9 || p.z < 4 || p.z >= 10).map(p => p.id));
  const outside = (rows: typeof before) => rows.filter(n => [...stable].some(id => n.parent === ('nd_map_'+owner.id.length+'_'+owner.id+'_'+id.length+'_'+id)));
  expect(outside(before).length).toBeGreaterThan(5);
  expect(outside(after)).toEqual(outside(before));
  expect(props(map)).toEqual(after);
  expect(after).not.toEqual(before);
  delete map.dressing;
  expect(props(map)).toEqual([]);
});

it('港湾两区 100 个种子经实际关卡加载、碰撞扫掠和导航烘焙，出生净空且关键点有绕路', () => {
  const layouts = new Map<string, Set<string>>();
  for (let seed = 0; seed < 100; seed++) {
    const doc = structuredClone(source);
    // 本轮保持城区行动的百种子验收，持续候选入口由 survival-waves.test 覆盖实际投放。
    doc.nodes = doc.nodes.filter(n => !n.id.startsWith('nd_harbour_survival'));
    const districts = doc.nodes.flatMap(node => {
      const map = node.components.find(c => c.kind === 'WorldMap');
      return map ? [{ node, map }] : [];
    });
    expect(districts).toHaveLength(2);
    const previous = new Set(districts.flatMap(d => d.map.generated));
    doc.nodes = doc.nodes.filter(n => !previous.has(n.id));
    for (const { node, map } of districts) {
      map.grid.seed = seed;
      const result = solveWorldMap(map.grid);
      if (!result.ok) throw new Error(`${node.id} 种子 ${seed} · ${result.message}`);
      map.grid.placements = result.placements;
      expect(validateWorldMapLayout(map.grid, true)).toEqual([]);
      if (!layouts.has(node.id)) layouts.set(node.id, new Set());
      layouts.get(node.id)!.add(sceneFingerprint(result.placements));
      const generated = projectWorldMap(node.id, map);
      map.generated = generated.map(n => n.id);
      doc.nodes.push(...generated);
    }
    const loaded = loadLevelRuntime(doc);
    if (!loaded.desc) throw new Error(JSON.stringify(loaded.diagnostics));
    const { nav, obstacles, playerStart, spawns } = loaded.desc;
    const game = new ZombieCrowdNavigation(nav!, obstacles, 8, playerStart.x, playerStart.z);
    const harbour = districts.find(d => d.node.id === 'nd_harbour_district')!;
    const [x, , z] = harbour.node.transform.position;
    expect(reachableArea(game.field, harbour.map, x, z), `种子 ${seed} 的港湾可达面积`).toBeGreaterThan(14_000);
    for (const p of [playerStart, ...spawns]) expect(game.world.canOccupy(p.x, p.z, .45), p.nodeId).toBe(true);
    for (const { node, map } of districts) {
      checkDistrict(map, node.transform.position[0], node.transform.position[2], game);
      if (node.id === 'nd_harbour_district') checkOpenGround(game, obstacles);
      const plan = loaded.desc.expedition!;
      for (const site of [...plan.objectives, ...plan.exits, ...plan.crossings]) {
        if (site.district !== node.id) continue;
        const [x, , z] = site.position;
        const cell = game.field.cellIndexAtWorld(x, z);
        expect(game.world.canOccupy(x, z, .45), site.name).toBe(true);
        expect(cell, site.name).toBeGreaterThanOrEqual(0);
        expect(game.field.integration[cell], site.name).not.toBe(UNREACHABLE);
      }
    }
  }
  for (const hashes of layouts.values()) expect(hashes.size).toBe(100);
}, 120_000);
