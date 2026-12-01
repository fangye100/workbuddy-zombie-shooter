import { cpuVfxCompatibility, type VfxEffectDefinition } from '@aether/scene';
import type { VfxPass } from '@aether/render';
import { VfxPool, VfxEmitters, type VfxAnchor } from '@aether/runtime';

export const SPRITE_PREVIEW_STEP = 1 / 30;
export type SpritePreviewPass = Pick<VfxPass, 'instances' | 'updateGpuEmitter' | 'gpu'>;

/** Single sprite preview adapter. The runtime and render owners still simulate and draw. */
export function advanceSpritePreview(pass: SpritePreviewPass, pool: VfxPool, emitters: VfxEmitters,
  key: string, source: VfxEffectDefinition, anchor: VfxAnchor, tick: number, seed: number, burst = false,
): {backend: 'cpu' | 'gpu'; diagnostic: string} {
  pool.advance(SPRITE_PREVIEW_STEP);
  let effect = source;
  let diagnostic = '';
  if (effect.backend === 'gpu') {
    const reason = pass.updateGpuEmitter(key, effect, anchor, tick, SPRITE_PREVIEW_STEP, seed);
    if (!reason) {
      emitters.stop(key);
      pass.instances = pool.active;
      return {backend: 'gpu', diagnostic};
    }
    diagnostic = reason;
    effect = cpuVfxCompatibility(effect);
  }
  if (burst && !effect.emission) {
    if (tick === 0) pool.spawn({key, effect, ...anchor, seed, priority: 1});
  } else emitters.update(key, effect, anchor, tick, SPRITE_PREVIEW_STEP, seed);
  pass.instances = pool.active;
  return {backend: 'cpu', diagnostic};
}
