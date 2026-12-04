import type { VfxAsset } from './vfx';

export type VfxCompositionLayer = { id: string; effectKey: string; enabled: boolean; startSec: number; priority?: number }
  & ({ mode: 'burst'; burstCount: number; coneDeg?: number } | { mode: 'continuous'; durationSec: number });
export interface VfxComposition {
  layers: VfxCompositionLayer[];
  /** Optional reductions by stable layer ID. Omitted layers keep the same playback. */
  mobile?: Record<string, false | {burstCount: number} | {rateScale: number}>;
}

export const VFX_COMPOSITION_LIMITS = {
  compositions: 8, layers: 8, delay: 8, duration: 8, minDuration: .1,
  burst: 32, particles: 256, rate: 120, perEmitter: 128,
} as const;
export const VFX_ENTRY_KEY = /^[a-z][a-z0-9-]{0,63}$/;
export const vfxCompositionPriority = (layer: VfxCompositionLayer) => layer.priority ?? 1;

export function resolveVfxComposition(asset: VfxAsset, key: string): VfxComposition | undefined {
  return asset.compositions && Object.hasOwn(asset.compositions, key) ? asset.compositions[key] : undefined;
}

export function validateVfxCompositions(asset: VfxAsset): string[] {
  const value = asset.compositions, limits = VFX_COMPOSITION_LIMITS, errors: string[] = [];
  if (value === undefined) return errors;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['VFX compositions 必须为键值表'];
  const entries = Object.entries(value);
  if (entries.length > limits.compositions) return [`VFX 组合最多 ${limits.compositions} 个`];
  const finite = (v: unknown, low: number, high: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= low && v <= high;
  for (const [key, combo] of entries) {
    const label = 'VFX 组合 ' + key;
    if (!VFX_ENTRY_KEY.test(key) || Object.hasOwn(asset.effects, key)) errors.push(label + '：组合键非法或与效果键重名');
    if (!combo || typeof combo !== 'object' || Object.keys(combo).some(k => k !== 'layers' && k !== 'mobile') || !Array.isArray(combo.layers)
      || combo.layers.length < 1 || combo.layers.length > limits.layers) {
      errors.push(label + '：需要 1–8 层且只接受 layers/mobile 字段'); continue;
    }
    const ids = new Set<string>(); let budget = 0;
    for (const [i, layer] of combo.layers.entries()) {
      const prefix = label + ' / 层 ' + (i + 1);
      if (!layer || typeof layer !== 'object') { errors.push(prefix + '：层必须为对象'); continue; }
      if (typeof layer.id !== 'string' || !VFX_ENTRY_KEY.test(layer.id) || ids.has(layer.id)) errors.push(prefix + '：层 ID 非法或重复');
      ids.add(layer.id);
      const effect = typeof layer.effectKey === 'string' && Object.hasOwn(asset.effects, layer.effectKey) ? asset.effects[layer.effectKey] : undefined;
      if (effect?.kind !== 'sprite') errors.push(prefix + '：必须引用同一文件中的 Sprite 效果');
      if (typeof layer.enabled !== 'boolean' || !finite(layer.startSec, 0, limits.delay)
        || layer.priority !== undefined && (!finite(layer.priority, 0, 3) || !Number.isInteger(layer.priority))) {
        errors.push(prefix + '：启停、延迟（0–8 s）或优先级（整数 0–3）非法');
      }
      const extra = layer.mode === 'burst' ? 'burstCount' : 'durationSec';
      if (Object.keys(layer).some(k => !['id','effectKey','enabled','startSec','priority','mode',extra].includes(k) && !(layer.mode==='burst' && k==='coneDeg'))) {
        errors.push(prefix + '：包含未支持或与模式不匹配的字段');
      }
      if (layer.mode === 'burst') {
        if (!finite(layer.burstCount, 1, limits.burst) || !Number.isInteger(layer.burstCount)) errors.push(prefix + '：Burst 数量须为整数 1–32');
        else if (layer.enabled) budget += layer.burstCount;
        if (layer.coneDeg!==undefined && !finite(layer.coneDeg,0,180)) errors.push(prefix + '：Burst 圆锥半角须为 0–180°');
      } else if (layer.mode === 'continuous') {
        if (!finite(layer.durationSec, limits.minDuration, limits.duration)) errors.push(prefix + '：持续窗口须为 0.1–8 s');
        if (!effect?.emission) errors.push(prefix + '：持续模式需要 Sprite 发射参数');
        else if (layer.enabled && finite(effect.emission.maxParticles, 1, 1024)) budget += Math.min(limits.perEmitter, effect.emission.maxParticles);
      } else errors.push(prefix + '：模式须为 burst 或 continuous');
    }
    if (budget > limits.particles) errors.push(label + '：启用层的粒子预算 ' + budget + ' 超过 ' + limits.particles);
    if (combo.mobile !== undefined) {
      if (!combo.mobile || typeof combo.mobile !== 'object' || Array.isArray(combo.mobile)) {
        errors.push(label + '：mobile 必须按稳定层 ID 配置'); continue;
      }
      for (const [id, setting] of Object.entries(combo.mobile)) {
        const layer = combo.layers.find(l => l?.id === id);
        if (!layer || setting !== false && (!setting || typeof setting !== 'object' || Object.keys(setting).length !== 1
          || (layer.mode === 'burst' ? !('burstCount' in setting) || !finite(setting.burstCount,1,layer.burstCount) || !Number.isInteger(setting.burstCount)
            : !('rateScale' in setting) || !finite(setting.rateScale,.1,1)))) {
          errors.push(label + ' / mobile ' + id + '：必须引用既有层，且只能降低发射量或禁用');
        }
      }
    }
  }
  return errors;
}
