import { skinBindingPoint } from '@aether/render';
import { VERTEX_FLOATS, type MeshData, type SkeletonData } from '@aether/scene';
import type { ActorMesh } from './runtime-actors';
import type { NpcPartAsset } from './npc-part-surfaces';

type Bounds = { min: [number, number, number]; max: [number, number, number] };
export interface NpcPartGeometry {
  mesh: MeshData & { joints: Uint16Array; weights: Float32Array };
  bodyCount: number;
  looseStart: number;
  stump: Uint32Array<ArrayBuffer>;
  looseVertices: number[];
  detachedBounds: Bounds;
}

/** Only nonzero weights need a mapping. Compare raw inverse binds before using
 * the active palette, which already contains the actor's normalization. */
export function remapPartJoints(actor: ActorMesh, mesh: MeshData, skin: SkeletonData): Uint16Array {
  const { joints, weights } = mesh;
  const activeBind = actor.binding!.inverseBind;
  const mapping = new Map<number, number>();
  return Uint16Array.from(joints!, (source, i) => {
    if (weights![i]! <= 0) return 0;
    if (source === skin.jointNames.length) return actor.palette.jointCount - 1;
    const known = mapping.get(source);
    if (known !== undefined) return known;
    const name = skin.jointNames[source];
    if (!name) throw new Error('部位绑定关节名称缺失：' + source);
    const target = actor.jointNames.indexOf(name);
    if (target < 0 || actor.jointNames.lastIndexOf(name) !== target || skin.jointNames.lastIndexOf(name) !== source) {
      throw new Error('部位绑定关节名称缺失或不唯一：' + name);
    }
    const from = skin.inverseBind.subarray(source * 16, (source + 1) * 16);
    const to = activeBind.subarray(target * 16, (target + 1) * 16);
    if (from.length !== 16 || to.length !== 16 || !from.every((v, k) => Number.isFinite(v) && Math.abs(v - to[k]!) <= 1e-5)) {
      throw new Error('部位与当前角色的逆绑定矩阵不一致：' + name);
    }
    mapping.set(source, target);
    return target;
  });
}

/** Author cut caps are used in both directions. The exterior uses the original actor
 * vertices/weights verbatim, with split seam vertices for one tag per triangle. */
export function buildNpcPartGeometry(actor: ActorMesh, asset: NpcPartAsset, remappedJoints: Uint16Array,
  body: Uint32Array, part: Uint32Array): NpcPartGeometry {
  const { model } = asset, source = { ...model.mesh, joints: remappedJoints };
  const capRange = model.subMeshes[1]!;
  const cap = source.indices.subarray(capRange.indexStart, capRange.indexStart + capRange.indexCount);
  const color = capRange.baseColorFactor;
  if (!color || !color.every(Number.isFinite)) throw new Error('切口缺少离线材质颜色');
  const vertices = Array.from(actor.vertices), joints = Array.from(actor.joints), weights = Array.from(actor.weights);
  for (let i = 14; i < vertices.length; i += VERTEX_FLOATS) vertices[i] = 0;
  const normalization = actor.normalization!;
  const offset = skinBindingPoint(normalization, 0, 0, 0);
  const add = (mesh: MeshData, index: number, tag: number, reversed: boolean) => {
    const i = index * VERTEX_FLOATS;
    const v = Array.from(mesh.vertices.subarray(i, i + VERTEX_FLOATS));
    if (tag < 0) {
      v.splice(0, 3, ...skinBindingPoint(normalization, v[0]!, v[1]!, v[2]!));
      for (const at of [3, 6]) {
        const n = skinBindingPoint(normalization, v[at]!, v[at + 1]!, v[at + 2]!).map((n, j) => n - offset[j]!);
        const length = Math.hypot(...n) * (reversed ? -1 : 1);
        v.splice(at, 3, ...n.map(n => n / length));
      }
      v.splice(11, 3, color[0], color[1], color[2]);
    }
    v[14] = tag;
    const result = vertices.length / VERTEX_FLOATS;
    vertices.push(...v);
    joints.push(...mesh.joints!.subarray(index * 4, index * 4 + 4));
    weights.push(...mesh.weights!.subarray(index * 4, index * 4 + 4));
    return result;
  };
  const copy = (indices: Uint32Array, mesh: MeshData, tag: number, reversed = false) => {
    const known = new Map<number, number>();
    const remap = Uint32Array.from(indices, index => {
      const cached = known.get(index);
      if (cached !== undefined) return cached;
      const next = add(mesh, index, tag, reversed);
      known.set(index, next);
      return next;
    });
    if (reversed) for (let i = 0; i < remap.length; i += 3) [remap[i + 1], remap[i + 2]] = [remap[i + 2]!, remap[i + 1]!];
    return remap;
  };
  const stump = copy(cap, source, -1, true);
  const looseStart = body.length + stump.length;
  const arm = copy(part, actor, 1);
  const looseCap = copy(cap, source, -1);
  const indices = Uint32Array.from([...body, ...stump, ...arm, ...looseCap]);
  const detachedBounds: Bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (let i = 0; i < looseStart; i++) {
    const v = indices[i]! * VERTEX_FLOATS;
    for (let a = 0; a < 3; a++) {
      detachedBounds.min[a] = Math.min(detachedBounds.min[a]!, vertices[v + a]!);
      detachedBounds.max[a] = Math.max(detachedBounds.max[a]!, vertices[v + a]!);
    }
  }
  return { mesh: { vertices: Float32Array.from(vertices), indices, joints: Uint16Array.from(joints), weights: Float32Array.from(weights) },
    bodyCount: looseStart + arm.length, looseStart, stump,
    looseVertices: [...new Set(indices.subarray(looseStart))], detachedBounds };
}
