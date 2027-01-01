import { composeQuat, quatAxisAngle, quatMul, type Quat, type Vec3 } from '@aether/core';
import { DYNAMIC_INSTANCE_FLOATS, DYNAMIC_PART_MASK, RIGID_INSTANCE_FLOATS, type CoreDynamicBatch, type RendererCore, type SnapshotDrawSlot } from '@aether/render';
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
type Frame = { batch: CoreDynamicBatch; tick: number; epoch: number; parts: LoosePart[] };
type ReadyPart = {
  asset: NpcPartAsset;
  topology: NpcPartTopology;
  body: ActorGeometry;
  buffers: [CoreDynamicBatch, CoreDynamicBatch];
  preloadStarted: boolean;
  slots: [SnapshotDrawSlot, SnapshotDrawSlot] | null;
  front: Frame | null;
  previous: Frame | null;
  staged: Frame | null;
  launch: Frame | null;
  attemptedTick: number;
  attemptedEpoch: number;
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
  confirmed = false;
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
  private readonly presenting = new Set<LoosePart>();
  private epoch = 0;

  constructor(io: FractureAssetIO, present: (identity: NpcPartIdentity) => PresentedNpcPose | null,
    private readonly core: Pick<RendererCore, 'hasSnapshotMaterial' | 'preloadDynamicGeometry' | 'preloadSnapshotDraw' | 'releaseDynamicOwner'>,
    private readonly runtime: RuntimeSession, fixed?: typeof present) { super(io, present, fixed); }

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
    this.ready.set(actor, { asset, topology, body, buffers, preloadStarted: false, slots: null,
      front: null, previous: null, staged: null, launch: null, attemptedTick: -1, attemptedEpoch: -1 });
  }

  private preload(actor: ActorMesh, part: ReadyPart): void {
    const { buffers } = part;
    const owner = buffers[0].owner!;
    part.preloadStarted = true;
    void (async () => {
      try {
        if (await this.core.preloadDynamicGeometry(buffers[0]) && !this.closed) {
          const [a, b] = await Promise.all(buffers.map(batch => this.core.preloadSnapshotDraw(batch, MAX)));
          if (this.closed) return;
          if (a?.valid() && b?.valid()) {
            part.slots = [a, b];
            return;
          }
        }
        if (!this.closed) console.warn('[npc-part]', actor.characterId, '冻结绘制预载失败，保留完整前臂');
      } catch (error) {
        if (!this.closed) console.warn('[npc-part]', actor.characterId, String(error));
      }
      if (!this.closed) this.core.releaseDynamicOwner(owner);
    })();
  }

  body(actor: ActorMesh): ActorGeometry | null {
    if (!this.ready.has(actor)) {
      const asset = [...this.assets.values()].find(a => a.profile.npc?.actorId === actor.characterId);
      if (asset) this.preflight(actor, asset);
    }
    // Once available, keep the partition usable for already detached bodies,
    // even if later loss of a replay slot prevents any more detachments.
    const ready = this.ready.get(actor);
    if (ready && !ready.preloadStarted && this.core.hasSnapshotMaterial(ready.buffers[0])) this.preload(actor, ready);
    return ready?.slots ? ready.body : null;
  }

  isPresenting(identity: NpcPartIdentity): boolean {
    const { runId, id, generation } = identity;
    for (const { identity: part } of this.presenting) {
      if (part.runId === runId && part.id === id && part.generation === generation) return true;
    }
    return false;
  }

  protected override surface(actor: ActorMesh, asset: NpcPartAsset): NpcPartTopology | null {
    const ready = this.ready.get(actor);
    return ready?.asset === asset ? ready.topology : null;
  }

  detach(identity: NpcPartIdentity, source: NodeId, config: LiveFractureConfig, shot: Shot, settle: Settle): boolean {
    const pose = this.present(identity);
    if (!pose || this.loose.length >= MAX) return false;
    const ready = this.ready.get(pose.actor);
    if (!ready?.slots?.every(slot => slot.valid()) || ready.launch || ready.asset !== this.asset(source) ||
      ready.asset.chunk.chunkId !== config.chunkId) return false;
    const sample = this.poseGeometry(pose, ready.topology);
    if (!sample) return false;
    const part = new LoosePart(ready, sample, pose, shot, this.runtime.fixedStep,
      (x, z, y, fallback) => this.runtime.debrisFloor(x, z, y, fallback), identity, settle);
    this.loose.push(part);
    this.epoch++;
    return true;
  }

  private cancelUnconfirmed(parts: LoosePart[]): void {
    const cancelled = new Set(parts.filter(p => !p.confirmed));
    if (!cancelled.size) return;
    for (const part of cancelled) {
      this.presenting.delete(part);
      part.settle('cancelled');
    }
    this.loose = this.loose.filter(part => !cancelled.has(part));
  }

  /** A failed launch can reopen a provisional part. A confirmed part only loses its visual. */
  checkDraws(): void {
    for (const ready of this.ready.values()) {
      if (ready?.front && !ready.front.batch.prepared?.valid()) ready.front.batch.onPreparedFailure?.();
    }
  }

  private living(part: LoosePart): boolean {
    const { runId, id, generation } = part.identity, { table } = this.runtime;
    return this.runtime.runId === runId && table.isAlive(id) && table.generation[id] === generation;
  }

  private stage(ready: ReadyPart, parts: LoosePart[], tick: number, step: number): void {
    ready.attemptedTick = tick;
    ready.attemptedEpoch = this.epoch;
    const index = ready.front?.batch.instanceSlot === 0 || (!ready.front && !ready.slots![0].valid()) ? 1 : 0;
    const batch = ready.buffers[index], slot = ready.slots![index];
    if (!slot.valid()) {
      this.cancelUnconfirmed(parts);
      return;
    }
    // Writing this slot replaces any prior visual it held.
    if (ready.previous?.batch === batch) ready.previous = null;
    batch.count = parts.length;
    parts.forEach((part, i) => part.write(batch, i, tick, step, true));
    batch.poseTransitions!.revision = this.epoch;
    const receipt = slot.upload(batch);
    if (!receipt) {
      this.cancelUnconfirmed(parts);
      return;
    }
    const frame: Frame = { batch, tick, epoch: this.epoch, parts };
    ready.staged = frame;
    batch.prepared = {
      ...slot,
      valid: () => slot.valid() && parts.every(p => p.confirmed || (this.runtime.tick <= p.endTick && this.living(p))),
    };
    batch.onPreparedEncoded = () => {
      for (const part of parts) if (part.firstTick === null) this.presenting.add(part);
    };
    batch.onPreparedSubmitted = () => {
      ready.previous = ready.front;
      ready.front = frame;
      ready.staged = null;
      delete batch.onPreparedEncoded;
      delete batch.onPreparedSubmitted;
      const launching = parts.filter(p => !p.confirmed);
      if (!launching.length) return;
      for (const part of launching) {
        if (part.settle('provisional')) part.firstTick = this.runtime.tick;
      }
      // Retain both the visible launch slot and the last good fallback while
      // the receipt for this particular upload is pending.
      ready.launch = frame;
      void receipt.then(valid => {
        if (this.closed || ready.launch !== frame) return;
        if (!valid || !batch.prepared?.valid()) {
          batch.onPreparedFailure?.();
          return;
        }
        for (const part of launching) {
          this.presenting.delete(part);
          part.confirmed = part.firstTick !== null && part.settle('confirmed');
        }
        ready.launch = null;
        if (launching.some(p => !p.confirmed)) batch.onPreparedFailure?.();
      });
    };
    batch.onPreparedFailure = () => {
      this.cancelUnconfirmed(parts);
      if (ready.launch === frame) ready.launch = null;
      if (ready.staged === frame) ready.staged = null;
      if (ready.front === frame) {
        ready.front = ready.previous;
        ready.previous = null;
      }
      return this.front(ready);
    };
  }

  private front(ready: ReadyPart): CoreDynamicBatch | undefined {
    const front = ready.front;
    if (front?.batch.prepared?.valid() && front.parts.every(p => this.runtime.tick <= p.endTick)) return front.batch;
    ready.front = null;
    return undefined;
  }

  batches(): CoreDynamicBatch[] {
    this.checkDraws();
    const { tick, fixedStep } = this.runtime;
    this.cancelUnconfirmed(this.loose.filter(p => tick > p.endTick || !this.living(p)));
    const active = this.loose.filter(p => tick <= p.endTick);
    if (active.length !== this.loose.length) { this.loose = active; this.epoch++; }
    const out: CoreDynamicBatch[] = [];
    for (const ready of this.ready.values()) {
      if (!ready?.slots) continue;
      const parts = this.loose.filter(p => p.ready === ready);
      if (!parts.length) { ready.front = ready.previous = ready.staged = ready.launch = null; continue; }
      this.front(ready);
      if (!ready.staged && !ready.launch && (ready.attemptedTick !== tick || ready.attemptedEpoch !== this.epoch)) {
        this.stage(ready, parts, tick, fixedStep);
      }
      const batch = ready.staged?.batch ?? this.front(ready);
      if (batch) out.push(batch);
    }
    return out;
  }

  override dispose(runtime: RuntimeSession): void {
    super.dispose(runtime);
    for (const owner of this.owners) this.core.releaseDynamicOwner(owner);
    this.owners.clear();
    this.ready.clear();
    this.presenting.clear();
    this.loose = [];
  }
}
