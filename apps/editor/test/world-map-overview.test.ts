import { describe, expect, it } from 'vitest';
import { createEmptySceneDocument, identityTransform, type SceneNode, type WorldMapPort } from '@aether/scene';
import { worldMapOverview } from '../src/services/world-map-overview';

function district(id: string, worldId: string, port: WorldMapPort): SceneNode {
  return {
    id, name: id, parent: null, visible: true, pickable: true, category: '', prefab: null,
    transform: identityTransform(),
    components: [{
      kind: 'WorldMap', worldId, enabled: true, cellSize: 20, generated: [], links: [],
      grid: { width: 2, height: 1, seed: 1, units: [], placements: [], ports: [port] },
    }],
  };
}

describe('世界总览', () => {
  it('以首格中心定位范围和双向连接端点，只列同世界城区', () => {
    const doc = createEmptySceneDocument('总览');
    const east: WorldMapPort = { x: 1, z: 0, side: 'E', socket: 'road' };
    const west: WorldMapPort = { x: 0, z: 0, side: 'W', socket: 'road' };
    const a = district('a', 'bay', east), b = district('b', 'bay', west);
    a.transform.position = [-30, 0, 5];
    b.transform.position = [50, 0, 15];
    const map = a.components.find(c => c.kind === 'WorldMap')!;
    map.links.push({ from: east, target: b.id, to: west });
    doc.nodes = [a, b, district('c', 'other', east)];
    const view = worldMapOverview(doc, b.id);
    expect(view.districts.map(d => d.id)).toEqual(['a', 'b']);
    expect(view.districts[0]!.corners).toEqual([[-40, -5], [0, -5], [0, 15], [-40, 15]]);
    expect(view.links).toEqual([{ from: [0, 5], to: [40, 15] }]);
    expect(() => worldMapOverview(doc, 'missing')).toThrow('当前城区不存在');
  });

  it('父级旋转和非均匀缩放影响世界位置与实际尺寸', () => {
    const doc = createEmptySceneDocument('父级变换');
    const port: WorldMapPort = { x: 1, z: 0, side: 'E', socket: 'road' };
    const parent = district('root', 'bay', port), child = district('child', 'bay', port);
    parent.components = [];
    parent.transform.position = [100, 0, 10];
    parent.transform.rotation = [0, -Math.SQRT1_2, 0, Math.SQRT1_2];
    parent.transform.scale = [2, 1, 3];
    child.parent = parent.id;
    child.transform.position = [5, 0, 0];
    doc.nodes = [child, parent];
    const view = worldMapOverview(doc, child.id).districts[0]!;
    expect(view.size).toBe('2 × 1 · 80 × 60 m');
    expect(view.project(.5, .5)[0]).toBeCloseTo(100);
    expect(view.project(.5, .5)[1]).toBeCloseTo(20);
    expect(view.corners[0]![0]).toBeCloseTo(130);
    expect(view.corners[0]![1]).toBeCloseTo(0);
  });
});
