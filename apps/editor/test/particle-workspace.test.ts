import { afterEach, expect, it, vi } from 'vitest';
import { gpuVfxReason, VFX_VERSION, type VfxAsset, type VfxEffectDefinition } from '@aether/scene';
import { sceneFingerprint } from '@aether/runtime';
import resource from '../../../assets/vfx/comic-gameplay-soft.vfx.json';
import { graphFixture } from '../../../packages/scene/test/vfx-graph-fixture';
import { editParticleEffect, openParticleDocument, parseParticleNumber, particleSourcePath } from '../src/services/particle-asset';
import { ParticlePreviewClock } from '../src/services/particle-preview-clock';
import { VfxDocument } from '../src/services/vfx-document';
import { SPRITE_PREVIEW_STEP as STEP, type SpritePreviewPass } from '../src/services/vfx-sprite-preview';

const ASSET = resource as unknown as VfxAsset;
const PATH = '.smoke/editor-ui-pe01-test/probe.vfx.json';
const SIGNAL = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

function disk(source: unknown, meta: unknown) {
  return vi.fn(async (url: string) => {
    const path = new URL(url, 'https://editor.test').searchParams.get('path');
    return new Response(JSON.stringify(path === PATH ? source : path === PATH + '.meta.json' ? meta : null));
  });
}

it('opens an isolated working copy and preserves sibling fields, v9 and original CAS baseline', async () => {
  const source = structuredClone(ASSET);
  delete source.effects.smoke!.backend;
  delete source.effects.smoke!.orientation;
  delete source.effects.smoke!.loop;
  const meta = {guid: source.id, kind: 'vfx'};
  const fetch = disk(source, meta); vi.stubGlobal('fetch', fetch);
  const model = await openParticleDocument(PATH, SIGNAL);
  expect(model.dirty).toBe(false);
  expect(() => editParticleEffect(model, 'flame', e => { e.duration = parseParticleNumber('寿命', ''); })).toThrow();
  expect(() => editParticleEffect(model, 'flame', e => { e.emission!.spreadDeg = 181; })).toThrow();
  expect(model.undoDepth).toBe(0);
  editParticleEffect(model, 'flame', e => { e.color = '#22ff44'; e.emission!.speed = 2; });
  model.undo(); expect(model.value).toEqual(source); model.redo();

  const write = vi.fn(async () => ({ok:false, status:409, conflict:true, error:null}));
  await expect(model.save({write})).rejects.toThrow('磁盘已被外部修改');
  expect(model.dirty).toBe(true);
  expect(model.value.effects.flame!.color).toBe('#22ff44');
  expect(model.undoDepth).toBe(1);
  let saved = source;
  await model.save({write: async (path, body) => {
    expect(path).toBe(PATH);
    expect(body.baseHash).toBe(sceneFingerprint(source));
    saved = JSON.parse(body.content!) as VfxAsset;
    expect(saved.version).toBe(VFX_VERSION);
    expect(saved.effects.smoke).toEqual(source.effects.smoke);
    return {ok:true, status:200, error:null};
  }});
  vi.stubGlobal('fetch', disk(saved, meta));
  const reopened = await openParticleDocument(PATH, SIGNAL);
  expect(reopened.value).toEqual(model.value);
  expect(reopened.dirty).toBe(false);
});

it('rejects graph, old, quarantined and mismatched sources without editing disk or widening runtime refs', async () => {
  expect(particleSourcePath('assets/vfx/source.vfx.json')).toBe(true);
  for (const path of ['../source.vfx.json', '.smoke/other/probe.vfx.json', 'assets/vfx/../a.vfx.json', 'assets/vfx\\a.vfx.json']) {
    expect(particleSourcePath(path)).toBe(false);
  }
  const graph = graphFixture();
  const cases = [
    [graph, {guid:graph.id, kind:'vfx'}, 'VFX · 可视节点图'],
    [{...ASSET, version:8}, {guid:ASSET.id, kind:'vfx'}, '仅编辑 v9'],
    [ASSET, {guid:ASSET.id, kind:'vfx', userData:{status:'quarantined'}}, '资源被隔离'],
    [ASSET, {guid:'wrong', kind:'vfx'}, 'GUID 不匹配'],
  ] as const;
  for (const [source, meta, message] of cases) {
    const fetch = disk(source, meta); vi.stubGlobal('fetch', fetch);
    await expect(openParticleDocument(PATH, SIGNAL)).rejects.toThrow(message);
    expect(fetch.mock.calls.every(args => new URL(args[0], 'https://editor.test').pathname === '/__fs/file')).toBe(true);
  }
  const model = new VfxDocument(PATH, ASSET, {currentOnly:true});
  expect(() => editParticleEffect(model, 'flame', e => { e.texture.path = PATH; })).toThrow('参数非法');
});

function preview(effect: VfxEffectDefinition) {
  const pass: SpritePreviewPass = {instances: [], gpu: null, updateGpuEmitter: vi.fn((_key, e) => gpuVfxReason(e))};
  return {clock: new ParticlePreviewClock(pass, effect, 7), pass};
}

it('pauses, single-steps and replays the same visible population; edits rebuild the current frame', () => {
  const source = ASSET.effects.flame!;
  const {clock, pass} = preview(source);
  clock.update(STEP * 3);
  const first = clock.snapshot();
  expect(first.tick).toBe(3);
  expect(first.particles.length).toBeGreaterThan(0);
  clock.pause(); clock.update(.1);
  expect(clock.snapshot().particles).toEqual(first.particles);
  clock.step(); expect(clock.tick).toBe(4);
  const updated = {...source, color:'#11dd77', size:[.5, .5] as [number, number]};
  clock.replaceEffect(updated, () => { throw new Error('CPU should not flush compute'); });
  expect(clock.paused).toBe(true); expect(clock.tick).toBe(4);
  expect(pass.instances.every(p => p.effect.color === updated.color && p.effect.size[1] === .5)).toBe(true);
  clock.replay(7); clock.update(STEP * 3);
  expect(clock.snapshot().particles).toEqual(first.particles);
  clock.replay(8); clock.update(STEP * 3);
  expect(clock.snapshot().particles).not.toEqual(first.particles);
});

it('loops or finishes a one-shot sprite, and applies the real bounded CPU compatibility rules', () => {
  const {emission, ...burst} = ASSET.effects.flame!;
  const {clock} = preview({...burst, duration: .05});
  clock.step(); expect(clock.snapshot().pool.active).toBe(1);
  clock.step(); expect(clock.tick).toBe(2);
  clock.step(); expect(clock.snapshot().pool).toMatchObject({active:1, spawned:1});
  expect(clock.tick).toBe(1);
  clock.loop = false; clock.play(); clock.update(.1);
  expect(clock.tick).toBe(clock.endTick); expect(clock.paused).toBe(true);
  clock.step(); expect(clock.tick).toBe(clock.endTick);
  clock.play(); clock.update(STEP); expect(clock.tick).toBe(1);

  const source = {...ASSET.effects.flame!, backend:'gpu' as const, emission:{...emission!, rate:500, maxParticles:256}};
  const fallback = preview(source);
  fallback.clock.step();
  expect(fallback.pass.updateGpuEmitter).toHaveBeenCalledOnce();
  expect(fallback.clock.backend).toBe('cpu');
  expect(fallback.clock.diagnostic).toContain('flow');
  expect(fallback.pass.instances).toHaveLength(4);
  expect(fallback.pass.instances[0]?.effect.emission).toMatchObject({rate:120, maxParticles:128, acceleration:[0, 2.5, 0]});
  expect(source.emission.rate).toBe(500);
});
