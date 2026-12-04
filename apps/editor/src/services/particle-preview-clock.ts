import type { VfxEffectDefinition } from '@aether/scene';
import { VfxCompositionScheduler, vfxCompositionEndTick, VfxEmitters, VfxPool, type VfxAnchor, type VfxCompositionProgram } from '@aether/runtime';
import { advanceSpritePreview, SPRITE_PREVIEW_STEP as STEP, type SpritePreviewPass } from './vfx-sprite-preview';

const KEY = 'particle-workspace';
const MIN_SECONDS = 3;
const CAMERA_ANCHOR: VfxAnchor = {position: [0, .55, 0], direction: [1, .35, 0]};
const FLOOR_ANCHOR: VfxAnchor = {position: [0, .055, 0], direction: [1, 0, 0], normal: [0, 1, 0]};
export type ParticlePreviewSource = VfxEffectDefinition | VfxCompositionProgram;

/** Transport and pool owner shared by single Sprite and composition preview. */
export class ParticlePreviewClock {
  private pool = new VfxPool();
  private emitters = new VfxEmitters(this.pool);
  private composition = new VfxCompositionScheduler(this.pool, STEP);
  private accumulator = 0;
  tick = 0;
  paused = false;
  loop = true;
  backend: 'cpu' | 'gpu' | null = null;
  diagnostic = '';

  constructor(private readonly pass: SpritePreviewPass, private source: ParticlePreviewSource, public seed: number,
    private timelineSource: ParticlePreviewSource = source) {
    if ('layers' in source) this.compositionStatus(source);
  }

  get endTick(): number {
    // Slow emitters still get at least one birth in a cycle. One-shot sprites use their own lifetime.
    const source = this.timelineSource;
    if ('layers' in source) return Math.max(1,vfxCompositionEndTick(source,STEP)+1);
    const seconds = source.emission ? Math.max(MIN_SECONDS, 1 / source.emission.rate + source.duration) : source.duration;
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

  replaceEffect(source: ParticlePreviewSource, flush: () => void, timelineSource: ParticlePreviewSource = source): void {
    // Replace already-born particles too. Re-evaluate the current tick with the same seed,
    // so paused edits redraw immediately without mixing old and new particle definitions.
    this.source = source;
    this.timelineSource = timelineSource;
    this.seek(this.tick, flush);
  }

  seek(tick: number, flush: () => void): void {
    this.reset();
    const target = Math.min(tick, this.endTick);
    while (this.tick < target) {
      this.advance();
      // Submit long catch-up in chunks below the VfxGpuSimulation 240-tick limit.
      if (this.backend === 'gpu' && this.tick % 120 === 0 && this.tick < target) flush();
    }
  }

  private compositionStatus(source: VfxCompositionProgram): void {
    this.backend = 'cpu';
    this.diagnostic = '组合 CPU · 粒子预算 ' + source.particles + '/256' + (source.cpuFallback ? ' · GPU 层按 CPU 上限播放' : '');
  }

  private advance(): void {
    const source = this.source;
    if ('layers' in source) {
      const anchor = {...CAMERA_ANCHOR, normal: FLOOR_ANCHOR.normal!};
      this.pool.advance(STEP);
      if (this.tick === 0) this.composition.start(KEY, source, anchor, 0, this.seed);
      this.composition.update(this.tick++);
      this.pass.instances = this.pool.active;
      this.compositionStatus(source);
      return;
    }
    const anchor = source.orientation === 'surface' ? FLOOR_ANCHOR : CAMERA_ANCHOR;
    const result = advanceSpritePreview(this.pass, this.pool, this.emitters, KEY, source, anchor, this.tick++, this.seed, true);
    this.backend = result.backend;
    this.diagnostic = result.diagnostic;
  }

  clear(): void { this.reset(); }

  private reset(accumulator = 0): void {
    this.pass.gpu?.release(KEY);
    this.pool = new VfxPool();
    this.emitters = new VfxEmitters(this.pool);
    this.composition = new VfxCompositionScheduler(this.pool, STEP);
    this.pass.instances = this.pool.active;
    this.accumulator = accumulator;
    this.tick = 0;
    this.backend = null;
    this.diagnostic = '';
    if ('layers' in this.source) this.compositionStatus(this.source);
  }

  snapshot() {
    return {tick: this.tick, endTick: this.endTick, seed: this.seed, paused: this.paused, loop: this.loop,
      backend: this.backend, diagnostic: this.diagnostic, pool: {...this.pool.stats, active: this.pool.active.length},
      composition: 'layers' in this.source ? this.composition.snapshot() : null,
      particles: this.pool.active.map(({key, age, position, velocity, seed}) => ({key, age, position: [...position], velocity: velocity && [...velocity], seed}))};
  }
}
