import { fractureEventKey, type FractureCompanion, type FractureEvent, type VfxPool } from '@aether/runtime';
import type { VfxPass } from '@aether/render';
import { resolveVfxComposition } from '@aether/scene';
import { readVfxAsset, readVfxTexture } from './vfx-assets';

/** Play 和碎裂预览共用加载逻辑，各自拥有粒子池与 Pass。 */
export class FractureCompanionVfx {
  private readonly pending = new Set<AbortController>();

  constructor(private readonly pool: VfxPool) {}

  async play(companion: FractureCompanion, event: FractureEvent, getPass: () => VfxPass,
    diagnostic: (message: string) => void): Promise<void> {
    const label = `碎裂伴随 VFX ${companion.resource.path}/${companion.effectKey}`;
    if (this.pending.size >= 32) { diagnostic(label + '：加载预算已满'); return; }
    const controller = new AbortController(), {signal} = controller;
    this.pending.add(controller);
    try {
      const asset = await readVfxAsset(companion.resource, {signal});
      if (signal.aborted) return;
      // Compositions use the preloaded first-break path; this is the original single-effect adapter.
      if (resolveVfxComposition(asset,companion.effectKey)) return;
      const effect = asset.effects[companion.effectKey];
      if (effect?.kind !== 'sprite' && effect?.kind !== 'impact' && effect?.kind !== 'muzzle') {
        throw new Error('需要 sprite、impact 或 muzzle 效果');
      }
      const normal = event.normal;
      if (effect.orientation === 'surface' && (!normal || Math.hypot(...normal) <= 1e-8)) {
        throw new Error('贴面效果缺少接触法线');
      }
      const bitmap = await readVfxTexture(effect.texture, signal);
      try {
        if (signal.aborted) return;
        if (bitmap.width % (effect.frameWindow?.[1]??effect.frames) !== 0) throw new Error('图集宽度与帧数不匹配');
        const pass = getPass();
        pass.addTexture(effect.texture.guid, bitmap);
        const request = {
          key: 'fracture-companion:' + fractureEventKey(event), effect,
          position: event.contact ?? event.position, ...(normal ? { normal } : {}),
          seed: event.seed, priority: 1,
        };
        if (!pass.drawable({ ...request, age: 0 }) || !this.pool.spawn(request)) throw new Error('粒子预算不足或当前 Pass 不可绘制');
        pass.instances = this.pool.active;
      } finally { bitmap.close(); }
    } catch (error) {
      if (!signal.aborted) diagnostic(label + '：' + String(error));
    } finally {
      this.pending.delete(controller);
    }
  }

  clear(): void {
    // 如果解码尚不能中断，保留加载槽直到 finally，避免连续重置突破预算。
    for (const controller of this.pending) controller.abort();
  }
}
