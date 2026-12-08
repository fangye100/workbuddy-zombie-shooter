import { describe, expect, it } from 'vitest';
import {
  createEmptySceneDocument, identityTransform, migrateToLatest, projectWorldMap, validateSceneDocument,
  validateWorldMapComponent, validateWorldMapLinks, type SceneDocument, type WorldMapComponent,
} from '../src/index';

function district(): WorldMapComponent {
  return {
    kind: 'WorldMap', enabled: true, worldId: 'city', cellSize: 30, links: [], generated: [],
    grid: {
      width: 1, height: 2, seed: 0xffffffff,
      ports: [{ x: 0, z: 0, side: 'N', socket: 'road' }, { x: 0, z: 1, side: 'S', socket: 'road' }],
      units: [{
        id: 'bridge', name: '桥', width: 2, height: 1, cellSize: 20, weight: 2, rotations: [1],
        materials: [{ match: { by: 'index', value: 0 }, material: { type: 'shared', id: 'mat3' } }],
        ports: [{ x: 0, z: 0, side: 'W', socket: 'road' }, { x: 1, z: 0, side: 'E', socket: 'road' }],
        colliders: [{ center: [3, 1, 5], halfExtents: [2, 1, 1] }],
        model: { path: 'assets/bridge.glb', guid: 'as_bridge' },
      }],
      placements: [{ id: 'span', unitId: 'bridge', x: 0, z: 0, rotation: 1, locked: true }],
    },
  };
}

function appendDistrict(doc: SceneDocument, id: string) {
  const map = district();
  const generated = projectWorldMap(id, map);
  map.generated = generated.map(n => n.id);
  doc.nodes.push({ id, name: id, parent: null, visible: true, pickable: true, prefab: null,
    transform: identityTransform(), components: [map] }, ...generated);
  return { map, generated };
}

describe('地图场景契约', () => {
  it('v26 旧城区原样保留配方、锁和已接受落位，读取时无需新增约束或重新求解', () => {
    const source = createEmptySceneDocument('旧地图');
    appendDistrict(source, 'north');
    source.schemaVersion = 26;
    const before = structuredClone(source);
    const result = migrateToLatest(source);
    expect(result.applied).toEqual(['district-constraints']);
    expect(result.doc).toEqual({ ...before, schemaVersion: 27 });
    expect(source).toEqual(before);
    expect(migrateToLatest(JSON.parse(JSON.stringify(result.doc))).doc).toEqual(result.doc);
  });

  it('旋转多格单元按底面中心定位，模型与碰撞保持父子空间，JSON 往返保留身份', () => {
    const doc = createEmptySceneDocument('双城区');
    const north = appendDistrict(doc, 'north');
    const south = appendDistrict(doc, 'south');
    north.map.links.push({ from: north.map.grid.ports[1]!, target: 'south', to: south.map.grid.ports[0]! });
    expect(north.generated[0]).toMatchObject({
      parent: 'north',
      transform: { position: [0, 0, 15], rotation: [0, -Math.SQRT1_2, 0, Math.SQRT1_2], scale: [1.5, 1.5, 1.5] },
      components: [{ kind: 'MeshRenderer', source: { type: 'asset', ref: north.map.grid.units[0]!.model },
        materials: north.map.grid.units[0]!.materials }],
    });
    expect(north.generated[1]).toMatchObject({
      parent: north.generated[0]!.id, transform: { position: [3, 1, 5] },
      components: [{ kind: 'Collider', shape: { type: 'box', halfExtents: [2, 1, 1] } }],
    });
    const reopened = migrateToLatest(JSON.parse(JSON.stringify(doc)));
    expect(reopened.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(reopened.doc).toEqual(doc);
  });

  it('跨区出口必须存在、反向、同世界、只连接一次', () => {
    const a = district(), b = district();
    const maps = new Map([['a', a], ['b', b]]);
    const link = { from: a.grid.ports[1]!, target: 'b', to: b.grid.ports[0]! };
    a.links.push(link);
    expect(validateWorldMapLinks(maps)).toEqual([]);
    b.links.push({ from: link.to, target: 'a', to: link.from });
    expect(validateWorldMapLinks(maps).join()).toContain('重复');
    b.links = [];
    a.links = [{ ...link, to: b.grid.ports[1]! }];
    expect(validateWorldMapLinks(maps).join()).toContain('不匹配');
    a.links = [link];
    b.worldId = 'other';
    expect(validateWorldMapLinks(maps).join()).toContain('同一世界');
    maps.delete('b');
    expect(validateWorldMapLinks(maps).length).toBeGreaterThan(0);
  });

  it('拒绝非法规格、悬空引用、越界与重叠，错误可定位', () => {
    const check = (mutate: (map: WorldMapComponent) => void, message: string) => {
      const map = district();
      mutate(map);
      expect(validateWorldMapComponent(map).join()).toContain(message);
    };
    check(m => { m.cellSize = Infinity; }, '格宽');
    check(m => { m.cellSize = 1e38 * 2; }, '地图尺寸超出投影范围');
    check(m => { m.grid.units[0]!.cellSize = 1e100; }, '缩放或碰撞超出投影范围');
    check(m => { m.grid.units[0]!.colliders[0]!.center[0] = 1e40; }, '缩放或碰撞超出投影范围');
    check(m => { m.grid.units[0]!.materials![0]!.match = { by: 'index', value: 0.5 }; }, '/materials/0/match/value');
    check(m => { m.grid.units[0]!.colliders[0]!.halfExtents[2] = 0; }, '碰撞');
    check(m => { m.grid.units[0]!.model.guid = ''; }, 'GUID');
    check(m => { m.grid.units[0]!.model.path = 'assets/%2e%2e/bridge.glb'; }, '路径');
    check(m => { m.grid.units.push(m.grid.units[0]!); }, '重复');
    check(m => { m.grid.placements[0]!.unitId = 'missing'; }, '未知');
    check(m => { m.grid.placements[0]!.z = 1; }, '边界');
    check(m => { m.grid.placements.push({ ...m.grid.placements[0]!, id: 'duplicate' }); }, '重叠');
    check(m => { m.grid.ports[0]!.socket = 'water'; }, '不匹配');
  });

  it('派生清单冒领普通节点、缺少碰撞或单独修改模型都会阻止重载', () => {
    const doc = createEmptySceneDocument('地图');
    const { map, generated } = appendDistrict(doc, 'district');
    const errors = () => validateSceneDocument(doc).map(d => d.code);
    map.generated[0] = doc.nodes[0]!.id;
    expect(errors()).toContain('E_WORLD_MAP_PROJECTION');
    map.generated[0] = generated[0]!.id;
    doc.nodes.pop();
    expect(errors()).toContain('E_WORLD_MAP_PROJECTION');
    doc.nodes.push(generated[1]!);
    generated[0]!.transform.position[0] += 1;
    expect(errors()).toContain('E_WORLD_MAP_PROJECTION');
  });
});
