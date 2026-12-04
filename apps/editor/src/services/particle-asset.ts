import type { VfxAsset, VfxEffectDefinition } from '@aether/scene';
import { sceneFingerprint } from '@aether/runtime';
import { readProjectFile } from '../asset-util';
import { readVfxAssetSource } from './vfx-assets';
import { VfxDocument } from './vfx-document';

export function particleSourcePath(path: string): boolean {
  return path.endsWith('.vfx.json') && !/[\\:?#%\p{Cc}]/u.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..')
    && (path.startsWith('assets/') || /^\.smoke\/editor-ui-[\w-]+\//.test(path));
}

/** Admit current effect tables through the same VFX gate as Play. */
export async function openParticleDocument(path: string, signal: AbortSignal): Promise<VfxDocument> {
  if (!particleSourcePath(path)) throw new Error('请输入项目内的 .vfx.json 路径');
  const meta = await readProjectFile(`${path}.meta.json`, url => fetch(url, {signal}));
  signal.throwIfAborted();
  if (!meta.ok) throw new Error(`读不到 VFX sidecar：${path}`);
  const value = await readVfxAssetSource(path, (meta.json as {guid?: string} | null)?.guid ?? '', signal);
  const model = new VfxDocument(path, value as VfxAsset);
  if (!Object.values(model.value.effects).some(effect => effect.kind === 'sprite')) {
    throw new Error('此资源没有 sprite 条目，请使用原 VFX · 资源与预览入口');
  }
  return model;
}

export function editParticleEffect(model: VfxDocument, key: string, edit: (effect: VfxEffectDefinition) => void): boolean {
  return editParticleAsset(model, asset => {
    const effect = asset.effects[key];
    if (effect?.kind !== 'sprite') throw new Error('请选择 sprite 条目');
    edit(effect);
  });
}

export function editParticleAsset(model: VfxDocument, edit: (asset: VfxAsset) => void): boolean {
  const next = structuredClone(model.value);
  edit(next);
  if (sceneFingerprint(next) === sceneFingerprint(model.value)) return false;
  model.apply(next);
  return true;
}

export function parseParticleNumber(label: string, raw: string): number {
  if (!raw.trim() || !Number.isFinite(Number(raw))) throw new Error(`${label}需要有效数值`);
  return Number(raw);
}
