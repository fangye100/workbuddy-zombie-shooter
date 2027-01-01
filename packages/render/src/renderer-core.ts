import {ActorStreams, ACTOR_STREAM_LAYOUTS} from './actor-streams';
import {SceneDepth} from './scene-depth';
import { INSTANCE_MATRIX_LAYOUT, StaticInstanceStream, type StaticInstance } from './static-instances';
/**
 * RendererCore —— Game Editor 的引擎帧绘制核心（packages/render）。
 *
 * 与 ADR-001 一致：编辑器是消费者，本类只负责「持有 GPU 资源 + 把一份
 * 已经完全解析好的帧描述（RenderFrameInput）编码成 4 个 WebGPU pass」。
 * 它不认识任何编辑器概念（选中 / 层级 / 材质槽 / gizmo 模式），
 * 这些语义都由调用方（LabRenderer）在构造 RenderFrameInput 时已经物化。
 *
 * Pass 顺序（与 docs/07 §4.4 一致）：
 *   1. scene   MRT → hdr(rgba16float) + aux(rgba16float, a = 描边 mask)
 *   2. outline inverted hull，cullMode front，只画轮廓外圈
 *   3. post    全屏：bloom → exposure → tonemap → sRGB → 半调 → grading → 暗角
 *   4. gizmo   Transform Gizmo（无深度，绘于 swapchain 之上）
 */

import type { GpuContext } from '@aether/gfx';
import * as m4 from '@aether/core';
import { VERTEX_LAYOUT, SKIN_LAYOUT, packSkin } from '@aether/scene';
import { SCENE_WGSL } from './shaders/scene.wgsl';
import { actorStreamShader, DYNAMIC_INSTANCE_ATTRIBUTES_WGSL, DYNAMIC_PREDICATED_UNIT_WGSL, DYNAMIC_WGSL } from './shaders/dynamic.wgsl';
import { remapSkinnedOutline } from './outline-index';
import { POST_WGSL } from './shaders/post.wgsl';
import { GIZMO_WGSL } from './shaders/gizmo.wgsl';
import { buildGizmoHandles, type GizmoMode } from './gizmo';
import { ComicSkyPass } from './comic-sky';
import { ContactShadowPass } from './contact-shadows';
import type { VfxPass } from './vfx-pass';
import {ProceduralDecalPass} from './procedural-decals';
import { createAlbedoTexture } from './albedo-texture';
import type { ComicSkyData } from '@aether/scene';

/**
 * 正交投影的裁剪体半深度（世界单位）。正交下相机 distance 只决定裁剪范围，
 * 与画面大小无关，所以给一个远大于任何角色包围盒的固定值就够，不必随模型自适应。
 */
const ORTHO_DEPTH = 500;

/**
 * 骨骼 X-ray 叠加层用的极简 line-list 着色器：无光照，只把顶点用帧矩阵的 viewProj
 * 投到屏幕，输出纯色。画在后处理之后的 swapchain 之上、不做深度测试，所以骨骼会
 * 透视网格显示（X-ray）。viewProj 复用 frameBuf（偏移 0 处就是 mat4x4），颜色走
 * 一个独立 16B 的 uniform。内联而非新增 .wgsl 文件，减少 Vite 加载器耦合。
 */
const SKELETON_WGSL = /* wgsl */ `
struct Frame { vp: mat4x4<f32> };
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<uniform> color: vec4<f32>;
@vertex fn vs(@location(0) pos: vec3<f32>) -> @builtin(position) vec4<f32> {
  return frame.vp * vec4<f32>(pos, 1.0);
}
@fragment fn fs() -> @location(0) vec4<f32> { return color; }
`;

/**
 * 蒙皮包裹器圆柱体：pos + normal + 顶点色，半透明。
 * 只乘一个**固定**方向光（不读场景灯光）—— 包裹器是编辑辅助体，不该被关卡打光影响，
 * 也不该随场景 toon 预设变色；明暗只为了圆柱体看起来有体积而不是一片色。
 */
const CYLINDER_WGSL = /* wgsl */ `
struct Frame { vp: mat4x4<f32> };
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<uniform> tint: vec4<f32>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) nrm: vec3<f32>,
  @location(1) col: vec3<f32>,
};

@vertex fn vs(
  @location(0) p: vec3<f32>,
  @location(1) n: vec3<f32>,
  @location(2) c: vec3<f32>,
) -> VSOut {
  var o: VSOut;
  o.pos = frame.vp * vec4<f32>(p, 1.0);
  o.nrm = n;
  o.col = c;
  return o;
}

@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  let L = normalize(vec3<f32>(0.42, 0.80, 0.43));
  let ndl = max(dot(normalize(i.nrm), L), 0.0);
  // 0.45 底光：背光面不至于黑掉，保证任何视角下包裹器都看得见
  let shade = 0.45 + 0.55 * ndl;
  return vec4<f32>(i.col * shade, tint.a);
}
`;

export type RenderGizmoMode = GizmoMode;

/** 帧绘制所需的相机子集（引擎只关心这三项） */
export interface RenderCamera {
  target: readonly [number, number, number];
  distance: number;
  yaw: number;
}

/** 帧绘制所需的参数子集（引擎只关心这几项） */
export interface RenderFrameParams {
  outlineEnabled: boolean;
  debugMode: number;
  cameraElevation: number;
  /**
   * 正交投影的**半高**（世界单位）；`null` = 透视投影（主视图 / 资产预览的既有行为）。
   *
   * 非 null 时 `drawFrame` 用 `m4.ortho` 代替 `m4.perspective`——绑定面板的正/侧视
   * 必须是无透视畸变的正交视图，否则圆柱体的半径 / 骨长比例会被近大远小带偏，
   * 「包裹器有没有穿出模型」根本目测不准。
   */
  orthoHalfHeight: number | null;
  /** 透视视口可按观察范围扩大远裁剪距离。 */
  perspectiveFar?: number;
  /** 镜头到最近几何包围盒的保守距离。提供时，远景可收紧深度范围。 */
  perspectiveClearance?: number;
}

const PERSPECTIVE_FOV_Y = Math.PI / 4;

export function perspectiveNear(distance: number, aspect: number, far: number, clearance = 0): number {
  if (clearance <= 0) return 0.1;
  // 近裁面四角也要落在镜头周围的净空球内。保留一半余量给轮廓、动画和运行期物件。
  const halfHeight = Math.tan(PERSPECTIVE_FOV_Y / 2);
  const cornerDistance = Math.hypot(1, halfHeight, halfHeight * aspect);
  return Math.max(0.1, Math.min(distance / 4, far / 4, clearance / (2 * cornerDistance)));
}

/** 单个子网格的绘制描述（bind group 已由调用方解析好） */
export interface CoreSubMeshDraw {
  indexStart: number;
  indexCount: number;
  visible: boolean;
  /** 该子网格的 scene bind group（材质槽 + 变换槽均已装箱） */
  bindGroup: GPUBindGroup | undefined;
  /** 是否画 inverted-hull 描边（= 生效材质的 outlineScale > 0.001） */
  outline: boolean;
}

/** 单个物体的绘制描述 */
export interface CoreObjectDraw {
  /** 共享同一只读子网格绑定组的物件可按矩阵实例化。 */
  instance?: StaticInstance;
  vertexBuffer: GPUBuffer;
  /** 蒙皮顶点缓冲；非蒙皮物体为 null（调用方已与原始语义一致传 !） */
  skinVb: GPUBuffer | null;
  indexBuffer: GPUBuffer;
  visible: boolean;
  subMeshes: CoreSubMeshDraw[];
}

/**
 * 两层高亮描边（复用 outline 管线，各带独立的 toon/material buffer）。
 *
 * 2026-09-03 L-2：字段名从 `selected` / `hovered` 中性化为 `primary` / `secondary`。
 * "hovered" 是鼠标交互语义，引擎里不该出现 —— 引擎只知道「有两层高亮要画，
 * 第一层压过第二层」。调用方（编辑器）负责把自己的 selected/hovered 状态映射过来，
 * 映射点集中在 `apps/editor/src/features/selection-outline.feature.ts` 一处。
 *
 * 优先级语义不变：同一子网格上 primary 命中时不再画 secondary。
 */
export interface CoreHighlight {
  primary: { objIndex: number; sub: number | null; bindGroup: GPUBindGroup } | null;
  secondary: { objIndex: number; sub: number | null; bindGroup: GPUBindGroup } | null;
}

/** gizmo 绘制描述（origin / quat 由调用方按 local/world 算好） */
export interface CoreGizmo {
  origin: readonly [number, number, number];
  quat: m4.Quat;
  mode: RenderGizmoMode;
  activeAxis: number | null;
}

/**
 * 骨骼 X-ray 叠加层：一组 line-list 线段（每两个顶点构成一段），由调用方（编辑器）
 * 用「关节世界坐标」算好。引擎只负责在后处理之后把它画到 swapchain 之上、不做深度
 * 测试（即透视网格），从而呈现 X-ray 骨骼。颜色为最终色（不经 tonemap）。
 */
export interface CoreSkeletonOverlay {
  /** 线段端点（世界空间，与顶点同一把尺子）；长度必须是 3 的倍数且 ≥ 6 */
  positions: Float32Array<ArrayBuffer>;
  /** 线段颜色（0..1，最终色，不经 tonemap） */
  color: [number, number, number];
}

/**
 * 蒙皮包裹器（Skin Wrapper）叠加层：一组 **三角形**（triangle-list），由调用方
 * （编辑器 / binding 模块）用「关节世界坐标 + 每骨半径」算好，用来把每个 joint 的
 * 代理圆柱体以半透明实体画在模型上。
 *
 * 与 `CoreSkeletonOverlay` 同层：同样绘于后处理之后、swapchain 之上且**不做深度测试**
 * （X-ray）—— 否则包裹器会被模型挡住，而它的全部意义恰恰是「看见被网格包住的体积」。
 * 顶点色为最终色（不经 tonemap），只乘一个固定方向光的明暗项来给出体积感。
 */
export interface CoreCylinderOverlay {
  /**
   * 交错顶点数组，stride = 9 floats（36 B）：pos(3) + normal(3) + color(3)。
   * 长度必须是 9 的倍数；不引索，按 triangle-list 顺序绘制。
   */
  vertices: Float32Array<ArrayBuffer>;
  /** 整体不透明度（0..1）。圆柱体互相重叠时靠它避免糊成一片 */
  alpha: number;
}

/**
 * 一个动态实例的 CPU 端打包宽度（float 数）= 80 B：
 *   [0..3]   posX, posY, posZ, yaw(弧度)
 *   [4..7]   scaleX, scaleY, scaleZ, paletteBase(global matrix offset)
 *   [8..11]  albedoR, albedoG, albedoB, poseIndex(local pose index)
 *   [12..15] clipFrameCount, phase01, flags(蒙皮/刚体/脱离/部位标记), jointStride
 *   [16..19] transitionWeight, snapshotMatrixBase, impactPulse, burnClock (0=off; 1+simulationSeconds=on)
 *
 * 与 `dynamic.wgsl.ts` 的 `struct DInst`（5 × vec4f）一一对应；改一边必须改另一边
 * （三处同步的第三处在 runtime-bridge 的打包循环）。
 */
export const DYNAMIC_INSTANCE_FLOATS = 20;
const DYNAMIC_INSTANCE_ATTRIBUTES: GPUVertexBufferLayout = {
  arrayStride: DYNAMIC_INSTANCE_FLOATS * 4,
  stepMode: 'instance',
  attributes: Array.from({length: 5}, (_, i) => ({ shaderLocation: 8 + i, offset: 16 * i, format: 'float32x4' })),
};
/** Dynamic.wgsl partClip shares these instance bits. */
export const DYNAMIC_PART_DETACHED = 4;
export const DYNAMIC_PART_MASK = 8;
export const DYNAMIC_PLAYER_PORTRAIT = 16;
/** For these rows anim.xy contains the second baked pose index and its blend weight. */
export const DYNAMIC_POSE_INTERPOLATION = 32;
/** 刚体模式每实例 12 float（3×vec4 基向量）；与 20-float 实例行并存。 */
export const RIGID_INSTANCE_FLOATS = 12;

/** 与姿态快照生产者按相同的 64 行边界扩容，小批次保留实际行数。 */
export function reserveDynamicPoseRows(count: number): number {
  return count < 64 ? count : Math.ceil(count / 64) * 64;
}

/**
 * 一批动态实例的绘制描述（WU-3）。
 *
 * 关键性质：**不占用 `transformBuf` 的静态槽位**。MAX_OBJECTS = 64 是静态场景物件的
 * 硬上限（来自 transformBuf 大小），运行时热实体（设计目标 500 只）必须走这条独立
 * 路径，否则会把关卡本身挤掉。实例变换走 storage buffer，容量只受显存约束。
 *
 * 顶点/索引数据只在 `meshId` 首次出现时上传一次（core 缓存 GPU buffer，ADR-001：
 * GPU 资源归 core 所有）；之后每帧只需重传 `instances`。
 */
export interface CoreDynamicBatch {
  /** 独立Preview资源域；缺省保持原Play/角色资源owner。 */
  owner?: string;
  /** Explicit slot within a private owner for a batch whose global draw order can shift. */
  instanceSlot?: number;
  /** A snapshot-only draw uploaded and validated in its private slot. */
  prepared?: PreparedSnapshotDraw;
  onPreparedFailure?: () => CoreDynamicBatch | void;
  onPreparedEncoded?: () => void;
  onPreparedSubmitted?: () => void;
  syncPartFlags?: () => void;
  /** 静态无纹理批次：缓存网格、材质与实例槽都通过 preload 后才能绘制。 */
  preloadedStatic?: true;
  /** Changed ranges are float offsets [start,end) relative to the preceding revision. */
  poseTransitions?: { data: Float32Array<ArrayBuffer>; revision: number; changedRanges?: readonly number[] };
  albedo?: ImageBitmap | null;
  /**
   * 网格缓存键。同一个 key 的顶点/索引只上传一次，之后忽略 `vertices`/`indices`。
   * 建议带参数（如 `capsule:r0.35:h1.8`），改参数即换 key，避免旧网格阴魂不散。
   */
  meshId: string;
  /** Different draw ranges can share one uploaded geometry. */
  geometryKey?: string;
  /** 交错顶点数组，stride = 15 floats（60 B），与 VERTEX_LAYOUT 一致 */
  vertices: Float32Array<ArrayBuffer>;
  indices: Uint32Array<ArrayBuffer>;
  /**
   * 蒙皮顶点数据（4 关节下标 + 4 权重 / 顶点，docs/20 §3.3）。
   * null = 代理网格（胶囊）：core 会上传全零的 skin slot，shader 按
   * flags bit0=0 跳过蒙皮 —— 管线声明了 slot 1 就必须绑，哪怕不读。
   */
  skin: { joints: Uint16Array; weights: Float32Array } | null;
  /** Batch contract: every row is skinned and opaque, with no rigid transforms. */
  opaqueSkin?: true;
  /** 实例数组，长度 ≥ count × DYNAMIC_INSTANCE_FLOATS */
  instances: Float32Array<ArrayBuffer>;
  /** Optional producer revision: increment on every write to this array. Omit for late mutations. */
  instanceRevision?: number;
  /** 实际实例数（≤ instances.length / DYNAMIC_INSTANCE_FLOATS） */
  count: number;
  /**
   * 共享纹理键（可选）：不同 meshId 但同一张图（例如同一 profile 的所有碎块外表面）
   * 只创建一份 GPUTexture/材质，按内容身份复用，避免每块各复制一份大图。
   */
  textureKey?: string;
  /**
   * 子网格绘制区间（可选）：同一个 meshId 的几何可被多个批次复用，只画各自的
   * indexStart..+indexCount（切口/外表面不同材质）。缺省画全部索引。
   */
  indexStart?: number;
  indexCount?: number;
  /**
   * 刚体模式实例基向量（可选）：每实例 12 个 float（3×vec4，xyz = 基向量）。
   * 提供时调用方需在实例行 anim.z 置 bit1；缺省/长度不足则该实例按旧 yaw 分支绘制。
   * 与 20-float 行并存，不改动 palette/transition/impactPulse/burnClock 语义。
   */
  rigid?: Float32Array<ArrayBuffer>;
  /** Local footprint for instances with DYNAMIC_PART_DETACHED. */
  detachedBounds?: { min: readonly number[]; max: readonly number[] };
  /** Optional exact world footprint per instance: x,y,z,yaw,rx,rz. */
  contactBoxes?: Float32Array<ArrayBuffer>;
  /** 是否画 inverted-hull 描边（默认风格的动态实体建议开） */
  outline: boolean;
}

export interface PreparedSnapshotDraw {
  valid(): boolean;
  draw(pass: GPURenderPassEncoder, outline: boolean): number;
}

interface DynamicMeshBuffers {
  vbuf: GPUBuffer;
  ibuf: GPUBuffer;
  indexFormat: GPUIndexFormat;
  skinVb: GPUBuffer;
  indexCount: number;
  inkIbuf?: GPUBuffer;
  /** Exclusive upper bound including joint indices on zero-weight lanes. */
  jointReadLimit?: number;
}

interface ActorAttributePipelines {
  full: GPURenderPipeline; quiet: GPURenderPipeline; ink: GPURenderPipeline;
  whole: GPURenderPipeline; wholeQuiet: GPURenderPipeline; wholeInk: GPURenderPipeline;
}
type UnitActorPipelines = Pick<ActorAttributePipelines, 'whole' | 'wholeQuiet' | 'wholeInk'>;

export interface SnapshotDrawSlot extends PreparedSnapshotDraw {
  /** Null on synchronous failure. The receipt belongs to this slot and upload revision. */
  upload(batch: CoreDynamicBatch): Promise<boolean> | null;
}

/** 一帧的全部 CPU 端 uniform 数据（调用方填好，本类只负责上传） */
export interface CoreFrameUniforms {
  frame: Float32Array<ArrayBuffer>;
  lights: Float32Array<ArrayBuffer>;
  toon: Float32Array<ArrayBuffer>;
  post: Float32Array<ArrayBuffer>;
  material: Float32Array<ArrayBuffer>;
  transform: Float32Array<ArrayBuffer>;
  /** 第一层高亮的 toon / material（编辑器映射为「选中」） */
  primaryToon: Float32Array<ArrayBuffer>;
  primaryMat: Float32Array<ArrayBuffer>;
  /** 第二层高亮的 toon / material（编辑器映射为「悬停」，被第一层压过） */
  secondaryToon: Float32Array<ArrayBuffer>;
  secondaryMat: Float32Array<ArrayBuffer>;
}

/** drawFrame 的完整输入：一份已完全解析的帧 */
export interface RenderFrameInput {
  decals?:Float32Array<ArrayBuffer>;
  sky?: ComicSkyData | null;
  contacts?: { data: Float32Array<ArrayBuffer> | (() => Float32Array<ArrayBuffer>); color: readonly number[]; opacity: number;
    /** Producer returns the same view only while its contact rows are unchanged. */
    persistent?: boolean } | null;
  p: RenderFrameParams;
  camera: RenderCamera;
  time: number;
  dpr: number;
  uniforms: CoreFrameUniforms;
  /** Optional dirty sources from a persistent producer. Unversioned hosts still upload their full tables. */
  uniformChanges?: { packedFrame: boolean; materialSlots: number[]; transformSlots: number[];
    primaryToon: boolean; primaryMat: boolean; secondaryToon: boolean; secondaryMat: boolean };
  objects: CoreObjectDraw[];
  highlight: CoreHighlight;
  gizmo: CoreGizmo | null;
  /** 骨骼 X-ray 叠加层（可选）；存在则在后处理之后绘于 swapchain 之上 */
  skeleton: CoreSkeletonOverlay | null;
  /** 蒙皮包裹器圆柱体叠加层（可选）；存在则紧跟骨骼层绘于 swapchain 之上 */
  cylinders: CoreCylinderOverlay | null;
  /**
   * 动态实例批次（可选，WU-3）。运行时热实体（僵尸等）走这里，
   * **不消耗 `transformBuf` 的 64 个静态槽位**。null / 空数组 = 本帧没有动态实体。
   */
  dynamicBatches?: CoreDynamicBatch[] | null;
  stats: { drawCalls: number };
}

const HDR_FORMAT: GPUTextureFormat = 'rgba16float';
const DEPTH_FORMAT: GPUTextureFormat = 'depth24plus';

// uniform 布局常量与装箱函数已归入 ./frame-uniforms（2026-09-03 L-3）：
// buffer 尺寸和写进 buffer 的字段顺序是同一件事的两半，必须放一起。
import {
  FRAME_FLOATS,
  LIGHTS_FLOATS,
  MAX_MATERIAL_SLOTS,
  MAX_OBJECTS,
  POST_FLOATS,
  SLOT_BYTES,
  SLOT_FLOATS,
  TOON_FLOATS,
} from './frame-uniforms';

/** gizmo 期望在屏幕上占据的像素长度（按相机距离自动缩放，保持恒定大小） */
const GIZMO_SCREEN_PX = 90;

function writeUniformSlots(queue: GPUQueue, buffer: GPUBuffer, source: Float32Array<ArrayBuffer>, slots: number[]): void {
  slots.sort((a,b) => a-b);
  for (let i=0;i<slots.length;) {
    const start=slots[i++]!;
    let end=start+1;
    while (i<slots.length && slots[i]!<=end) end=Math.max(end,slots[i++]!+1);
    queue.writeBuffer(buffer,start*SLOT_BYTES,source.subarray(start*SLOT_FLOATS,end*SLOT_FLOATS));
  }
}

interface CoreGizmoHandle {
  id: string;
  mode: GizmoMode;
  axis: number;
  baseColor: [number, number, number];
  vbuf: GPUBuffer;
  ibuf: GPUBuffer;
  colorBuf: GPUBuffer;
  bindGroup: GPUBindGroup;
  indexCount: number;
}

export class RendererCore {
  private submissions = 0;
  /** 此画布成功提交到 GPU 队列的帧数。 */
  get submittedFrames(): number { return this.submissions; }

  vfx: VfxPass | null = null;
  private readonly skyPass: ComicSkyPass;
  private readonly contactPass: ContactShadowPass;
  private readonly decalPass:ProceduralDecalPass;
  readonly device: GPUDevice;
  private readonly canvas: HTMLCanvasElement;
  /**
   * 本核心独占的画布上下文。
   *
   * 2026-09-03 多画布改造：原先 `drawFrame` 用 `gpu.context`（GpuContext 持有的**主画布**
   * 单例上下文）取 swapchain，导致同一进程里第二个渲染目标（资产预览画布）会错误地画到
   * 主画布。现在每个 RendererCore 在构造时自己 `getContext('webgpu')` 并 configure 自己的
   * 画布 —— 一个 device 可同时驱动多个画布上下文，预览实例与主视图因此完全独立。
   */
  private readonly ctx: GPUCanvasContext;
  readonly format: GPUTextureFormat;
  readonly sampler: GPUSampler;

  // ---- 管线 / 布局 ----
  readonly sceneLayout: GPUBindGroupLayout;
  readonly postLayout: GPUBindGroupLayout;
  readonly gizmoLayout: GPUBindGroupLayout;
  readonly mainPipeline: GPURenderPipeline;
  readonly outlinePipeline: GPURenderPipeline;
  private readonly instanceMain: GPURenderPipeline;
  private readonly instanceOutline: GPURenderPipeline;
  private readonly staticStream = new StaticInstanceStream();
  get staticInstanceStats() { return this.staticStream.stats; }
  releaseStaticInstances(): void { this.staticStream.destroy(); }
  readonly postPipeline: GPURenderPipeline;
  readonly gizmoPipeline: GPURenderPipeline | null = null;

  // ---- uniform buffer（引擎拥有，调用方通过 RenderFrameInput 上传内容）----
  readonly frameBuf: GPUBuffer;
  readonly lightsBuf: GPUBuffer;
  readonly toonBuf: GPUBuffer;
  readonly postBuf: GPUBuffer;
  readonly materialBuf: GPUBuffer;
  readonly transformBuf: GPUBuffer;
  /** 两层高亮各自的 toon / material buffer（命名中性化见 CoreHighlight 注释） */
  readonly primaryToonBuf: GPUBuffer;
  readonly primaryMatBuf: GPUBuffer;
  readonly secondaryToonBuf: GPUBuffer;
  readonly secondaryMatBuf: GPUBuffer;

  // ---- gizmo 资源 ----
  private readonly gizmoModelBuf: GPUBuffer;
  private readonly gizmoHandles: CoreGizmoHandle[] = [];

  // ---- 骨骼 X-ray 叠加层（line-list，无光照，绘于后处理之后透视网格） ----
  private readonly skeletonLayout: GPUBindGroupLayout;
  private readonly skeletonPipeline: GPURenderPipeline;
  private readonly skeletonColorBuf: GPUBuffer;
  private skeletonBindGroup: GPUBindGroup | null = null;
  private skeletonVb: GPUBuffer | null = null;
  private skeletonVbCap = 0;

  // ---- 蒙皮包裹器圆柱体叠加层（triangle-list，半透明，X-ray） ----
  private readonly cylinderLayout: GPUBindGroupLayout;
  private readonly cylinderPipeline: GPURenderPipeline;
  private readonly cylinderTintBuf: GPUBuffer;
  private cylinderBindGroup: GPUBindGroup | null = null;
  private cylinderVb: GPUBuffer | null = null;
  private cylinderVbCap = 0;

  // ---- 动态实例（instancing，绕开 transformBuf 的 64 静态槽位；见 CoreDynamicBatch）----
  private readonly dynamicLayout: GPUBindGroupLayout;
  private readonly dynamicMaterialLayout: GPUBindGroupLayout;
  private readonly dynamicPipeline: GPURenderPipeline;
  private readonly dynamicOutlinePipeline: GPURenderPipeline;
  private readonly opaqueSkinPipeline: GPURenderPipeline;
  private readonly opaqueSkinOutlinePipeline: GPURenderPipeline;
  private readonly opaqueSkinQuietPipeline: GPURenderPipeline;
  private readonly actorWholePipeline: GPURenderPipeline;
  private readonly actorWholeQuietPipeline: GPURenderPipeline;
  private readonly actorWholeOutlinePipeline: GPURenderPipeline;
  private actorAttributePipelines?: ActorAttributePipelines;
  private unitActorPipelines?: UnitActorPipelines;
  private actorAttributeBuffers = false;
  private readonly splitActorStreams: boolean;
  /** 实例数组 storage buffer，按需求惰性扩容（容量只增不减） */
  /**
   * 🔴 动态实例 buffer 必须**每批次一份**。
   *
   * 同一帧内的多次 `queue.writeBuffer` 与随后的 `pass.drawIndexed` 之间没有顺序保证：
   * 写入是在 queue 上入队、命令缓冲在 submit 后才执行，所以只要多批共用一份 buffer、
   * 每次都写 offset 0，**所有 draw 读到的都是最后一次上传的数据** —— 同屏多个角色会
   * 互相借用位置与颜色（数量不等时还会读到上一帧的残留尾巴）。
   * 见 PR #3 review（codex P1 / copilot）。
   */
  private dynamicInstSlots: { buf: GPUBuffer; bg: GPUBindGroup; cap: number; poseBuf: GPUBuffer; rigidBuf: GPUBuffer; rigidCap: number;
    paletteIndependent?: boolean; snapshotArgs?: GPUBuffer; streams?: ActorStreams; lastSplit?: boolean;
    instanceData?: Float32Array<ArrayBuffer> | undefined; instanceRevision?: number; instanceCount?: number;
    poseData?: Float32Array<ArrayBuffer>; poseRevision?: number }[] = [];
  /**
   * 烘焙姿态调色板 storage buffer（binding 4，docs/20 §3.2）：所有角色的
   * 全部烘焙帧拼成一块，Play 装配完一次性 `setDynamicPalette` 上传，
   * 整场不变。null = 本轮没有真模型角色（bind group 绑哑 buffer 兜底）。
   */
  private dynamicPaletteBuf: GPUBuffer | null = null;
  private dynamicPalettePartsByOffset: Map<number, Float32Array<ArrayBuffer>> | undefined;
  private readonly dynamicOwnedInstSlots = new Map<string, typeof this.dynamicInstSlots>();
  private readonly staticDynamicPreloads = new Map<string, { ready: boolean }>();
  /** 哑调色板（单个恒等 mat4）：palette 未设置时让 bind group 始终可建 */
  private readonly dummyPaletteBuf: GPUBuffer;
  /** 诊断：setDynamicPalette 实际上传次数（探针断言「重传已发生」的可观测信号） */
  paletteUploadCount = 0;
  /** meshId → 已上传的代理网格 GPU buffer（core 持有，调用方无需管理生命周期） */
  private readonly dynamicMeshes = new Map<string, DynamicMeshBuffers>();

  // ---- 渲染目标 ----
  private hdrTex: GPUTexture | null = null;
  private auxTex: GPUTexture | null = null;
  // 场景、VFX 与后处理共用当前渲染目标的视图。
  private hdrView: GPUTextureView | null = null;
  private auxView: GPUTextureView | null = null;
  readonly sceneDepth:SceneDepth;
  private get depthTex(){return this.sceneDepth.texture;}
  private postBindGroup: GPUBindGroup | null = null;

  // 画布尺寸由 core 持有；编辑器通过 core.width / core.height 读取（resize 时更新）
  width = 1;
  height = 1;
  private destroyed = false;

  // ---- 逐帧复用的矩阵 / 向量（viewProj / invViewProj / eyeVec 供编辑器 gizmo 命中测试读取，故公开）----
  private readonly proj = m4.mat4();
  private readonly view = m4.mat4();
  readonly viewProj = m4.mat4();
  readonly invViewProj = m4.mat4();
  readonly eyeVec: [number, number, number] = [0, 0, 0];

  // gizmo 绘制期复用的中间量（getGizmoInfo 要读，故公开）
  readonly gizmoModel = m4.mat4();
  gizmoK = 1;
  gizmoOrigin: [number, number, number] = [0, 0, 0];
  gizmoAxes: [number, number, number][] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  private readonly gizmoColorScratch = new Float32Array([1, 1, 1, 1]);

  constructor(gpu: GpuContext, canvas: HTMLCanvasElement, options: {splitActorStreams?: boolean} = {}) {
    this.canvas = canvas;
    this.device = gpu.device;
    this.splitActorStreams = !!options.splitActorStreams && gpu.device.limits.maxVertexBuffers >= 4;
    this.sceneDepth=new SceneDepth(this.device);
    this.skyPass = new ComicSkyPass(this.device, HDR_FORMAT, DEPTH_FORMAT);
    this.contactPass = new ContactShadowPass(this.device, HDR_FORMAT, DEPTH_FORMAT);
    this.format = gpu.format;

    // 独占画布上下文：configure 自己的 canvas，使本核心独立于任何「主画布」上下文
    // （预览实例与主视图因此能共存于同一 device）。
    const ctx = canvas.getContext('webgpu');
    if (ctx === null) throw new Error('RendererCore: 无法获取 WebGPU 画布上下文');
    ctx.configure({ device: gpu.device, format: gpu.format, alphaMode: 'opaque' });
    this.ctx = ctx;

    // ---- 场景 bind group layout ----
    const sceneModule = this.device.createShaderModule({ label: 'scene', code: SCENE_WGSL });
    this.checkModule(sceneModule);
    this.sceneLayout = this.device.createBindGroupLayout({
      label: 'scene',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        {
          binding: 2,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
        // binding 3 在 vs_outline 里也要读（mat.flags.y = 描边倍率），必须同时可见
        {
          binding: 3,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
        { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        // 5/6：albedo 贴图
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        // 7：关节矩阵调色板（storage 只读，仅顶点阶段用）
        { binding: 7, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      ],
    });

    // 碎片刚体模式用 alpha 淡出；其他动态实体 alpha=1，视觉与原不透明输出一致。
    const alphaBlendTarget = (t: GPUColorTargetState): GPUColorTargetState => ({
      format: t.format,
      blend: {
        color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      },
    });
    const targets: GPUColorTargetState[] = [{ format: HDR_FORMAT }, { format: HDR_FORMAT }];

    const sceneLayout = this.device.createPipelineLayout({ bindGroupLayouts: [this.sceneLayout] });
    const scenePipeline = (pass: 'main' | 'outline', instanced: boolean) => {
      const suffix = instanced ? '_instances' : '';
      const buffers = [VERTEX_LAYOUT, SKIN_LAYOUT];
      if (instanced) buffers.push(INSTANCE_MATRIX_LAYOUT);
      return this.device.createRenderPipeline({
        label: 'scene-' + pass + suffix, layout: sceneLayout,
        vertex: { module: sceneModule, entryPoint: 'vs_' + pass + suffix, buffers },
        fragment: { module: sceneModule, entryPoint: 'fs_' + pass, targets },
        primitive: { topology: 'triangle-list', cullMode: pass === 'outline' ? 'front' : 'none', frontFace: 'ccw' },
        depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: pass === 'main', depthCompare: 'less' },
      });
    };
    this.mainPipeline = scenePipeline('main', false);
    this.outlinePipeline = scenePipeline('outline', false);
    this.instanceMain = scenePipeline('main', true);
    this.instanceOutline = scenePipeline('outline', true);

    // 后处理与 albedo 贴图共用一个线性采样器。必须在 bind group 创建之前就位
    this.sampler = this.device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 8,
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });

    // ---- uniform buffer ----
    this.frameBuf = this.uniform(FRAME_FLOATS * 4, 'frame');
    this.decalPass=new ProceduralDecalPass(this.device,this.frameBuf,HDR_FORMAT,DEPTH_FORMAT);
    this.checkModule(this.decalPass.module);
    this.checkModule(this.decalPass.computeModule);
    this.lightsBuf = this.uniform(LIGHTS_FLOATS * 4, 'lights');
    this.toonBuf = this.uniform(TOON_FLOATS * 4, 'toon');
    this.postBuf = this.uniform(POST_FLOATS * 4, 'post');
    this.materialBuf = this.uniform(MAX_MATERIAL_SLOTS * SLOT_BYTES, 'materials');
    this.transformBuf = this.uniform(MAX_OBJECTS * SLOT_BYTES, 'transforms');
    this.primaryToonBuf = this.uniform(TOON_FLOATS * 4, 'primaryToon');
    this.primaryMatBuf = this.uniform(SLOT_BYTES, 'primaryMat');
    this.secondaryToonBuf = this.uniform(TOON_FLOATS * 4, 'secondaryToon');
    this.secondaryMatBuf = this.uniform(SLOT_BYTES, 'secondaryMat');

    // ---- 后处理 ----
    const postModule = this.device.createShaderModule({ label: 'post', code: POST_WGSL });
    this.checkModule(postModule);
    const postLayout = this.device.createBindGroupLayout({
      label: 'post',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    });
    this.postLayout = postLayout;

    this.postPipeline = this.device.createRenderPipeline({
      label: 'post',
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [postLayout] }),
      vertex: { module: postModule, entryPoint: 'vs_fullscreen' },
      fragment: { module: postModule, entryPoint: 'fs_post', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list' },
    });

    // ---- Transform Gizmo 管线（position-only，unlit 纯色，绘于后处理之上）----
    const gizmoModule = this.device.createShaderModule({ label: 'gizmo', code: GIZMO_WGSL });
    this.checkModule(gizmoModule);
    this.gizmoLayout = this.device.createBindGroupLayout({
      label: 'gizmo',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    // 注意：字段声明里 gizmoPipeline 初值 null，这里立即赋值（类型 GPURenderPipeline）
    this.gizmoPipeline = this.device.createRenderPipeline({
      label: 'gizmo',
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.gizmoLayout] }),
      vertex: {
        module: gizmoModule,
        entryPoint: 'vs_main',
        buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
      },
      fragment: { module: gizmoModule, entryPoint: 'fs_main', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    this.gizmoModelBuf = this.uniform(64, 'gizmoModel');
    for (const h of buildGizmoHandles()) {
      const vbuf = this.device.createBuffer({
        label: `gizmo-${h.id}-v`,
        size: h.positions.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      const ibuf = this.device.createBuffer({
        label: `gizmo-${h.id}-i`,
        size: h.indices.byteLength,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      this.device.queue.writeBuffer(vbuf, 0, h.positions);
      this.device.queue.writeBuffer(ibuf, 0, h.indices);
      const colorBuf = this.uniform(16, `gizmo-${h.id}-col`);
      this.device.queue.writeBuffer(colorBuf, 0, new Float32Array([...h.color, 1]));
      const bindGroup = this.device.createBindGroup({
        label: `gizmo-${h.id}`,
        layout: this.gizmoLayout,
        entries: [
          { binding: 0, resource: { buffer: this.frameBuf } },
          { binding: 1, resource: { buffer: this.gizmoModelBuf } },
          { binding: 2, resource: { buffer: colorBuf } },
        ],
      });
      this.gizmoHandles.push({
        id: h.id,
        mode: h.mode,
        axis: h.axis,
        baseColor: h.color,
        vbuf,
        ibuf,
        colorBuf,
        bindGroup,
        indexCount: h.indices.length,
      });
    }

    // ---- 骨骼 X-ray 叠加层（line-list，无光照，绘于后处理之后，透视网格） ----
    const skModule = this.device.createShaderModule({ label: 'skeleton', code: SKELETON_WGSL });
    this.checkModule(skModule);
    this.skeletonLayout = this.device.createBindGroupLayout({
      label: 'skeleton',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    this.skeletonPipeline = this.device.createRenderPipeline({
      label: 'skeleton',
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.skeletonLayout] }),
      vertex: {
        module: skModule,
        entryPoint: 'vs',
        buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
      },
      fragment: { module: skModule, entryPoint: 'fs', targets: [{ format: this.format }] },
      primitive: { topology: 'line-list' },
    });
    this.skeletonColorBuf = this.uniform(16, 'skeleton-color');
    this.skeletonBindGroup = this.device.createBindGroup({
      label: 'skeleton',
      layout: this.skeletonLayout,
      entries: [
        { binding: 0, resource: { buffer: this.frameBuf } },
        { binding: 1, resource: { buffer: this.skeletonColorBuf } },
      ],
    });

    // ---- 蒙皮包裹器圆柱体（triangle-list + alpha 混合） ----
    const cyModule = this.device.createShaderModule({ label: 'cylinder', code: CYLINDER_WGSL });
    this.checkModule(cyModule);
    this.cylinderLayout = this.device.createBindGroupLayout({
      label: 'cylinder',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    this.cylinderPipeline = this.device.createRenderPipeline({
      label: 'cylinder',
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.cylinderLayout] }),
      vertex: {
        module: cyModule,
        entryPoint: 'vs',
        // stride 36B：pos(12) + normal(12) + color(12)
        buffers: [{
          arrayStride: 36,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x3' },
            { shaderLocation: 1, offset: 12, format: 'float32x3' },
            { shaderLocation: 2, offset: 24, format: 'float32x3' },
          ],
        }],
      },
      fragment: {
        module: cyModule,
        entryPoint: 'fs',
        targets: [{
          format: this.format,
          // 标准 alpha 混合：src.rgb*a + dst.rgb*(1-a)
          blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          },
        }],
      },
      // 不写深度、不做深度测试：包裹器是 X-ray 辅助体，必须盖在模型之上
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    this.cylinderTintBuf = this.uniform(16, 'cylinder-tint');
    this.cylinderBindGroup = this.device.createBindGroup({
      label: 'cylinder',
      layout: this.cylinderLayout,
      entries: [
        { binding: 0, resource: { buffer: this.frameBuf } },
        { binding: 1, resource: { buffer: this.cylinderTintBuf } },
      ],
    });

    // ---- 动态实例（instancing，绘于 pass 1 的同一 MRT + depth，不占静态槽位）----
    const dyModule = this.device.createShaderModule({ label: 'dynamic', code: DYNAMIC_WGSL });
    this.checkModule(dyModule);
    this.dynamicLayout = this.device.createBindGroupLayout({
      label: 'dynamic',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        // toon 的 visibility 必须带上 VERTEX：vs_outline 要读 toon.outline 算描边宽度。
        // 只给 FRAGMENT 的话顶点阶段引用它 → 运行时报 "not in the binding visibility"，
        // 而 tsc / vite build 完全查不出来（WGSL 编译错误只在 device 上暴露）。
        {
          binding: 2,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        // 4：烘焙姿态调色板（storage 只读，仅顶点阶段查表蒙皮，docs/20 §3.2）
        { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        // 6：刚体模式基向量（flags bit1）。碎块用，角色批次绑哑 buffer 不读它。
        { binding: 6, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      ],
    });
    const dyVertex = {
      module: dyModule,
      // slot 0 = VERTEX_LAYOUT（location 0..4），slot 1 = SKIN_LAYOUT（location 5/6，
      // joints uint16×4 + weights f32×4）—— 与静态通道同一套蒙皮顶点约定（docs/20 §3.3）。
      // 胶囊批次没有蒙皮数据，core 会上传全零的 skin slot 顶点缓冲占位
      // （管线声明了 slot 就必须绑，validation 不看 shader 是否真的读它）。
      buffers: [VERTEX_LAYOUT, SKIN_LAYOUT],
    } as const;
    this.dynamicMaterialLayout = this.device.createBindGroupLayout({ label: 'dynamic-material', entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ] });
    const dyLayout = this.device.createPipelineLayout({ bindGroupLayouts: [this.dynamicLayout, this.dynamicMaterialLayout] });
    const dyMain = {
      label: 'dynamic',
      layout: dyLayout,
      vertex: { ...dyVertex, entryPoint: 'vs_main' },
      fragment: { module: dyModule, entryPoint: 'fs_main', targets: targets.map(alphaBlendTarget) },
      primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
      // 逐实例淡出需要 alpha 混合；alpha=1 的实例输出与原来一致。
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'less' },
    } satisfies GPURenderPipelineDescriptor;
    const dyOutline = {
      label: 'dynamic-outline',
      layout: dyLayout,
      vertex: { ...dyVertex, entryPoint: 'vs_outline' },
      fragment: { module: dyModule, entryPoint: 'fs_outline', targets: targets.map(alphaBlendTarget) },
      // inverted hull：只画背面，让外扩的壳只在轮廓外圈露出一条边
      primitive: { topology: 'triangle-list', cullMode: 'front', frontFace: 'ccw' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'less' },
    } satisfies GPURenderPipelineDescriptor;
    this.dynamicPipeline = this.device.createRenderPipeline(dyMain);
    this.dynamicOutlinePipeline = this.device.createRenderPipeline(dyOutline);
    const actor = (outline: boolean, whole: boolean, quiet: boolean, attributes?: GPUShaderModule, unit?: GPUShaderModule): GPURenderPipelineDescriptor => {
      const p = outline ? dyOutline : dyMain;
      return { ...p,
        label: p.label + (whole ? '-opaque-whole' : '-opaque-skin') + (quiet ? '-quiet' : '') + (unit ? '-unit' : attributes ? '-attributes' : ''),
        vertex: { ...p.vertex, ...(attributes && { module: unit ?? attributes, buffers: [...dyVertex.buffers, ...(this.splitActorStreams ? ACTOR_STREAM_LAYOUTS : [DYNAMIC_INSTANCE_ATTRIBUTES])] }),
          constants: { opaqueActor: 1, ...(whole && { noActorParts: 1 }) } },
        // Opaque main surfaces preserve AUX; outline keeps its existing writes.
        fragment: { ...p.fragment,
          constants: outline ? {} : { ...(whole && { noActorParts: 1 }), ...(quiet && { omitTransientSurface: 1 }) },
          targets: [targets[0]!, outline ? targets[1]! : { ...targets[1]!, writeMask: 0 }] },
      };
    };
    const build = (outline: boolean, whole: boolean, quiet: boolean) => this.device.createRenderPipeline(actor(outline, whole, quiet));
    this.opaqueSkinPipeline = build(false, false, false);
    this.opaqueSkinQuietPipeline = build(false, false, true);
    this.opaqueSkinOutlinePipeline = build(true, false, false);
    this.actorWholePipeline = build(false, true, false);
    this.actorWholeQuietPipeline = build(false, true, true);
    this.actorWholeOutlinePipeline = build(true, true, false);
    // Limit the measured GPU fast path to the adapter family it was measured on.
    const info = this.device.adapterInfo, limits = this.device.limits;
    if (info.vendor === 'qualcomm' && info.architecture === 'adreno-7xx' && !info.isFallbackAdapter &&
      limits.maxVertexBuffers >= 3 && limits.maxVertexAttributes >= 13 && limits.maxVertexBufferArrayStride >= DYNAMIC_INSTANCE_ATTRIBUTES.arrayStride) {
      // Allocate ordinary slots with both usages from the start. Publishing
      // the optional pipelines never replaces a valid storage slot in flight.
      this.actorAttributeBuffers = true;
      const attributes = this.device.createShaderModule({ label: 'dynamic-instance-attributes', code: this.splitActorStreams ? actorStreamShader(false) : DYNAMIC_INSTANCE_ATTRIBUTES_WGSL });
      void this.prepareActorAttributePipelines({
        full: actor(false, false, false, attributes), quiet: actor(false, false, true, attributes), ink: actor(true, false, false, attributes),
        whole: actor(false, true, false, attributes), wholeQuiet: actor(false, true, true, attributes), wholeInk: actor(true, true, false, attributes),
      });
      void this.prepareUnitActorPipelines(unit => ({
        whole: actor(false, true, false, attributes, unit), wholeQuiet: actor(false, true, true, attributes, unit),
        wholeInk: actor(true, true, false, attributes, unit),
      }));
    }

    // 哑调色板（单个恒等 mat4，64 B）：dynamicLayout 声明了 binding 4，实例 bind group
    // 创建时必须给一个 storage buffer —— 纯胶囊 Play（未 setDynamicPalette）也要能画。
    // flags bit0=0 的实例不读 palette，绑哑 buffer 只是满足 validation。
    this.dummyPaletteBuf = this.device.createBuffer({
      label: 'dynamic-palette-dummy',
      size: 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    this.device.queue.writeBuffer(this.dummyPaletteBuf, 0, identity);
  }

  private async prepareActorAttributePipelines(descriptors: Record<keyof NonNullable<RendererCore['actorAttributePipelines']>,GPURenderPipelineDescriptor>): Promise<void> {
    try {
      const pipeline = (key: keyof typeof descriptors) => this.device.createRenderPipelineAsync(descriptors[key]);
      const [full,quiet,ink,whole,wholeQuiet,wholeInk] = await Promise.all([
        pipeline('full'),pipeline('quiet'),pipeline('ink'),pipeline('whole'),pipeline('wholeQuiet'),pipeline('wholeInk'),
      ]);
      if (!this.destroyed) this.actorAttributePipelines = {full,quiet,ink,whole,wholeQuiet,wholeInk};
    } catch (error) {
      if (!this.destroyed) console.warn('[render] 实例属性管线不可用，保留 storage 蒙皮:', error);
    }
  }

  private async prepareUnitActorPipelines(describe: (unit: GPUShaderModule) => Record<keyof UnitActorPipelines, GPURenderPipelineDescriptor>): Promise<void> {
    try {
      // Module creation reports a device validation error, unlike an async
      // pipeline rejection. Pop the scope before yielding to other GPU owners.
      const device = this.device;
      device.pushErrorScope('validation');
      let unit: GPUShaderModule;
      let validation: Promise<GPUError | null>;
      try { unit = device.createShaderModule({label: 'dynamic-predicated-unit', code: this.splitActorStreams ? actorStreamShader(true) : DYNAMIC_PREDICATED_UNIT_WGSL}); }
      finally { validation = device.popErrorScope(); }
      const error = await validation;
      if (error) throw error;
      if (this.destroyed) return;
      const descriptors = describe(unit);
      const pipeline = (key: keyof UnitActorPipelines) => this.device.createRenderPipelineAsync(descriptors[key]);
      const [whole, wholeQuiet, wholeInk] = await Promise.all([pipeline('whole'), pipeline('wholeQuiet'), pipeline('wholeInk')]);
      if (!this.destroyed) this.unitActorPipelines = {whole, wholeQuiet, wholeInk};
    } catch (error) {
      if (!this.destroyed) console.warn('[render] 单位缩放蒙皮管线不可用，保留原蒙皮:', error);
    }
  }

  /** WGSL 编译错误默认只在控制台里一闪而过，这里把行号一起打出来 */
  private checkModule(module: GPUShaderModule): void {
    void module.getCompilationInfo().then((info) => {
      for (const msg of info.messages) {
        const where = `[${module.label}] ${msg.lineNum}:${msg.linePos}`;
        if (msg.type === 'error') console.error(`${where} ${msg.message}`);
        else if (msg.type === 'warning') console.warn(`${where} ${msg.message}`);
      }
    });
  }
  clearDecalResources():void {this.decalPass.clear();}
  decalSnapshot(){return this.decalPass.snapshot();}
  setDecalBackend(backend:import('./procedural-decals').DecalBackend):void {this.decalPass.setBackend(backend);}
  readDecalVisibleCount(){return this.decalPass.readVisibleCount();}

  /**
   * 按 `meshId` 取（或首次上传）动态实例的代理网格。
   *
   * GPU buffer 由 core 持有并缓存（ADR-001）：调用方每帧传全量 `vertices`/`indices`
   * 也不会重复上传，只在 key 首次出现时用一次。改参数要换 key（如 `capsule:r0.35:h1.8`）。
   *
   * skin slot（stride 24 B/顶点，SKIN_LAYOUT）始终上传：真模型带 joints/weights，
   * 代理网格传全零 —— 管线声明了 slot 1，draw 时缺绑即 validation error，
   * 与 shader 是否读它无关。
   */
  private dynamicMesh(
    b: CoreDynamicBatch,
  ): DynamicMeshBuffers | null {
    const hit = this.dynamicMeshes.get(b.geometryKey ?? b.meshId);
    if (hit !== undefined) return hit;
    if (b.vertices.length === 0 || b.indices.length === 0) return null;
    // 部分分配失败要原子回收：任何 createBuffer 抛错都销毁已建 buffer 并记录诊断，
    // 不能把半成品留在 GPU 上（Stop 时也找不到它们）。
    const created: GPUBuffer[] = [];
    try {
      return this.buildDynamicMesh(b, created);
    } catch (e) {
      for (const buf of created) buf.destroy();
      this.dynamicFailureCount++;
      this.dynamicErrors.set(b.meshId, b.meshId + '：' + (e instanceof Error ? e.message : String(e)));
      return null;
    }
  }

  /** 逐网格的 GPU 构建失败原因（成功构建会清除该项；全部恢复后 getter 返回 null）。 */
  private readonly dynamicErrors = new Map<string, string>();
  private readonly dynamicBatchResults = new Map<string, 'ready' | 'failed'>();
  /** 原绘制路径实际完成上传及draw编码后的状态；分配成功不等于接管成功。 */
  dynamicBatchState(batches: readonly CoreDynamicBatch[]): 'pending' | 'ready' | 'failed' {
    if (batches.some(b=>this.dynamicBatchResults.get(b.meshId)==='failed')) return 'failed';
    return batches.length>0 && batches.every(b=>this.dynamicBatchResults.get(b.meshId)==='ready') ? 'ready' : 'pending';
  }

  /** Preflight shared geometry before a draw can hide any source geometry. */
  async preloadDynamicGeometry(b: CoreDynamicBatch): Promise<boolean> {
    if (this.destroyed) return false;
    const key = b.geometryKey ?? b.meshId;
    const d = this.device;
    d.pushErrorScope('out-of-memory');
    d.pushErrorScope('validation');
    let mesh: ReturnType<RendererCore['dynamicMesh']> = null;
    let ready = false;
    try {
      mesh = this.dynamicMesh(b);
      ready = mesh !== null;
    } catch (error) { this.recordDynamicFailure(key, error); }
    const results = await Promise.allSettled([d.popErrorScope(), d.popErrorScope()]);
    if (!mesh || this.dynamicMeshes.get(key) !== mesh) return false;
    const error = results.find(r => r.status === 'rejected' || r.value !== null);
    if (!ready || error) {
      this.removeDynamicMesh(key, mesh);
      this.recordDynamicFailure(key, error?.status === 'fulfilled' ? error.value?.message : '动态资源预载失败');
      return false;
    }
    return true;
  }

  hasSnapshotMaterial(b: CoreDynamicBatch): boolean {
    return b.albedo ? this.dynamicMaterials.has(this.dynamicMaterialKey(b)) : this.solidDynamicMaterialCache !== null;
  }

  /** Prevalidate the immutable pass and full storage capacity. Runtime changes only buffer contents. */
  async preloadSnapshotDraw(b: CoreDynamicBatch, capacity: number): Promise<SnapshotDrawSlot | null> {
    if (this.destroyed || !b.owner || !b.poseTransitions || !b.rigid || !Number.isInteger(capacity) || capacity < 1 ||
      b.instances.length !== capacity * DYNAMIC_INSTANCE_FLOATS || b.rigid.length !== capacity * RIGID_INSTANCE_FLOATS) return null;
    const d = this.device, owner = b.owner, index = b.instanceSlot ?? 0;
    const key = b.geometryKey ?? b.meshId, materialKey = this.dynamicMaterialKey(b);
    const mesh = this.dynamicMeshes.get(key);
    // The ordinary actor draw owns the shared material and creates it before this preflight.
    const material = b.albedo ? this.dynamicMaterials.get(materialKey)?.material : this.solidDynamicMaterialCache;
    if (!mesh || !material) return null;
    const first = Math.max(0, b.indexStart ?? 0), count = Math.min(b.indexCount ?? mesh.indexCount, mesh.indexCount - first);
    if (count <= 0) return null;

    d.pushErrorScope('out-of-memory');
    d.pushErrorScope('validation');
    let prepared: SnapshotDrawSlot | null = null;
    let slot: RendererCore['dynamicInstSlots'][number] | null = null;
    let failure: unknown;
    try {
      slot = this.dynamicInstSlot(index, capacity, b.poseTransitions.data.byteLength, owner, true);
      if (!slot) throw new Error('冻结快照槽分配失败');
      if (slot.snapshotArgs) throw new Error('冻结快照槽已预载');
      const target = slot, poseBytes = b.poseTransitions.data.byteLength;
      // firstInstance stays zero. Only instanceCount changes between formal draws.
      const args = new Uint32Array([count, 0, first, 0, 0]);
      const indirect = target.snapshotArgs = d.createBuffer({
        label: `${b.meshId}-draw-${index}`, size: args.byteLength,
        usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
      });
      d.queue.writeBuffer(indirect, 0, args);
      const record = (outline: boolean) => {
        const encoder = d.createRenderBundleEncoder({
          colorFormats: [HDR_FORMAT, HDR_FORMAT], depthStencilFormat: DEPTH_FORMAT,
        });
        const draws = this.encodeDynamic(encoder, b, mesh, target, material, capacity, outline, indirect);
        return { bundle: encoder.finish(), draws };
      };
      const plain = record(false), outlined = b.outline ? record(true) : plain;
      const ownsMaterial = () => b.albedo
        ? this.dynamicMaterials.get(materialKey)?.material === material : this.solidDynamicMaterialCache === material;
      let healthy = true, upload = 0;
      const valid = () => healthy && !this.destroyed && target.snapshotArgs === indirect &&
        this.dynamicOwnedInstSlots.get(owner)?.[index] === target && this.dynamicMeshes.get(key) === mesh && ownsMaterial();
      prepared = {
        valid,
        upload: batch => {
          if (batch !== b || !valid() || !Number.isInteger(b.count) || b.count < 1 || b.count > capacity ||
            b.instances.length !== capacity * DYNAMIC_INSTANCE_FLOATS || b.rigid?.length !== capacity * RIGID_INSTANCE_FLOATS ||
            b.poseTransitions?.data.byteLength !== poseBytes) return null;
          const sequence = ++upload;
          d.pushErrorScope('out-of-memory');
          d.pushErrorScope('validation');
          let written = false;
          try {
            delete target.poseData;
            this.uploadDynamicInstances(b, target, b.count);
            args[1] = b.count;
            d.queue.writeBuffer(indirect, 4, args, 1, 1);
            written = true;
          } catch (error) { this.recordDynamicFailure(b.meshId, error); }
          const receipt = Promise.allSettled([d.popErrorScope(), d.popErrorScope()]).then(results => {
            if (upload !== sequence || !valid()) return false;
            const error = results.find(r => r.status === 'rejected' || r.value !== null);
            if (!error) return written;
            healthy = false;
            this.recordDynamicFailure(b.meshId, error.status === 'fulfilled' ? error.value?.message : error.reason);
            return false;
          });
          return written ? receipt : null;
        },
        draw: (pass, outline) => {
          const draw = outline ? outlined : plain;
          pass.executeBundles([draw.bundle]);
          return draw.draws;
        },
      };
    } catch (error) { failure = error; }
    const errors = await Promise.allSettled([d.popErrorScope(), d.popErrorScope()]);
    for (const error of errors) {
      if (error.status === 'rejected') failure ??= error.reason;
      else if (error.value) failure ??= error.value.message;
    }
    if (failure === undefined && prepared?.valid()) return prepared;
    const slots = this.dynamicOwnedInstSlots.get(owner);
    if (slot && slots?.[index] === slot) {
      this.destroyDynamicSlot(slot);
      delete slots[index];
      this.recordDynamicFailure(b.meshId, failure ?? '冻结快照资源已失效');
    }
    return null;
  }

  /** 预建一组静态实例的所有 GPU 资源。错误域只包住同步创建命令；await 前先全部弹栈。 */
  async preloadStaticDynamicBatch(b: CoreDynamicBatch, capacity: number): Promise<boolean> {
    if (this.destroyed || !b.preloadedStatic || b.skin !== null || b.albedo || b.poseTransitions) return false;
    const key = b.meshId;
    const existing = this.staticDynamicPreloads.get(key);
    if (existing) return existing.ready;
    const state = { ready: false };
    this.staticDynamicPreloads.set(key, state);
    const d = this.device;
    d.pushErrorScope('out-of-memory');
    d.pushErrorScope('validation');
    let created = false, failure: string | null = null;
    try {
      created = this.dynamicMesh(b) !== null && this.solidDynamicMaterial(key) !== null
        && this.dynamicInstSlot(0, capacity, 64, key, true) !== null;
    } catch (e) { failure = e instanceof Error ? e.message : String(e); }
    const validation = d.popErrorScope(), outOfMemory = d.popErrorScope();
    const errors = await Promise.allSettled([validation, outOfMemory]);
    if (this.staticDynamicPreloads.get(key) !== state) return false;
    for (const error of errors) {
      if (error.status === 'rejected') failure ??= String(error.reason);
      else if (error.value) failure ??= error.value.message;
    }
    if (!created || failure !== null) {
      this.releaseDynamicOwner(key);
      this.recordDynamicFailure(key, failure ?? '静态实例资源分配失败');
      return false;
    }
    state.ready = true;
    return true;
  }
  /** 当前仍处于失败状态的网格诊断（无失败为 null）。 */
  /** 本会话累计的 GPU 网格构建失败次数（诊断观察；成功不归零）。 */
  dynamicFailureCount = 0;
  get dynamicError(): string | null {
    const first = this.dynamicErrors.values().next();
    return first.done ? null : first.value;
  }

  private buildDynamicMesh(
    b: CoreDynamicBatch,
    created: GPUBuffer[],
  ): DynamicMeshBuffers | null {
    const vbuf = this.device.createBuffer({
      label: `dyn-${b.meshId}-v`,
      size: b.vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    // 立即登记：后续 ibuf/skinVb 创建失败时 catch 才能回收它。
    created.push(vbuf);
    // triangle-list 允许 0xffff。描边去重只映射到同值顶点第一次出现的位置，索引不会增大。
    const indexFormat: GPUIndexFormat = b.indices.some(i => i > 0xffff) ? 'uint32' : 'uint16';
    const uploadIndex = (label: string, indices: Uint32Array<ArrayBuffer>): GPUBuffer => {
      let data: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer> = indices;
      if (indexFormat === 'uint16') {
        // writeBuffer 的字节数须为 4 的倍数；补齐的末项不计入 drawIndexed。
        data = new Uint16Array(indices.length + (indices.length & 1));
        data.set(indices);
      }
      const buf = this.device.createBuffer({label, size: data.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST});
      created.push(buf);
      this.device.queue.writeBuffer(buf, 0, data);
      return buf;
    };
    const ibuf = uploadIndex(`dyn-${b.meshId}-i`, b.indices);
    this.device.queue.writeBuffer(vbuf, 0, b.vertices);
    const vcount = b.vertices.length / 15;
    const skinVb = this.device.createBuffer({
      label: `dyn-${b.meshId}-skin`,
      size: Math.max(24, vcount * 24),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    created.push(skinVb);
    this.device.queue.writeBuffer(
      skinVb,
      0,
      b.skin === null ? new Uint8Array(vcount * 24) : packSkin(b.skin.joints, b.skin.weights, vcount),
    );
    // 几何与材质分离：材质按 textureKey（或 meshId）共享，避免同图重复建 GPUTexture。
    const mesh: DynamicMeshBuffers = { vbuf, ibuf, indexFormat, skinVb, indexCount: b.indices.length };
    if (this.actorAttributeBuffers && b.skin && b.opaqueSkin) {
      let upper = 0;
      for (const joint of b.skin.joints) upper = Math.max(upper, joint + 1);
      mesh.jointReadLimit = upper;
    }
    if (b.skin && b.opaqueSkin && b.outline) {
      const indices = remapSkinnedOutline(b.vertices, b.indices, b.skin.joints, b.skin.weights);
      if (indices) {
        mesh.inkIbuf = uploadIndex(`dyn-${b.meshId}-ink-i`, indices);
      }
    }
    this.dynamicMeshes.set(b.geometryKey ?? b.meshId, mesh);
    this.dynamicErrors.delete(b.meshId);
    return mesh;
  }

  /** 动态材质缓存：textureKey（内容身份）或 meshId → 纹理 + bind group。 */
  private readonly dynamicMaterials = new Map<string, { texture: GPUTexture; material: GPUBindGroup }>();
  private dynamicMaterialKey(b: CoreDynamicBatch): string { return b.textureKey ?? ('mesh:' + b.meshId); }
  private materialFor(b: CoreDynamicBatch): GPUBindGroup | null {
    if (b.albedo === null || b.albedo === undefined) return this.solidDynamicMaterial();
    const key = this.dynamicMaterialKey(b);
    const hit = this.dynamicMaterials.get(key);
    if (hit !== undefined) return hit.material;
    // 事务：纹理在创建瞬间就登记；后续 mip/绑定组任一步失败都销毁它，不留半成品。
    let texture: GPUTexture | null = null;
    try {
      const created = createAlbedoTexture(this.device, b.albedo, (tex) => { texture = tex; });
      texture = created;
      const material = this.device.createBindGroup({ layout: this.dynamicMaterialLayout, entries: [
        { binding: 0, resource: created.createView() }, { binding: 1, resource: this.sampler },
      ] });
      this.dynamicMaterials.set(key, { texture: created, material });
      this.dynamicErrors.delete('dynamic-material:' + key);
      return material;
    } catch (e) {
      texture?.destroy();
      this.recordDynamicFailure('dynamic-material:' + key, e);
      return null;
    }
  }

  /** 记录动态批次构建/绘制失败：诊断可读、计数可见，调用方据此降级而不中断主帧。 */
  private recordDynamicFailure(key: string, e: unknown): void {
    this.dynamicFailureCount++;
    this.dynamicErrors.set(key, key + '：' + (e instanceof Error ? e.message : String(e)));
  }

  /** 共享白色材质（无 albedo 的批次用；颜色由实例 color 提供）。懒创建。 */
  private solidDynamicMaterialCache: GPUBindGroup | null = null;
  private solidDynamicTexture: GPUTexture | null = null;
  private solidDynamicMaterial(owner?: string): GPUBindGroup | null {
    const key = owner ? owner + ':solid' : null;
    if (key) {
      const hit = this.dynamicMaterials.get(key);
      if (hit) return hit.material;
    } else if (this.solidDynamicMaterialCache !== null) return this.solidDynamicMaterialCache;
    const tex = this.device.createTexture({ label: 'dyn-solid', size: [1, 1], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    try {
      this.device.queue.writeTexture({ texture: tex }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1]);
      const material = this.device.createBindGroup({
        label: 'dyn-solid-material', layout: this.dynamicMaterialLayout,
        entries: [{ binding: 0, resource: tex.createView() }, { binding: 1, resource: this.sampler }],
      });
      if (key) this.dynamicMaterials.set(key, { texture: tex, material });
      else { this.solidDynamicTexture = tex; this.solidDynamicMaterialCache = material; }
      this.dynamicErrors.delete('dynamic-solid-material');
      return material;
    } catch (e) {
      // 事务：绑定组失败时本次新建的纹理不能留在 GPU 上。
      tex.destroy();
      this.recordDynamicFailure('dynamic-solid-material', e);
      return null;
    }
  }

  /** 丢弃全部已缓存的动态代理网格（换关卡 / 代理体参数变了时调用） */
  clearDynamicMeshes(): void {
    for (const key of this.staticDynamicPreloads.keys()) this.releaseDynamicOwner(key);
    for (const m of this.dynamicMeshes.values()) {
      m.vbuf.destroy();
      m.ibuf.destroy();
      m.skinVb.destroy();
      m.inkIbuf?.destroy();
    }
    this.dynamicMeshes.clear();
    this.dynamicBatchResults.clear();
  }

  /** 只释放指定前缀的动态代理网格（碎片 Reset/换代用，不触碰角色或其它 owner）。 */
  releaseDynamicMeshesWithPrefix(prefix: string, keep: ReadonlySet<string> = new Set()): void {
    for (const [id, m] of [...this.dynamicMeshes]) {
      if (!id.startsWith(prefix) || keep.has(id)) continue;
      this.removeDynamicMesh(id, m);
    }
  }

  private removeDynamicMesh(id: string, m: DynamicMeshBuffers): void {
    m.vbuf.destroy(); m.ibuf.destroy(); m.skinVb.destroy();
    m.inkIbuf?.destroy();
    this.dynamicMeshes.delete(id);
    this.dynamicErrors.delete(id);
    this.dynamicBatchResults.delete(id);
  }

  private destroyDynamicSlot(slot: RendererCore['dynamicInstSlots'][number]): void {
    slot.streams?.destroy();
    slot.buf.destroy();
    slot.poseBuf.destroy();
    slot.rigidBuf.destroy();
    slot.snapshotArgs?.destroy();
  }

  /** Preview仅释放自己命名的几何/材质/实例槽，不撤下共享角色palette或Editor资源。 */
  releaseDynamicOwner(owner: string): void {
    if (!owner) throw new Error('动态资源 owner 不能为空');
    if (this.staticDynamicPreloads?.delete(owner)) {
      const mesh = this.dynamicMeshes.get(owner);
      if (mesh) this.removeDynamicMesh(owner, mesh);
    } else this.releaseDynamicMeshesWithPrefix(owner + ':');
    for (const [key, value] of this.dynamicMaterials) if (key.startsWith(owner + ':')) {
      value.texture.destroy(); this.dynamicMaterials.delete(key); this.dynamicErrors.delete('dynamic-material:' + key);
    }
    for (const slot of this.dynamicOwnedInstSlots.get(owner) ?? []) if (slot) {
      this.destroyDynamicSlot(slot);
    }
    this.dynamicOwnedInstSlots.delete(owner);
    for (const key of this.dynamicErrors.keys()) if (key.startsWith(owner + ':') || key.startsWith('dynamic-material:' + owner + ':')) this.dynamicErrors.delete(key);
  }

  /** 新 Play 会话开始时清空动态构建诊断（失败计数按会话口径，不跨 Stop 累加）。 */
  resetDynamicDiagnostics(): void {
    this.dynamicFailureCount = 0;
    this.dynamicErrors.clear();
    this.dynamicBatchResults.clear();
  }

  /**
   * 上传（或撤下）烘焙姿态调色板（binding 4，docs/20 §3.2）。
   *
   * Play 装配期调一次：把所有角色拼接好的 `Float32Array[pose × jointCount × 16]`
   * 一次性写进 storage buffer，整场不变。传 null = 撤下（Stop 时随
   * `releaseDynamicResources` 自动发生，一般无需手动调）。
   *
   * buffer 更换后作废绑定旧调色板的 slot。静态与冻结快照槽只绑定永久哑调色板。
   */
  setDynamicPalette(data: Float32Array<ArrayBuffer> | null): void {
    this.dynamicPalettePartsByOffset = undefined; // legacy caller may mutate the same array
    this.setDynamicPaletteParts(data?.length ? [data] : []);
  }

  /** Baked parts are immutable; retain writes at the same canonical byte offset. */
  setDynamicPaletteParts(parts: readonly Float32Array<ArrayBuffer>[]): void {
    const bytes = parts.reduce((total, part) => total + part.byteLength, 0);
    const before = this.dynamicPaletteBuf;
    if (bytes === 0 || !before || before.size < bytes) {
      const limit = this.device.limits?.maxStorageBufferBindingSize ?? Math.max(bytes, 4 * 1024 * 1024);
      // Reserve room for normal progressive actor registration without rebinding all instance slots.
      // Above that window, grow geometrically within the device's supported binding size.
      const size = Math.max(bytes, Math.min(limit, Math.max(4 * 1024 * 1024, (before?.size ?? 0) * 2)));
      const buffer = bytes ? this.device.createBuffer({ label: 'dynamic-palette', size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }) : null;
      this.replaceDynamicPaletteBuffer(buffer);
    }
    const buffer = this.dynamicPaletteBuf;
    if (!buffer) return;
    let offset = 0, changed = false;
    const previous = this.dynamicPalettePartsByOffset;
    const next = new Map<number, Float32Array<ArrayBuffer>>();
    for (const part of parts) {
      if (part.byteLength === 0) continue;
      if (previous?.get(offset) !== part) { this.device.queue.writeBuffer(buffer, offset, part); changed = true; }
      next.set(offset, part);
      offset += part.byteLength;
    }
    this.dynamicPalettePartsByOffset = next;
    if (changed) this.paletteUploadCount++;
  }

  private replaceDynamicPaletteBuffer(buffer: GPUBuffer | null): void {
    for (const s of this.dynamicInstSlots) if (s) { this.destroyDynamicSlot(s); }
    this.dynamicInstSlots = [];
    for (const [owner,slots] of this.dynamicOwnedInstSlots) {
      slots.forEach((s, i) => {
        if (!s || s.paletteIndependent) return;
        this.destroyDynamicSlot(s);
        delete slots[i];
      });
      if (!slots.some(Boolean)) this.dynamicOwnedInstSlots.delete(owner);
    }
    this.dynamicPaletteBuf?.destroy();
    this.dynamicPaletteBuf = buffer;
    this.dynamicPalettePartsByOffset = undefined;
  }

  /** 把若干批动态实例画进当前 pass；返回新增的 draw call 数 */
  private drawDynamicBatches(
    pass: GPURenderPassEncoder,
    batches: CoreDynamicBatch[],
    wantOutline: boolean,
    submittedParts?: CoreDynamicBatch[],
  ): number {
    let draws = 0;
    let dynamicIndex = 0;
    for (const b of batches) this.dynamicBatchResults.delete(b.meshId);
    for (let bi = 0; bi < batches.length; bi++) {
      const b = batches[bi];
      if (b === undefined) continue;
      if (b.prepared) {
        if (b.count <= 0) continue;
        try {
          if (!b.prepared.valid()) throw new Error('冻结快照资源已失效');
          draws += b.prepared.draw(pass, wantOutline);
          b.onPreparedEncoded?.();
          if (b.onPreparedSubmitted) submittedParts?.push(b);
          this.dynamicBatchResults.set(b.meshId,'ready');
        } catch (e) {
          this.dynamicBatchResults.set(b.meshId,'failed');
          this.recordDynamicFailure(b.meshId, e);
          const fallback = b.onPreparedFailure?.();
          // Contacts consume this same array later in the pass.
          if (fallback?.prepared?.valid()) {
            try {
              draws += fallback.prepared.draw(pass, wantOutline);
              batches[bi] = fallback;
            } catch (error) {
              this.recordDynamicFailure(b.meshId, error);
              fallback.onPreparedFailure?.();
              b.count = 0;
            }
          } else b.count = 0;
        }
        continue;
      }
      // Preloaded snapshots use private slots. Their appearance cannot shift
      // the ordinary actor slots and force new allocations on the hit frame.
      const slotIndex = dynamicIndex++;
      if (b.count <= 0) continue;
      const staticKey = b.preloadedStatic ? b.meshId : null;
      if (staticKey && this.staticDynamicPreloads.get(staticKey)?.ready === false) continue;
      const mesh = staticKey ? this.dynamicMeshes.get(staticKey) ?? null : this.dynamicMesh(b);
      if (mesh === null) { this.dynamicBatchResults.set(b.meshId,'failed'); continue; }
      // 防御：调用方给的 count 大于实际打包的实例数时按后者截断，不越界读
      const n = Math.min(b.count, Math.floor(b.instances.length / DYNAMIC_INSTANCE_FLOATS));
      if (n <= 0) continue;
      // 每批次写进自己的 buffer：共用一份则所有 draw 都会读到最后一次上传（见字段注释）
      // 局部资源构建/绘制失败只降级当前批次：记录诊断、跳过 draw，不让异常冲进主帧。
      try {
        const slot = staticKey
          ? (this.staticDynamicPreloads.get(staticKey)?.ready ? this.dynamicOwnedInstSlots.get(staticKey)?.[0] ?? null : null)
          : this.dynamicInstSlot(b.instanceSlot ?? slotIndex, n, b.poseTransitions?.data.byteLength, b.owner);
        if (slot === null || (staticKey && (slot.cap < n * DYNAMIC_INSTANCE_FLOATS * 4 || slot.rigidCap < n * RIGID_INSTANCE_FLOATS * 4))) {
          this.dynamicBatchResults.set(b.meshId,'failed'); continue;
        }
        const split = this.splitActorStreams && !!this.actorAttributePipelines && b.opaqueSkin === true && b.skin !== null && !b.rigid && !!(slot.buf.usage & GPUBufferUsage.VERTEX);
        this.uploadDynamicInstances(b, slot, n, split);
        const material = staticKey ? this.dynamicMaterials.get(staticKey + ':solid')?.material ?? null : this.materialFor(b);
        if (material === null) { this.dynamicBatchResults.set(b.meshId,'failed'); continue; }
        const encoded = this.encodeDynamic(pass, b, mesh, slot, material, n, wantOutline);
        if (!encoded) continue;
        draws += encoded;
        if (this.dynamicBatchResults.get(b.meshId)!=='failed') this.dynamicBatchResults.set(b.meshId,'ready');
      } catch (e) {
        this.recordDynamicFailure(b.meshId, e);
        this.dynamicBatchResults.set(b.meshId,'failed');
      }
    }
    for (const b of batches) if (this.dynamicBatchResults.get(b.meshId)==='ready') this.dynamicErrors.delete(b.meshId);
    return draws;
  }

  private uploadDynamicInstances(b: CoreDynamicBatch, slot: RendererCore['dynamicInstSlots'][number], n: number, split = false): void {
    b.syncPartFlags?.();
    const revision = b.syncPartFlags ? undefined : b.instanceRevision;
    if (slot.lastSplit !== split || revision === undefined || slot.instanceData !== b.instances || slot.instanceRevision !== revision || slot.instanceCount !== n) {
      // An unversioned upload invalidates any prior receipt in this slot.
      slot.instanceData = undefined;
      if (split) {
        slot.streams ??= new ActorStreams(this.device, Math.floor(slot.cap / (DYNAMIC_INSTANCE_FLOATS * 4)));
        slot.streams.upload(this.device.queue, b.instances, n);
      } else this.device.queue.writeBuffer(slot.buf, 0, b.instances, 0, n * DYNAMIC_INSTANCE_FLOATS);
      slot.lastSplit = split;
      if (revision !== undefined) {
        slot.instanceData = b.instances;
        slot.instanceRevision = revision;
        slot.instanceCount = n;
      }
    }
    if (b.rigid && b.rigid.length > 0) {
      const nRigid = Math.min(n, Math.floor(b.rigid.length / RIGID_INSTANCE_FLOATS));
      this.device.queue.writeBuffer(slot.rigidBuf, 0, b.rigid, 0, nRigid * RIGID_INSTANCE_FLOATS);
    }
    const pose = b.poseTransitions;
    if (pose && (slot.poseData !== pose.data || slot.poseRevision !== pose.revision)) {
      if (pose.changedRanges && slot.poseData === pose.data && slot.poseRevision === pose.revision - 1) {
        for (let i = 0; i < pose.changedRanges.length; i += 2) {
          const start = pose.changedRanges[i]!, end = pose.changedRanges[i + 1]!;
          this.device.queue.writeBuffer(slot.poseBuf, start * Float32Array.BYTES_PER_ELEMENT, pose.data, start, end - start);
        }
      } else {
        // New/reassigned buffers and consumers that skipped a revision need a complete snapshot.
        this.device.queue.writeBuffer(slot.poseBuf, 0, pose.data);
      }
      slot.poseData = pose.data;
      slot.poseRevision = pose.revision;
    }
  }

  private encodeDynamic(pass: GPURenderPassEncoder | GPURenderBundleEncoder, b: CoreDynamicBatch,
    mesh: NonNullable<ReturnType<RendererCore['dynamicMesh']>>, slot: RendererCore['dynamicInstSlots'][number],
    material: GPUBindGroup, n: number, wantOutline: boolean, indirect?: GPUBuffer): number {
    const first = Math.max(0, b.indexStart ?? 0);
    const count = Math.min(b.indexCount ?? mesh.indexCount, mesh.indexCount - first);
    if (count <= 0) return 0;
    pass.setBindGroup(0, slot.bg);
    pass.setBindGroup(1, material);
    pass.setVertexBuffer(0, mesh.vbuf);
    pass.setVertexBuffer(1, mesh.skinVb);
    pass.setIndexBuffer(mesh.ibuf, mesh.indexFormat);
    const opaque = b.opaqueSkin === true && b.skin !== null && !b.rigid;
    const whole=opaque&&!indirect&&this.canDrawWholeActor(b.instances,n);
    const attributes = this.actorAttributePipelines && opaque && !indirect && (slot.buf.usage & GPUBufferUsage.VERTEX)
      ? this.actorAttributePipelines : undefined;
    if (attributes) {
      if (this.splitActorStreams) slot.streams!.bind(pass);
      else pass.setVertexBuffer(2, slot.buf);
    }
    const unit = attributes && whole && this.unitActorPipelines && mesh.jointReadLimit
      && this.hasUnitActorRows(b.instances, n, mesh.jointReadLimit) ? this.unitActorPipelines : undefined;
    pass.setPipeline(opaque ? (indirect?this.opaqueSkinPipeline:this.actorSurfacePipeline(b.instances,n,whole,attributes,unit)) : this.dynamicPipeline);
    if (indirect) pass.drawIndexedIndirect(indirect, 0);
    else pass.drawIndexed(count, n, first);
    if (!wantOutline || !b.outline) return 1;
    if (mesh.inkIbuf) pass.setIndexBuffer(mesh.inkIbuf, mesh.indexFormat);
    pass.setPipeline(opaque ? (whole ? unit?.wholeInk ?? attributes?.wholeInk ?? this.actorWholeOutlinePipeline : attributes?.ink ?? this.opaqueSkinOutlinePipeline) : this.dynamicOutlinePipeline);
    if (indirect) pass.drawIndexedIndirect(indirect, 0);
    else pass.drawIndexed(count, n, first);
    return 2;
  }

  private canDrawWholeActor(instances:Float32Array,count:number):boolean {
    for(let o=0;o<count*DYNAMIC_INSTANCE_FLOATS;o+=DYNAMIC_INSTANCE_FLOATS)if((instances[o+14]!&DYNAMIC_PART_MASK)!==0)return false;
    return true;
  }

  private hasUnitActorRows(rows: Float32Array, count: number, jointReadLimit: number): boolean {
    for (let o=0; o<count*DYNAMIC_INSTANCE_FLOATS; o+=DYNAMIC_INSTANCE_FLOATS) {
      const stride = rows[o+15]!;
      if (rows[o+4] !== 1 || rows[o+5] !== 1 || rows[o+6] !== 1 || !Number.isInteger(stride) || stride < jointReadLimit) return false;
    }
    return true;
  }

  private actorSurfacePipeline(instances: Float32Array, count: number, whole=false, attributes?: ActorAttributePipelines, unit?: UnitActorPipelines): GPURenderPipeline {
    // One nonzero row keeps the entire draw on the full shader. Splitting or
    // regrouping instances here would change depth ties and draw order.
    for(let o=0;o<count*DYNAMIC_INSTANCE_FLOATS;o+=DYNAMIC_INSTANCE_FLOATS) {
      if(instances[o+18]!==0||instances[o+19]!==0)return whole ? unit?.whole ?? attributes?.whole ?? this.actorWholePipeline : attributes?.full ?? this.opaqueSkinPipeline;
    }
    return whole ? unit?.wholeQuiet ?? attributes?.wholeQuiet ?? this.actorWholeQuietPipeline : attributes?.quiet ?? this.opaqueSkinQuietPipeline;
  }

  /** 取（或按需扩容）第 `i` 个批次的实例 buffer + bind group。容量只增不减，避免每帧重建。 */
  private dynamicInstSlot(i: number, count: number, poseBytes?: number, owner?: string, staticOnly = false): (typeof this.dynamicInstSlots)[number] | null {
    const errorKey=(owner ? owner + ':' : '') + 'dynamic-instances-' + i;
    const instanceBytes = DYNAMIC_INSTANCE_FLOATS * 4;
    const rigidBytes = RIGID_INSTANCE_FLOATS * 4;
    const need = Math.max(count * instanceBytes, 4096);
    const needPose = poseBytes ?? 64;
    const slots = owner ? (this.dynamicOwnedInstSlots.get(owner) ?? []) : this.dynamicInstSlots;
    if (owner) this.dynamicOwnedInstSlots.set(owner, slots);
    const slot = slots[i];
    const needRigid = Math.max(count * rigidBytes, 64);
    const vertexUsage = this.actorAttributeBuffers && !staticOnly ? GPUBufferUsage.VERTEX : 0;
    if (slot !== undefined && slot.cap >= need && slot.poseBuf.size >= needPose && slot.rigidCap >= needRigid
      && !!slot.paletteIndependent === staticOnly) {
      return slot;
    }
    const reserved = !owner && !staticOnly && poseBytes !== undefined ? reserveDynamicPoseRows(count) : count;
    let capacity = count;
    if (reserved > count) {
      const limits = this.device.limits;
      const limit = Math.min(limits?.maxBufferSize ?? Infinity, limits?.maxStorageBufferBindingSize ?? Infinity);
      if (reserved * Math.max(instanceBytes, rigidBytes) <= limit) capacity = reserved;
    }
    // 事务：pose/实例/rigid/绑定组全部建好后才提交并替换旧 slot。
    // 任何一步失败只回收本次新建的 buffer；旧的有效 slot 与共享资源不去动。
    const created: GPUBuffer[] = [];
    try {
      const poseBuf = this.device.createBuffer({ label: `dynamic-pose-snapshots-${i}`,
        size: Math.max(64, needPose, slot?.poseBuf.size ?? 0), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      created.push(poseBuf);
      const buf = this.device.createBuffer({
        label: `dynamic-instances-${i}`,
        size: Math.max(4096, capacity * instanceBytes, slot?.cap ?? 0),
        // Direct actor draws use the same uploaded instance bytes at vertex rate.
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | vertexUsage,
      });
      created.push(buf);
      // 刚体基向量槽：即使本帧没有刚体批次也要存在（binding 6 必须可绑）。
      const rigidCap = Math.max(capacity * rigidBytes, 64, slot?.rigidCap ?? 0);
      const rigidBuf = this.device.createBuffer({
        label: 'dynamic-rigid-' + i,
        size: rigidCap,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      created.push(rigidBuf);
      const bg = this.device.createBindGroup({
        label: `dynamic-${i}`,
        layout: this.dynamicLayout,
        entries: [
          { binding: 0, resource: { buffer: this.frameBuf } },
          { binding: 1, resource: { buffer: this.lightsBuf } },
          { binding: 2, resource: { buffer: this.toonBuf } },
          { binding: 3, resource: { buffer: buf } },
          // palette 未上传时绑哑 buffer：validation 要求 binding 4 存在，
          // flags bit0=0 的实例不会真的读它
          { binding: 4, resource: { buffer: staticOnly ? this.dummyPaletteBuf : this.dynamicPaletteBuf ?? this.dummyPaletteBuf } },
          { binding: 5, resource: { buffer: poseBuf } },
          { binding: 6, resource: { buffer: rigidBuf } },
        ],
      });
      const next = { buf, bg, cap: buf.size, poseBuf, rigidBuf, rigidCap, paletteIndependent: staticOnly };
      slots[i] = next;
      this.dynamicErrors.delete(errorKey);
      // 提交成功后才释放被替换的旧 slot。
      if (slot) this.destroyDynamicSlot(slot);
      return next;
    } catch (e) {
      for (const b of created) b.destroy();
      this.recordDynamicFailure(errorKey, e);
      return null;
    }
  }

  /**
   * 释放全部动态实例资源（每批次实例 buffer + 缓存的代理网格 + 姿态调色板）。
   *
   * Play Stop / 换关卡 / 换代理参数时必须调用 —— 否则账目上「Play 期资源已清零」，
   * GPU 侧却还留着这些 buffer。见 PR #3 review（copilot：disposer 只摘了 CPU 侧 bridge）。
   * 调色板数据本身在编辑器侧（ActorLibrary）缓存，下次 Play 重新上传即可。
   */
  releaseDynamicResources(): void {
    this.contactPass.clear();
    for (const s of this.dynamicInstSlots) if (s) { this.destroyDynamicSlot(s); }
    this.dynamicInstSlots = [];
    for (const slots of this.dynamicOwnedInstSlots.values()) for (const s of slots) if (s) { this.destroyDynamicSlot(s); }
    this.dynamicOwnedInstSlots.clear();
    this.solidDynamicTexture?.destroy();
    this.solidDynamicTexture = null;
    this.solidDynamicMaterialCache = null;
    for (const m of this.dynamicMaterials.values()) m.texture.destroy();
    this.dynamicMaterials.clear();
    this.dynamicPaletteBuf?.destroy();
    this.dynamicPaletteBuf = null;
    this.dynamicPalettePartsByOffset = undefined;
    this.clearDynamicMeshes();
  }

  private uniform(size: number, label: string): GPUBuffer {
    return this.device.createBuffer({
      label,
      size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  resize(width: number, height: number): void {
    if (this.destroyed) return;
    if (width === this.width && height === this.height) return;
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.canvas.width = this.width;
    this.canvas.height = this.height;

    this.hdrTex?.destroy();
    this.auxTex?.destroy();
    this.hdrView = null;
    this.auxView = null;
    this.postBindGroup = null;
    this.sceneDepth.resize(this.width,this.height);

    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    this.hdrTex = this.device.createTexture({
      label: 'hdr',
      size: [this.width, this.height],
      format: HDR_FORMAT,
      usage,
    });
    this.auxTex = this.device.createTexture({
      label: 'aux',
      size: [this.width, this.height],
      format: HDR_FORMAT,
      usage,
    });
    this.hdrView = this.hdrTex.createView();
    this.auxView = this.auxTex.createView();

    this.postBindGroup = this.device.createBindGroup({
      label: 'post',
      layout: this.postLayout,
      entries: [
        { binding: 0, resource: { buffer: this.postBuf } },
        { binding: 1, resource: this.hdrView },
        { binding: 2, resource: this.auxView },
        { binding: 3, resource: this.sampler },
      ],
    });
  }

  /** 把一份已解析好的帧编码成 4 个 WebGPU pass。调用方负责填充全部 uniform 数组。 */
  drawFrame(input: RenderFrameInput): void {
    const submittedParts: CoreDynamicBatch[] = [];
    try {
      this.encodeFrame(input, submittedParts);
    } catch (error) {
      for (const batch of submittedParts) batch.onPreparedFailure?.();
      throw error;
    }
    for (const batch of submittedParts) batch.onPreparedSubmitted?.();
  }

  private encodeFrame(input: RenderFrameInput, submittedParts: CoreDynamicBatch[]): void {
    if (this.destroyed) return;
    if (
      this.hdrView === null ||
      this.auxView === null ||
      this.depthTex === null ||
      this.postBindGroup === null
    ) {
      return;
    }

    const device = this.device;
    const p = input.p;
    const camera = input.camera;

    // 编辑器负责动画推进（dt 由 LabRenderer 算好），core 只做相机矩阵与 4-pass 编码
    const eye = m4.orbitEye(camera.target, camera.distance, camera.yaw, p.cameraElevation);

    const aspect = this.width / Math.max(1, this.height);
    const oh = p.orthoHalfHeight;
    let projScaleY: number;
    if (oh !== null && oh > 0) {
      // 正交：near/far 跟着相机距离走，保证整只模型（最大几米）落在裁剪体内。
      // 正交下 distance 只影响裁剪范围，不影响画面大小 —— 缩放全靠 orthoHalfHeight。
      const near = Math.max(0.01, camera.distance - ORTHO_DEPTH);
      const far = camera.distance + ORTHO_DEPTH;
      projScaleY = m4.ortho(this.proj, oh, aspect, near, far);
    } else {
      const far = p.perspectiveFar ?? 200;
      const near = perspectiveNear(camera.distance, aspect, far, p.perspectiveClearance);
      projScaleY = m4.perspective(this.proj, PERSPECTIVE_FOV_Y, aspect, near, far);
    }
    m4.lookAt(this.view, eye, camera.target, [0, 1, 0]);
    m4.multiply(this.viewProj, this.proj, this.view);
    m4.invert(this.invViewProj, this.viewProj);
    this.eyeVec[0] = eye[0];
    this.eyeVec[1] = eye[1];
    this.eyeVec[2] = eye[2];

    const f = input.uniforms.frame;
    f.set(this.viewProj, 0);
    f[16] = eye[0];
    f[17] = eye[1];
    f[18] = eye[2];
    f[19] = input.time;
    f[20] = this.width;
    f[21] = projScaleY;
    f[22] = this.height;
    f[23] = input.dpr;

    const u = input.uniforms;
    const changes = input.uniformChanges;
    device.queue.writeBuffer(this.frameBuf, 0, u.frame);
    if (!changes || changes.packedFrame) {
      device.queue.writeBuffer(this.lightsBuf, 0, u.lights);
      device.queue.writeBuffer(this.toonBuf, 0, u.toon);
      device.queue.writeBuffer(this.postBuf, 0, u.post);
    }
    if (changes) {
      writeUniformSlots(device.queue,this.materialBuf,u.material,changes.materialSlots);
      writeUniformSlots(device.queue,this.transformBuf,u.transform,changes.transformSlots);
    } else {
      device.queue.writeBuffer(this.materialBuf, 0, u.material);
      device.queue.writeBuffer(this.transformBuf, 0, u.transform);
    }
    if (!changes || changes.primaryToon) device.queue.writeBuffer(this.primaryToonBuf, 0, u.primaryToon);
    if (!changes || changes.primaryMat) device.queue.writeBuffer(this.primaryMatBuf, 0, u.primaryMat);
    if (!changes || changes.secondaryToon) device.queue.writeBuffer(this.secondaryToonBuf, 0, u.secondaryToon);
    if (!changes || changes.secondaryMat) device.queue.writeBuffer(this.secondaryMatBuf, 0, u.secondaryMat);

    // ---- Pass 1 + 2：场景 MRT + inverted hull 描边 ----
    const encoder = device.createCommandEncoder({ label: 'frame' });
    this.decalPass.prepare(encoder,p.debugMode===0?(input.decals??EMPTY_DECALS):EMPTY_DECALS);
    const pass = encoder.beginRenderPass({
      label: 'scene',
      colorAttachments: [
        {
          view: this.hdrView,
          clearValue: { r: 0.09, g: 0.1, b: 0.13, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
        {
          view: this.auxView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: this.sceneDepth.view!,
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });

    // debugMode 0 = 最终画面，1..5 = 各种 debug 视图，6 = 描边 mask
    const wantOutline = p.outlineEnabled && (p.debugMode === 0 || p.debugMode === 6);
    let draws = 0;

    let hasInstances = false;
    for (let i = 0; i < input.objects.length; i++) {
      const o = input.objects[i]!;
      if (o.instance) { hasInstances = true; continue; }
      if (!o.visible) continue;
      pass.setVertexBuffer(0, o.vertexBuffer);
      pass.setVertexBuffer(1, o.skinVb!);
      pass.setIndexBuffer(o.indexBuffer, 'uint32');

      for (let s = 0; s < o.subMeshes.length; s++) {
        const sm = o.subMeshes[s]!;
        if (!sm.visible) continue; // 子网格级显隐
        const bg = sm.bindGroup;
        if (bg === undefined) continue;
        pass.setBindGroup(0, bg);
        pass.setPipeline(this.mainPipeline);
        pass.drawIndexed(sm.indexCount, 1, sm.indexStart);
        draws++;

        const isPrimary =
          input.highlight.primary !== null &&
          input.highlight.primary.objIndex === i &&
          (input.highlight.primary.sub === null || input.highlight.primary.sub === s);
        const isSecondary =
          !isPrimary &&
          input.highlight.secondary !== null &&
          input.highlight.secondary.objIndex === i &&
          (input.highlight.secondary.sub === null || input.highlight.secondary.sub === s);

        if (isPrimary && input.highlight.primary!.bindGroup !== null) {
          pass.setBindGroup(0, input.highlight.primary!.bindGroup);
          pass.setPipeline(this.outlinePipeline);
          pass.drawIndexed(sm.indexCount, 1, sm.indexStart);
          draws++;
        } else if (isSecondary && input.highlight.secondary!.bindGroup !== null) {
          pass.setBindGroup(0, input.highlight.secondary!.bindGroup);
          pass.setPipeline(this.outlinePipeline);
          pass.drawIndexed(sm.indexCount, 1, sm.indexStart);
          draws++;
        } else if (wantOutline && sm.outline) {
          pass.setBindGroup(0, bg);
          pass.setPipeline(this.outlinePipeline);
          pass.drawIndexed(sm.indexCount, 1, sm.indexStart);
          draws++;
        }
      }
    }

    if (hasInstances) {
      draws += this.staticStream.draw(device, pass, this.instanceMain, this.instanceOutline,
        input.objects, this.viewProj, input.highlight, wantOutline);
    }

    // ---- Pass 1b：动态实例（运行时热实体，instancing，不占 transformBuf 静态槽位）----
    // 画在 pass 1 的同一 MRT + 同一 depth 上 → 自动参与 toon 分阶、雾与全部后处理，
    // 与静态关卡视觉一致。变换来自 storage 实例数组，容量不受 MAX_OBJECTS 约束。
    const dyn = input.dynamicBatches;
    if (dyn !== null && dyn !== undefined && dyn.length > 0) {
      draws += this.drawDynamicBatches(pass, dyn, wantOutline, submittedParts);
    }

    if (input.contacts && input.contacts.opacity > 0 && p.debugMode === 0) {
      const data = input.contacts.data;
      draws += this.contactPass.draw(pass, typeof data === 'function' ? data() : data, this.viewProj, input.contacts.color, input.contacts.opacity, input.contacts.persistent);
    }
    if(p.debugMode===0)draws+=this.decalPass.drawPrepared(pass);
    if (input.sky && p.debugMode === 0) {
      this.skyPass.draw(pass, input.sky, this.invViewProj, eye, input.time);
      draws++;
    }

    pass.end();

    // ---- Pass 3：后处理 ----
    if (p.debugMode === 0 && this.vfx) draws += this.vfx.draw(encoder, this.hdrView, this.auxView, this.sceneDepth.view!, this.viewProj, eye, this.view, this.proj);
    const swapView = this.ctx.getCurrentTexture().createView();
    const postPass = encoder.beginRenderPass({
      label: 'post',
      colorAttachments: [
        { view: swapView, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' },
      ],
    });
    postPass.setPipeline(this.postPipeline);
    postPass.setBindGroup(0, this.postBindGroup);
    postPass.draw(3);
    postPass.end();

    // ---- Pass 4：Transform Gizmo（无深度，绘于 swapchain 之上）----
    const giz = input.gizmo;
    if (giz !== null && this.gizmoPipeline !== null) {
      const d = Math.hypot(eye[0] - giz.origin[0], eye[1] - giz.origin[1], eye[2] - giz.origin[2]) || 1;
      // 世界长度 k 投影像素 ≈ k * projScaleY * (height/2) / d，反解使 gizmo 恒定 ~GIZMO_SCREEN_PX
      const k = (2 * GIZMO_SCREEN_PX * d) / (projScaleY * this.height);
      m4.composeQuat(this.gizmoModel, giz.origin[0], giz.origin[1], giz.origin[2], giz.quat, k);
      this.gizmoK = k;
      this.gizmoOrigin = [giz.origin[0], giz.origin[1], giz.origin[2]];
      for (let ax = 0; ax < 3; ax++) {
        const vx = this.gizmoModel[ax * 4]!;
        const vy = this.gizmoModel[ax * 4 + 1]!;
        const vz = this.gizmoModel[ax * 4 + 2]!;
        const len = Math.hypot(vx, vy, vz) || 1;
        this.gizmoAxes[ax] = [vx / len, vy / len, vz / len];
      }
      device.queue.writeBuffer(this.gizmoModelBuf, 0, this.gizmoModel);
      const gp = encoder.beginRenderPass({
        label: 'gizmo',
        colorAttachments: [{ view: swapView, loadOp: 'load', storeOp: 'store' }],
      });
      gp.setPipeline(this.gizmoPipeline);
      for (const h of this.gizmoHandles) {
        if (h.mode !== giz.mode) continue;
        const active = giz.activeAxis !== null && h.axis === giz.activeAxis;
        this.gizmoColorScratch[0] = active ? 1 : h.baseColor[0];
        this.gizmoColorScratch[1] = active ? 1 : h.baseColor[1];
        this.gizmoColorScratch[2] = active ? 1 : h.baseColor[2];
        this.gizmoColorScratch[3] = 1;
        device.queue.writeBuffer(h.colorBuf, 0, this.gizmoColorScratch);
        gp.setBindGroup(0, h.bindGroup);
        gp.setVertexBuffer(0, h.vbuf);
        gp.setIndexBuffer(h.ibuf, 'uint32');
        gp.drawIndexed(h.indexCount);
      }
      gp.end();
    }

    // ---- Pass 5：骨骼 X-ray 叠加（line-list，绘于 swapchain 之上、透视网格） ----
    const skOverlay = input.skeleton;
    if (
      skOverlay !== null &&
      skOverlay.positions.length >= 6 &&
      this.skeletonPipeline !== null &&
      this.skeletonBindGroup !== null
    ) {
      const need = skOverlay.positions.byteLength;
      // 顶点缓冲按需求惰性扩容（避免每帧重建）；容量只增不减
      if (this.skeletonVb === null || this.skeletonVbCap < need) {
        this.skeletonVb?.destroy();
        this.skeletonVb = this.device.createBuffer({
          label: 'skeleton-vb',
          size: Math.max(need, 1024),
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
        this.skeletonVbCap = this.skeletonVb.size;
      }
      this.device.queue.writeBuffer(this.skeletonColorBuf, 0, new Float32Array([...skOverlay.color, 1]));
      this.device.queue.writeBuffer(this.skeletonVb, 0, skOverlay.positions);
      const skPass = encoder.beginRenderPass({
        label: 'skeleton',
        colorAttachments: [{ view: swapView, loadOp: 'load', storeOp: 'store' }],
      });
      skPass.setPipeline(this.skeletonPipeline);
      skPass.setBindGroup(0, this.skeletonBindGroup);
      skPass.setVertexBuffer(0, this.skeletonVb);
      skPass.draw(skOverlay.positions.length / 3);
      skPass.end();
    }

    // ---- Pass 6：蒙皮包裹器圆柱体（半透明三角形，X-ray，绘于骨骼之上） ----
    const cyOverlay = input.cylinders;
    if (
      cyOverlay !== null &&
      cyOverlay.vertices.length >= 27 && // 至少一个三角形（3 顶点 × 9 float）
      this.cylinderPipeline !== null &&
      this.cylinderBindGroup !== null
    ) {
      const need = cyOverlay.vertices.byteLength;
      if (this.cylinderVb === null || this.cylinderVbCap < need) {
        this.cylinderVb?.destroy();
        this.cylinderVb = this.device.createBuffer({
          label: 'cylinder-vb',
          size: Math.max(need, 4096),
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
        this.cylinderVbCap = this.cylinderVb.size;
      }
      const a = Math.min(1, Math.max(0, cyOverlay.alpha));
      this.device.queue.writeBuffer(this.cylinderTintBuf, 0, new Float32Array([0, 0, 0, a]));
      this.device.queue.writeBuffer(this.cylinderVb, 0, cyOverlay.vertices);
      const cyPass = encoder.beginRenderPass({
        label: 'cylinder',
        colorAttachments: [{ view: swapView, loadOp: 'load', storeOp: 'store' }],
      });
      cyPass.setPipeline(this.cylinderPipeline);
      cyPass.setBindGroup(0, this.cylinderBindGroup);
      cyPass.setVertexBuffer(0, this.cylinderVb);
      cyPass.draw(cyOverlay.vertices.length / 9);
      cyPass.end();
    }

    try {
      device.queue.submit([encoder.finish()]);
    } catch (error) {
      if (!submittedParts.length) throw error;
      for (const batch of submittedParts.splice(0)) {
        this.dynamicBatchResults.set(batch.meshId, 'failed');
        this.recordDynamicFailure(batch.meshId, error);
        batch.onPreparedFailure?.();
      }
      input.stats.drawCalls = 0;
      return;
    }
    this.submissions++;
    input.stats.drawCalls = draws;
  }

  /** 释放本核心持有的全部 GPU 资源（幂等） */
  setSkyTexture(bitmap: ImageBitmap | null): void { this.skyPass.setTexture(bitmap); }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.vfx?.destroy();this.vfx=null;
    this.skyPass.destroy();
    this.contactPass.destroy();
    this.decalPass.clear();
    this.hdrTex?.destroy();
    this.auxTex?.destroy();
    this.hdrView = null;
    this.auxView = null;
    this.postBindGroup = null;
    this.sceneDepth.destroy();
    this.staticStream.destroy();
    this.frameBuf.destroy();
    this.lightsBuf.destroy();
    this.toonBuf.destroy();
    this.postBuf.destroy();
    this.materialBuf.destroy();
    this.transformBuf.destroy();
    this.primaryToonBuf.destroy();
    this.primaryMatBuf.destroy();
    this.secondaryToonBuf.destroy();
    this.secondaryMatBuf.destroy();
    this.gizmoModelBuf.destroy();
    for (const h of this.gizmoHandles) {
      h.vbuf.destroy();
      h.ibuf.destroy();
      h.colorBuf.destroy();
    }
    this.skeletonVb?.destroy();
    this.skeletonColorBuf.destroy();
    this.cylinderVb?.destroy();
    this.cylinderTintBuf.destroy();
    for (const s of this.dynamicInstSlots) if (s) { this.destroyDynamicSlot(s); }
    this.dynamicInstSlots = [];
    for (const slots of this.dynamicOwnedInstSlots.values()) for (const s of slots) if (s) { this.destroyDynamicSlot(s); }
    this.dynamicOwnedInstSlots.clear();
    this.solidDynamicTexture?.destroy();
    this.solidDynamicTexture = null;
    this.solidDynamicMaterialCache = null;
    for (const m of this.dynamicMaterials.values()) m.texture.destroy();
    this.dynamicMaterials.clear();
    this.dynamicPaletteBuf?.destroy();
    this.dynamicPaletteBuf = null;
    this.dummyPaletteBuf.destroy();
    this.clearDynamicMeshes();
  }
}

// 布局常量不再从这里导出 —— 真源是 ./frame-uniforms，由包入口 index.ts 统一对外。
// 留在这里会与 `export * from './frame-uniforms'` 撞名（ESM 的星号导出歧义）。
export { HDR_FORMAT, DEPTH_FORMAT, GIZMO_SCREEN_PX };

const EMPTY_DECALS=new Float32Array(0);
