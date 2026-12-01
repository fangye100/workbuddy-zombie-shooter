import { afterEach, expect, it, vi } from 'vitest';
import { gpuVfxReason, VFX_VERSION, type VfxAsset, type VfxEffectDefinition } from '@aether/scene';
import { sceneFingerprint } from '@aether/runtime';
import resource from '../../../assets/vfx/comic-gameplay-soft.vfx.json';
import legacyCompute from '../../../assets/vfx/comic-compute.vfx.json';
import legacyMotion from '../../../assets/vfx/comic-motion.vfx.json';
import { graphFixture } from '../../../packages/scene/test/vfx-graph-fixture';
import { editParticleEffect, openParticleDocument, parseParticleNumber, particleSourcePath } from '../src/services/particle-asset';
import { ParticlePreviewClock } from '../src/services/particle-preview-clock';
import { ParticleWorkspace } from '../src/services/particle-workspace';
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

it('rejects graph, invalid-schema, quarantined and mismatched sources without widening runtime refs', async () => {
  expect(particleSourcePath('assets/vfx/source.vfx.json')).toBe(true);
  for (const path of ['../source.vfx.json', '.smoke/other/probe.vfx.json', 'assets/vfx/../a.vfx.json', 'assets/vfx\\a.vfx.json']) {
    expect(particleSourcePath(path)).toBe(false);
  }
  const graph = graphFixture();
  const cases = [
    [graph, {guid:graph.id, kind:'vfx'}, 'VFX · 可视节点图'],
    [{...ASSET, version:8}, {guid:ASSET.id, kind:'vfx'}, '参数非法'], // v8 cannot contain v9 flow
    [{...ASSET, version:99}, {guid:ASSET.id, kind:'vfx'}, '不支持 VFX 版本'],
    [ASSET, {guid:ASSET.id, kind:'vfx', userData:{status:'quarantined'}}, '资源被隔离'],
    [ASSET, {guid:'wrong', kind:'vfx'}, 'GUID 不匹配'],
  ] as const;
  for (const [source, meta, message] of cases) {
    const fetch = disk(source, meta); vi.stubGlobal('fetch', fetch);
    await expect(openParticleDocument(PATH, SIGNAL)).rejects.toThrow(message);
    expect(fetch.mock.calls.every(args => new URL(args[0], 'https://editor.test').pathname === '/__fs/file')).toBe(true);
  }
  const model = new VfxDocument(PATH, ASSET, {preserveSourceVersion:true});
  expect(() => editParticleEffect(model, 'flame', e => { e.texture.path = PATH; })).toThrow('参数非法');
});

it.each([
  ['v4 GPU', legacyCompute as unknown as VfxAsset, 'gpu-sparks'],
  ['v3 CPU', legacyMotion as unknown as VfxAsset, 'flame'],
] as const)('opens and saves %s without migration', async (_label, source, key) => {
  const meta = {guid:source.id, kind:'vfx'};
  vi.stubGlobal('fetch', disk(source, meta));
  const model = await openParticleDocument(PATH, SIGNAL);
  expect(model.sourceVersion).toBe(source.version);
  expect(model.value).toEqual(source);
  expect(() => model.apply({...model.value, version: VFX_VERSION})).toThrow('不能改变 VFX 源版本');
  if (source.version < 4) {
    expect(() => editParticleEffect(model, key, e => { e.backend = 'cpu'; })).toThrow('参数非法');
    expect(() => editParticleEffect(model, key, e => { e.emission!.acceleration = [0, 0, 0]; })).toThrow('参数非法');
    expect(model.dirty).toBe(false);
  }
  editParticleEffect(model, key, e => { e.color = '#21cc62'; e.emission!.speed = 2; });
  const expected = structuredClone(source);
  expected.effects[key]!.color = '#21cc62'; expected.effects[key]!.emission!.speed = 2;
  await model.save({write: async (_path, body) => {
    expect(body.baseHash).toBe(sceneFingerprint(source));
    const saved: unknown = JSON.parse(body.content!);
    expect(saved).toEqual(expected);
    vi.stubGlobal('fetch', disk(saved, meta));
    return {ok:true, status:200, error:null};
  }});
  expect((await openParticleDocument(PATH, SIGNAL)).value).toEqual(expected);
});

it('a rejected or merely typed path cannot disguise the target of the real workspace Save action', async () => {
  const model = new VfxDocument(PATH, ASSET, {preserveSourceVersion:true});
  const missing = '.smoke/editor-ui-pe01-test/missing.vfx.json';
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response(JSON.stringify({ok:true}));
    return new Response(null, {status:404});
  });
  vi.stubGlobal('fetch', request);
  // The production workspace methods drive these DOM sinks. Audit covers native focus, clicks and WebGPU.
  const ui = Object.assign(Object.create(ParticleWorkspace.prototype), {
    model, activeKey:'flame', path:{value:missing}, files:{value:missing}, previewError:'',
    loading:null, view:null, badFields:new Map(), sourceControls:{}, effects:{}, fields:{}, transport:{},
    saveButton:{}, undoButton:{}, redoButton:{}, discardButton:{}, restorePathButton:{},
    sourceStatus:{textContent:''}, saveTarget:{textContent:''}, status:{textContent:''},
    playButton:{}, clock:{}, previewStatus:{}, port:{playing:() => false},
  });
  await ui.readSource(missing);
  expect([ui.path.value, ui.files.value]).toEqual([PATH, PATH]);
  expect(ui.saveTarget.textContent).toContain(PATH);
  expect(ui.sourceStatus.textContent).toContain('无法打开 ' + missing);
  const field = {removeAttribute() {}};
  ui.edit(field, (e: VfxEffectDefinition) => { e.color = '#10aa51'; });
  expect(ui.saveButton.disabled).toBe(false);
  expect(ui.sourceStatus.textContent).toContain('无法打开 ' + missing);
  ui.path.value = missing;
  ui.openPathChanged();
  expect(ui.saveTarget.textContent).toContain(PATH);
  expect(ui.saveTarget.textContent).toContain('保存暂停');
  expect(ui.saveButton.disabled).toBe(true);
  await ui.save(); // same guard used by Ctrl+S
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  ui.setOpenPath(PATH);
  ui.openPathChanged();
  await ui.save();
  const writes = request.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(writes).toHaveLength(1);
  const write = JSON.parse(String(writes[0]![1]!.body));
  expect(write.path).toBe(PATH);
  expect(JSON.parse(write.content).effects.flame.color).toBe('#10aa51');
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
