import { cpuVfxCompatibility, resolveVfxComposition, vfxCompositionPriority, VFX_COMPOSITION_LIMITS,
  type VfxAsset, type VfxCompositionLayer, type VfxEffectDefinition } from '@aether/scene';
import { vfxEmissionRequest, type VfxAnchor } from './vfx-emitter';
import type { VfxPool } from './vfx';

export interface VfxCompositionProgram {
  layers: readonly { layer: VfxCompositionLayer; effect: VfxEffectDefinition }[];
  endSec: number;
  particles: number;
  cpuFallback: boolean;
}

/** Asset admission validates keys and bounds; preview solo only filters authored layers. */
export function vfxCompositionProgram(asset: VfxAsset, key: string, solo?: string, quality: 'desktop'|'mobile' = 'desktop'): VfxCompositionProgram {
  const source = resolveVfxComposition(asset, key);
  if (!source) throw new Error('找不到 VFX 组合：' + key);
  let endSec = 0, particles = 0, cpuFallback = false;
  const layers = source.layers.flatMap(authored => {
    const override = quality === 'mobile' && source.mobile && Object.hasOwn(source.mobile,authored.id) ? source.mobile[authored.id] : undefined;
    if (override === false) return [];
    const layer = authored.mode === 'burst' && override && 'burstCount' in override ? {...authored,burstCount:override.burstCount} : authored;
    if (!layer.enabled || solo !== undefined && solo !== layer.id) return [];
    const effect = asset.effects[layer.effectKey];
    if (effect?.kind !== 'sprite') throw new Error('找不到 Sprite：' + layer.effectKey);
    const base = effect.backend === 'gpu' ? cpuVfxCompatibility(effect) : effect;
    const cpu = layer.mode === 'continuous' && base.emission && override && 'rateScale' in override
      ? {...base,emission:{...base.emission,rate:base.emission.rate*override.rateScale}} : base;
    cpuFallback ||= effect.backend === 'gpu';
    endSec = Math.max(endSec, layer.startSec + (layer.mode === 'continuous' ? layer.durationSec : 0) + effect.duration);
    particles += layer.mode === 'burst' ? layer.burstCount : cpu.emission!.maxParticles;
    return [{layer, effect: cpu}];
  });
  return {layers, endSec, particles, cpuFallback};
}

interface Lane { spec: VfxCompositionProgram['layers'][number]; start: number; stop: number;
  seed: number; fraction: number; serial: number; expirations: number[] }
interface Job { key: string; anchor: VfxAnchor; lanes: Lane[]; next: number; end: number }
const EPSILON = 1e-9;
const tickAt = (seconds: number, step: number) => Math.ceil((seconds - EPSILON) / step);
export function vfxCompositionEndTick(program: VfxCompositionProgram, step: number): number {
  return Math.max(0, ...program.layers.map(({layer,effect}) => {
    const start=tickAt(layer.startSec,step), life=tickAt(effect.duration,step);
    return layer.mode==='burst' ? start+life : Math.max(start+1,tickAt(layer.startSec+layer.durationSec,step))-1+life;
  }));
}
function layerSeed(seed: number, id: string): number {
  let hash = seed ^ 0x811c9dc5;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}

/** Fixed simulation ticks only. The host owns pool.advance; several jobs can share the pool. */
export class VfxCompositionScheduler {
  private readonly jobs = new Map<string, Job>();
  private readonly seen = new Set<string>();
  readonly stats = { started: 0, born: 0, dropped: 0, skippedExpired: 0 };
  constructor(private readonly pool: VfxPool, readonly step: number) {
    if (!Number.isFinite(step) || step < 1 / 240 || step > .1) throw new Error('组合固定步长须为 1/240–1/10 s');
  }

  start(key: string, program: VfxCompositionProgram, anchor: VfxAnchor, originTick: number, seed: number): boolean {
    if (!key || !Number.isSafeInteger(originTick) || originTick < 0 || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('组合触发身份、tick 或种子非法');
    if (this.seen.has(key) || this.jobs.size >= 16 || this.seen.size >= 512) return false;
    if (program.particles > VFX_COMPOSITION_LIMITS.particles) throw new Error('组合粒子预算超限');
    const lanes = program.layers.map(spec => {
      const {layer, effect} = spec, start = originTick + tickAt(layer.startSec, this.step);
      if (effect.orientation === 'surface' && (!anchor.normal || !anchor.normal.every(Number.isFinite) || Math.hypot(...anchor.normal) <= 1e-8)) throw new Error('贴面 Sprite 需要有效法线：' + layer.effectKey);
      return {spec, start, stop: layer.mode === 'burst' ? start + 1 : originTick + tickAt(layer.startSec + layer.durationSec, this.step),
        seed: layerSeed(seed, layer.id), fraction: 0, serial: 0, expirations: []};
    });
    this.seen.add(key);
    if (!lanes.length) return true;
    this.jobs.set(key, {key, anchor: structuredClone(anchor), lanes, next: Math.min(...lanes.map(l => l.start)), end: Math.max(...lanes.map(l => l.stop))});
    this.stats.started++; return true;
  }

  /** For frame catch-up, reconstruct birth time/age, never re-trigger or insert already expired births. */
  update(tick: number): void {
    if (!Number.isSafeInteger(tick) || tick < 0) throw new Error('组合播放 tick 非法');
    const jobs = [...this.jobs.values()].filter(j => j.next <= tick);
    if (!jobs.length) return;
    const first = Math.min(...jobs.map(j => j.next)), end = Math.min(tick + 1, Math.max(...jobs.map(j => j.end)));
    // Fast-forward gaps between jobs without iterating unrelated Play time.
    for (let at = first; at < end;) {
      let next = end;
      for (const j of jobs) {
        if (at < j.next) { next = Math.min(next, j.next); continue; }
        if (at >= j.end) continue;
        for (const lane of j.lanes) if (at >= lane.start && at < lane.stop) this.emit(j, lane, at, tick);
        j.next = at + 1; next = Math.min(next, j.next);
      }
      at = next;
    }
    for (const j of jobs) if (j.next >= j.end) this.jobs.delete(j.key);
  }

  private emit(job: Job, lane: Lane, at: number, now: number): void {
    const {layer, effect} = lane.spec;
    let count = layer.mode === 'burst' ? layer.burstCount : 0;
    if (layer.mode === 'continuous') {
      lane.fraction += effect.emission!.rate * this.step;
      count = Math.floor(lane.fraction + EPSILON); lane.fraction -= count;
      lane.expirations = lane.expirations.filter(expiry => expiry > at);
    }
    for (let i = 0; i < count; i++) {
      const serial = ++lane.serial;
      if (layer.mode === 'continuous') {
        if (lane.expirations.length >= effect.emission!.maxParticles) { this.stats.dropped++; continue; }
        lane.expirations.push(at + tickAt(effect.duration, this.step));
      }
      const age = (now - at) * this.step;
      if (age + EPSILON >= effect.duration) { this.stats.skippedExpired++; continue; }
      const key = 'combo:' + JSON.stringify([job.key, layer.id, serial]);
      const request = vfxEmissionRequest(key, effect, job.anchor, this.step, lane.seed, serial, vfxCompositionPriority(layer),layer.mode==='burst'?layer.coneDeg:undefined);
      if (this.pool.upsert(request, age)) this.stats.born++; else this.stats.dropped++;
    }
  }

  snapshot() { return { jobs: [...this.jobs.keys()], ...this.stats }; }
  /** Host discards the pool on Stop/reset. */
  clear(): void { this.jobs.clear(); this.seen.clear(); this.stats.started = this.stats.born = this.stats.dropped = this.stats.skippedExpired = 0; }
}
