import { rayAabb } from '@aether/core';
import { NPC_PART_REPLAY_BUDGET, VERTEX_FLOATS, type LiveFractureConfig, type NodeId } from '@aether/scene';
import { posedSkinPositions, readPalettePose, skinBindingPoint, skinPaletteBounds } from '@aether/render';
import { nearestTriangleHit, readAcceptedNpcPart, type FractureAssetIO, type WeaponPoint } from '@aether/runtime';
import type { NpcPartIdentity, NpcPartSurfacePort, RuntimeSession } from '@aether/zombie-game';
import type { ActorMesh } from './runtime-actors';
import type { PresentedNpcPose } from './runtime-bridge';
import { buildNpcPartGeometry, remapPartJoints, type NpcPartGeometry } from './npc-part-geometry';

export type NpcPartAsset = Awaited<ReturnType<typeof readAcceptedNpcPart>>;

export interface NpcPartTopology {
  body: Uint32Array<ArrayBuffer>;
  part: Uint32Array<ArrayBuffer>;
  bounds: ReturnType<typeof skinPaletteBounds>;
  geometry: NpcPartGeometry;
}

/** Match the authored open surface and weights in the active actor's bind space. */
export function bindNpcPart(actor: ActorMesh, asset: NpcPartAsset): NpcPartTopology {
  const { model, profile, bindingSource } = asset;
  const skin = model.skeleton;
  const normalization = actor.normalization;
  const [outer, cap] = model.subMeshes;
  if (profile.npc?.actorId !== actor.characterId || !normalization || !skin || actor.binding?.path !== bindingSource.path
    || model.subMeshes.length !== 2 || !outer?.indexCount || !cap?.indexCount) {
    throw new Error('部位配方与当前角色骨架或预拆网格不匹配');
  }
  if (model.triangles > NPC_PART_REPLAY_BUDGET.partTriangles) throw new Error('预拆部位超出三角形预算');
  const joints = remapPartJoints(actor, model.mesh, skin);
  const vertexKeys = (vertices: Float32Array, skinJoints: Uint16Array, weights: Float32Array, bind: boolean) => {
    const keys: string[] = [];
    for (let i = 0; i < vertices.length; i += VERTEX_FLOATS) {
      const p = bind ? skinBindingPoint(normalization, vertices[i]!, vertices[i + 1]!, vertices[i + 2]!)
        : [vertices[i]!, vertices[i + 1]!, vertices[i + 2]!];
      p.push(vertices[i + 9]!, vertices[i + 10]!);
      const skinStart = i / VERTEX_FLOATS * 4, influences: string[] = [];
      for (let k = skinStart; k < skinStart + 4; k++) {
        const w = Math.round(weights[k]! * 100000);
        if (w > 0) influences.push(`${skinJoints[k]}:${w}`);
      }
      keys.push(p.map(v => Math.round(v * 100000)).join(',') + '|' + influences.sort().join(','));
    }
    return keys;
  };
  const key = (indices: Uint32Array, i: number, keys: string[]) =>
    [keys[indices[i]!], keys[indices[i + 1]!], keys[indices[i + 2]!]].sort().join('/');
  const cut = new Map<string, number>();
  const chunkKeys = vertexKeys(model.mesh.vertices, joints, model.mesh.weights!, true);
  for (let i = outer.indexStart; i < outer.indexStart + outer.indexCount; i += 3) {
    const k = key(model.mesh.indices, i, chunkKeys);
    cut.set(k, (cut.get(k) ?? 0) + 1);
  }
  const actorKeys = vertexKeys(actor.vertices, actor.joints, actor.weights, false);
  const body: number[] = [], part: number[] = [];
  for (let i = 0; i < actor.indices.length; i += 3) {
    const k = key(actor.indices, i, actorKeys), count = cut.get(k) ?? 0;
    const dest = count > 0 ? part : body;
    if (count > 0) cut.set(k, count - 1);
    dest.push(actor.indices[i]!, actor.indices[i + 1]!, actor.indices[i + 2]!);
  }
  if (part.length !== outer.indexCount || body.length === 0) throw new Error('预拆外表面与当前角色拓扑不匹配');
  const bodyIndices = Uint32Array.from(body), partIndices = Uint32Array.from(part);
  const geometry = buildNpcPartGeometry(actor, asset, joints, bodyIndices, partIndices);
  return { body: bodyIndices, part: partIndices, geometry, bounds: skinPaletteBounds(geometry.mesh, actor.palette) };
}

export function toPoseSpace(pose: PresentedNpcPose, point: WeaponPoint, vector = false): WeaponPoint {
  const x = point[0] - (vector ? 0 : pose.position[0]);
  const y = point[1] - (vector ? 0 : pose.position[1]);
  const z = point[2] - (vector ? 0 : pose.position[2]);
  const c = Math.cos(pose.yaw), s = Math.sin(pose.yaw);
  return [c * x - s * z, y, s * x + c * z];
}

/** Play scoped. A burst or catch-up step reads the latest packed presentation as a
 * unit, including its root. Gameplay can retire a part immediately within that burst. */
export class NpcPartSurfaces implements NpcPartSurfacePort {
  protected readonly assets = new Map<NodeId, NpcPartAsset>();
  private readonly topology = new WeakMap<ActorMesh, Map<NpcPartAsset, NpcPartTopology | null>>();
  private readonly positions = new WeakMap<PresentedNpcPose, Map<NpcPartTopology, { xyz: Float32Array; matrices: Float32Array<ArrayBuffer> }>>();
  private readonly reads = new AbortController();
  protected closed = false;

  constructor(private readonly io: FractureAssetIO,
    protected readonly present: (identity: NpcPartIdentity) => PresentedNpcPose | null) {}

  start(runtime: RuntimeSession): void {
    runtime.bindNpcPartSurfaces(this);
    const pending = new Map<string, Promise<NpcPartAsset>>();
    for (const { nodeId, liveFracture } of runtime.desc.spawns) {
      if (!liveFracture) continue;
      const { profile, chunkId } = liveFracture;
      const key = `${profile.path}\n${profile.guid}\n${chunkId}`;
      let load = pending.get(key);
      if (!load) {
        load = this.load(liveFracture);
        pending.set(key, load);
      }
      void load.then(asset => {
        if (!this.closed) this.assets.set(nodeId, asset);
      }).catch(error => {
        if (!this.closed) console.warn('[npc-part]', nodeId, String(error));
      });
    }
  }

  protected load(config: LiveFractureConfig): Promise<NpcPartAsset> {
    const { signal } = this.reads;
    return readAcceptedNpcPart(config.profile, config.chunkId, {
      readText: path => this.io.readText(path, signal),
      readBinary: path => this.io.readBinary(path, signal),
    });
  }

  dispose(runtime: RuntimeSession): void {
    this.closed = true;
    this.reads.abort();
    runtime.bindNpcPartSurfaces(null);
    this.assets.clear();
  }

  protected surface(actor: ActorMesh, asset: NpcPartAsset): NpcPartTopology | null {
    let topology = this.topology.get(actor);
    if (!topology) {
      topology = new Map();
      this.topology.set(actor, topology);
    }
    if (!topology.has(asset)) {
      try { topology.set(asset, bindNpcPart(actor, asset)); }
      catch (error) {
        topology.set(asset, null);
        console.warn('[npc-part]', actor.characterId, String(error));
      }
    }
    return topology.get(asset) ?? null;
  }

  protected asset(source: NodeId): NpcPartAsset | undefined { return this.assets.get(source); }

  protected poseGeometry(pose: PresentedNpcPose, surface: NpcPartTopology) {
    let cached = this.positions.get(pose);
    if (!cached) this.positions.set(pose, cached = new Map());
    let result = cached.get(surface);
    if (!result) {
      const matrices = readPalettePose(pose.actor.palette, pose.poseIndex, pose.from, pose.weight);
      if (!matrices) return undefined;
      const xyz = posedSkinPositions(surface.geometry.mesh, matrices);
      if (xyz.some(v => !Number.isFinite(v))) return undefined;
      result = { xyz, matrices };
      cached.set(surface, result);
    }
    return result;
  }

  trace(identity: NpcPartIdentity, source: NodeId, from: WeaponPoint, direction: WeaponPoint,
    limit: number, capsuleHit: number | null, detached: boolean): { distance: number; part?: string } | null | undefined {
    const asset = this.asset(source), pose = this.present(identity);
    if (!asset || !pose) return undefined;
    const surface = this.surface(pose.actor, asset);
    if (!surface) return undefined;
    const origin = toPoseSpace(pose, from), ray = toPoseSpace(pose, direction, true);
    if (capsuleHit === null || capsuleHit >= limit) {
      const t = rayAabb(...origin, ...ray, surface.bounds.min, surface.bounds.max);
      if (t < 0 || t >= limit) return null;
    }
    const sampled = this.poseGeometry(pose, surface);
    if (!sampled) return undefined;
    let body = nearestTriangleHit(sampled.xyz, surface.body, origin, ray, limit);
    if (detached) body = nearestTriangleHit(sampled.xyz, surface.geometry.stump, origin, ray, body ?? limit) ?? body;
    const part = detached ? null : nearestTriangleHit(sampled.xyz, surface.part, origin, ray, body ?? limit);
    if (part !== null) return { distance: part, part: asset.chunk.chunkId };
    return body === null ? null : { distance: body };
  }
}
