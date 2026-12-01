import type { GpuContext } from '@aether/gfx';
import { RendererCore, VfxPass, createModelDraw, packFrameUniforms, FRAME_FLOATS, LIGHTS_FLOATS, TOON_FLOATS, POST_FLOATS, SLOT_FLOATS, type ModelDraw } from '@aether/render';
import { createPlane, type VfxEffectDefinition } from '@aether/scene';
import { defaultParams } from '../params';
import { orbitViewCamera, zoomViewCamera } from './play-observation-navigation';
import type { ViewCameraState } from './play-camera';
import { readVfxTexture } from './vfx-assets';
import { ParticlePreviewClock } from './particle-preview-clock';
import { SPRITE_PREVIEW_STEP } from './vfx-sprite-preview';

const NEUTRAL = {...defaultParams(), outlineEnabled: false, halftoneEnabled: false, gradeEnabled: false,
  bloomEnabled: false, fogDensity: 0, vignette: 0, exposure: 1};

/** Owns a preview-only canvas/core. The ground is a workbench reference, never a scene node. */
export class ParticlePreviewView {
  private readonly core: RendererCore;
  private readonly context: GPUCanvasContext;
  private readonly listeners = new AbortController();
  private readonly ground: ModelDraw;
  private readonly uniforms = {
    frame: new Float32Array(FRAME_FLOATS), lights: new Float32Array(LIGHTS_FLOATS), toon: new Float32Array(TOON_FLOATS),
    post: new Float32Array(POST_FLOATS), material: new Float32Array(SLOT_FLOATS), transform: new Float32Array(SLOT_FLOATS),
    primaryToon: new Float32Array(TOON_FLOATS), primaryMat: new Float32Array(SLOT_FLOATS),
    secondaryToon: new Float32Array(TOON_FLOATS), secondaryMat: new Float32Array(SLOT_FLOATS),
  };
  private camera: ViewCameraState = {target: [1, .65, 0], distance: 5, elevationDeg: 27, yaw: .42};
  private pointer: {id: number; x: number; y: number} | null = null;
  private pending: AbortController | null = null;
  private redraw = true;
  private frames = 0;
  private destroyed = false;
  clock: ParticlePreviewClock | null = null;
  lastReleased: Readonly<VfxPass['stats']> | null = null;

  constructor(gpu: GpuContext, private readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext('webgpu');
    if (!context) throw new Error('无法打开 WebGPU 预览画布');
    this.context = context;
    this.core = new RendererCore(gpu, canvas);
    let ground: ModelDraw | undefined;
    try {
      ground = createModelDraw(gpu.device, this.core, {mesh: createPlane(18, 1), subMeshes: []}, null,
        {albedo: '#313c4a', roughness: 1, metallic: 0, emissiveColor: '#000000', emissiveStrength: 0,
          shadowEnd: -1, specMix: -1, softnessScale: 1, halftoneScale: 0, outlineScale: 0, unlit: true},
        () => {}, 'particle-preview-floor');
      this.ground = ground;
      ground.draw.visible = true;
      this.wireCamera();
    } catch (error) {
      this.listeners.abort(); ground?.dispose(); this.core.destroy(); this.context.unconfigure(); throw error;
    }
  }

  async select(effect: VfxEffectDefinition, seed: number, loop: boolean): Promise<void> {
    this.releaseEffect();
    const pending = this.pending = new AbortController();
    this.frameEffect(effect);
    try {
      const bitmap = await readVfxTexture(effect.texture, pending.signal);
      try {
        if (this.pending !== pending) return;
        if (bitmap.width % effect.frames !== 0) throw new Error('贴图宽度不能被帧数整除，无法绘制粒子');
        const pass = this.core.vfx = new VfxPass(this.core.device);
        pass.addTexture(effect.texture.guid, bitmap);
        this.clock = new ParticlePreviewClock(pass, effect, seed);
        this.clock.loop = loop;
        this.redraw = true;
      } finally { bitmap.close(); }
    } catch (error) {
      if (this.pending !== pending) return;
      this.releaseEffect();
      throw error;
    } finally { if (this.pending === pending) this.pending = null; }
  }

  replaceEffect(effect: VfxEffectDefinition): void {
    this.clock?.replaceEffect(effect, () => this.draw());
    this.redraw = true;
  }

  frameEffect(effect: VfxEffectDefinition): void {
    const travel = (effect.emission?.speed ?? 0) * effect.duration;
    const size = Math.max(...effect.size);
    this.camera = {target: [Math.min(travel * .4, 30), .65, 0],
      distance: Math.min(100, Math.max(3.5, (travel + size) * 1.75)), elevationDeg: 27, yaw: .42};
    this.redraw = true;
  }

  frame(dt: number): void {
    const changed = this.clock?.update(dt);
    if (this.redraw || changed || this.canvasSizeChanged()) this.draw();
  }

  private pixelSize() {
    const dpr = Math.min(2, globalThis.devicePixelRatio ?? 1);
    const rect = this.canvas.getBoundingClientRect();
    return {width: Math.max(1, Math.round(rect.width * dpr)), height: Math.max(1, Math.round(rect.height * dpr)), dpr};
  }

  private canvasSizeChanged(): boolean {
    const {width, height} = this.pixelSize();
    return width !== this.core.width || height !== this.core.height;
  }

  draw(): void {
    const {width, height, dpr} = this.pixelSize();
    this.core.resize(width, height);
    const time = (this.clock?.tick ?? 0) * SPRITE_PREVIEW_STEP;
    packFrameUniforms({...this.uniforms, params: NEUTRAL, time, width, height});
    this.core.drawFrame({p: {outlineEnabled: false, debugMode: 0, cameraElevation: this.camera.elevationDeg, orthoHalfHeight: null},
      camera: this.camera, time, dpr, uniforms: this.uniforms, objects: [this.ground.draw],
      highlight: {primary: null, secondary: null}, gizmo: null, skeleton: null, cylinders: null, stats: {drawCalls: 0}});
    this.frames++;
    this.redraw = false;
  }

  private wireCamera(): void {
    const {signal} = this.listeners;
    this.canvas.addEventListener('pointerdown', e => {
      if (e.button !== 0 || this.pointer) return;
      this.pointer = {id: e.pointerId, x: e.clientX, y: e.clientY};
      this.canvas.setPointerCapture(e.pointerId);
    }, {signal});
    this.canvas.addEventListener('pointermove', e => {
      const p = this.pointer;
      if (p?.id !== e.pointerId) return;
      this.camera = orbitViewCamera(this.camera, e.clientX - p.x, e.clientY - p.y);
      p.x = e.clientX; p.y = e.clientY; this.redraw = true;
    }, {signal});
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      this.canvas.addEventListener(name, e => { if (this.pointer?.id === e.pointerId) this.pointer = null; }, {signal});
    }
    this.canvas.addEventListener('wheel', e => {
      e.preventDefault();
      this.camera = zoomViewCamera(this.camera, Math.exp(e.deltaY * .0012));
      this.redraw = true;
    }, {signal, passive: false});
  }

  private releaseEffect(): void {
    this.pending?.abort(); this.pending = null;
    this.clock?.clear(); this.clock = null;
    if (this.core.vfx) {
      this.core.vfx.destroy(); this.lastReleased = {...this.core.vfx.stats}; this.core.vfx = null;
    }
    this.redraw = true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.listeners.abort();
    if (this.pointer && this.canvas.hasPointerCapture(this.pointer.id)) this.canvas.releasePointerCapture(this.pointer.id);
    this.pointer = null;
    this.releaseEffect(); this.ground.dispose(); this.core.destroy(); this.context.unconfigure();
  }

  snapshot() {
    return {ready: !!this.clock, loading: !!this.pending, frames: this.frames,
      size: [this.core.width, this.core.height], camera: structuredClone(this.camera), clock: this.clock?.snapshot() ?? null,
      gpu: this.core.vfx ? {...this.core.vfx.stats} : null, compute: this.core.vfx?.gpu?.snapshot() ?? null,
      lastReleased: this.lastReleased};
  }
}
