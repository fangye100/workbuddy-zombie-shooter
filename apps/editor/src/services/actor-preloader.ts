import type { SceneDocument } from '@aether/scene';

interface Library {
  preload(id: string): Promise<boolean>;
  resetFailure(id: string): void;
  get(id: string): unknown;
}

/** Runtime demand, not the asset catalog, owns the Play preload set. Future waves
 * are included; debug/script-created entities can request an additional actor.
 */
export function sceneActorIds(doc: SceneDocument): string[] {
  return [...new Set(doc.nodes.flatMap(node => node.components.flatMap(c =>
    c.kind === 'SpawnPoint' && c.enabled && c.count > 0 ? [c.characterId] : [])))];
}

export class ActorPreloader {
  private generation = 0;
  private active = false;
  private pending = new Set<string>();
  private requested = new Set<string>();
  private readyGeneration = -1;
  private running = 0;
  private finish: ((active: boolean) => void) | null = null;
  constructor(private readonly library: Library, private readonly ready: Promise<unknown>,
    private readonly changed: () => void, private readonly failed: (error: unknown) => void) {}
  get preparing(): boolean { return this.finish !== null; }

  start(doc: SceneDocument): void {
    void this.startQueue(sceneActorIds(doc));
  }

  /** Null means the launching scene no longer owns this queue. An empty list means all actors are assembled. */
  async prepareOriginal(doc: SceneDocument): Promise<string[] | null> {
    const ids = sceneActorIds(doc);
    const settled = this.startQueue(ids);
    const generation = this.generation;
    if (!await settled || generation !== this.generation) return null;
    return ids.filter(id => !this.library.get(id));
  }

  private startQueue(ids: readonly string[]): Promise<boolean> {
    this.stop(); this.active = true;
    for (const id of ids) this.request(id);
    const generation = this.generation;
    const settled = new Promise<boolean>(resolve => { this.finish = resolve; });
    void this.ready.then(() => {
      if (!this.active || generation !== this.generation) return;
      this.readyGeneration = generation;
      this.fill(generation);
    }, error => {
      if (!this.active || generation !== this.generation) return;
      this.stop();
      this.failed(error);
    });
    return settled;
  }
  stop(): void {
    this.generation++; this.active = false; this.pending.clear(); this.requested.clear(); this.running = 0;
    this.finish?.(false);
    this.finish = null;
  }
  request(id: string): void {
    if (!this.active || this.requested.has(id)) return;
    this.requested.add(id); this.pending.add(id);
    if (this.readyGeneration === this.generation) this.fill(this.generation);
  }
  private fill(generation:number): void {
    while (this.active && generation===this.generation && this.running<3 && this.pending.size) {
      const id=this.pending.values().next().value!;
      this.pending.delete(id);this.running++;
      void this.load(id,generation);
    }
    if (this.active && generation===this.generation && this.running===0 && this.pending.size===0) {
      this.finish?.(true);
      this.finish = null;
    }
  }
  private async load(id:string,generation:number): Promise<void> {
    try {
      const changed=await this.library.preload(id);
      if (generation!==this.generation || !this.active) {
        // 同角色可能已在新一轮失败，旧请求不能清除新一轮的诊断。
        if (!this.requested.has(id)) this.library.resetFailure(id);
      } else if (changed) this.changed();
    } catch (error) { if (this.active && generation===this.generation) this.failed(error); }
    finally { if (generation===this.generation) { this.running--; this.fill(generation); } }
  }
}
