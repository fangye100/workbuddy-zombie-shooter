import {
  composeTransform, identityTransform, SceneGraph, worldToLocalTransform,
  type EditorCameraData, type NodeId, type SceneDocument, type TransformData,
  WORLD_MAP_SIDES, type Vec3, type WorldMapComponent, type WorldMapPort, type SceneNode,
} from '@aether/scene';
import { applyWorldMap, type SpawnEditStore } from '@aether/runtime';

export interface District {
  nodeId: NodeId | null;
  name: string;
  map: WorldMapComponent;
  position: Vec3;
}

/** 用当前草稿替代场景中的旧声明，解除连接后双方出口立即可选。 */
export function districtPortLinks(current: District, districts: District[], port: WorldMapPort) {
  const key = (id: NodeId, p: WorldMapPort): string => JSON.stringify([id, p.x, p.z, p.side]);
  const occupied = new Set<string>();
  const others = districts.filter(d => d.nodeId && d.nodeId !== current.nodeId);
  const selected = current.nodeId ? key(current.nodeId, port) : null;
  let connection = null;
  for (const owner of [current, ...others]) {
    if (!owner.nodeId) continue;
    for (const link of owner.map.links) {
      const from = key(owner.nodeId, link.from);
      const to = key(link.target, link.to);
      occupied.add(from);
      occupied.add(to);
      if (selected === from) {
        const name = others.find(d => d.nodeId === link.target)?.name ?? link.target;
        connection = { owned: true, name, port: link.to, link };
      } else if (selected === to) {
        connection = { owned: false, name: owner.name, port: link.from, link };
      }
    }
  }
  const candidates: { target: NodeId; name: string; to: WorldMapPort }[] = [];
  if (selected && !connection) {
    const opposite = WORLD_MAP_SIDES[(WORLD_MAP_SIDES.indexOf(port.side) + 2) % 4];
    for (const other of others) {
      if (!other.nodeId || other.map.worldId !== current.map.worldId) continue;
      for (const to of other.map.grid.ports) {
        if (to.side === opposite && to.socket === port.socket && !occupied.has(key(other.nodeId, to))) {
          candidates.push({ target: other.nodeId, name: other.name, to });
        }
      }
    }
  }
  return { connection, candidates };
}

/** 只核对本次改动的城区，允许共享同一套资产的多个城区依次更新规格。 */
export function changedDistricts(before: SceneNode[], after: SceneNode[]): Set<NodeId> {
  const owners = (nodes: SceneNode[]) => new Map(nodes
    .filter(n => n.components.some(c => c.kind === 'WorldMap'))
    .map(n => [n.id, JSON.stringify(n)] as const));
  const a = owners(before), b = owners(after);
  return new Set([...a.keys(), ...b.keys()].filter(id => a.get(id) !== b.get(id)));
}

function districtSurface(world: TransformData, map: WorldMapComponent) {
  const { width, height } = map.grid;
  const center = identityTransform();
  center.position = [(width - 1) * map.cellSize / 2, 0, (height - 1) * map.cellSize / 2];
  const target = composeTransform(world, center, identityTransform()).position;
  const span = Math.hypot(width * world.scale[0], height * world.scale[2]) * map.cellSize;
  return { world, map, target, radius: span / 2 };
}

export function districtSurfaces(doc: SceneDocument | null) {
  if (!doc) return [];
  const owners = doc.nodes.flatMap(node => {
    const map = node.components.find(c => c.kind === 'WorldMap');
    return map ? [{ id: node.id, map }] : [];
  });
  if (!owners.length) return [];
  const graph = SceneGraph.fromDocument(doc);
  return owners.map(({ id, map }) => districtSurface(graph.getNode(id)!.world, map));
}

type Surfaces = ReturnType<typeof districtSurfaces>;

// 主视图垂直视角为 45°。用较窄方向的视角容纳包围球。
function frameDistance(radius: number, aspect: number) {
  return radius * 1.04 / Math.sin(Math.atan(Math.tan(Math.PI / 8) * Math.min(1, aspect)));
}

export function districtCamera(world: TransformData, map: WorldMapComponent, aspect: number): EditorCameraData {
  const { target, radius } = districtSurface(world, map);
  return { target, distance: frameDistance(radius, aspect), yaw: 0, elevation: 1.05 };
}

/** 从当前焦点量到所有城区的最远边界，兼顾离原点很远、彼此分离的城区。 */
export function districtReach(surfaces: Surfaces, target: readonly number[]): number {
  let reach = 0;
  for (const { target: center, radius } of surfaces) {
    reach = Math.max(reach, radius + Math.hypot(center[0] - target[0]!, center[1] - target[1]!, center[2] - target[2]!));
  }
  return reach;
}

export function districtZoomLimit(surfaces: Surfaces, target: readonly number[], distance: number, aspect: number) {
  if (!surfaces.length) return 120;
  return Math.max(120, distance, frameDistance(districtReach(surfaces, target), aspect) * 4);
}

/** 取最靠近相机的城区底面交点。连同父级旋转、抬高及缩放一起反解到局部格坐标。 */
export function assetDropPosition(surfaces: Surfaces, ray: { o: Vec3; d: Vec3 } | null): Vec3 | null {
  let nearest = Infinity;
  if (ray) {
    const { o, d } = ray;
    const point = (t: number): Vec3 => [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
    for (const { world, map } of surfaces) {
      const local = (p: Vec3) => worldToLocalTransform(world, { ...identityTransform(), position: p }, identityTransform())?.position;
      const start = local(o), end = local(point(1));
      if (!start || !end || Math.abs(end[1] - start[1]) < 1e-12) continue;
      const t = -start[1] / (end[1] - start[1]);
      if (t < 0 || t >= nearest) continue;
      const x = (start[0] + t * (end[0] - start[0])) / map.cellSize + .5;
      const z = (start[2] + t * (end[2] - start[2])) / map.cellSize + .5;
      if (x >= 0 && x <= map.grid.width && z >= 0 && z <= map.grid.height) nearest = t;
    }
    if (Number.isFinite(nearest)) return point(nearest);
    if (d[1] < -1e-4) {
      const t = -o[1] / d[1];
      const [x, , z] = point(t);
      if (surfaces.length) return t >= 0 ? [x, 0, z] : null;
      const limit = (v: number) => Math.max(-120, Math.min(120, v));
      return [limit(x), 0, limit(z)];
    }
  }
  return surfaces.length ? null : [0, 0, 0];
}

/** 投影失败时，先恢复作者文档和两条历史栈，再从恢复后的文档重建视口。 */
export async function projectWithRecovery(
  rebuild: (requireComplete: boolean) => Promise<void>, restore: () => void,
): Promise<void> {
  try { await rebuild(true); }
  catch (failure) {
    restore();
    try { await rebuild(false); }
    catch (recovery) { throw new Error(`文档已恢复，视图恢复失败。原错误 ${String(failure)}。恢复错误 ${String(recovery)}`); }
    throw new Error(`已恢复场景和历史。投影失败 · ${String(failure)}`);
  }
}

export async function applyDistrict(
  store: SpawnEditStore, district: District, rebuild: (requireComplete: boolean, districts: Set<NodeId>) => Promise<void>,
): Promise<NodeId> {
  const previous = new Set(store.document.nodes.map(node => node.id));
  const restore = store.checkpointNodes();
  const result = applyWorldMap(store, district.nodeId, district.name, district.map, district.position);
  if (!result.ok) throw new Error(result.error ?? '无法应用地图');
  const id = district.nodeId ?? store.document.nodes.find(node =>
    !previous.has(node.id) && node.components.some(c => c.kind === 'WorldMap'))?.id;
  if (!id) {
    restore();
    throw new Error('找不到新建的城区节点');
  }
  await projectWithRecovery(strict => rebuild(strict, new Set([id])), restore);
  return id;
}
