import { afterEach, expect, it, vi } from 'vitest';
import { RendererCore, type RenderFrameInput } from '../src/renderer-core';
import { FRAME_FLOATS } from '../src/frame-uniforms';

afterEach(() => vi.unstubAllGlobals());

it('shares HDR and aux views across passes and frames until resize', () => {
  vi.stubGlobal('GPUTextureUsage', { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 });
  vi.stubGlobal('GPUBufferUsage', { UNIFORM: 1, COPY_DST: 2, VERTEX: 4, INDEX: 8, STORAGE: 16 });
  vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2 });

  const makeTexture = (label?: string) => ({ label, createView: vi.fn(() => ({})), destroy: vi.fn() });
  const textures: ReturnType<typeof makeTexture>[] = [];
  const renderPass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() };
  const beginRenderPass = vi.fn((_desc: GPURenderPassDescriptor) => renderPass);
  const createBindGroup = vi.fn((desc: GPUBindGroupDescriptor) => desc);
  const device = {
    adapterInfo: {},
    limits: {},
    queue: { submit: vi.fn(), writeBuffer: vi.fn(), writeTexture: vi.fn() },
    createBuffer: () => ({ destroy: vi.fn() }),
    createTexture: ({ label }: GPUTextureDescriptor) => {
      const texture = makeTexture(label);
      textures.push(texture);
      return texture;
    },
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createBindGroup,
    createSampler: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createComputePipeline: () => ({}),
    createCommandEncoder: () => ({ beginRenderPass, finish: () => ({}) }),
  };
  const getCurrentTexture = vi.fn(() => makeTexture());
  const ctx = { configure: vi.fn(), getCurrentTexture };
  const core = new RendererCore(
    { device, format: 'bgra8unorm' } as unknown as ConstructorParameters<typeof RendererCore>[0],
    { getContext: () => ctx } as unknown as HTMLCanvasElement,
  );
  const drawVfx = vi.fn((_encoder: GPUCommandEncoder, _hdr: GPUTextureView, _aux: GPUTextureView) => 0);
  core.vfx = { draw: drawVfx, destroy: vi.fn() } as unknown as RendererCore['vfx'];
  const unused = new Float32Array();
  const input: RenderFrameInput = {
    p: { debugMode: 0, outlineEnabled: false, cameraElevation: 0.4, orthoHalfHeight: null },
    camera: { target: [0, 0, 0], distance: 5, yaw: 0 },
    time: 0, dpr: 1,
    uniforms: {
      frame: new Float32Array(FRAME_FLOATS), lights: unused, toon: unused, post: unused, material: unused,
      transform: unused, primaryToon: unused, primaryMat: unused, secondaryToon: unused, secondaryMat: unused,
    },
    objects: [], highlight: { primary: null, secondary: null },
    gizmo: null, skeleton: null, cylinders: null, stats: { drawCalls: 0 },
  };

  core.resize(800, 600);
  core.drawFrame(input);
  core.resize(800, 600);
  core.drawFrame(input);
  core.resize(1200, 900);
  core.drawFrame(input);

  const hdr = textures.filter(t => t.label === 'hdr');
  const aux = textures.filter(t => t.label === 'aux');
  expect(hdr).toHaveLength(2);
  expect(aux).toHaveLength(2);
  for (const texture of [...hdr, ...aux]) expect(texture.createView).toHaveBeenCalledOnce();
  const postGroups = createBindGroup.mock.calls.map(([desc]) => desc).filter(desc => desc.label === 'post');
  expect(postGroups).toHaveLength(2);
  const scenePasses = beginRenderPass.mock.calls.map(([desc]) => desc).filter(desc => desc.label === 'scene');
  const postPasses = beginRenderPass.mock.calls.map(([desc]) => desc).filter(desc => desc.label === 'post');
  expect(scenePasses).toHaveLength(3);
  expect(postPasses).toHaveLength(3);
  const swapViews = new Set();
  for (const [frame, generation] of [0, 0, 1].entries()) {
    const hdrView = hdr[generation]!.createView.mock.results[0]!.value;
    const auxView = aux[generation]!.createView.mock.results[0]!.value;
    const [sceneHdr, sceneAux] = scenePasses[frame]!.colorAttachments;
    const [swap] = postPasses[frame]!.colorAttachments;
    expect(sceneHdr?.view).toBe(hdrView);
    expect(sceneAux?.view).toBe(auxView);
    expect(drawVfx.mock.calls[frame]![1]).toBe(hdrView);
    expect(drawVfx.mock.calls[frame]![2]).toBe(auxView);
    const postResources = Array.from(postGroups[generation]!.entries, entry => entry.resource);
    expect(postResources[1]).toBe(hdrView);
    expect(postResources[2]).toBe(auxView);
    const swapTexture = getCurrentTexture.mock.results[frame]!.value;
    expect(swapTexture.createView).toHaveBeenCalledOnce();
    expect(swap?.view).toBe(swapTexture.createView.mock.results[0]!.value);
    swapViews.add(swap?.view);
  }
  expect(swapViews.size).toBe(3);
  expect(hdr[0]!.destroy).toHaveBeenCalledOnce();
  expect(aux[0]!.destroy).toHaveBeenCalledOnce();
  expect(hdr[1]!.destroy).not.toHaveBeenCalled();
  expect(aux[1]!.destroy).not.toHaveBeenCalled();

  core.destroy();
  core.destroy();
  for (const texture of [...hdr, ...aux]) expect(texture.destroy).toHaveBeenCalledOnce();
});
