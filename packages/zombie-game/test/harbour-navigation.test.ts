import { expect, it } from 'vitest';
import { UNREACHABLE } from '@aether/ai';
import { sceneFingerprint, solveWorldMap } from '@aether/runtime';
import {
  projectWorldMap, rotateWorldMapUnit, validateWorldMapLayout,
  type SceneDocument, type WorldMapCell, type WorldMapComponent,
} from '@aether/scene';
import { ZombieCrowdNavigation } from '../src/crowd-navigation';
import { loadLevelRuntime } from '../src/loader';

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
    // 诊所和码头均有两个相邻入口格。码头下半是水面。
    const first = centers.values().next().value;
    if (first) for (const other of centers.values()) if (first !== other) trace(first, other);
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

it('港湾两区 100 个种子经实际关卡加载、碰撞扫掠和导航烘焙，出生净空且关键点有绕路', () => {
  const layouts = new Map<string, Set<string>>();
  for (let seed = 0; seed < 100; seed++) {
    const doc = structuredClone(source);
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
    for (const p of [playerStart, ...spawns]) expect(game.world.canOccupy(p.x, p.z, .45), p.nodeId).toBe(true);
    for (const { node, map } of districts) checkDistrict(map, node.transform.position[0], node.transform.position[2], game);
  }
  for (const hashes of layouts.values()) expect(hashes.size).toBe(100);
}, 120_000);
