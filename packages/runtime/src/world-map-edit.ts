import {
  composeTransform, identityTransform, SceneGraph, projectWorldMap, validateWorldMapComponent, worldMapProjectionError,
  type NodeId, type SceneDocument, type SceneNode, type Vec3, type WorldMapComponent,
} from '@aether/scene';
import { newAuthorNode } from './scene-authoring';
import type { EditResult, SpawnEditStore } from './spawn-edit';

function mapPaths(nodes: SceneNode[]): Set<string> {
  const paths = new Set<string>();
  for (const node of nodes) {
    for (const component of node.components) {
      if (component.kind === 'WorldMap') {
        for (const unit of component.grid.units) paths.add(unit.model.path);
        for (const prop of Object.values(component.dressing?.models ?? {})) paths.add(prop.asset.path);
      }
    }
  }
  return paths;
}

/** 只维护地图引入的路径，保留其他组件及项目显式预加载依赖。 */
export function worldMapDependencies(base: SceneDocument, next: SceneDocument): string[] {
  const previous = mapPaths(base.nodes);
  const current = mapPaths(next.nodes);
  if (!previous.size && !current.size) return [...base.dependencies];
  const removed = new Set([...previous].filter(path => !current.has(path)));
  function retainReferences(value: unknown): void {
    if (!removed.size || !value || typeof value !== 'object') return;
    if ('path' in value && typeof value.path === 'string') removed.delete(value.path);
    for (const item of Object.values(value)) retainReferences(item);
  }
  retainReferences(next.nodes);
  retainReferences(next.environment);
  const paths = base.dependencies.filter(path => !removed.has(path));
  for (const path of current) if (!paths.includes(path)) paths.push(path);
  return paths;
}

/** 首个城区居中。其余城区按已有足迹的世界东界排列，预留一格供连接或手工调整。 */
export function suggestDistrictOrigin(doc: SceneDocument, map: WorldMapComponent): Vec3 {
  const graph = SceneGraph.fromDocument(doc);
  graph.updateWorldTransforms();
  let east = -Infinity;
  for (const node of doc.nodes) {
    const district = node.components.find(c => c.kind === 'WorldMap');
    if (!district) continue;
    const world = graph.getNode(node.id)!.world;
    for (const x of [-.5, district.grid.width - .5]) {
      for (const z of [-.5, district.grid.height - .5]) {
        const corner = identityTransform();
        corner.position = [x * district.cellSize, 0, z * district.cellSize];
        east = Math.max(east, composeTransform(world, corner, identityTransform()).position[0]);
      }
    }
  }
  const x = east === -Infinity ? (1 - map.grid.width) * map.cellSize / 2 : east + 1.5 * map.cellSize;
  return [x, 0, (1 - map.grid.height) * map.cellSize / 2];
}

/** 一次共享作者命令同时写入布局及其普通场景投影。 */
export function applyWorldMap(
  store: SpawnEditStore, nodeId: NodeId | null, name: string, map: WorldMapComponent,
  position?: Vec3,
): EditResult {
  return store.editNodes('应用地图 · ' + name, nodes => {
    const next = structuredClone(map);
    next.generated = [];
    const [error] = validateWorldMapComponent(next);
    if (error) throw new Error(error);
    let owner: SceneNode;
    if (nodeId === null) {
      owner = newAuthorNode('nd_map_' + crypto.randomUUID().replaceAll('-', ''), name);
      if (!position) owner.transform.position = suggestDistrictOrigin(store.document, map);
      owner.components.push(next);
      nodes.push(owner);
    } else {
      const existing = nodes.find(n => n.id === nodeId);
      const old = existing?.components.find(c => c.kind === 'WorldMap');
      if (!existing || !old) throw new Error('地图已移除，请重新选择');
      const conflict = worldMapProjectionError(nodeId, old, new Map(nodes.map(n => [n.id, n])));
      if (conflict) throw new Error(conflict);
      const owned = new Set(old.generated);
      for (let i = nodes.length - 1; i >= 0; i--) if (owned.has(nodes[i]!.id)) nodes.splice(i, 1);
      owner = existing;
      owner.name = name;
      owner.components[owner.components.indexOf(old)] = next;
    }
    if (position) {
      if (!position.every(Number.isFinite)) throw new Error('城区首格坐标必须为有限数值');
      owner.transform.position = [...position];
    }
    const projected = projectWorldMap(owner.id, next);
    next.generated = projected.map(n => n.id);
    nodes.push(...projected);
  });
}
