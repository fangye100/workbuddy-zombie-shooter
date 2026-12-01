import { beforeEach, expect, it, vi } from 'vitest';
import type { GpuContext } from '@aether/gfx';
import type { VfxEffectDefinition } from '@aether/scene';
import { ParticlePreviewView } from '../src/services/particle-preview-view';
import { readVfxTexture } from '../src/services/vfx-assets';

const {coreDestroy, floorDispose, passDestroy, configure, unconfigure, addTexture, drawFrame} = vi.hoisted(() => ({
  coreDestroy: vi.fn(), floorDispose: vi.fn(), passDestroy: vi.fn(), configure: vi.fn(), unconfigure: vi.fn(), addTexture: vi.fn(), drawFrame: vi.fn(),
}));
vi.mock('@aether/render', () => ({
  FRAME_FLOATS: 24, LIGHTS_FLOATS: 40, TOON_FLOATS: 28, POST_FLOATS: 44, SLOT_FLOATS: 64,
  RendererCore: class {
    vfx = null;
    width = 640; height = 480;
    constructor() { configure(); }
    destroy = coreDestroy;
    drawFrame = drawFrame;
    resize() {}
  },
  VfxPass: class {
    instances = [];
    gpu = null;
    stats = {buffers: 2, textures: 1, destroyedTextures: 0, destroyedBuffers: 0};
    addTexture = addTexture;
    destroy() { passDestroy(); this.stats = {buffers: 0, textures: 0, destroyedTextures: 1, destroyedBuffers: 2}; }
  },
  createModelDraw: () => ({dispose: floorDispose, draw: {visible: false}}),
  packFrameUniforms: vi.fn(),
}));
vi.mock('../src/services/vfx-assets', () => ({readVfxTexture: vi.fn()}));
beforeEach(() => vi.clearAllMocks());

const sprite: VfxEffectDefinition = {kind:'sprite', texture:{guid:'test', path:'assets/vfx/test.svg'}, frames:1, duration:1, size:[1,1], color:'#eeeedd', blend:'alpha'};

function view() {
  const canvas = Object.assign(new EventTarget(), {getContext: () => ({unconfigure}),
    getBoundingClientRect: () => ({width:640, height:480})}) as unknown as HTMLCanvasElement;
  return new ParticlePreviewView({} as GpuContext, canvas);
}

function bitmap(width = 32) {
  return {width, height:16, close:vi.fn()} as unknown as ImageBitmap;
}

it('aborts superseded textures and closes late bitmaps without putting them on the new preview pass', async () => {
  let finishOld!: (bitmap: ImageBitmap) => void;
  vi.mocked(readVfxTexture).mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
  const fresh = bitmap(), old = bitmap();
  vi.mocked(readVfxTexture).mockResolvedValueOnce(fresh);
  const v = view(), opening = v.select(sprite, 7, true);
  const oldSignal = vi.mocked(readVfxTexture).mock.calls[0]![1];
  await v.select(sprite, 11, false);
  expect(oldSignal?.aborted).toBe(true);
  finishOld(old); await opening;
  expect(old.close).toHaveBeenCalledOnce(); expect(fresh.close).toHaveBeenCalledOnce();
  expect(addTexture).toHaveBeenCalledOnce(); expect(addTexture).toHaveBeenCalledWith(sprite.texture.guid, fresh);
  expect(v.snapshot().clock).toMatchObject({seed:11, loop:false});
  v.destroy(); v.destroy();
  for (const release of [coreDestroy, floorDispose, passDestroy, unconfigure]) expect(release).toHaveBeenCalledOnce();
  expect(v.snapshot()).toMatchObject({ready:false, gpu:null, lastReleased:{buffers:0, textures:0, destroyedBuffers:2, destroyedTextures:1}});
});

it('rejects undrawable frame strips and Play/close tears down an in-flight request', async () => {
  const bad = bitmap(31);
  vi.mocked(readVfxTexture).mockResolvedValueOnce(bad);
  const v = view();
  await expect(v.select({...sprite, frames:2}, 7, true)).rejects.toThrow('贴图宽度');
  expect(v.snapshot()).toMatchObject({ready:false, loading:false, gpu:null});
  expect(addTexture).not.toHaveBeenCalled(); expect(bad.close).toHaveBeenCalledOnce();
  let finish!: (bitmap: ImageBitmap) => void;
  vi.mocked(readVfxTexture).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const opening = v.select(sprite, 7, true), signal = vi.mocked(readVfxTexture).mock.calls[1]![1];
  v.destroy();
  expect(signal?.aborted).toBe(true);
  const late = bitmap(); finish(late); await opening;
  expect(late.close).toHaveBeenCalledOnce(); expect(addTexture).not.toHaveBeenCalled();
  expect(v.snapshot()).toMatchObject({ready:false, loading:false, gpu:null});
});
