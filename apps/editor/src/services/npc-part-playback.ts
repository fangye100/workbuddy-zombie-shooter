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
type Settle = Parameters<NonNullable<NpcPartSurfacePort['detach']>>[4];
type Sample = { xyz: Float32Array; matrices: Float32Array<ArrayBuffer> };
type Floor = (x: number, z: number, fromY: number, fallback: number) => number;
type ActorGeometry = Pick<CoreDynamicBatch, 'vertices' | 'indices' | 'skin' | 'indexCount' | 'detachedBounds' | 'geometryKey'>;
type ReadyPart = {
  asset: NpcPartAsset;
  topology: NpcPartTopology;
  body: ActorGeometry;
  buffers: [CoreDynamicBatch, CoreDynamicBatch];
  front: { batch: CoreDynamicBatch; tick: number; epoch: number } | null;
  pending: object | null;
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
  firstTick: number | null = null;
  readonly endTick: number;

  constructor(readonly ready: ReadyPart, readonly sample: Sample, readonly pose: PresentedNpcPose, shot: Shot,
    step: number, floor: Floor, readonly identity: NpcPartIdentity, readonly settle: Settle) {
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
    const last = this.replay.frames.length - 1;
    const frame = this.firstTick === null ? 0 : Math.min(last, (tick - this.firstTick) * step * this.replay.fps);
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
    private readonly core: Pick<RendererCore, 'preloadDynamicGeometry' | 'prepareSnapshotDraw' | 'releaseDynamicOwner'>,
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
    // Body uses the default mesh: key. Reset retains this shared actor texture,
    // while Stop releases it with all actor materials via releaseDynamicResources.
    const buffer = (instanceSlot: number): CoreDynamicBatch => ({ ...shared, owner, instanceSlot, meshId: owner + ':loose',
      textureKey: 'mesh:' + actor.meshId,
      albedo: actor.albedo ?? null, outline: true, count: 0, indexStart: looseStart,
      instances: new Float32Array(MAX * DYNAMIC_INSTANCE_FLOATS), rigid: new Float32Array(MAX * RIGID_INSTANCE_FLOATS),
      poseTransitions: { data: new Float32Array(MAX * actor.palette.jointCount * 16), revision: 0 },
      contactBoxes: new Float32Array(MAX * 6) });
    const buffers: ReadyPart['buffers'] = [buffer(0), buffer(1)];
    void this.core.preloadDynamicGeometry(buffers[0])
      .then(ok => {
        if (this.closed) return;
        if (ok) this.ready.set(actor, { asset, topology, body, buffers, front: null, pending: null });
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

  detach(identity: NpcPartIdentity, source: NodeId, config: LiveFractureConfig, shot: Shot, settle: Settle): boolean {
    const pose = this.present(identity);
    if (!pose || this.loose.length >= MAX) return false;
    const ready = this.ready.get(pose.actor);
    if (!ready || ready.asset !== this.asset(source) || ready.asset.chunk.chunkId !== config.chunkId) return false;
    const sample = this.poseGeometry(pose, ready.topology);
    if (!sample) return false;
    const part = new LoosePart(ready, sample, pose, shot, this.runtime.fixedStep,
      (x, z, y, fallback) => this.runtime.debrisFloor(x, z, y, fallback), identity, settle);
    this.loose.push(part);
    this.epoch++;
    return true;
  }

  private fail(ready: ReadyPart): void {
    if (ready.front) ready.front.batch.count = 0;
    ready.front = null;
    ready.pending = null;
    this.loose = this.loose.filter(part => {
      if (part.ready !== ready) return true;
      part.settle(false);
      return false;
    });
    this.epoch++;
  }

  /** Called before any fixed step; a missing GPU lease restores collision immediately. */
  checkDraws(): void {
    for (const ready of this.ready.values()) {
      if (ready?.front && !ready.front.batch.prepared?.valid()) this.fail(ready);
    }
  }

  private living(part: LoosePart): boolean {
    const { runId, id, generation } = part.identity, { table } = this.runtime;
    return this.runtime.runId === runId && table.isAlive(id) && table.generation[id] === generation;
  }

  private stage(ready: ReadyPart, parts: LoosePart[], tick: number, step: number): void {
    const batch = ready.buffers[ready.front?.batch.instanceSlot === 0 ? 1 : 0];
    const epoch = this.epoch;
    const request = {};
    ready.pending = request;
    batch.count = parts.length;
    delete batch.prepared;
    parts.forEach((part, i) => part.write(batch, i, tick, step, true));
    batch.poseTransitions!.revision = epoch;
    void this.core.prepareSnapshotDraw(batch).then(prepared => {
      if (this.closed || ready.pending !== request) return;
      ready.pending = null;
      if (!prepared?.valid()) { this.fail(ready); return; }
      // A receiver killed during GPU validation still follows the full death path.
      const retired = new Set(parts.filter(part => part.firstTick === null && !this.living(part)));
      if (retired.size) {
        this.loose = this.loose.filter(part => !retired.has(part));
        this.epoch++;
        return;
      }
      // The validated batch can now enter the formal pass. Mark the exact
      // identities detached only after it encodes successfully, before actor
      // flags and contact shadows are uploaded in that same pass.
      batch.prepared = {
        ...prepared, valid: () => prepared.valid() && parts.every(p => p.firstTick !== null || this.living(p)),
      };
      batch.onPreparedPresented = () => {
        for (const part of parts) {
          if (part.firstTick !== null) continue;
          part.firstTick = this.runtime.tick;
          part.settle(true);
        }
        delete batch.onPreparedPresented;
      };
      batch.onPreparedFailure = () => this.fail(ready);
      ready.front = { batch, tick, epoch };
    }).catch(error => {
      if (this.closed || ready.pending !== request) return;
      this.fail(ready);
      console.warn('[npc-part] 冻结快照提交失败', String(error));
    });
  }

  batches(): CoreDynamicBatch[] {
    this.checkDraws();
    const { tick, fixedStep } = this.runtime;
    const added = this.loose.filter(p => {
      if (tick <= p.endTick) return true;
      if (p.firstTick === null) p.settle(false);
      return false;
    });
    if (added.length !== this.loose.length) { this.loose = added; this.epoch++; }
    const out: CoreDynamicBatch[] = [];
    for (const ready of this.ready.values()) {
      if (!ready) continue;
      const parts = this.loose.filter(p => p.ready === ready);
      if (!parts.length) { ready.front = null; ready.pending = null; continue; }
      if (!ready.pending && (ready.front?.tick !== tick || ready.front?.epoch !== this.epoch)) {
        this.stage(ready, parts, tick, fixedStep);
      }
      if (ready.front) out.push(ready.front.batch);
    }
    return out;
  }

  override dispose(runtime: RuntimeSession): void {
    super.dispose(runtime);
    for (const owner of this.owners) this.core.releaseDynamicOwner(owner);
    this.owners.clear();
    this.ready.clear();
    this.loose = [];
  }
}
