import type { NodeId } from '@aether/scene';
import type { WeaponActor, WeaponDamageFacts, WeaponPoint } from '@aether/runtime';
import type { SpawnDesc } from './loader';

export interface NpcPartIdentity { runId: number; id: number; generation: number }
type LivePart = NonNullable<SpawnDesc['liveFracture']>;
type TraceHit = { distance: number; part?: string };
type PartPhase = 'pending' | 'provisional' | 'confirmed';

/** The host supplies geometry for one already presented pose. undefined keeps the capsule path. */
export interface NpcPartSurfacePort {
  trace(identity: NpcPartIdentity, source: NodeId, from: WeaponPoint, direction: WeaponPoint,
    limit: number, capsuleHit: number | null, detached: boolean): TraceHit | null | undefined;
  /** Present the part provisionally, then resolve the first upload. Only confirmation affects death. */
  detach?(identity: NpcPartIdentity, source: NodeId, config: LivePart,
    shot: { tick: number; floorY: number; origin: WeaponPoint; contact: WeaponPoint },
    settle: (phase: Exclude<PartPhase, 'pending'> | 'cancelled') => boolean): boolean;
}

export class NpcPartCombat {
  private readonly config = new Map<NodeId, LivePart>();
  private readonly detached = new Map<number, { generation: number; part: string; phase: PartPhase }>();
  port: NpcPartSurfacePort | null = null;

  constructor(spawns: readonly SpawnDesc[]) {
    for (const { nodeId, liveFracture } of spawns) if (liveFracture) this.config.set(nodeId, liveFracture);
  }

  part(id: number, generation: number): string | undefined {
    if (this.detached.size === 0) return undefined;
    const state = this.detached.get(id);
    return state?.generation === generation && state.phase === 'confirmed' ? state.part : undefined;
  }

  trace(runId: number, actor: WeaponActor, source: NodeId | null, from: WeaponPoint, direction: WeaponPoint,
    limit: number, capsuleHit: number | null): TraceHit | null | undefined {
    if (!this.port || source === null || !this.config.has(source)) return undefined;
    const { id, generation } = actor;
    const state = this.detached.get(id);
    return this.port.trace({ runId, id, generation }, source, from, direction,
      limit, capsuleHit, state?.generation === generation && state.phase !== 'pending');
  }

  hit(identity: NpcPartIdentity, source: NodeId | null, facts: WeaponDamageFacts, survives: boolean,
    tick: number, floorY: number, confirm: (part: string) => void): { hitPart?: string; detachedPart?: string } {
    if (source === null || !facts.part || !facts.origin || !facts.contact) return {};
    const config = this.config.get(source);
    if (config?.chunkId !== facts.part || this.part(identity.id, identity.generation) !== undefined) return {};
    const hit = { hitPart: facts.part };
    const port = this.port;
    if (!survives || !port?.detach || this.detached.has(identity.id)) return hit;
    const state = { generation: identity.generation, part: facts.part, phase: 'pending' as PartPhase };
    this.detached.set(identity.id, state);
    const queued = port.detach(identity, source, config,
      { tick, floorY, origin: [...facts.origin], contact: [...facts.contact] }, phase => {
        if (this.detached.get(identity.id) !== state || this.port !== port) return false;
        if (state.phase === 'confirmed') return phase === 'confirmed';
        if (phase === 'cancelled') {
          this.detached.delete(identity.id);
          return true;
        }
        if (phase === 'confirmed' && state.phase !== 'provisional') return false;
        state.phase = phase;
        if (phase === 'confirmed') confirm(state.part);
        return true;
      });
    if (!queued) this.detached.delete(identity.id);
    return queued && state.phase === 'confirmed' ? { ...hit, detachedPart: state.part } : hit;
  }

  retire(id: number): void { this.detached.delete(id); }
  reset(): void { this.detached.clear(); }
}
