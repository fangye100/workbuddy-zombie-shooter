import { describe, expect, it } from 'vitest';
import { createEmptySceneDocument, type WorldMapComponent } from '@aether/scene';
import { applyWorldMap, cloneDocument, newAuthorNode, removeNodeTree, SpawnEditStore } from '@aether/runtime';

function district(): WorldMapComponent {
  const ports = [{ x: 0, z: 0, side: 'W' as const, socket: 'road' }];
  return {
    kind: 'WorldMap', enabled: true, worldId: 'city', cellSize: 20, links: [], generated: [],
    grid: {
      width: 1, height: 1, seed: 7, ports,
      units: [{ id: 'gate', name: '入口', width: 1, height: 1, cellSize: 20, rotations: [0], ports, weight: 1,
        model: { path: 'assets/gate.glb', guid: 'as_gate' }, colliders: [] }],
      placements: [{ id: 'entry', x: 0, z: 0, rotation: 0, unitId: 'gate', locked: true }],
    },
  };
}

describe('地图作者命令', () => {
  it('保存途中重排单元库，确认后仍按新磁盘基准维护依赖并保留后续修改', () => {
    const store = new SpawnEditStore(createEmptySceneDocument('城区'));
    const map = district();
    map.grid.units.push({ ...map.grid.units[0]!, id: 'side', model: { path: 'assets/side.glb', guid: 'as_side' } });
    expect(applyWorldMap(store, null, '入口', map).ok).toBe(true);
    const snapshot = store.beginSave();
    const owner = snapshot.doc.nodes.find(n => n.components.some(c => c.kind === 'WorldMap'))!;
    map.grid.units.reverse();
    expect(applyWorldMap(store, owner.id, '入口', map).ok).toBe(true);
    store.confirmSave(snapshot.doc, snapshot.lastEditId);
    expect(store.document.dependencies).toEqual(snapshot.doc.dependencies);
    expect(store.dirty).toBe(true);
    store.undo();
    expect(store.document).toEqual(snapshot.doc);
  });

  it('一次撤销或重做同步布局、投影、依赖与授权，重排保留稳定身份和人工子节点', () => {
    const doc = createEmptySceneDocument('城区');
    doc.dependencies.push('assets/other.glb');
    const store = new SpawnEditStore(doc);
    const map = district();
    map.generated.push(doc.nodes[0]!.id);
    expect(applyWorldMap(store, null, '入口', map).ok).toBe(true);
    const created = structuredClone(store.document);
    const owner = created.nodes.find(n => n.components.some(c => c.kind === 'WorldMap'))!;
    const mesh = created.nodes.find(n => n.parent === owner.id)!;
    expect(created.dependencies).toEqual(['assets/other.glb', 'assets/gate.glb']);
    expect(store.undoDepth).toBe(1);
    store.undo();
    expect(store.document).toEqual(doc);
    expect(store.authorizedNodes).toEqual(doc.nodes);
    store.redo();
    expect(store.document).toEqual(created);
    expect(store.authorizedNodes).toEqual(created.nodes);
    expect(store.setTransform(mesh.id, { posX: 3 }).ok).toBe(false);
    expect(store.editNodes('改派生节点', nodes => { nodes.find(n => n.id === mesh.id)!.name = '手改'; }).ok).toBe(false);
    expect(store.editNodes('只移除配方', nodes => {
      nodes.find(n => n.id === owner.id)!.components = [];
    }).error).toContain('地图归属');
    expect(store.document).toEqual(created);
    const detached = structuredClone(created);
    detached.nodes.find(n => n.id === owner.id)!.components = [];
    const ordinary = new SpawnEditStore(detached);
    expect(ordinary.editNodes('冒领同名普通节点', nodes => {
      nodes.find(n => n.id === owner.id)!.components = structuredClone(owner.components);
    }).error).toContain('地图归属');
    expect(store.editNodes('附加标记', nodes => {
      nodes.push({ ...newAuthorNode('marker', '标记'), parent: mesh.id });
    }).ok).toBe(true);
    map.cellSize = 40;
    expect(applyWorldMap(store, owner.id, '新区', map).ok).toBe(true);
    expect(store.document.nodes.find(n => n.id === mesh.id)?.transform.scale).toEqual([2, 2, 2]);
    expect(store.document.nodes.find(n => n.id === 'marker')?.parent).toBe(mesh.id);
    expect(store.document.nodes[0]).toEqual(doc.nodes[0]);
    const before = structuredClone(store.document);
    map.grid.placements[0]!.id = 'replacement';
    expect(applyWorldMap(store, owner.id, '断链', map).ok).toBe(false);
    expect(store.document).toEqual(before);
  });

  it('已保存的地图移除后仅回收独占模型，撤销恢复原依赖', () => {
    const store = new SpawnEditStore(createEmptySceneDocument('城区'));
    const map = district();
    map.grid.units.push({ ...map.grid.units[0]!, id: 'unused', model: { path: 'assets/unused.glb', guid: 'as_unused' } });
    expect(applyWorldMap(store, null, '入口', map).ok).toBe(true);
    const owner = store.document.nodes.find(n => n.components.some(c => c.kind === 'WorldMap'))!;
    const mesh = store.document.nodes.find(n => n.parent === owner.id)!;
    expect(store.editNodes('共享资产', nodes => {
      nodes.push({ ...structuredClone(mesh), id: 'independent', parent: null });
    }).ok).toBe(true);
    const saved = cloneDocument(store.document);
    store.reload(saved);
    expect(store.editNodes('删除城区', nodes => removeNodeTree(nodes, owner.id)).ok).toBe(true);
    expect(store.document.dependencies).toEqual(['assets/gate.glb']);
    store.undo();
    expect(store.document).toEqual(saved);
  });

  it('地图实例独立于 64 个普通槽，普通物件超容量仍拒绝且保留重做分支', () => {
    const doc = createEmptySceneDocument('容量');
    for (let i = 0; i < 64; i++) doc.nodes.push(newAuthorNode('box_' + i, '盒', true));
    const store = new SpawnEditStore(doc);
    expect(applyWorldMap(store, null, '城区一', district()).ok).toBe(true);
    expect(store.editNodes('临时标记', nodes => { nodes.push(newAuthorNode('marker', '标记')); }).ok).toBe(true);
    store.undo();
    const before = structuredClone(store.document);
    expect(store.insertAsset(newAuthorNode('extra', '超额', true)).error).toContain('64');
    expect(store.document).toEqual(before);
    expect(store.authorizedNodes).toEqual(before.nodes);
    expect(store.undoDepth).toBe(1);
    expect(store.redoDepth).toBe(1);
    store.redo();
    expect(store.document.nodes.some(n => n.id === 'marker')).toBe(true);
  });
});
