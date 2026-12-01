import type { VfxEffectDefinition } from '@aether/scene';
import { VfxEmitters, VfxPool, type VfxAnchor } from '@aether/runtime';
import { advanceSpritePreview, SPRITE_PREVIEW_STEP as STEP, type SpritePreviewPass } from './vfx-sprite-preview';

const KEY = 'particle-workspace';
const MIN_SECONDS = 3;
const CAMERA_ANCHOR: VfxAnchor = {position: [0, .55, 0], direction: [1, .35, 0]};
const FLOOR_ANCHOR: VfxAnchor = {position: [0, .055, 0], direction: [1, 0, 0], normal: [0, 1, 0]};

/** Transport only: local fixed ticks, deterministic reset, one effect at a time. */
export class ParticlePreviewClock {
  private pool = new VfxPool();
  private emitters = new VfxEmitters(this.pool);
  private accumulator = 0;
  tick = 0;
  paused = false;
  loop = true;
  backend: 'cpu' | 'gpu' | null = null;
  diagnostic = '';

  constructor(private readonly pass: SpritePreviewPass, private effect: VfxEffectDefinition, public seed: number) {}

  get endTick(): number {
    // Slow emitters still get at least one birth in a cycle. One-shot sprites use their own lifetime.
    const seconds = this.effect.emission ? Math.max(MIN_SECONDS, 1 / this.effect.emission.rate + this.effect.duration) : this.effect.duration;
    return Math.max(1, Math.ceil(seconds / STEP));
  }

  update(dt: number): boolean {
    if (this.paused) return false;
    this.accumulator += Math.min(dt, .1);
    let advanced = false;
    while (this.accumulator + 1e-9 >= STEP && !this.paused) {
      this.accumulator -= STEP;
      if (this.tick >= this.endTick) {
        if (this.loop) this.reset(this.accumulator);
        else { this.pause(); break; }
      }
      this.advance();
      advanced = true;
    }
    return advanced;
  }

  pause(): void { this.paused = true; this.accumulator = 0; }
  play(): void { if (this.tick >= this.endTick) this.reset(); this.paused = false; }
  replay(seed: number): void { this.seed = seed; this.reset(); this.paused = false; }
  step(): void {
    this.pause();
    if (this.tick >= this.endTick) { if (!this.loop) return; this.reset(); }
    this.advance();
  }

  replaceEffect(effect: VfxEffectDefinition, flush: () => void): void {
    // Replace already-born particles too. Re-evaluate the current tick with the same seed,
    // so paused edits redraw immediately without mixing old and new particle definitions.
    const previous = this.tick;
    this.effect = effect;
    this.reset();
    const target = Math.min(previous, this.endTick);
    while (this.tick < target) {
      this.advance();
      // Submit long catch-up in chunks below the VfxGpuSimulation 240-tick limit.
      if (this.backend === 'gpu' && this.tick % 120 === 0 && this.tick < target) flush();
    }
  }

  private advance(): void {
    const anchor = this.effect.orientation === 'surface' ? FLOOR_ANCHOR : CAMERA_ANCHOR;
    const result = advanceSpritePreview(this.pass, this.pool, this.emitters, KEY, this.effect, anchor, this.tick++, this.seed, true);
    this.backend = result.backend;
    this.diagnostic = result.diagnostic;
  }

  clear(): void { this.reset(); }

  private reset(accumulator = 0): void {
    this.pass.gpu?.release(KEY);
    this.pool = new VfxPool();
    this.emitters = new VfxEmitters(this.pool);
    this.pass.instances = this.pool.active;
    this.accumulator = accumulator;
    this.tick = 0;
    this.backend = null;
    this.diagnostic = '';
  }

  snapshot() {
    return {tick: this.tick, endTick: this.endTick, seed: this.seed, paused: this.paused, loop: this.loop,
      backend: this.backend, diagnostic: this.diagnostic, pool: {...this.pool.stats, active: this.pool.active.length},
      particles: this.pool.active.map(({key, age, position, velocity, seed}) => ({key, age, position: [...position], velocity: velocity && [...velocity], seed}))};
  }
}
