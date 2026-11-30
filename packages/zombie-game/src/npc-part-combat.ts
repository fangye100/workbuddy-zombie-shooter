import type { NodeId } from '@aether/scene';
import type { WeaponActor, WeaponDamageFacts, WeaponPoint } from '@aether/runtime';
import type { SpawnDesc } from './loader';

export interface NpcPartIdentity { runId: number; id: number; generation: number }
type LivePart = NonNullable<SpawnDesc['liveFracture']>;
type TraceHit = { distance: number; part?: string };

/** The host supplies geometry for one already presented pose. undefined keeps the capsule path. */
export interface NpcPartSurfacePort {
  trace(identity: NpcPartIdentity, source: NodeId, from: WeaponPoint, direction: WeaponPoint,
    limit: number, capsuleHit: number | null, detached: boolean): TraceHit | null | undefined;
  /** Stage presentation for this exact sample. Only validated draws may settle it visible. */
  detach?(identity: NpcPartIdentity, source: NodeId, config: LivePart,
    shot: { tick: number; floorY: number; origin: WeaponPoint; contact: WeaponPoint },
    settle: (visible: boolean) => boolean): boolean;
}

export class NpcPartCombat {
  private readonly config = new Map<NodeId, LivePart>();
  private readonly detached = new Map<number, { generation: number; part: string; visible: boolean }>();
  port: NpcPartSurfacePort | null = null;

  constructor(spawns: readonly SpawnDesc[]) {
    for (const { nodeId, liveFracture } of spawns) if (liveFracture) this.config.set(nodeId, liveFracture);
  }

  part(id: number, generation: number): string | undefined {
    const state = this.detached.get(id);
    return state?.generation === generation && state.visible ? state.part : undefined;
  }

  trace(runId: number, actor: WeaponActor, source: NodeId | null, from: WeaponPoint, direction: WeaponPoint,
    limit: number, capsuleHit: number | null): TraceHit | null | undefined {
    if (!this.port || source === null || !this.config.has(source)) return undefined;
    const { id, generation } = actor;
    return this.port.trace({ runId, id, generation }, source, from, direction,
      limit, capsuleHit, this.part(id, generation) !== undefined);
  }

  hit(identity: NpcPartIdentity, source: NodeId | null, facts: WeaponDamageFacts, survives: boolean,
    tick: number, floorY: number, confirm: (part?: string) => void): { hitPart?: string; detachedPart?: string } {
    if (source === null || !facts.part || !facts.origin || !facts.contact) return {};
    const config = this.config.get(source);
    if (config?.chunkId !== facts.part || this.part(identity.id, identity.generation) !== undefined) return {};
    const hit = { hitPart: facts.part };
    const port = this.port;
    if (!survives || !port?.detach || this.detached.has(identity.id)) return hit;
    const state = { generation: identity.generation, part: facts.part, visible: false };
    this.detached.set(identity.id, state);
    const queued = port.detach(identity, source, config,
      { tick, floorY, origin: [...facts.origin], contact: [...facts.contact] }, (visible) => {
        if (this.detached.get(identity.id) !== state || this.port !== port) return false;
        if (!visible) {
          this.detached.delete(identity.id);
          if (state.visible) confirm();
        }
        else if (!state.visible) { state.visible = true; confirm(state.part); }
        return true;
      });
    if (!queued) this.detached.delete(identity.id);
    return queued && state.visible ? { ...hit, detachedPart: state.part } : hit;
  }

  retire(id: number): void { this.detached.delete(id); }
  reset(): void { this.detached.clear(); }
}
