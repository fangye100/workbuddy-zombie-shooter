import { composeQuat, quatAxisAngle, quatMul, type Quat, type Vec3 } from '@aether/core';
import { DYNAMIC_INSTANCE_FLOATS, DYNAMIC_PART_MASK, RIGID_INSTANCE_FLOATS, type CoreDynamicBatch, type RendererCore } from '@aether/render';
import { NPC_PART_REPLAY_BUDGET, type LiveFractureConfig, type NodeId, type NpcPartReplay } from '@aether/scene';
import type { FractureAssetIO, WeaponPoint } from '@aether/runtime';
import type { NpcPartIdentity, NpcPartSurfacePort, RuntimeSession } from '@aether/zombie-game';
import type { ActorMesh } from './runtime-actors';
import type { PresentedNpcPose } from './runtime-bridge';
import { NpcPartSurfaces, type NpcPartAsset, type NpcPartTopology } from './npc-part-surfaces';

const OWNER = 'npc-part-live';
const MAX = NPC_PART_REPLAY_BUDGET.active;
type Shot = Parameters<NonNullable<NpcPartSurfacePort['detach']>>[3];
type Sample = { xyz: Float32Array; matrices: Float32Array<ArrayBuffer> };
type Floor = (x: number, z: number, fromY: number, fallback: number) => number;
type ActorGeometry = Pick<CoreDynamicBatch, 'vertices' | 'indices' | 'skin' | 'indexCount' | 'detachedBounds' | 'geometryKey'>;
type ReadyPart = {
  asset: NpcPartAsset;
  topology: NpcPartTopology;
  body: ActorGeometry;
  loose: CoreDynamicBatch;
  seenEpoch: number;
};

function transform(m: Float32Array, p: Vec3): WeaponPoint {
  return [0, 1, 2].map(a => m[a]! * p[0] + m[a + 4]! * p[1] + m[a + 8]! * p[2]) as WeaponPoint;
}
function sampleReplay(replay: NpcPartReplay, frame: number): { offset: Vec3; rotation: Quat } {
  const i = Math.min(replay.frames.length - 1, Math.floor(frame)), f = frame - i;
  const a = replay.frames[i]!, b = replay.frames[Math.min(replay.frames.length - 1, i + 1)]!;
  const offset: Vec3 = [0, 1, 2].map(k => a[k]! + (b[k]! - a[k]!) * f) as WeaponPoint;
  const dot = a[3] * b[3] + a[4] * b[4] + a[5] * b[5] + a[6] * b[6];
  const q = [3, 4, 5, 6].map(k => a[k]! * (1 - f) + b[k]! * f * (dot < 0 ? -1 : 1));
  const unit = Math.hypot(...q);
  return { offset, rotation: q.map(x => x / unit) as unknown as Quat };
}

function boundsFor(xyz: Float32Array, vertices: number[], matrix: Float32Array) {
  const min: WeaponPoint = [Infinity, Infinity, Infinity], max: WeaponPoint = [-Infinity, -Infinity, -Infinity];
  for (const v of vertices) {
    const i = v * 3, x = xyz[i]!, y = xyz[i + 1]!, z = xyz[i + 2]!;
    for (let a = 0; a < 3; a++) {
      const p = matrix[a]! * x + matrix[a + 4]! * y + matrix[a + 8]! * z;
      min[a] = Math.min(min[a]!, p);
      max[a] = Math.max(max[a]!, p);
    }
  }
  return { min, max };
}

/** One shared physical bake, retargeted to the shot yaw and the original skin sample. */
class LoosePart {
  private readonly replay: NpcPartReplay;
  private readonly root: Quat;
  private readonly heading: Quat;
  private readonly reverseHeading: Quat;
  private readonly headingMatrix = new Float32Array(16);
  private readonly matrix = new Float32Array(16);
  private readonly pivot: WeaponPoint;
  private readonly start: WeaponPoint;
  private readonly floorY: number;
  private readonly heightCorrection: number;
  private firstTick: number | null = null;
  readonly endTick: number;

  constructor(readonly ready: ReadyPart, readonly sample: Sample, readonly pose: PresentedNpcPose, shot: Shot,
    step: number, floor: Floor) {
    this.replay = ready.asset.profile.liveReplay!;
    this.endTick = shot.tick + Math.ceil(Math.max(ready.asset.profile.playback.lifetimeSec,
      (this.replay.frames.length - 1) / this.replay.fps + 0.5) / step);
    const heading = Math.atan2(shot.origin[2] - shot.contact[2], shot.contact[0] - shot.origin[0]);
    this.root = quatAxisAngle([0, 1, 0], pose.yaw);
    this.heading = quatAxisAngle([0, 1, 0], heading);
    this.reverseHeading = quatAxisAngle([0, 1, 0], -heading);
    composeQuat(this.headingMatrix, 0, 0, 0, this.heading, 1);
    composeQuat(this.matrix, 0, 0, 0, [0, 0, 0, 1], 1);
    const local = boundsFor(sample.xyz, ready.topology.geometry.looseVertices, this.matrix);
    this.pivot = local.min.map((v, i) => (v + local.max[i]!) / 2) as WeaponPoint;
    composeQuat(this.matrix, 0, 0, 0, this.root, 1);
    this.start = transform(this.matrix, this.pivot).map((v, i) => v + pose.position[i]!) as WeaponPoint;
    const last = this.replay.frames.length - 1;
    const final = this.coordinates(last);
    const foot = pose.position[1] - pose.actor.feetOffset;
    this.floorY = floor(final.x, final.z, Math.max(this.start[1], shot.floorY + 0.5), foot);
    this.heightCorrection = this.floorY - (final.y + final.min[1]);
  }

  private coordinates(frame: number) {
    const { offset, rotation } = sampleReplay(this.replay, frame);
    const q = quatMul(quatMul(quatMul(this.heading, rotation), this.reverseHeading), this.root);
    composeQuat(this.matrix, 0, 0, 0, q, 1);
    const shift = transform(this.headingMatrix, offset), center = transform(this.matrix, this.pivot);
    const { min, max } = boundsFor(this.sample.xyz, this.ready.topology.geometry.looseVertices, this.matrix);
    return { x: this.start[0] + shift[0] - center[0], y: this.start[1] + shift[1] - center[1],
      z: this.start[2] + shift[2] - center[2], min, max };
  }

  write(batch: CoreDynamicBatch, index: number, tick: number, step: number, copyPose: boolean): void {
    this.firstTick ??= tick;
    const last = this.replay.frames.length - 1;
    const frame = Math.min(last, (tick - this.firstTick) * step * this.replay.fps);
    const { min, max, x, z, y } = this.coordinates(frame);
    const t = Math.min(1, frame / this.replay.contactFrame);
    const settledY = y + this.heightCorrection * t * t * (3 - 2 * t);
    const translatedY = frame === 0 ? this.pose.position[1] : Math.max(settledY, this.floorY - min[1]);
    const o = index * DYNAMIC_INSTANCE_FLOATS;
    const actor = this.pose.actor;
    const tint = actor.albedo ? 1 : 0.6;
    batch.instances.set([x, translatedY, z, 0, 1, 1, 1, 0, tint, tint, tint, 0, 0, 0, 3 | DYNAMIC_PART_MASK,
      actor.palette.jointCount, 0, index * actor.palette.jointCount, 0, 0], o);
    const r = index * RIGID_INSTANCE_FLOATS, m = this.matrix;
    batch.rigid!.set([m[0]!, m[1]!, m[2]!, 1, m[4]!, m[5]!, m[6]!, 0, m[8]!, m[9]!, m[10]!, 0], r);
    batch.contactBoxes!.set([x + (min[0] + max[0]) / 2, this.floorY, z + (min[2] + max[2]) / 2, 0,
      (max[0] - min[0]) / 2, (max[2] - min[2]) / 2], index * 6);
    if (copyPose) batch.poseTransitions!.data.set(this.sample.matrices, index * this.sample.matrices.length);
  }
}

export class NpcPartPlayback extends NpcPartSurfaces {
  private readonly ready = new Map<ActorMesh, ReadyPart | null>();
  private readonly owners = new Set<string>();
  private loose: LoosePart[] = [];
  private epoch = 0;

  constructor(io: FractureAssetIO, present: (identity: NpcPartIdentity) => PresentedNpcPose | null,
    private readonly core: Pick<RendererCore, 'preloadDynamicGeometry' | 'releaseDynamicOwner'>,
    private readonly runtime: RuntimeSession) { super(io, present); }

  protected override async load(config: LiveFractureConfig): Promise<NpcPartAsset> {
    const asset = await super.load(config);
    if (asset.profile.liveReplay?.chunkId !== config.chunkId) throw new Error('部位缺少匹配的离线轨迹');
    return asset;
  }

  private preflight(actor: ActorMesh, asset: NpcPartAsset): void {
    this.ready.set(actor, null);
    const topology = super.surface(actor, asset);
    if (!topology) return;
    const { mesh, bodyCount, looseStart, detachedBounds } = topology.geometry;
    const owner = `${OWNER}:${actor.meshId}`;
    this.owners.add(owner);
    const shared = { geometryKey: owner + ':geometry', vertices: mesh.vertices, indices: mesh.indices,
      skin: { joints: mesh.joints, weights: mesh.weights } };
    const body = { ...shared, indexCount: bodyCount, detachedBounds };
    const loose: CoreDynamicBatch = { ...shared, owner, instanceSlot: 0, meshId: owner + ':loose', textureKey: actor.meshId,
      albedo: actor.albedo ?? null, outline: true, count: 0, indexStart: looseStart,
      instances: new Float32Array(MAX * DYNAMIC_INSTANCE_FLOATS), rigid: new Float32Array(MAX * RIGID_INSTANCE_FLOATS),
      poseTransitions: { data: new Float32Array(MAX * actor.palette.jointCount * 16), revision: 0 },
      contactBoxes: new Float32Array(MAX * 6) };
    void this.core.preloadDynamicGeometry(loose, { owner, count: MAX, poseBytes: loose.poseTransitions!.data.byteLength })
      .then(ok => {
        if (this.closed) return;
        if (ok) this.ready.set(actor, { asset, topology, body, loose, seenEpoch: -1 });
        else {
          this.core.releaseDynamicOwner(owner);
          console.warn('[npc-part]', actor.characterId, '共享几何预载失败，使用原外观与胶囊命中');
        }
      }).catch(error => {
        if (this.closed) return;
        this.core.releaseDynamicOwner(owner);
        console.warn('[npc-part]', actor.characterId, String(error));
      });
  }

  body(actor: ActorMesh): ActorGeometry | null {
    if (!this.ready.has(actor)) {
      const asset = [...this.assets.values()].find(a => a.profile.npc?.actorId === actor.characterId);
      if (asset) this.preflight(actor, asset);
    }
    return this.ready.get(actor)?.body ?? null;
  }

  protected override surface(actor: ActorMesh, asset: NpcPartAsset): NpcPartTopology | null {
    const ready = this.ready.get(actor);
    return ready?.asset === asset ? ready.topology : null;
  }

  detach(identity: NpcPartIdentity, source: NodeId, config: LiveFractureConfig, shot: Shot): boolean {
    const pose = this.present(identity);
    if (!pose || this.loose.length >= MAX) return false;
    const ready = this.ready.get(pose.actor);
    if (!ready || ready.asset !== this.asset(source) || ready.asset.chunk.chunkId !== config.chunkId) return false;
    const sample = this.poseGeometry(pose, ready.topology);
    if (!sample) return false;
    const part = new LoosePart(ready, sample, pose, shot, this.runtime.fixedStep,
      (x, z, y, fallback) => this.runtime.debrisFloor(x, z, y, fallback));
    this.loose.push(part);
    this.epoch++;
    return true;
  }

  batches(): CoreDynamicBatch[] {
    const { tick, fixedStep } = this.runtime;
    const added = this.loose.filter(p => tick <= p.endTick);
    if (added.length !== this.loose.length) { this.loose = added; this.epoch++; }
    const ready = new Set<ReadyPart>();
    for (const part of this.loose) ready.add(part.ready);
    for (const asset of ready) asset.loose.count = 0;
    for (const part of this.loose) {
      const { loose, seenEpoch } = part.ready;
      part.write(loose, loose.count++, tick, fixedStep, seenEpoch !== this.epoch);
    }
    for (const asset of ready) {
      asset.loose.poseTransitions!.revision = this.epoch;
      asset.seenEpoch = this.epoch;
    }
    return [...ready].map(r => r.loose);
  }

  override dispose(runtime: RuntimeSession): void {
    super.dispose(runtime);
    for (const owner of this.owners) this.core.releaseDynamicOwner(owner);
    this.owners.clear();
    this.ready.clear();
    this.loose = [];
  }
}
