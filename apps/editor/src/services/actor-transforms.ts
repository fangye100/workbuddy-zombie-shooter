import type { RuntimeSession } from '@aether/zombie-game';

export interface ActorTransform { x: number; y: number; z: number; yaw: number }

class TransformSample {
  run = -1;
  tick = -1;
  playerRevision = 0;
  live = new Uint8Array(0);
  generation = new Uint32Array(0);
  x = new Float32Array(0);
  y = new Float32Array(0);
  z = new Float32Array(0);
  yaw = new Float32Array(0);

  copy(runtime: RuntimeSession): void {
    const t = runtime.table;
    if (this.x.length !== t.capacity) {
      this.live = new Uint8Array(t.capacity);
      this.generation = new Uint32Array(t.capacity);
      this.x = new Float32Array(t.capacity);
      this.y = new Float32Array(t.capacity);
      this.z = new Float32Array(t.capacity);
      this.yaw = new Float32Array(t.capacity);
    }
    this.run = runtime.runId; this.tick = runtime.tick; this.playerRevision = runtime.playerTransformRevision;
    this.live.set(t.alive); this.generation.set(t.generation);
    this.x.set(t.posX); this.y.set(t.posY); this.z.set(t.posZ); this.yaw.set(t.yaw);
  }
}

export function actorYawAt(from: number, to: number, weight: number): number {
  const d = to - from;
  const turn = d >= -Math.PI && d <= Math.PI ? d : Math.atan2(Math.sin(d), Math.cos(d));
  return from + turn * weight;
}

/** One presentation segment, from the start of the last completed fixed step to its result. */
export class ActorTransforms {
  private previous = new TransformSample();
  private pending = new TransformSample();
  clear(): void { this.previous.run = -1; }
  beforeTick(runtime: RuntimeSession): void { this.pending.copy(runtime); }
  completedTick(): void {
    const old = this.previous; this.previous = this.pending; this.pending = old;
  }

  hasSegment(runtime: RuntimeSession): boolean {
    return this.previous.run === runtime.runId && this.previous.tick + 1 === runtime.tick;
  }

  write(runtime: RuntimeSession, id: number, generation: number, weight: number, out: ActorTransform): boolean {
    const t = runtime.table;
    if (!t.isAlive(id) || t.generation[id] !== generation) return false;
    const from = this.previous;
    const x = t.posX[id]!, y = t.posY[id]!, z = t.posZ[id]!, yaw = t.yaw[id]!;
    if (weight < 1 && this.hasSegment(runtime) && from.live[id] && from.generation[id] === generation
      && (id !== runtime.playerEntityId || from.playerRevision === runtime.playerTransformRevision)) {
      const px = from.x[id]!, py = from.y[id]!, pz = from.z[id]!;
      out.x = px + (x - px) * weight; out.y = py + (y - py) * weight; out.z = pz + (z - pz) * weight;
      out.yaw = actorYawAt(from.yaw[id]!, yaw, weight);
    } else {
      out.x = x; out.y = y; out.z = z; out.yaw = yaw;
    }
    return true;
  }
}
