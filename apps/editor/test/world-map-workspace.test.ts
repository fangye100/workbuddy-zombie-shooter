import { describe, expect, it } from 'vitest';
import {
  createEmptySceneDocument, identityTransform,
  type WorldMapComponent, type WorldMapGrid, type WorldMapPlacement,
} from '@aether/scene';
import * as m4 from '@aether/core';
import { SpawnEditStore, suggestDistrictOrigin, newAuthorNode } from '@aether/runtime';
import {
  applyDistrict, assetDropPosition, districtCamera, districtPortLinks, districtReach,
  districtSurfaces, districtZoomLimit, type District,
} from '../src/services/world-map-authoring';
import { panViewCamera, zoomViewCamera } from '../src/services/play-observation-navigation';
import { PickingService } from '../src/services/picking';
import { LabRenderer } from '../src/renderer';
import { displacedPorts, fitsGrid, pinPlacement, selectedPlacements, selectionRegion } from '../src/services/world-map-grid';

function placement(id: string, x: number, z: number): WorldMapPlacement {
  return { id, x, z, rotation: 0, locked: false, unitId: 'street' };
}

function district(): WorldMapComponent {
  const grid: WorldMapGrid = {
    width: 2, height: 1, seed: 7, ports: [],
    units: [{
      id: 'street', name: '街道', width: 1, height: 1, rotations: [0, 2], weight: 1, cellSize: 20,
      ports: [{ x: 0, z: 0, side: 'E', socket: 'street' }], colliders: [],
      model: { path: 'assets/models/street.glb', guid: 'as_street' },
    }],
    placements: [placement('a', 0, 0), { ...placement('b', 1, 0), rotation: 2 }],
  };
  return { kind: 'WorldMap', enabled: true, worldId: 'world', cellSize: 20, grid, generated: [], links: [] };
}

describe('地图工作区', () => {
  it('跨区候选排除其他世界、同向、异类及已被任一端占用的出口', () => {
    const east = { x: 0, z: 0, side: 'E' as const, socket: 'street' };
    const west = { ...east, side: 'W' as const };
    const make = (name: string): District => {
      const map = district();
      map.grid.ports = [west];
      return { nodeId: name, name, map, position: [0, 0, 0] };
    };
    const source = make('起点'), free = make('空闲'), foreign = make('异世界');
    const occupied = make('已占用'), owner = make('声明方');
    source.map.grid.ports = [east];
    free.map.grid.ports = [west, east, { ...west, z: 1, socket: 'water' }];
    foreign.map.worldId = 'other';
    owner.map.grid.ports = [east, { ...west, z: 1 }];
    owner.map.links.push({ from: east, target: occupied.nodeId!, to: west },
      { from: { ...west, z: 1 }, target: free.nodeId!, to: east });
    const all = [source, free, foreign, occupied, owner];
    expect(districtPortLinks(source, all, east).candidates).toEqual([{ name: free.name, target: free.nodeId, to: west }]);
    expect(districtPortLinks({ ...source, nodeId: null }, all, east).candidates).toEqual([]);
  });

  it('双向连接只在声明端落盘，反向显示来源，解除后可重选并可撤销', async () => {
    const store = new SpawnEditStore(createEmptySceneDocument('跨区'));
    const create = async (name: string, side: 'E' | 'W'): Promise<District> => {
      const map = district();
      const port = { x: 0, z: 0, side, socket: 'street' };
      map.grid.width = 1;
      map.grid.ports = [port];
      map.grid.units[0]!.ports = [port];
      map.grid.placements = [placement('a', 0, 0)];
      const draft: District = { nodeId: null, name, map, position: suggestDistrictOrigin(store.document, map) };
      draft.nodeId = await applyDistrict(store, draft, async () => {});
      return draft;
    };
    const a = await create('甲', 'E'), b = await create('乙', 'W');
    const from = a.map.grid.ports[0]!, to = b.map.grid.ports[0]!;
    a.map.links.push({ from, target: b.nodeId!, to });
    await applyDistrict(store, a, async () => {});
    const all = [structuredClone(a), b];
    const links = (id: string) => store.document.nodes.find(n => n.id === id)!.components.find(c => c.kind === 'WorldMap')!.links;
    expect(links(a.nodeId!)).toHaveLength(1);
    expect(links(b.nodeId!)).toEqual([]);
    expect(districtPortLinks(b, all, to).connection).toMatchObject({ owned: false, name: '甲', port: from });
    expect(districtPortLinks(a, all, from).connection?.owned).toBe(true);
    a.map.links = [];
    expect(districtPortLinks(a, all, from).candidates).toHaveLength(1);
    await applyDistrict(store, a, async () => {});
    expect(links(a.nodeId!)).toEqual([]);
    store.undo();
    expect(links(a.nodeId!)).toHaveLength(1);
  });

  it('缩小地图只建议移动越界出口，保留原出口和锁，已占边段不可覆盖', () => {
    const { grid } = district();
    grid.ports.push({ x: 1, z: 0, side: 'E', socket: 'street' });
    grid.placements[1]!.locked = true;
    grid.width = 1;
    const before = structuredClone(grid);
    const target = { x: 0, z: 0, side: 'E' as const, socket: 'street' };
    expect(displacedPorts(grid)).toEqual([{ port: grid.ports[0], target }]);
    expect(fitsGrid(grid, grid.placements[1]!)).toBe(false);
    expect(grid).toEqual(before);
    grid.ports.push(target);
    expect(displacedPorts(grid)).toEqual([{ port: grid.ports[0], target: null }]);
    grid.ports.pop();
    grid.width = 2;
    expect(displacedPorts(grid)).toEqual([]);
    expect(fitsGrid(grid, grid.placements[1]!)).toBe(true);
    grid.width = 3;
    expect(displacedPorts(grid)[0]?.target?.x).toBe(2);
  });

  it('反向框选覆盖边缘，旋转的多格落位整块替换，锁定项拒绝覆盖', () => {
    const { grid } = district();
    grid.height = 3;
    grid.units.push({ ...grid.units[0]!, id: 'large', width: 2, rotations: [1] });
    grid.placements.push(placement('c', 0, 1), placement('d', 0, 2));
    const area = selectionRegion({ x: 1, z: 1 }, { x: 0, z: 0 });
    expect(selectedPlacements(grid, area).map(p => p.id)).toEqual(['a', 'b', 'c']);
    const candidate = { ...placement('a', 0, 0), unitId: 'large', rotation: 1 as const };
    const pinned = pinPlacement(grid, candidate);
    expect(pinned.placements.map(p => p.id)).toEqual(['b', 'd', 'a']);
    expect(selectedPlacements(pinned, { x: 0, z: 1, width: 1, height: 1 })[0]?.locked).toBe(true);
    expect(() => pinPlacement(pinned, placement('c', 0, 1))).toThrow('解锁');
    expect(grid.placements).toHaveLength(4);
  });

  it('三维机位考虑城区世界旋转和缩放', () => {
    const world = identityTransform();
    world.position = [5, 3, 1];
    world.rotation = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
    world.scale = [2, 2, 2];
    const { target, distance } = districtCamera(world, district(), 1);
    expect(target[0]).toBeCloseTo(5);
    expect(target[1]).toBeCloseTo(3);
    expect(target[2]).toBeCloseTo(-19);
    expect(districtCamera(world, district(), .5).distance).toBeGreaterThan(distance);
    const view = { target, distance: 240, yaw: 0, elevationDeg: 65 };
    expect(zoomViewCamera(view, .9, 800).distance).toBe(216);
    expect(zoomViewCamera(view, .9).distance).toBe(120);
  });

  it('远离原点的城区可平移、缩放，拖入点经屏幕往返仍落在旋转抬高的底面', () => {
    const doc = createEmptySceneDocument('远郊');
    const parent = newAuthorNode('parent', '父级'), owner = newAuthorNode('map', '城区');
    parent.transform.position = [5200, 37, -8400];
    parent.transform.rotation = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
    parent.transform.scale = [2, 2, 2];
    owner.parent = parent.id;
    owner.components.push(district());
    doc.nodes = [owner, parent];
    const surfaces = districtSurfaces(doc);
    const target = surfaces[0]!.target;
    expect(target).toEqual([5200, 37, -8420]);
    const view = { target, distance: 700, yaw: .4, elevationDeg: 60 };
    const panned = panViewCamera(view, 10, 20, 800, true);
    expect(panned.target[0]).toBeGreaterThan(5100);
    expect(panned.target[1]).toBe(37);
    expect(panned.target[2]).toBeLessThan(-8400);
    expect(districtZoomLimit(surfaces, [0, 0, 0], 10, 1)).toBeGreaterThan(10000);
    expect(districtZoomLimit(surfaces, target, 700, 1)).toBeGreaterThanOrEqual(700);
    expect(districtReach(surfaces, target)).toBeCloseTo(Math.hypot(40, 20));

    const proj = m4.mat4(), camera = m4.mat4(), viewProj = m4.mat4(), invViewProj = m4.mat4();
    m4.perspective(proj, Math.PI / 4, 1.5, .1, 12000);
    m4.lookAt(camera, m4.orbitEye(target, view.distance, view.yaw, view.elevationDeg), target, [0, 1, 0]);
    m4.multiply(viewProj, proj, camera);
    m4.invert(invViewProj, viewProj);
    const picking = new PickingService({
      core: { viewProj, invViewProj }, unproject: LabRenderer.prototype.unproject,
      canvasRect: () => ({ left: 35, top: 72, width: 1200, height: 800 }),
    } as unknown as LabRenderer);
    const point: [number, number, number] = [5208, 37, -8445];
    const screen = picking.worldToScreen(point);
    const drop = assetDropPosition(surfaces, picking.pointerRay(screen.x, screen.y))!;
    point.forEach((v, i) => expect(drop[i]).toBeCloseTo(v, 2));
    expect(assetDropPosition(surfaces, null)).toBeNull();
  });

  it('普通场景保留原平移、缩放和地面落点边界', () => {
    const view = { target: [230, 30, -420] as [number, number, number], distance: 240, yaw: 0, elevationDeg: 60 };
    expect(panViewCamera(view, 1, 1, 800).target).toEqual([120, 8, -120]);
    expect(districtZoomLimit([], view.target, view.distance, 1)).toBe(120);
    expect(assetDropPosition([], { o: view.target, d: [0, -1, 0] })).toEqual([120, 0, -120]);
    expect(assetDropPosition([], null)).toEqual([0, 0, 0]);
  });

  it('首区居中，后续城区在东侧留一格，手工平移与布局同一次撤销', async () => {
    const store = new SpawnEditStore(createEmptySceneDocument('多城区'));
    const map = district();
    const position = suggestDistrictOrigin(store.document, map);
    expect(position).toEqual([-10, 0, 0]);
    const id = await applyDistrict(store, { nodeId: null, name: '甲', map, position }, async () => {});
    expect(suggestDistrictOrigin(store.document, map)).toEqual([50, 0, 0]);
    await applyDistrict(store, { nodeId: id, name: '乙', map, position: [10, 2, -15] }, async () => {});
    const owner = () => store.document.nodes.find(n => n.id === id)!;
    expect(owner().transform.position).toEqual([10, 2, -15]);
    store.undo();
    expect(owner().transform.position).toEqual(position);
    expect(owner().name).toBe('甲');
  });

  it('投影失败后恢复文档、依赖、授权节点和重做分支，再重建先前视图', async () => {
    const store = new SpawnEditStore(createEmptySceneDocument('地图测试'));
    const draft: District = { nodeId: null, name: '试验区', map: district(), position: [0, 0, 0] };
    const id = await applyDistrict(store, draft, async () => {});
    store.undo();
    const before = structuredClone(store.document);
    const calls: boolean[] = [];
    await expect(applyDistrict(store, draft, async strict => {
      calls.push(strict);
      if (strict) throw new Error('材质槽不足');
      expect(store.document).toEqual(before);
    })).rejects.toThrow('材质槽不足');
    expect(calls).toEqual([true, false]);
    expect(store.authorizedNodes).toEqual(before.nodes);
    expect(store.undoDepth).toBe(0);
    expect(store.redoDepth).toBe(1);
    store.redo();
    expect(store.document.nodes.some(node => node.id === id)).toBe(true);
  });

  it('再次重建失败仍保留原文档，同时报告两次失败', async () => {
    const store = new SpawnEditStore(createEmptySceneDocument('地图测试'));
    const before = structuredClone(store.document);
    await expect(applyDistrict(store, { nodeId: null, name: '试验区', map: district(), position: [0, 0, 0] }, async strict => {
      throw new Error(strict ? '模型缺失' : '视口失效');
    })).rejects.toThrow(/模型缺失.*视口失效/);
    expect(store.document).toEqual(before);
    expect(store.undoDepth).toBe(0);
  });
});
