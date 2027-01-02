import { SkyTextureLoader } from './services/sky-texture';
import type { GpuContext } from '@aether/gfx';
import { findSceneBinding, resolveSceneMaterial } from './services/scene-material';
import { lightAngles } from './services/scene-light';
import { SceneContacts } from './services/scene-contacts';
import { SceneUniformSources } from './services/scene-uniform-sources';
import type { PoseObserver } from './services/arena-trail-pose';
import {
  type GizmoMode,
  type GizmoSpace,
  RendererCore,
  DecalFrameBuilder,
  type DecalPool,
  createAlbedoTexture,
  type CoreObjectDraw,
  type PostPoseDrawPort,
  type CoreSubMeshDraw,
  type CoreSkeletonOverlay,
  type CoreCylinderOverlay,
  type CoreDynamicBatch,
  type RenderFrameInput,
  SLOT_BYTES,
  SLOT_FLOATS,
  MAX_MATERIAL_SLOTS,
  MAX_OBJECTS,
  FRAME_FLOATS,
  LIGHTS_FLOATS,
  TOON_FLOATS,
  POST_FLOATS,
  packFrameUniforms,
  sampleClimate,
  type ClimateFrame,
  packMaterial,
  packWorldEdgeFog,
  packWorldEdgeFogTime,
  matchBindings,
  sharedIndex,
  type MatchReportEntry,
  type MeshNodeBinding,
  type MeshNodeStub,
  type PrimitiveBinding,
} from '@aether/render';
import {
  packSkin,
  createBox,
  createCapsule,
  createCylinder,
  createPlane,
  createSphere,
  meshStats,
  weldMesh,
  SceneGraph,
  instantiateScene,
  worldMapInstanceKeys,
  staticBudgetError,
  buildBuiltinMesh,
  parseGlb,
  type MeshData,
} from '@aether/scene';
import * as m4 from '@aether/core';
import { EditorState } from './services/editor-state';
import { SelectionService } from './services/selection';
import { HierarchyService } from './services/hierarchy';
import { MaterialPanelService } from './services/material-panel';
import { PickingService, type ProjectionRect } from './services/picking';
import { frameClearance } from './services/view-clearance';
import { AnimationService } from './services/animation';
import { snapshotObjects, restoreObjects } from './services/author-snapshot';
import { GizmoService } from './services/gizmo';
import { buildSkeletonPositions } from './services/skeleton-overlay';
import { buildSelectionOutline } from './features/selection-outline.feature';
import { buildGizmo } from './features/gizmo.feature';
import { type LabParams, type MaterialState } from './params';
import {
  cloneMaterial,
  planSubMeshCount,
  sharedId,
  slotSource,
  slotState,
  type MaterialInstance,
  type MaterialRef,
  type MaterialSlot,
  type MaterialSource,
} from './materials';
import type { EditorCameraData, EnvironmentData, GltfNodeTree, SubMeshRange, SkeletonData, AnimClip, SceneDocument, NodeId,
  SurfaceWeathering, WorldEdgeFog } from '@aether/scene';
import {
  createSkinState,
  evalJointMatrices,
  advance as skinAdvance,
  type SkinState,
} from '@aether/render';

/** 选中高亮色（白线轮廓），纯色不经过 tonemap，要够亮才压得住暗背景 */
const SEL_COLOR = '#FFFFFF';
/** 层级面板悬停高亮色（尸绿）：必须与选中的白色明显区分，且同样压得住暗背景 */
const HOVER_COLOR = '#8FD14F';

/**
 * Game Editor 渲染器（原 Shader Lab）。
 *
 * Pass 顺序（与 docs/07 §4.4 一致）：
 *   1. scene   MRT → hdr(rgba16float) + aux(rgba16float, a = 描边 mask)
 *   2. outline inverted hull，cullMode front，只画轮廓外圈
 *   3. post    全屏：bloom → exposure → tonemap → sRGB → 半调 → grading → 暗角
 *
 * 每个物体的 Material 与 Transform 各占一条 256 B 对齐的槽位，分两个 buffer。
 * 注意：minUniformBufferOffsetAlignment(256) 对**静态 offset 同样生效**，
 * 不是只有 dynamic offset 才要对齐 —— 所以不能把 Transform 塞在 Material 后面的 128 B 处。
 *
 * 颜色空间约定（很容易搞错，务必遵守）：
 *   - 灯光色 / 雾色  → 送 linear，因为它们直接进 HDR 线性求和
 *   - 材质 albedo / emissive / shadowTint / specTint / inkColor → 送 raw sRGB，
 *     着色器内部自己调 srgbToLinear
 *   - Post 的 nightDeep / bone / ink → 送 raw sRGB，因为 grading 工作在 display-referred 空间
 */


export interface SceneObject {
  /** 实例指向本场景中唯一持有几何、材质槽和贴图的原型物件（含原型自身）。 */
  prototypeIndex?: number;
  transformSlot?: number;
  /** Successfully decoded scene asset; absent on unresolved placeholder geometry. */
  loadedAssetPath?: string;
  vertexBuffer: GPUBuffer;
  indexBuffer: GPUBuffer;
  indexCount: number;
  materialIndex: number;
  /**
   * 本物体对应的**场景节点 id**（`null` = 程序化兜底物体，没有文档来源）。
   *
   * 这是「视口物体 ↔ 存储节点」的唯一映射依据（ADR-010：节点 id 才是存储格式）。
   * 别拿 `subMeshes[].nodeId` 顶替：那个是**资产内部**的 glTF 节点 id，用于材质
   * 绑定继承，与场景节点 id 是两套东西（复审 B1 修的就是这个错位）。
   */
  nodeId: NodeId | null;
  pos: [number, number, number];
  /** 欧拉旋转（弧度，Rz·Ry·Rx），编辑器「旋转」工具写入这里 */
  rot: [number, number, number];
  /** 旋转真源（四元数）；rot 仅作面板显示，gizmo 旋转直接改这里 */
  quat: m4.Quat;
  scale: number;
  bob: number;
  /** CPU 侧网格副本，拾取（射线）和焊点（重传 buffer）都要它 */
  mesh: MeshData;
  /** 每帧更新的世界矩阵，拾取时直接拿它把顶点变换到世界空间 */
  modelMatrix: m4.Mat4;
  /** 网格局部包围盒（网格替换时重算一次）。拾取预剔除与聚焦取景都靠它，避免每次遍历全部顶点 */
  localMin: [number, number, number];
  localMax: [number, number, number];
  /** 该物体的 albedo 贴图（非角色物体为 1×1 白图），选中高亮 bind group 要用 */
  texture: GPUTexture;
  /**
   * texture 是否由本物体独占（addObject 拖入的带贴图模型）。
   * 独占贴图在 removeObject / destroy 时必须连带销毁；共享的 whiteTex 与
   * 物体独占贴图（addObject 拖入的带贴图模型）都不能走这条路。
   */
  ownsTexture: boolean;
  /** 渲染时把 mat.flags.z 置 1：albedo 走贴图采样而非 uniform 平色 */
  useTex: boolean;
  /** 显示名（选中面板 + HUD 用） */
  name: string;
  /** 层级面板分类（环境 / 角色 / 道具 / 敌人…） */
  category: string;
  /**
   * 子网格（Unity sub-mesh 同语义）：索引缓冲里的一段区间，可独立显隐、独立挂材质槽。
   * 程序化物体只有一段覆盖全部；导入的 GLB 按 primitive 拆分（身体/武器/盾牌各自一段）。
   * 每个子网格 = 层级树里的一条 mesh 节点 = 一个可独立编辑的材质槽。
   */
  subMeshes: SubMesh[];
  /** 本物体第一个子网格在全局材质槽位数组中的起始下标（材质 uniform 按子网格分配槽位） */
  slotBase: number;
  /** 是否可被鼠标拾取（地面不可选，避免点到空白就选中地板） */
  pickable: boolean;
  /** 可见性（层级面板的眼睛开关）：隐藏后既不在画面上画，也不参与拾取 */
  visible: boolean;
  /** 已从场景删除。用墓碑标记而不是真删数组元素 —— 索引一旦变动会打乱其他物体的 uniform 槽位 */
  removed: boolean;
  selected: boolean;
  /** 背景物体（天空穹顶 / 网格底）：不进层级面板、不参与拾取、不可选中 */
  background: boolean;
  /**
   * GLB 原始父子层级（导入模型才有；程序化网格为空数组 → 层级面板走旧的平铺展示）。
   * 叶子 mesh 节点引用 subMeshes 下标区间，组节点只有 name + children。
   */
  nodeTree: GltfNodeTree[];
  /**
   * 绑定孤儿池：换模型时没人认领的旧材质绑定留在这里，参与后续替换的匹配
   * （artist 删掉又补回的 mesh 仍能接回原材质）。匹配规则见 binding.ts。
   */
  bindingOrphans: MeshNodeBinding[];
  /** 骨骼（skinned mesh 才有）；非蒙皮物体为 null */
  skeleton: SkeletonData | null;
  /** 动画片段（skinned+animated 才有） */
  animations: AnimClip[];
  /** 蒙皮关节矩阵 storage buffer（binding 7），长度 = skinCount * 64 字节 */
  skinBuffer: GPUBuffer | null;
  /** 蒙皮关节数 + 1（恒等关节）；非蒙皮为 1 */
  skinCount: number;
  /** 蒙皮顶点缓冲（slot 1）：joints(u16×4) + weights(f32×4) */
  skinVb: GPUBuffer | null;
  /** 逐帧求值的关节矩阵暂存（CPU 侧，写进 skinBuffer 前的中转） */
  skinScratch: Float32Array<ArrayBuffer>;
  /** 动画播放状态；有骨骼时创建，否则 null */
  skinState: SkinState | null;
}

export interface CameraState {
  yaw: number;
  distance: number;
  target: [number, number, number];
}

/** 层级树的一个 mesh 节点（子网格） */
export interface HierarchySubNode {
  name: string;
  triangles: number;
  visible: boolean;
  /** 当前材质名（含共享/实例前缀） */
  materialName: string;
  source: MaterialSource;
}

/** GLB 原始层级里的一个节点：组节点只有名字与后代；mesh 节点带它名下的子网格下标 */
export interface HierarchyTreeNode {
  name: string;
  /** mesh 节点名下的子网格（含 subMeshes 下标，供选中/显隐/材质面板寻址）；组节点为空数组 */
  subs: { subIndex: number; node: HierarchySubNode }[];
  children: HierarchyTreeNode[];
}

/** 层级树的一个对象节点，subMeshes 就是它下面能展开的 mesh 子节点 */
export interface HierarchyNode {
  index: number;
  name: string;
  category: string;
  visible: boolean;
  pickable: boolean;
  triangles: number;
  subMeshes: HierarchySubNode[];
  /**
   * GLB 原始父子层级（导入的模型才有）。非空时层级面板按它渲染树形，
   * 忽略上面的平铺 subMeshes 列表；空数组 = 程序化网格，平铺展示。
   */
  tree: HierarchyTreeNode[];
}

/** 单个材质槽的完整信息（Mesh 材质面板的数据源） */
export interface MaterialSlotInfo {
  objIndex: number;
  subIndex: number;
  objectName: string;
  meshName: string;
  triangles: number;
  /** 库条目 id（override 存在时它是「被覆盖的那一条」） */
  materialId: string;
  materialName: string;
  source: MaterialSource;
  hasOverride: boolean;
  /** 可编辑本体：override ?? 库条目 state。直接改它就是改生效材质 */
  state: MaterialState;
}

export interface RenderStats {
  width: number;
  height: number;
  drawCalls: number;
  triangles: number;
}

/** 网格局部包围盒：只在网格替换时算一次，之后每次拾取/聚焦复用 */
function localBounds(m: MeshData): { localMin: [number, number, number]; localMax: [number, number, number] } {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < m.vertices.length; i += 15) {
    const x = m.vertices[i]!;
    const y = m.vertices[i + 1]!;
    const z = m.vertices[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { localMin: [minX, minY, minZ], localMax: [maxX, maxY, maxZ] };
}

/** 深拷贝一份网格，避免多个物体共享同一 MeshData 时焊点互相污染 */
function cloneMesh(m: MeshData): MeshData {
  const copy: MeshData = {
    vertices: new Float32Array(m.vertices),
    indices: new Uint32Array(m.indices),
  };
  if (m.joints !== null && m.joints !== undefined) copy.joints = new Uint16Array(m.joints);
  if (m.weights !== null && m.weights !== undefined) copy.weights = new Float32Array(m.weights);
  return copy;
}

/** 非蒙皮物体的默认皮肤字段：1 个恒等关节 + 全 1 权重缓冲，蒙皮结果 = 顶点原样 */
function defaultSkinFields(device: GPUDevice, vertexCount: number): {
  skeleton: SkeletonData | null;
  animations: AnimClip[];
  skinBuffer: GPUBuffer;
  skinCount: number;
  skinVb: GPUBuffer;
  skinScratch: Float32Array<ArrayBuffer>;
  skinState: SkinState | null;
} {
  const skinBuffer = device.createBuffer({
    label: 'skin-id',
    size: 64, // 1 mat4
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  // 恒等关节矩阵
  const id = new Float32Array(16);
  id[0] = 1; id[5] = 1; id[10] = 1; id[15] = 1;
  device.queue.writeBuffer(skinBuffer, 0, id);
  const skinVb = device.createBuffer({
    label: 'skin-vb-id',
    size: Math.max(24, vertexCount * 24),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(skinVb, 0, packSkin(null, null, vertexCount));
  return {
    skeleton: null,
    animations: [],
    skinBuffer,
    skinCount: 1,
    skinVb,
    skinScratch: new Float32Array(16),
    skinState: null,
  };
}

/** 点是否在 AABB 内（射线原点落在盒内时 rayAabb 会退化，需要这条兜底） */
export function pointInAabb(
  x: number,
  y: number,
  z: number,
  min: [number, number, number],
  max: [number, number, number],
): boolean {
  return x >= min[0] && x <= max[0] && y >= min[1] && y <= max[1] && z >= min[2] && z <= max[2];
}

// srgbToLinear / hexToLinear 已于 2026-09-03 随装箱逻辑下沉到 @aether/core（L-3）。

/** 按局部 Y 烘一层接地 AO，写进顶点色 G 通道 */
function applyAo(mesh: MeshData, minY: number, maxY: number, floor = 0.55): void {
  const span = Math.max(1e-5, maxY - minY);
  const count = mesh.vertices.length / 15;
  for (let i = 0; i < count; i++) {
    const y = mesh.vertices[i * 15 + 1]!;
    const t = (y - minY) / span;
    mesh.vertices[i * 15 + 12] = floor + (1 - floor) * Math.min(1, Math.max(0, t));
  }
}

/**
 * 子网格：索引区间 + 独立显隐 + 独立材质槽。
 *
 * 材质解析顺序（Unity 同语义）：
 *   override（本槽局部副本） > materialId 指向的库条目（instance 或 shared）
 * 默认 override 为 null、materialId 是共享材质 —— 即「默认用 shared material」。
 *
 * 后 5 个身份字段来自 GLB（见 gltf.ts SubMeshRange）：换模型时 binding.ts 靠它们
 * 把旧绑定继承过来。程序化网格没有身份（nodeId=''），不参与继承。
 */
export interface SubMesh extends MaterialSlot {
  name: string;
  indexStart: number;
  indexCount: number;
  visible: boolean;
  nodeId: string;
  nodePath: string[];
  nodeName: string;
  primitiveKey: string;
  primitiveIndex: number;
}

/**
 * 单个物体的作者态（WU-4 快照）。只含可序列化的编辑字段，不含 GPU 资源。
 */
export interface AuthorObjectState {
  pos: [number, number, number];
  rot: [number, number, number];
  quat: [number, number, number, number];
  scale: number;
  bob: number;
  visible: boolean;
  removed: boolean;
  pickable: boolean;
  name: string;
  category: string;
  subVisible: boolean[];
}

/** Play 前的作者状态快照。见 `snapshotAuthorState()` 的语义说明 */
export interface AuthorSnapshot {
  /** 快照时的物体数。恢复时用它判断"Play 期间有没有增删" */
  count: number;
  objects: AuthorObjectState[];
  selectedIndex: number | null;
}

interface ObjectSpec {
  instanceKey?: string;
  mesh: MeshData;
  material: number;
  pos: [number, number, number];
  /** 世界旋转 / 世界缩放（复审 B1：过去只带 pos，文档里的旋转与缩放被静默丢掉） */
  quat?: m4.Quat;
  scale?: number;
  /** 场景节点 id（兜底场景为 null） */
  nodeId?: NodeId | null;
  bob: number;
  name: string;
  pickable: boolean;
  category: string;
  /** 背景物体标记（天空 / 网格底），构造期打在物体上 */
  background?: boolean;
  /**
   * 顶点 AO 烘焙范围（局部 Y）；null / 缺省 = 不烘。
   * 来自 MeshRendererComponent.aoMin / aoMax（S2a 转正的正式字段）。
   */
  ao?: { min: number; max: number } | null;
}

/**
 * `loadScene()` 的结果。**失败不抛异常**：场景文件坏了不该让编辑器起不来，
 * 失败的细节走 warnings / reason，由调用方决定怎么提示。
 */
export interface SceneLoadResult {
  ok: boolean;
  url: string;
  /** 失败原因（ok=false 时必有） */
  reason?: string;
  /** 成功实例化的物体数（ok=true 时） */
  objects?: number;
  /** 因无 MeshRenderer / 被隐藏而跳过的节点数 */
  skipped?: number;
  /** 非致命问题：材质 id 认不出、外部资产网格待异步加载… */
  warnings?: string[];
  /**
   * 场景文件里的编辑器相机（ok=true 时带回）。调用方应把它应用到主视图相机 ——
   * 否则关卡建在 x=0..76m 的物件，相机还停在默认 target [0,0.95,0] distance 9，
   * 用户看到的是"第一个房间的局部特写"，会误以为关卡没加载。
   */
  editorCamera?: EditorCameraData;
  /**
   * 场景环境（ok=true 时带回）。环境是场景内容（docs/14 §14）：每层有自己的
   * 环境光 / 半球补光 / rim / 雾 / 曝光。调用方应把它写进面板参数并同步 UI ——
   * 否则主题环境（火场暖光 / 暗巷冷调）全部失效，渲染的永远是编辑器默认值。
   */
  environment?: EnvironmentData;
  /**
   * 场景里按 `priority` 选出的主光（directional；ok=true 时带回；null = 没声明）。
   * 方向从灯光节点世界旋转派生：局部 -Y 为照射方向。
   */
  keyLight?: { color: string; intensity: number; nodeId: string; azimuth: number; elevation: number } | null;
  /**
   * 同规则选出的点光（null = 没有 point 灯）。
   * `position` 是该 Light 节点的**世界坐标** —— 场景声明了点光就必须按它摆，
   * 引擎不再自带轨道动画（复审 B5）。
   */
  pointLight?: {
    color: string;
    intensity: number;
    range: number;
    nodeId: string;
    position: readonly [number, number, number];
  } | null;
}

/** 一盏被选中的灯 */
export interface PickedLight {
  nodeId: string;
  priority: number;
  color: string;
  intensity: number;
  range: number;
}

export interface SceneLightsPick {
  /** priority 最高的 directional（null = 没有） */
  key: PickedLight | null;
  /** priority 最高的 point / spot（null = 没有） */
  point: PickedLight | null;
  /** 落选灯的中文说明。不提示的话"放了 5 盏只亮 1 盏"会被当用户成 bug 排查一整天 */
  warnings: string[];
}

/**
 * 从场景节点里按 `priority` 选出进入 shader 槽位的灯（**纯函数**，可单测）。
 *
 * AGENTS.md §2.3：场景可声明任意多盏，运行时按 `priority` 取 **top-1 + top-1**，
 * **落选者要显式提示**。这里曾经的实现是「取节点顺序里第一个启用的 Light」，
 * 与 priority 完全无关、也不提示 —— 是独立评审抓出来的阻断（A3）。
 *
 * 排序用 `Array.prototype.sort`（稳定）：priority 相同时保持节点顺序，
 * 保证同输入同结果，灯光不会随机跳。
 */
export function pickSceneLights(nodes: readonly SceneNodeLike[]): SceneLightsPick {
  const directional: PickedLight[] = [];
  const point: PickedLight[] = [];
  for (const n of nodes) {
    for (const c of n.components) {
      if (c.kind !== 'Light' || !c.enabled) continue;
      const p: PickedLight = {
        nodeId: n.id,
        priority: c.priority ?? 0,
        color: c.color ?? '#ffffff',
        intensity: c.intensity ?? 0,
        range: c.range ?? 0,
      };
      if (c.type === 'point' || c.type === 'spot') point.push(p);
      else directional.push(p);
    }
  }
  const byPriority = (a: PickedLight, b: PickedLight) => b.priority - a.priority;
  directional.sort(byPriority);
  point.sort(byPriority);

  const key = directional[0] ?? null;
  const pt = point[0] ?? null;
  const warnings: string[] = [];
  const why = (winner: PickedLight | null) =>
    winner === null ? '' : `，已被 ${winner.nodeId}（priority ${winner.priority}）占用`;
  for (const d of directional.slice(1)) {
    warnings.push(`灯光降级：主光 ${d.nodeId}（priority ${d.priority}）未进入 shader 槽位${why(key)}`);
  }
  for (const d of point.slice(1)) {
    warnings.push(`灯光降级：点光 ${d.nodeId}（priority ${d.priority}）未进入 shader 槽位${why(pt)}`);
  }
  return { key, point: pt, warnings };
}

/** `pickSceneLights` 只需要节点的这三个字段，抽出来是为了让单测不用造完整节点 */
export interface SceneNodeLike {
  id: string;
  components: readonly {
    kind: string;
    enabled?: boolean;
    type?: string;
    color?: string;
    intensity?: number;
    range?: number;
    priority?: number;
  }[];
}

/**
 * 硬编码 fallback 场景（S1 之前渲染器的唯一内容来源）。
 *
 * ⚠️ 只在**场景文件加载失败**时兜底 —— 编辑器宁可显示这组默认物体，
 * 也不能因为一个场景文件坏了就起不来。正常路径是 `loadScene()` 从
 * `assets/scenes/sandbox/default.scene.json` 读（ADR-010：场景是唯一数据载体）。
 */
function buildDefaultSpecs(): ObjectSpec[] {
  const ground = createPlane(80, 24);
  const capsule = createCapsule(0.34, 1.0, 28, 10);
  const clothCapsule = createCapsule(0.3, 0.6, 24, 8);
  const aoChar = { min: -0.84, max: 0.84 };
  const aoCloth = { min: -0.6, max: 0.6 };

  const specs: ObjectSpec[] = [
    // 地面不可选：避免点到空白处就选中地板
    {
      mesh: ground,
      material: 1,
      pos: [0, 0, 0],
      bob: 0,
      name: '地面 Ground',
      pickable: false,
      category: '环境',
    },
    {
      mesh: capsule,
      material: 0,
      pos: [0, 0.84, 0],
      bob: 0,
      name: '角色 Character',
      pickable: true,
      category: '角色',
      ao: aoChar,
    },
    {
      mesh: createSphere(0.55, 40, 24),
      material: 2,
      pos: [-2.4, 0.55, 0.6],
      bob: 0,
      name: '球体 Sphere',
      pickable: true,
      category: '道具',
    },
    {
      mesh: createBox(1, 1, 1),
      material: 3,
      pos: [2.4, 0.5, 0.6],
      bob: 0,
      name: '立方体 Box',
      pickable: true,
      category: '道具',
    },
    {
      mesh: createCylinder(0.32, 1.3, 32),
      material: 4,
      pos: [-1.6, 0.65, -2.6],
      bob: 0,
      name: '圆柱 Cylinder',
      pickable: true,
      category: '道具',
    },
    {
      mesh: clothCapsule,
      material: 5,
      pos: [1.6, 0.6, -2.6],
      bob: 0,
      name: '布料胶囊 Cloth',
      pickable: true,
      category: '道具',
      ao: aoCloth,
    },
  ];

  // 一排退向远处的敌人剪影：直接检验描边的屏幕空间恒定补偿有没有生效
  for (let i = 0; i < 6; i++) {
    specs.push({
      mesh: capsule,
      material: 0,
      pos: [i % 2 === 0 ? -0.9 - i * 0.35 : 1.4 + i * 0.3, 0.84, -5.5 - i * 3.2],
      bob: i * 0.7,
      name: `敌人 Enemy ${i + 1}`,
      pickable: true,
      category: '敌人',
      ao: aoChar,
    });
  }

  // 天空穹顶：半径 120 的大球（scene pass cullMode none，从内部可见），
  // 白 albedo + 半球填充光自然形成上→下渐变；background 标记 = 不进层级 / 不拾取 / 不可选。
  specs.push({
    mesh: createSphere(120, 48, 32),
    material: 6,
    pos: [0, 0, 0],
    bob: 0,
    name: '天空 Sky',
    pickable: false,
    category: '环境',
    background: true,
  });

  return specs;
}

export class LabRenderer {
  private readonly sceneContacts = new SceneContacts();
  private readonly device: GPUDevice;

  /** 公开统计（HUD / 面板读）；底层存于 EditorState */
  get stats(): RenderStats {
    return this.state.stats;
  }

  /** 引擎帧绘制核心：拥有全部 GPU 资源（管线 / buffer / 纹理 / gizmo）并执行 4-pass 编码 */
  /** 引擎帧绘制核心（services 通过它读 gizmo/相机矩阵与高亮 buffer） */
  public readonly core: RendererCore;
  public poseDrawPort: PostPoseDrawPort | null = null;
  public effectPoseObserver: PoseObserver | null = null;
  private readonly skyTextures: SkyTextureLoader;
  get skyTextureDiagnostic(): string { return this.skyTextures.diagnostic; }
  onSkyTextureStatusChange: (() => void) | null = null;
  syncSkyTexture(env: EnvironmentData): void { this.skyTextures.sync(env.sky?.texture); }
  private readonly materialData: Float32Array<ArrayBuffer>;
  private readonly transformData: Float32Array<ArrayBuffer>;

  /** 选中高亮用的独立 toon / material buffer（白色细描边），bind group 复用 outline 管线 */
  private readonly selToonData: Float32Array<ArrayBuffer>;
  private readonly selMatData: Float32Array<ArrayBuffer>;
  /** 层级面板悬停高亮（尸绿）用的独立 toon / material buffer，复用 outline 管线 */
  private readonly hoverToonData: Float32Array<ArrayBuffer>;
  private readonly hoverMatData: Float32Array<ArrayBuffer>;

  /** 模型浏览器：角色槽位（替换中心胶囊）。切换模型只动这一个 */

  public whiteTex!: GPUTexture;

  private readonly frameData = new Float32Array(FRAME_FLOATS);
  private readonly uniformSources = new SceneUniformSources();
  private primaryOutlineCurrent = false;
  private secondaryOutlineCurrent = false;
  private readonly lightsData = new Float32Array(LIGHTS_FLOATS);
  private readonly toonData = new Float32Array(TOON_FLOATS);
  private readonly postData = new Float32Array(POST_FLOATS);
  /** 逐物体变换矩阵（每帧复用，避免短命对象） */

  /**
   * 本帧每个材质槽解析出的生效材质（按槽位下标索引）。
   * 装箱阶段写、绘制阶段读 —— 避免同一子网格每帧解析两次（装箱一次 + 描边分支一次），
   * 也保证「画出来的」和「判描边用的」必然是同一份数据。
   */
  private readonly resolvedBySlot: (MaterialState | undefined)[] = new Array(MAX_MATERIAL_SLOTS);

  /** destroy() 幂等：HMR 与手动调用可能重复触发，重复 destroy 同一 GPU 对象会抛错 */
  private destroyed = false;

  /**
   * 编辑器拥有的全部可变状态（场景物体 / 选中悬停 / gizmo 交互 / 材质库 / 帧计数等）。
   * 下沉到 EditorState：services 通过 host.state 读写；render / GPU 装箱仍在 LabRenderer。
   */
  /** 编辑器全部可变状态（services 通过 host.state 读写；render / GPU 装箱也在 LabRenderer 内读它） */
  public readonly state = new EditorState();
  /** 外部创作target的派生世界frame；不占场景槽位、不持有资产内容。 */
  public helperGizmo: {position:[number,number,number];rotation:[number,number,number,number]}|null=null;
  /** 每帧pose求值之后读取外部target，避免HUD节流影响手柄；不拥有创作数据。 */
  public helperGizmoSource:(()=>LabRenderer['helperGizmo'])|null=null;

  /** 选中 / 悬停状态机（委托 SelectionService） */
  private readonly selection = new SelectionService(this);
  /** 场景层级数据源 / 显隐 / 删除（委托 HierarchyService） */
  private readonly hierarchy = new HierarchyService(this);
  /** 材质槽三层语义（委托 MaterialPanelService） */
  private readonly materialPanel = new MaterialPanelService(this);
  /** 屏幕 ↔ 世界拾取与投影（委托 PickingService） */
  private readonly picking = new PickingService(this);
  /** 蒙皮动画播放控制 + 选中名查询（委托 AnimationService） */
  private readonly animation = new AnimationService(this);
  /** gizmo 交互状态 / 变换读写 / 物体检视（委托 GizmoService） */
  private readonly gizmo = new GizmoService(this);

  /** 编辑器独占资源：地面网格贴图 + 平铺（REPEAT）采样器（引擎 sampler 为 clamp-to-edge，改它即碰 packages/render） */
  private gridTex!: GPUTexture;
  private gridSampler!: GPUSampler;

  /**
   * 当前场景的来源。null = 用的还是构造函数里的硬编码 fallback（说明场景文件没加载成功）。
   *
   * 为什么要有这个字段：fallback 与场景文件当前都是 13 个物体、名字也一样，
   * 光看物体数**区分不出**到底读了文件没有。冒烟测试与界面提示都靠它做判据。
   */
  private loadedScene: { url: string; objects: number; at: string } | null = null;
  /**
   * 最近一次成功加载的**已迁移**场景文档（ADR-013：对外只给最新版）。
   *
   * 渲染器只是「持有并转发」这份引用，不解释任何语义 —— 消费方是
   * `RuntimeBridge`（拿它做玩法装载）与将来的保存链路。渲染不读它。
   */
  private document: SceneDocument | null = null;
  private readonly decalFrames=new DecalFrameBuilder();
  private runtimeDecals:ReturnType<DecalPool['frame']>={count:0,marks:[]};
  setRuntimeDecals(snapshot:ReturnType<DecalPool['frame']>):void {this.runtimeDecals=snapshot;}
  getDocument(): SceneDocument | null {
    return this.document;
  }

  constructor(
    gpu: GpuContext,
    private readonly canvas: HTMLCanvasElement,
  ) {
    this.device = gpu.device;

    // ---- 几何 ----
    // 场景内容不再写死在这里：初值由 buildDefaultSpecs() 兜底，
    // 真正的来源是 main.ts 调 loadScene() 读 assets/scenes/sandbox/default.scene.json。
    // 1x1 白色 fallback 贴图（rgba8unorm，raw sRGB 字节，与材质 albedo 同约定）
    // 必须在建物体之前就位，因为物体的 texture 字段要引用它
    this.whiteTex = this.device.createTexture({
      label: 'white',
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.device.queue.writeTexture(
      { texture: this.whiteTex },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      [1, 1],
    );

    // ---- 地面网格贴图：Canvas2D 程序化生成，平铺 REPEAT 形成 1m 细格 / 5m 粗格 ----
    // 引擎 sampler 是 clamp-to-edge，平铺必须编辑器独占的 REPEAT sampler
    // （packages/render 零改动）。**必须先于 applySpecs**：applySpecs 里按名字
    // 把它认领给地面物体，loadScene 重建场景时同样要复用这一份，不能重建。
    this.gridSampler = this.device.createSampler({
      label: 'grid-repeat',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
    });
    this.gridTex = this.buildGridTexture();

    // 场景初值（硬编码 fallback）。loadScene 成功后会整体替换。
    this.applySpecs(buildDefaultSpecs());

    // 材质槽位按「子网格」分配（一个子网格一个槽），变换槽位按「物体」分配。
    // 两者都按固定上限开，换模型导致子网格数变化时只需重排 slotBase + 重建 bind group，不用动 buffer。
    this.materialData = new Float32Array(MAX_MATERIAL_SLOTS * SLOT_FLOATS);
    this.transformData = new Float32Array(MAX_OBJECTS * SLOT_FLOATS);

    // ---- GPU 资源（管线 / 布局 / buffer / 纹理 / gizmo）已在 RendererCore 构造期建好 ----
    // 编辑器只持有 CPU 端 uniform 数据数组 + 引擎核心引用。
    this.selToonData = new Float32Array(TOON_FLOATS);
    this.selMatData = new Float32Array(SLOT_FLOATS);
    this.hoverToonData = new Float32Array(TOON_FLOATS);
    this.hoverMatData = new Float32Array(SLOT_FLOATS);

    // ★ 引擎帧绘制核心：拥有 sceneLayout / 4 条 pipeline / 全部 uniform buffer /
    // 采样器 / gizmo 资源，并执行 4-pass 编码（ADR-001：编辑器是消费者）。
    this.core = new RendererCore(gpu, canvas, {splitActorStreams: new URLSearchParams(location.search).get('actorStreams') === 'split'});
    this.skyTextures = new SkyTextureLoader(bitmap => this.core.setSkyTexture(bitmap), undefined, () => this.onSkyTextureStatusChange?.());

    // 绑定组按「子网格」建（依赖 core 的 sceneLayout / frameBuf / sampler 等）
    this.rebuildAllBindGroups();
  }

  // ============================================================ 场景加载（S1）
  //
  // 场景内容来自 `assets/scenes/**/*.scene.json`（ADR-010：场景是唯一数据载体）。
  // 构造函数里的 buildDefaultSpecs() 只是兜底：loadScene 成功后整体替换。
  // 这里的难点不是解析，是 **GPU 资源生命周期** —— 换场景要销毁旧的
  // vertex/index/skin buffer 与独占贴图，漏一处就是显存泄漏，反复加载后 OOM。

  /** 地面物体的显示名。网格贴图按名字认领（场景文件里约定叫这个） */
  private static readonly GROUND_NAME = '地面 Ground';

  /**
   * 释放全部场景物体的 GPU 资源。
   *
   * 只销毁**物体独占**的东西。共享资源不能碰：
   *   - `whiteTex`（全局 1×1 白图，所有无贴图物体共用）
   *   - `gridTex` / `gridSampler`（地面网格，本渲染器持有、跨场景复用）
   * 原型负责释放实例共享资源，地面借用渲染器的 gridTex。
   *
   * bind group **没有 destroy()**（WebGPU 规范里 GPUBindGroup 不持有可回收资源），
   * 置空即可；真正的显存都在 buffer / texture 上。
   */
  private destroySceneGpuResources(): void {
    // 首次构造时占位场景先于 RendererCore 建立。
    this.core?.releaseStaticInstances();
    for (const [index, o] of this.state.objects.entries()) {
      if (o.removed || (o.prototypeIndex !== undefined && o.prototypeIndex !== index)) continue;
      o.vertexBuffer.destroy();
      o.indexBuffer.destroy();
      o.skinBuffer?.destroy();
      o.skinVb?.destroy();
      if (o.ownsTexture) o.texture.destroy();
    }
    this.state.objects.length = 0;
    this.state.bindGroups = [];
    this.state.selBindGroup = null;
    this.state.hoverBindGroup = null;
  }

  /**
   * 用一组 ObjectSpec 整体替换场景物体（先销毁旧的 GPU 资源，再重建）。
   *
   * **不重建 bind group**：构造期 `core` 还没建好，这里调不了。
   * 由调用方在 core 就绪后调 `rebuildAllBindGroups()`。
   */
  private applySpecs(specs: readonly ObjectSpec[]): void {
    this.destroySceneGpuResources();

    let triangles = 0;
    const prototypes = new Map<string, number>();
    for (const s of specs) {
      const q: m4.Quat = s.quat ? [...s.quat] : [0, 0, 0, 1];
      const pose = {
        nodeId: s.nodeId ?? null, name: s.name, pos: [...s.pos] as [number, number, number],
        rot: m4.quatToEuler(q), quat: q, scale: s.scale ?? 1, modelMatrix: m4.mat4(),
      };
      const source = s.instanceKey && prototypes.get(s.instanceKey);
      if (typeof source === 'number') {
        const prototype = this.state.objects[source]!;
        this.state.objects.push({ ...prototype, ...pose, ownsTexture: false,
          subMeshes: prototype.subMeshes.map(sm => ({ ...sm })) });
        triangles += prototype.indexCount / 3;
        continue;
      }
      const index = this.state.objects.length;
      if (s.instanceKey) prototypes.set(s.instanceKey, index);
      const mesh = cloneMesh(s.mesh);
      if (s.ao !== null && s.ao !== undefined) applyAo(mesh, s.ao.min, s.ao.max);
      const vb = this.device.createBuffer({
        label: 'vertex',
        size: mesh.vertices.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      const ib = this.device.createBuffer({
        label: 'index',
        size: mesh.indices.byteLength,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      this.device.queue.writeBuffer(vb, 0, mesh.vertices);
      this.device.queue.writeBuffer(ib, 0, mesh.indices);

      this.state.objects.push({
        ...pose,
        ...(s.instanceKey ? { prototypeIndex: index } : {}),
        vertexBuffer: vb,
        indexBuffer: ib,
        indexCount: mesh.indices.length,
        materialIndex: s.material,
        bob: s.bob,
        mesh,
        ...localBounds(mesh),
        texture: this.whiteTex,
        ownsTexture: false,
        useTex: false,
        category: s.category,
        subMeshes: [
          {
            name: s.name,
            indexStart: 0,
            indexCount: mesh.indices.length,
            visible: true,
            materialId: sharedId(s.material),
            override: null,
            // 程序化网格没有 GLB 身份：nodeId 为空 = 不参与绑定继承
            nodeId: '',
            nodePath: [],
            nodeName: s.name,
            primitiveKey: '',
            primitiveIndex: 0,
          },
        ],
        slotBase: 0, // 稍后 assignSlotBases() 统一分配
        pickable: s.pickable,
        visible: true,
        removed: false,
        selected: false,
        background: s.background ?? false,
        nodeTree: [],
        bindingOrphans: [],
        ...defaultSkinFields(this.device, mesh.vertices.length / 15),
      });
      triangles += mesh.indices.length / 3;
    }
    this.state.stats.triangles = triangles;

    // 地面认领网格贴图（albedo 改走贴图采样 + REPEAT 平铺）
    const groundObj = this.state.objects.find((o) => o.name === LabRenderer.GROUND_NAME);
    if (groundObj !== undefined) {
      groundObj.texture = this.gridTex;
      groundObj.useTex = true;
      groundObj.ownsTexture = false;
    }
  }

  /**
   * 从场景文件加载内容，整体替换当前场景。
   *
   * 已完成读取和迁移校验的文档 → `SceneGraph.fromDocument`
   * → `updateWorldTransforms`（解算世界变换）→ `instantiateScene`（展开几何与材质 id）
   * → `applySpecs`（销毁旧 GPU 资源 + 重建）。
   *
   * **失败不抛**：场景文件坏了不该让编辑器起不来 —— 返回失败原因，
   * 由调用方决定提示方式；此时保留的是构造函数里的 fallback 场景。
   */
  public projectScene(url: string, doc: SceneDocument): SceneLoadResult {
    const graph = SceneGraph.fromDocument(doc);
    graph.updateWorldTransforms();
    const inst = instantiateScene(graph);
    const instances = worldMapInstanceKeys(doc.nodes);

    const specs: ObjectSpec[] = [];
    const warnings: string[] = [];
    // 外部资产（source.type === 'asset'）在装载期用包围盒占位几何先上，
    // 主场景就绪后由 loadSceneAssets() 异步补载真 GLB（P4b）。
    // 之前是直接跳过 → "场景里引用的 GLB 永远不显示"，这正是本次要修的。
    const pendingAssets: { index: number; path: string; submesh: string | null; name: string }[] = [];
    for (const o of inst.objects) {
      let mesh = o.mesh;
      if (mesh === null && o.source.type === 'asset') {
        // 占位：按来源包围盒做一个 box 顶住，避免"物体凭空消失"。
        // 尺寸后面由 parseGlb 的真实网格替换，这里只保证可拾取可定位。
        const placeholder = buildBuiltinMesh('box', [1, 1, 1]);
        if (placeholder === null) {
          warnings.push(`${o.name}：占位几何构建失败，已跳过`);
          continue;
        }
        mesh = placeholder;
        pendingAssets.push({
          index: specs.length,
          path: o.source.ref.path,
          submesh: o.source.ref.sub ?? null,
          name: o.name,
        });
      }
      if (mesh === null) {
        warnings.push(`${o.name}：网格来源未知，已跳过`);
        continue;
      }
      // 材质 id → 共享材质槽位下标。'mat3' → 3；认不出来回落 mat0（不猜、不静默丢物体）
      const idx = o.materialId === null ? null : sharedIndex(o.materialId);
      if (o.materialId !== null && idx === null) {
        warnings.push(`${o.name}：材质 id 「${o.materialId}」不是共享材质，已回落 mat0`);
      }
      specs.push({
        ...(instances.has(o.nodeId) ? { instanceKey: instances.get(o.nodeId)! } : {}),
        mesh,
        material: idx ?? 0,
        pos: [o.position[0], o.position[1], o.position[2]],
        quat: [o.quaternion[0], o.quaternion[1], o.quaternion[2], o.quaternion[3]],
        scale: o.scale[0],
        nodeId: o.nodeId,
        bob: o.bob,
        name: o.name,
        pickable: o.pickable,
        category: o.category,
        background: o.background,
        ao: o.ao,
      });
      // 渲染物体只有一个统一缩放：非等比的世界缩放在视口里表达不出来。
      // 当前 8 个场景的网格链上全是恒等缩放，所以这是"将来会咬人"的守门 ——
      // 静默按 x 分量显示会让作者以为关卡是对的（AGENTS.md §2.2 禁静默降级）。
      if (Math.abs(o.scale[0] - o.scale[1]) > 1e-6 || Math.abs(o.scale[1] - o.scale[2]) > 1e-6) {
        warnings.push(
          `${o.name}：世界缩放非等比 (${o.scale.map((v) => v.toFixed(3)).join(', ')})，视口按 x 分量显示；请在编辑器里改为等比缩放`,
        );
      }
    }

    // 加载只计算实际投影，旧场景中隐藏或禁用的网格不占槽。先检查再释放原场景。
    const capacity = staticBudgetError(specs.map(s => s.instanceKey));
    if (capacity) return { ok: false, reason: capacity, url, warnings };
    try {
      this.applySpecs(specs);
    } catch (e) {
      // applySpecs 会先销毁旧资源再建新的 —— 抛错时场景已被清空，
      // 必须重建 fallback，否则编辑器变空白且无从恢复。
      this.applySpecs(buildDefaultSpecs());
      this.rebuildAllBindGroups();
      return { ok: false, reason: `应用到渲染器失败：${String(e)}`, url, warnings };
    }

    this.rebuildAllBindGroups();
    this.loadedScene = { url, objects: specs.length, at: new Date().toISOString() };
    this.document = doc;
    this.indexSurfaceWeathering(doc);
    this.sceneContacts.clear();
    this.skyTextures.sync(this.document.environment.sky?.texture);
    this.applyDocumentMaterials(warnings);

    // 场景灯光：按 `priority` 降序取 top-1（directional key）。
    // 颜色与强度取 Light，方向取节点世界旋转（含父级变换）。
    //
    // 🔴 这里曾经是「取节点顺序里第一个启用的 Light」—— 与 `priority` 完全无关，
    // 落选的灯也不给任何提示。AGENTS.md §2.3 的要求是：场景可声明任意多盏，
    // 运行时按 priority 取 top-1(+top-1)，**落选者要显式提示**。
    // 不做提示的后果（docs/14 §6.2 原话）：用户放 5 盏灯只亮 1 盏，会当 bug 排查一整天。
    const picked = pickSceneLights(doc.nodes);
    let keyLight: SceneLoadResult['keyLight'] = null;
    let pointLight: SceneLoadResult['pointLight'] = null;
    if (picked.key !== null) {
      const rotation = graph.getNode(picked.key.nodeId)?.world.rotation ?? [0, 0, 0, 1];
      keyLight = { color: picked.key.color, intensity: picked.key.intensity, nodeId: picked.key.nodeId, ...lightAngles(rotation) };
    }
    if (picked.point !== null) {
      // 位置取该节点的**世界**变换（灯可以挂在带变换的父级下）：与碰撞体/刷怪点同一把尺子
      const wo = graph.getNode(picked.point.nodeId)?.world.position;
      pointLight = {
        color: picked.point.color,
        intensity: picked.point.intensity,
        range: picked.point.range,
        nodeId: picked.point.nodeId,
        position: wo === undefined ? [0, 0, 0] : [wo[0], wo[1], wo[2]],
      };
    }
    for (const w of picked.warnings) warnings.push(w);

    // 待补载的外部资产清单（P4b）。交给宿主在场景就绪后调 loadSceneAssets()。
    this.pendingSceneAssets = pendingAssets;

    return {
      ok: true,
      url,
      objects: specs.length,
      skipped: inst.skipped.length,
      warnings,
      editorCamera: doc.editorCamera,
      environment: doc.environment,
      keyLight,
      pointLight,
    };
  }

  /** 装载期收集的外部资产待补载清单（每轮 loadScene 重置） */
  private pendingSceneAssets: { index: number; path: string; submesh: string | null; name: string }[] = [];

  /** 待补载数量（宿主判断"要不要显示加载进度"用） */
  get pendingAssetCount(): number {
    return this.pendingSceneAssets.length + Number(this.skyTextures.pending);
  }

  /**
   * 异步补载场景引用的外部 GLB（ADR-018 P4b）。
   *
   * 独立原型有界并行读取，解析 / 材质槽预算 / GPU 替换按原顺序提交。
   * 单个失败只记 warning 并保留占位（不阻塞其余），全部失败也不算装载失败 ——
   * 与"一个挂掉的行为不该让场景打不开"同一纪律。
   *
   * ## 尺寸语义（P4b 复审修）
   *
   * ruler 不再是一刀切的角色标尺：由资产导入参数逐个给出 ——
   * sidecar `importer.normalizeHeightM` 有值用它；为 null（环境道具的常态，
   * props.json 契约 1unit=1m）则传 null 给 parseGlb **保持原始尺寸**。
   * 此前一刀切 2.05m 会把 P-11 轿车拉成 6m 长、货车压成 0.65m 宽。
   *
   * 🔴 调用时机：场景装载完成**且未进 Play**。Play 中物体网格属于作者状态快照
   * 的一部分，装载中途换网格会让 Stop 恢复的索引对不上号（复审 #3 同源问题）。
   *
   * @param readAsset 宿主注入的资产读取器；严格投影可传入同次已完成 SHA 的字节
   * @param decode 宿主注入的贴图解码器
   */
  public async loadSceneAssets(
    readAsset: (rel: string) => Promise<{ bytes: ArrayBuffer; ruler: number | null; axis: 'auto' | 'y' | 'z' }>,
    decode: (blob: Blob, label: string) => Promise<ImageBitmap | null>,
    requireComplete = false,
  ): Promise<{ swapped: number; failed: { name: string; reason: string }[] }> {
    const failed: { name: string; reason: string }[] = [];
    let swapped = 0;
    const pending = this.pendingSceneAssets;
    const primaries = pending.filter(p => {
      const prototype = this.state.objects[p.index]?.prototypeIndex;
      return prototype === undefined || prototype === p.index;
    });
    const reads = new Map<number, Promise<{ input: Awaited<ReturnType<typeof readAsset>> } | { error: unknown }>>();
    let scheduled = 0;
    const fill = (): void => {
      while (scheduled < primaries.length && reads.size < 4) {
        const p = primaries[scheduled++]!;
        reads.set(p.index, readAsset(p.path).then(input => ({ input }), error => ({ error })));
      }
    };
    fill();
    for (const p of pending) {
      try {
        const prototype = this.state.objects[p.index]?.prototypeIndex;
        if (prototype !== undefined && prototype !== p.index) {
          const source = this.state.objects[prototype]!;
          if (source.loadedAssetPath !== p.path) throw new Error('实例原型加载失败 · ' + p.path);
          this.state.objects[p.index]!.loadedAssetPath = p.path;
          swapped++;
          continue;
        }
        const read = await reads.get(p.index)!;
        if ('error' in read) throw read.error;
        const model = parseGlb(read.input.bytes, read.input.ruler, read.input.axis);
        if (prototype !== undefined && model.skeleton) throw new Error('静态单元不能使用骨骼动画模型');
        if ((requireComplete || prototype !== undefined) && model.subMeshes.length > 1 &&
            planSubMeshCount(model.subMeshes.length, this.slotsUsedExcluding(p.index), MAX_MATERIAL_SLOTS) < model.subMeshes.length) {
          throw new Error(`材质槽不足，完整显示该模型会超过 ${MAX_MATERIAL_SLOTS} 个槽位`);
        }
        const bmp = model.image === null ? null : await decode(model.image, p.path);
        if (requireComplete && model.image && !bmp) throw new Error('模型贴图解码失败');
        // 🔴 与 spawnAssetAt 同一防御：补载中途用户可能已按 Play，
        // 此时继续换网格会让"Play 前快照"与磁盘上的节点定义漂移。
        if (this.onPlayStateCheck?.() === true) {
          bmp?.close();
          failed.push({ name: p.name, reason: '补载期间进入 Play，本轮中止（Stop 后重载场景恢复）' });
          continue;
        }
        const ok = this.swapObjectAsset(
          p.index,
          model.mesh,
          model.subMeshes,
          bmp,
          model.skeleton,
          model.nodeTree,
          model.animations,
        );
        if (ok) {
          this.state.objects[p.index]!.loadedAssetPath = p.path;
          swapped++;
        }
        else {
          bmp?.close();
          failed.push({ name: p.name, reason: '物体索引已失效（可能已被删除）' });
        }
      } catch (e) {
        failed.push({ name: p.name, reason: e instanceof Error ? e.message : String(e) });
      } finally {
        reads.delete(p.index);
        fill();
      }
    }
    await this.skyTextures.ready();
    if (this.skyTextures.diagnostic) failed.push({name: '天空贴图', reason: this.skyTextures.diagnostic});
    this.pendingSceneAssets = [];
    const materialWarnings: string[] = [];
    this.applyDocumentMaterials(materialWarnings);
    for (const warning of materialWarnings) console.warn(`[scene-material] ${warning}`);
    if (requireComplete) for (const reason of materialWarnings) failed.push({ name: '场景材质', reason });
    return { swapped, failed };
  }

  /** Apply serialized bindings again after GLB replacement reveals the real primitive identities. */
  private applyDocumentMaterials(warnings: string[]): void {
    if (this.document === null) return;
    for (const object of this.state.objects) {
      const node = this.document.nodes.find(n => n.id === object.nodeId);
      const mesh = node?.components.find(c => c.kind === 'MeshRenderer');
      if (mesh?.kind !== 'MeshRenderer') continue;
      object.subMeshes.forEach((slot, index) => {
        const ref = findSceneBinding(mesh.materials, slot, index);
        if (ref === null) return;
        const resolved = resolveSceneMaterial(ref, id => this.state.library.resolve(this.state.params, id),
          id => this.state.library.find(id)?.state ?? null);
        slot.materialId = resolved.id;
        slot.override = ref.type === 'override' ? resolved.state : null;
        warnings.push(...resolved.warnings.map(w => `${object.name}：${w}`));
      });
    }
  }

  /** 宿主注入的"是否已进入 Play"探针（loadSceneAssets 的竞态防御用） */
  onPlayStateCheck: (() => boolean) | null = null;

  /**
   * 当前场景来源（null = 硬编码 fallback）。
   * 界面提示与冒烟断言都用它判断"到底读没读到场景文件"。
   */
  public getSceneSource(): { url: string; objects: number; at: string } | null {
    return this.loadedScene;
  }

  public setSceneSourcePath(url: string): void {
    if (this.loadedScene !== null) this.loadedScene = { ...this.loadedScene, url };
  }

  /**
   * 换掉作者文档（WU-5）。
   *
   * 编辑态的文档由 `SpawnEditStore` 持有并**唯一拥有**；本渲染器只是转发引用
   * （消费方是 `PlayController.start()`）。刷怪点参数不产生可渲染内容，所以换引用
   * **不需要重建 GPU 资源** —— 改完点「重跑」即可，装载时才真正读它的值。
   */
  public setDocument(doc: SceneDocument): void {
    this.document = doc;
    this.indexSurfaceWeathering(doc);
    this.skyTextures.sync(doc.environment.sky?.texture);
  }

  private readonly surfaceWeathering = new Map<NodeId, SurfaceWeathering>();
  private indexSurfaceWeathering(doc: SceneDocument): void {
    this.surfaceWeathering.clear();
    for (const node of doc.nodes) for (const component of node.components) {
      if (component.kind === 'MeshRenderer' && component.enabled && component.surfaceWeathering) {
        this.surfaceWeathering.set(node.id, component.surfaceWeathering);
      }
    }
  }

  /**
   * 场景节点 id → 物体下标（WU-5「Stop 后定位来源节点」／复审 B1「视口编辑写回」）。
   *
   * 认 `SceneObject.nodeId`（由 `loadScene` 从 `InstantiatedObject.nodeId` 带下来）——
   * 物体是渲染侧的运行时表示，节点 id 才是存储格式（ADR-010）。
   * 🔴 这里**曾经**遍历 `subMeshes[].nodeId` 反查：那个字段是**资产内部**的 glTF 节点 id
   * （材质绑定继承用），跟场景节点 id 是两套编号，只有两者偶然同名时才命中 ——
   * 于是 `focusNode()` 时灵时不灵。要找场景节点，只能看 `nodeId`。
   *
   * 找不到返回 null —— 刷怪点节点本身没有网格时确实查不到，
   * 调用方要能接受"定位失败"而不是崩。
   */
  public findObjectIndexByNodeId(nodeId: string): number | null {
    if (nodeId === '') return null;
    const objs = this.state.objects;
    for (let i = 0; i < objs.length; i++) {
      if (!objs[i]!.removed && objs[i]!.nodeId === nodeId) return i;
    }
    return null;
  }

  /**
   * 物体对应的场景节点 id（`null` = 兜底场景 / 拖入的资产模型，没有文档来源）。
   * 视口编辑写回文档时用它判断"这个物体能不能存"（复审 B1）。
   */
  public getObjectNodeId(index: number): NodeId | null {
    return this.state.objects[index]?.nodeId ?? null;
  }

  /**
   * 每个「子网格」一个 bind group：材质槽位按子网格取，变换槽位按物体取
   * （同一物体的所有子网格共享同一个 model 矩阵）。
   */
  private makeSubBindGroup(objIndex: number, subIndex: number): GPUBindGroup {
    const o = this.state.objects[objIndex];
    if (o === undefined) throw new Error(`makeSubBindGroup: 物体越界 ${objIndex}`);
    if (subIndex >= o.subMeshes.length) throw new Error(`makeSubBindGroup: 子网格越界 ${subIndex}`);
    const matBase = (o.slotBase + subIndex) * SLOT_BYTES;
    const xformBase = (o.transformSlot ?? 0) * SLOT_BYTES;
    const tex = o.texture ?? this.whiteTex;
    // 白图（1×1）用引擎 clamp sampler；带 albedo 贴图的物体（地面网格 / 角色）走 REPEAT 平铺
    const sampler = tex === this.whiteTex ? this.core.sampler : this.gridSampler;
    return this.device.createBindGroup({
      label: `obj-${objIndex}-sub-${subIndex}`,
      layout: this.core.sceneLayout,
      entries: [
        { binding: 0, resource: { buffer: this.core.frameBuf } },
        { binding: 1, resource: { buffer: this.core.lightsBuf } },
        { binding: 2, resource: { buffer: this.core.toonBuf } },
        { binding: 3, resource: { buffer: this.core.materialBuf, offset: matBase, size: 80 } },
        { binding: 4, resource: { buffer: this.core.transformBuf, offset: xformBase, size: 64 } },
        { binding: 5, resource: tex.createView() },
        { binding: 6, resource: sampler },
        { binding: 7, resource: { buffer: o.skinBuffer!, offset: 0, size: o.skinCount * 64 } },
      ],
    });
  }

  /**
   * 程序化生成地面网格贴图（Canvas2D → rgba8unorm）。
   * 一张 = 20 世界单位（地面 UV 0..4 平铺 4 次），内含 20×20 细格（1m）+ 每 5 格加粗（5m）。
   * 底色极暗导航蓝 = 地面本体；细线冷灰、粗线青色，呈现专业工作室地面网格。
   */
  private buildGridTexture(): GPUTexture {
    const S = 1024; // 1024×4 bytesPerRow = 4096，256 对齐，writeTexture 安全
    const cv = document.createElement('canvas');
    cv.width = S;
    cv.height = S;
    const ctx = cv.getContext('2d');
    if (ctx === null) {
      // 兜底：退化成纯色贴图，地面不至于黑屏
      const t = this.device.createTexture({
        size: [1, 1],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.device.queue.writeTexture({ texture: t }, new Uint8Array([20, 23, 31, 255]), {}, [1, 1]);
      return t;
    }

    ctx.fillStyle = '#14171F';
    ctx.fillRect(0, 0, S, S);

    const cells = 20; // 1m 一格
    const step = S / cells;

    // 细线（次要格）
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(70, 82, 112, 0.55)';
    ctx.beginPath();
    for (let i = 0; i <= cells; i++) {
      const p = Math.round(i * step) + 0.5;
      ctx.moveTo(p, 0);
      ctx.lineTo(p, S);
      ctx.moveTo(0, p);
      ctx.lineTo(S, p);
    }
    ctx.stroke();

    // 粗线（主格，每 5m）
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = 'rgba(63, 167, 196, 0.85)';
    ctx.beginPath();
    for (let i = 0; i <= cells; i += 5) {
      const p = Math.round(i * step) + 0.5;
      ctx.moveTo(p, 0);
      ctx.lineTo(p, S);
      ctx.moveTo(0, p);
      ctx.lineTo(S, p);
    }
    ctx.stroke();

    const tex = this.device.createTexture({
      label: 'grid',
      size: [S, S],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const img = ctx.getImageData(0, 0, S, S);
    this.device.queue.writeTexture(
      { texture: tex },
      img.data,
      { bytesPerRow: S * 4, rowsPerImage: S },
      [S, S],
    );
    return tex;
  }

  private slotsUsedExcluding(excluded: number): number {
    let count = 0;
    for (const [index, object] of this.state.objects.entries()) {
      if (object.removed || index === excluded) continue;
      if (object.prototypeIndex === undefined || object.prototypeIndex === index) count += object.subMeshes.length;
    }
    return count;
  }

  private totalSlots(): number { return this.slotsUsedExcluding(-1); }

  /** 原型补载后同步只读资源。独立的显隐、拾取身份和世界矩阵留在每个物件上。 */
  private bindInstance(object: SceneObject, source: SceneObject): void {
    object.slotBase = source.slotBase;
    if (object.vertexBuffer === source.vertexBuffer) return;
    object.vertexBuffer = source.vertexBuffer;
    object.indexBuffer = source.indexBuffer;
    object.indexCount = source.indexCount;
    object.mesh = source.mesh;
    object.localMin = source.localMin;
    object.localMax = source.localMax;
    object.texture = source.texture;
    object.useTex = source.useTex;
    object.skinBuffer = source.skinBuffer;
    object.skinVb = source.skinVb;
    object.skinCount = source.skinCount;
    object.nodeTree = source.nodeTree;
    object.subMeshes = source.subMeshes.map(mesh => ({ ...mesh }));
  }

  /** 普通物件分配独立变换槽。实例变换由顶点流提供，只为原型分配材质槽。 */
  private rebuildAllBindGroups(): void {
    let material = 0, transform = 0;
    this.state.bindGroups = [];
    for (const [index, object] of this.state.objects.entries()) {
      if (object.removed) {
        this.state.bindGroups.push([]);
        continue;
      }
      const source = object.prototypeIndex;
      if (source !== undefined && source !== index) {
        this.bindInstance(object, this.state.objects[source]!);
        this.state.bindGroups.push(this.state.bindGroups[source]!);
        continue;
      }
      if (source === undefined) object.transformSlot = transform++;
      object.slotBase = material;
      material += object.subMeshes.length;
      if (material > MAX_MATERIAL_SLOTS || transform > MAX_OBJECTS) throw new Error('场景超出变换或材质槽预算');
      this.state.bindGroups.push(object.subMeshes.map((_, sub) => this.makeSubBindGroup(index, sub)));
    }
    // 模型补载和墓碑回收都可能改变资源或槽位。高亮绑定同样引用这些缓冲。
    const { selectedIndex, hoveredIndex, hoveredSub } = this.state;
    if (selectedIndex !== null && this.state.selBindGroup) this.buildSelectionBindGroup(selectedIndex);
    if (hoveredIndex !== null && this.state.hoverBindGroup) {
      this.setHovered(null);
      this.setHovered(hoveredIndex, hoveredSub);
    }
  }

  /**
   * 子网格的生效材质（只读视图）。
   * 与 Unity 一致：默认用 shared material；有 override / 实例时它们优先，
   * 改 override 或实例绝不影响共享材质。
   */
  public resolveMaterial(sm: SubMesh): MaterialState {
    return slotState(sm, this.state.library, this.state.params);
  }

  /** 该槽位当前材质的来源层级 */
  public sourceOf(sm: SubMesh): MaterialSource {
    return slotSource(sm);
  }

  /**
   * 高亮用的独立 bind group：toon / material 换成指定高亮色 + 加粗描边，
   * 但 transform / texture 仍指向被高亮物体本身。复用 outline 管线即可（选中白线 / 悬停绿线共用）。
   */
  public buildHighlightBindGroup(
    index: number | null,
    toonBuf: GPUBuffer,
    matBuf: GPUBuffer,
    label: string,
  ): GPUBindGroup | null {
    const o = index === null ? undefined : this.state.objects[index];
    if (index === null || o === undefined) return null;
    const base = (o.transformSlot ?? 0) * SLOT_BYTES;
    return this.device.createBindGroup({
      label,
      layout: this.core.sceneLayout,
      entries: [
        { binding: 0, resource: { buffer: this.core.frameBuf } },
        { binding: 1, resource: { buffer: this.core.lightsBuf } },
        { binding: 2, resource: { buffer: toonBuf } },
        { binding: 3, resource: { buffer: matBuf } },
        { binding: 4, resource: { buffer: this.core.transformBuf, offset: base, size: 64 } },
        { binding: 5, resource: (o.texture ?? this.whiteTex).createView() },
        { binding: 6, resource: this.core.sampler },
        { binding: 7, resource: { buffer: o.skinBuffer!, offset: 0, size: o.skinCount * 64 } },
      ],
    });
  }

  public buildSelectionBindGroup(index: number): void {
    this.state.selBindGroup = this.buildHighlightBindGroup(
      index,
      this.core.primaryToonBuf,
      this.core.primaryMatBuf,
      'sel-primary',
    );
  }

  /** 把子网格下标夹到合法范围；null（整个物体）原样返回 */
  public clampSub(objIndex: number, sub: number | null): number | null {
    const o = this.state.objects[objIndex];
    if (o === undefined || sub === null) return null;
    return sub >= 0 && sub < o.subMeshes.length ? sub : null;
  }

  /**
   * 抓当前子网格的材质绑定快照（按 mesh 节点聚合，只收有 GLB 身份的）。
   * 换模型的前一刹那调用 —— 此刻的 subMeshes 就是用户最新的编辑成果。
   */
  private snapshotBindings(o: SceneObject): MeshNodeBinding[] {
    const byNode = new Map<string, MeshNodeBinding>();
    for (const sm of o.subMeshes) {
      if (sm.nodeId === '') continue;
      let b = byNode.get(sm.nodeId);
      if (b === undefined) {
        b = { nodeId: sm.nodeId, nodePath: sm.nodePath, prims: [] };
        byNode.set(sm.nodeId, b);
      }
      b.prims.push({
        primitiveKey: sm.primitiveKey,
        primitiveIndex: sm.primitiveIndex,
        materialId: sm.materialId,
        override: sm.override === null ? null : cloneMaterial(sm.override),
        visible: sm.visible,
      });
    }
    return [...byNode.values()];
  }

  getLastMatchReport(): MatchReportEntry[] | null {
    return this.state.lastMatchReport;
  }

  /**
   * 重建某物体的子网格表并连带重建全部 bind group。
   * ranges 为空 → 退化为单条覆盖全部（程序化网格与「没拆 primitive 的 glb」都走这条）。
   *
   * 绑定继承（ranges 带 GLB 身份时）：先抓旧快照，与新节点跑两层匹配
   * （nodeId → 反向路径），继承 materialId / override / 显隐到 primitive 粒度；
   * 没人认领的旧绑定进孤儿池，留给再下一次替换。匹配报告存 lastMatchReport。
   */
  private applySubMeshes(index: number, ranges: SubMeshRange[] | null, tree: GltfNodeTree[] | null = null): void {
    const o = this.state.objects[index];
    if (o === undefined) return;
    const total = o.mesh.indices.length;
    const single = (): SubMesh[] => [
      {
        name: o.name,
        indexStart: 0,
        indexCount: total,
        visible: true,
        materialId: sharedId(o.materialIndex),
        override: null,
        nodeId: '',
        nodePath: [],
        nodeName: o.name,
        primitiveKey: '',
        primitiveIndex: 0,
      },
    ];

    // 预算 = 全局上限 − 别的物体已占的槽位（planSubMeshCount 是纯函数，可直接单测）
    const planned = planSubMeshCount(
      ranges === null ? 0 : ranges.length,
      this.slotsUsedExcluding(index),
      MAX_MATERIAL_SLOTS,
    );

    if (planned === 1 || ranges === null) {
      // 退化路径：旧绑定不丢，并进孤儿池 —— 切走再切回来还能接
      const snap = this.snapshotBindings(o);
      if (snap.length > 0) o.bindingOrphans = [...snap, ...o.bindingOrphans];
      o.nodeTree = [];
      o.subMeshes = single();
      this.state.lastMatchReport = null;
      this.rebuildAllBindGroups();
      return;
    }

    // ---- 绑定继承：快照 + 孤儿 → 与新节点两层匹配 ----
    const snapshot = this.snapshotBindings(o);

    // 新节点按 nodeId 聚合成 stubs（保持 ranges 的首现顺序与内部顺序）
    const stubs: MeshNodeStub[] = [];
    const stubOf = new Map<string, number>();
    const rangeSlot: { stub: number; pos: number }[] = [];
    for (const r of ranges) {
      let si = stubOf.get(r.nodeId);
      if (si === undefined) {
        si = stubs.length;
        stubOf.set(r.nodeId, si);
        stubs.push({ nodeId: r.nodeId, nodePath: r.nodePath, prims: [] });
      }
      rangeSlot.push({ stub: si, pos: stubs[si]!.prims.length });
      stubs[si]!.prims.push({ primitiveKey: r.primitiveKey, primitiveIndex: r.primitiveIndex });
    }

    const matched = matchBindings(snapshot, o.bindingOrphans, stubs);
    o.bindingOrphans = matched.orphans;
    this.state.lastMatchReport = matched.report;

    const next: SubMesh[] = ranges.map((r, ri) => {
      const start = Math.min(Math.max(0, r.indexStart), total);
      const slot = rangeSlot[ri]!;
      const inh: PrimitiveBinding | null = matched.inherited[slot.stub]?.[slot.pos] ?? null;
      return {
        name: r.name.trim() === '' ? `${o.name} part` : r.name,
        indexStart: start,
        indexCount: Math.min(r.indexCount, total - start),
        // 继承成功 → 旧绑定（含显隐）；否则回到物体默认共享材质
        visible: inh?.visible ?? true,
        materialId: inh?.materialId ?? sharedId(o.materialIndex),
        override: inh?.override ?? null,
        nodeId: r.nodeId,
        nodePath: r.nodePath,
        nodeName: r.nodeName,
        primitiveKey: r.primitiveKey,
        primitiveIndex: r.primitiveIndex,
      };
    });

    o.nodeTree = tree ?? [];
    o.subMeshes = next;
    this.rebuildAllBindGroups();
  }

  /**
   * 把网格上传成该物体的 GPU 缓冲，并同步 CPU 副本 / 索引数 / 局部包围盒。
   *
   * 两个调用方（setCharacter 换模型、weldObject 焊点）走同一条路径，
   * 避免「旧 buffer 忘了 destroy」这类只在长时间编辑后才显形的显存泄漏。
   * 深拷贝是必须的：多个物体共享同一 MeshData 时，焊点会互相污染。
   * bind group 不需要重建 —— 它只引用 uniform，不引用 vb/ib。
   */
  private uploadMesh(o: SceneObject, mesh: MeshData, skeleton: SkeletonData | null): void {
    o.vertexBuffer.destroy();
    o.indexBuffer.destroy();
    const cloned = cloneMesh(mesh);
    const vb = this.device.createBuffer({
      label: 'vtx',
      size: cloned.vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    const ib = this.device.createBuffer({
      label: 'idx',
      size: cloned.indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(vb, 0, cloned.vertices);
    this.device.queue.writeBuffer(ib, 0, cloned.indices);
    o.vertexBuffer = vb;
    o.indexBuffer = ib;
    o.indexCount = cloned.indices.length;
    o.mesh = cloned;
    Object.assign(o, localBounds(cloned));

    // ---- 蒙皮缓冲：关节数随骨架变化，必须重建；未蒙皮退化为 1 个恒等关节 ----
    const vcount = cloned.vertices.length / 15;
    const skinned = cloned.joints !== null && cloned.weights !== null;
    const nJoints = skeleton !== null ? skeleton.joints.length : 0;
    const skinCount = skinned ? nJoints + 1 : 1;

    o.skinBuffer?.destroy();
    o.skinBuffer = this.device.createBuffer({
      label: 'skin',
      size: skinCount * 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    // 初始填恒等矩阵（首帧 render 前可能就被 draw 用到，避免读到未初始化 storage）
    const init = new Float32Array(skinCount * 16);
    for (let k = 0; k < skinCount; k++) {
      init[k * 16] = 1;
      init[k * 16 + 5] = 1;
      init[k * 16 + 10] = 1;
      init[k * 16 + 15] = 1;
    }
    this.device.queue.writeBuffer(o.skinBuffer, 0, init);

    o.skinVb?.destroy();
    o.skinVb = this.device.createBuffer({
      label: 'skin-vb',
      size: Math.max(24, vcount * 24),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(o.skinVb, 0, packSkin(cloned.joints ?? null, cloned.weights ?? null, vcount));

    o.skinCount = skinCount;
    o.skinScratch = new Float32Array(skinCount * 16);
  }

  /** 替换某物体的网格。bind group 不用动，但删/换后墓碑物体的缓冲已经释放，这里要挡住 */
  private setMesh(index: number, mesh: MeshData): void {
    const o = this.state.objects[index];
    if (o === undefined || o.removed) return;
    this.uploadMesh(o, mesh, o.skeleton);
    this.recountTriangles();
  }

  /**
   * 场景资产补载（ADR-018 P4b）：把一个已存在物体的占位几何换成外部 GLB。
   *
   * ## 为什么是"换"而不是 addObject
   *
   * 场景文件里该节点**本来就占一个物体槽位**（装载期用 builtin 占位几何顶着）。
   * 若走 addObject 会加数 —— Play 的作者状态按**索引**恢复（复审 #3），
   * 物体数变了 Stop 后就张冠李戴。所以必须原位替换。
   *
   * ## 资源纪律（AGENTS.md §2.4 同精神）
   *
   * 替换会销毁旧 vb/ib/skin buffer 并按新网格重建；贴图若提供了新 bitmap
   * 则替换并销毁旧自有贴图（ownsTexture 才允许销毁，共享白图/网格图不能动）。
   *
   * @returns false = 索引无效或物体已被删（墓碑）。不抛异常：单个资产补载失败
   *          不该让整场景装载失败，调用方决定降级（保留占位几何 + 提示）。
   */
  private swapObjectAsset(
    index: number,
    mesh: MeshData,
    ranges: SubMeshRange[] | null,
    bitmap: ImageBitmap | null,
    skeleton: SkeletonData | null = null,
    nodeTree: readonly GltfNodeTree[] = [],
    animations: AnimClip[] = [],
  ): boolean {
    const o = this.state.objects[index];
    if (o === undefined || o.removed) return false;
    if (o.prototypeIndex !== undefined && o.prototypeIndex !== index) return false;
    // A replacement must be associated with its new source by the scene loader.
    delete o.loadedAssetPath;

    this.uploadMesh(o, mesh, skeleton);
    o.skeleton = skeleton;
    o.animations = animations;
    o.skinState = skeleton ? createSkinState(skeleton, animations) : null;

    // ---- 贴图：有新图就换（销毁旧自有图）；没有则保留原样 ----
    if (bitmap !== null) {
      if (o.ownsTexture && o.texture !== null) o.texture.destroy();
      o.texture = this.createTextureFromBitmap(bitmap);
      o.ownsTexture = true;
      o.useTex = true;
    }

    // ---- 子网格区间 + 层级树：材质绑定 / 层级面板 / 描边都依赖它 ----
    // applySubMeshes 内部会做材质槽位预算裁剪并触发 bind group 重建
    this.applySubMeshes(
      index,
      ranges !== null && ranges.length > 0
        ? ranges.map((r) => ({ ...r, visible: true, override: null }))
        : null,
      [...nodeTree],
    );
    this.recountTriangles();
    return true;
  }

  private createTextureFromBitmap(bitmap: ImageBitmap, closeBitmap = true): GPUTexture {
    const tex = createAlbedoTexture(this.device, bitmap);
    // ImageBitmap 占的是 native 内存（4096² ≈ 67MB），GC 不保证及时回收。
    // Normally release after upload. Author insertion history explicitly retains it for redo.
    if (closeBitmap) bitmap.close();
    return tex;
  }

  // ===================== 选中 / 拾取 / 编辑 API =====================

  /**
   * 选中某物体（null = 取消选中）。会建好黄色高亮 bind group。
   * sub 为 null = 选中整个物体（层级树点到父节点）；否则只描那一条子网格的轮廓。
   */
  selectObject(index: number | null, sub: number | null = null): void {
    this.selection.selectObject(index, sub);
  }

  getSelected(): number | null {
    return this.selection.getSelected();
  }

  /** 当前选中的子网格下标（null = 整个物体 / 无选中） */
  getSelectedSub(): number | null {
    return this.selection.getSelectedSub();
  }

  /**
   * 层级面板悬停高亮。只改索引 + 按需重建一个 bind group：
   * 不重建 UI、不遍历场景、不触发任何面板刷新，鼠标扫过零压力。
   * sub 非 null 时只高亮那一条子网格。
   */
  setHovered(index: number | null, sub: number | null = null): void {
    this.selection.setHovered(index, sub);
  }

  getHovered(): number | null {
    return this.selection.getHovered();
  }

  // ===================== 场景层级（Hierarchy）API =====================

  /** 层级面板数据源；removed 的墓碑行不出现在列表里。每个对象带上可展开的子网格列表 */
  getObjectList(): HierarchyNode[] {
    return this.hierarchy.getObjectList();
  }

  /** 子网格显隐（层级树里 mesh 节点的眼睛）。只影响那一段索引区间 */
  setSubMeshVisible(index: number, sub: number, visible: boolean): void {
    this.hierarchy.setSubMeshVisible(index, sub, visible);
  }

  /** 显隐（层级面板的眼睛）。隐藏 = 不画 + 不拾取；已隐藏的物体被取消选中以免残留 gizmo */
  setObjectVisible(index: number, visible: boolean): void {
    this.hierarchy.setObjectVisible(index, visible);
  }

  removeObject(index: number): void {
    this.hierarchy.removeObject(index);
  }

  public recountTriangles(): void {
    let tris = 0;
    for (const ob of this.state.objects) if (!ob.removed) tris += ob.indexCount;
    this.state.stats.triangles = tris / 3;
  }

  /**
   * 资产库拖入：把网格作为**新物体**加进场景（与 setCharacter 替换角色槽位是两条路）。
   *
   * 槽位策略与墓碑设计配套：优先复用 removeObject 留下的墓碑（下标不变，
   * 变换 uniform 的 256 B 槽位布局不受打扰）；没有墓碑才往尾部 push。
   * MAX_OBJECTS 是变换 buffer 的硬上限，满了返回 null（调用方负责给用户提示）。
   *
   * bitmap 非 null 时贴图归新物体独占（ownsTexture），removeObject 会连带销毁。
   * 返回新物体下标；失败返回 null。
   */
  addObject(
    mesh: MeshData,
    bitmap: ImageBitmap | null,
    ranges: SubMeshRange[] | null,
    name: string,
    pos: [number, number, number],
    tree: GltfNodeTree[] | null = null,
    skeleton: SkeletonData | null = null,
    animations: AnimClip[] = [],
    nodeId: string | null = null,
    retainBitmap = false,
  ): number | null {
    const reused = this.state.objects.findIndex((o) => o.removed);
    if (this.state.objects.filter(o => !o.removed && o.prototypeIndex === undefined).length >= MAX_OBJECTS
        || this.totalSlots() >= MAX_MATERIAL_SLOTS) {
      console.warn(`[renderer] 场景物体已达上限 ${MAX_OBJECTS}，无法再添加`);
      return null;
    }

    const cloned = cloneMesh(mesh);
    const vb = this.device.createBuffer({
      label: 'vtx',
      size: cloned.vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    const ib = this.device.createBuffer({
      label: 'idx',
      size: cloned.indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(vb, 0, cloned.vertices);
    this.device.queue.writeBuffer(ib, 0, cloned.indices);

    const obj: SceneObject = {
      vertexBuffer: vb,
      indexBuffer: ib,
      indexCount: cloned.indices.length,
      materialIndex: 0,
      pos: [pos[0], pos[1], pos[2]],
      rot: [0, 0, 0],
      quat: [0, 0, 0, 1],
      scale: 1,
      bob: 0,
      mesh: cloned,
      modelMatrix: m4.mat4(),
      ...localBounds(cloned),
      texture: bitmap === null ? this.whiteTex : this.createTextureFromBitmap(bitmap, !retainBitmap),
      ownsTexture: bitmap !== null,
      useTex: bitmap !== null,
      name,
      category: '资产',
      nodeId,
      subMeshes: [
        {
          name,
          indexStart: 0,
          indexCount: cloned.indices.length,
          visible: true,
          materialId: sharedId(0),
          override: null,
          nodeId: '',
          nodePath: [],
          nodeName: name,
          primitiveKey: '',
          primitiveIndex: 0,
        },
      ],
        nodeTree: [],
        bindingOrphans: [],
        ...defaultSkinFields(this.device, cloned.vertices.length / 15),
        slotBase: 0, // applySubMeshes → rebuildAllBindGroups 会统一重排
      pickable: true,
      visible: true,
      removed: false,
      selected: false,
      background: false,
    };

    let index: number;
    if (reused >= 0) {
      // 墓碑的缓冲/贴图在 removeObject 时已释放，整对象替换即可
      this.state.objects[reused] = obj;
      index = reused;
    } else {
      index = this.state.objects.push(obj) - 1;
    }
    // 蒙皮字段 + 用真实骨架重建蒙皮缓冲（defaultSkinFields 只给了恒等退化版）
    const added = this.state.objects[index]!;
    added.skeleton = skeleton;
    added.animations = animations;
    added.skinState = skeleton !== null ? createSkinState(skeleton, animations) : null;
    this.uploadMesh(added, mesh, skeleton);
    // 按 GLB primitive 拆子网格（含槽位预算裁剪 + 绑定继承），内部重建全部 bind group
    this.applySubMeshes(index, ranges, tree);
    this.recountTriangles();
    return index;
  }

  /** 读选中物体的旋转四元数（gizmo 旋转需要） */
  getObjectQuat(index: number): m4.Quat | null {
    return this.gizmo.getObjectQuat(index);
  }

  // ---- 蒙皮动画播放控制 ----
  // 当前可播动画的物体：优先「选中且带骨骼」的物体，否则退回角色槽位。

  hasAnimation(): boolean {
    return this.animation.hasAnimation();
  }

  getClipNames(): string[] {
    return this.animation.getClipNames();
  }

  getCurrentClip(): number {
    return this.animation.getCurrentClip();
  }

  getAnimationDuration(): number {
    return this.animation.getAnimationDuration();
  }

  getAnimationTime(): number {
    return this.animation.getAnimationTime();
  }

  /** 主视图骨骼 X-ray 叠加开关（与资产预览面板共用同一套引擎叠加层） */
  private skeletonVisible = false;
  setSkeletonVisible(v: boolean): void {
    this.skeletonVisible = v;
  }

  /**
   * 主视图蒙皮包裹器（Skin Wrapper 圆柱体）叠加层。
   *
   * 渲染器**不认识绑定**：这里只接一个已经算好的几何块，转发给引擎。
   * 圆柱体的半径语义、几何生成全在 `services/binding/cylinder-overlay.ts`，
   * 由 main.ts 每帧算好塞进来（ADR：绑定实现不外溢进渲染层）。
   */
  private cylinderOverlay: CoreCylinderOverlay | null = null;
  setCylinderOverlay(o: CoreCylinderOverlay | null): void {
    this.cylinderOverlay = o;
  }

  /**
   * 动态实例批次（运行时热实体，WU-3）。
   *
   * 渲染器同样**不认识运行时**：只接已经打包好的实例数组，转发给引擎的 pass 1b。
   * 语义全部在 `services/runtime-bridge.ts`，由 main.ts 每帧注入。
   * null = 本帧没有动态实体（未启动 / 全部阵亡），引擎跳过整段。
   */
  private dynamicBatches: CoreDynamicBatch[] | null = null;
  setDynamicBatches(b: CoreDynamicBatch[] | null): void {
    if (this.dynamicBatches?.length && !b?.length) this.sceneContacts.clear();
    this.dynamicBatches = b;
  }

  /**
   * 动态蒙皮调色板上传（docs/20 M2）：转发给 core 的 storage buffer。
   * Play 装配期（ActorLibrary 注册新角色后）调一次；Stop 时随
   * `releaseDynamicResources` 释放，CPU 侧烘焙数据在 ActorLibrary 缓存复用。
   */
  setDynamicPalette(data: Float32Array<ArrayBuffer> | null): void {
    this.core.setDynamicPalette(data);
  }

  /**
   * Play 前的作者状态快照（WU-4）。
   *
   * 语义与 Unity 一致：Play 期间对场景的改动**在 Stop 后丢弃**。
   * docs/17 WU-4 特别点名「Stop 必须恢复未保存的作者状态，不能简单从磁盘重载
   * 覆盖它」—— 作者可能刚拖完一个掩体还没保存，从磁盘重载等于把他的活儿吞了。
   *
   * 只存**可序列化的编辑态**（变换 / 显隐 / 材质槽 / 名字），不存 GPU 资源：
   * 恢复时原地写回，零 GPU 重建。这也意味着快照期间物体数不能变 ——
   * Play 模式下已禁掉增删与导入（见 main.ts 的 `isPlaying` 守卫）。
   */
  snapshotAuthorState(): AuthorSnapshot {
    // 纯函数实现见 services/author-snapshot.ts —— 恢复语义在那里被直接测，
    // 本方法只是把渲染器状态喂给它
    return snapshotObjects(this.state.objects, this.state.selectedIndex);
  }

  /**
   * 恢复作者状态。物体数与快照不一致时**保守处理**：能对上的逐个恢复，
   * 对不上的原样留着 —— 宁可残留一个改动，也不要把索引搞错导致张冠李戴。
   */
  restoreAuthorState(snap: AuthorSnapshot): { restored: number; mismatched: boolean } {
    const r = restoreObjects(this.state.objects, snap);
    if (r.selectedIndex !== null) {
      this.state.selectedIndex = r.selectedIndex;
    }
    return { restored: r.restored, mismatched: r.mismatched };
  }

  /** 调试 / 冒烟用：当前动态批次的实例总数（0 = 一个动态实体都没画） */
  debugDynamicInstanceCount(): number {
    if (this.dynamicBatches === null) return 0;
    let n = 0;
    for (const b of this.dynamicBatches) n += b.count;
    return n;
  }

  /** 调试 / 冒烟用：当前动态批次的 meshId 列表（验证「按体型分组」） */
  debugDynamicMeshIds(): string[] {
    return this.dynamicBatches?.map((b) => b.meshId) ?? [];
  }

  /** 调试 / 冒烟用：当前注入的圆柱体叠加层顶点数（0 = 本帧没有包裹器要画） */
  debugCylinderVertexCount(): number {
    return this.cylinderOverlay?.vertices.length ?? 0;
  }

  /**
   * 调试 / 冒烟用：圆柱体叠加层的「几何指纹」。
   *
   * 顶点数看不出半径变化（改半径不增不减顶点），所以另给一个坐标绝对值之和：
   * 任何一根圆柱体变粗/变细都会改变它。用来断言「拖半径滑块 → 几何真的变了」。
   */
  debugCylinderStats(): {
    verts: number;
    sum: number;
    min: [number, number, number];
    max: [number, number, number];
    first: [number, number, number];
  } | null {
    const o = this.cylinderOverlay;
    if (o === null) return null;
    const v = o.vertices;
    let sum = 0;
    let nx = Infinity, ny = Infinity, nz = Infinity;
    let xx = -Infinity, xy = -Infinity, xz = -Infinity;
    for (let i = 0; i < v.length; i += 9) {
      const px = v[i]!, py = v[i + 1]!, pz = v[i + 2]!;
      sum += Math.abs(px) + Math.abs(py) + Math.abs(pz);
      if (px < nx) nx = px;
      if (py < ny) ny = py;
      if (pz < nz) nz = pz;
      if (px > xx) xx = px;
      if (py > xy) xy = py;
      if (pz > xz) xz = pz;
    }
    return {
      verts: v.length / 9,
      sum,
      min: [nx, ny, nz],
      max: [xx, xy, xz],
      first: [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0],
    };
  }

  /**
   * 骨骼类叠加层（X-ray 骨骼 / 包裹器圆柱体）的取数源：
   * 主视图里「当前该显示」的那个带骨骼物体 —— 严格跟随选中（2026-09-23 删掉
   * 「退回角色槽位」回退：角色槽假设在场景化世界会指向无关场景物体）。
   * 暴露给 main.ts，好让绑定模块拿到实时关节矩阵去算包裹器。
   */
  getSkeletonOverlaySource(): {
    jointMatrices: Float32Array;
    skeleton: SkeletonData;
    modelMatrix: Float32Array;
  } | null {
    const idx = this.state.selectedIndex;
    const so = idx !== null ? this.state.objects[idx] : undefined;
    if (so === undefined || so.skinState === null || so.skeleton === null) return null;
    return {
      jointMatrices: so.skinScratch,
      skeleton: so.skeleton,
      modelMatrix: so.modelMatrix,
    };
  }

  playAnimation(clip?: number | string): void {
    this.animation.playAnimation(clip);
  }

  pauseAnimation(): void {
    this.animation.pauseAnimation();
  }

  stopAnimation(): void {
    this.animation.stopAnimation();
  }

  setAnimationLoop(loop: boolean): void {
    this.animation.setAnimationLoop(loop);
  }

  setAnimationSpeed(speed: number): void {
    this.animation.setAnimationSpeed(speed);
  }

  seekAnimation(time: number): void {
    this.animation.seekAnimation(time);
  }

  isAnimationPlaying(): boolean {
    return this.animation.isAnimationPlaying();
  }

  getAnimationLoop(): boolean {
    return this.animation.getAnimationLoop();
  }

  getAnimationSpeed(): number {
    return this.animation.getAnimationSpeed();
  }

  selectedName(): string | null {
    return this.animation.selectedName();
  }

  /** 选中子网格的名字（HUD 用）；选中的是整物体或无选中则 null */
  selectedSubName(): string | null {
    return this.animation.selectedSubName();
  }

  /** 读选中物体的可编辑状态（面板用） */
  getObjectState(index: number): {
    name: string;
    pos: [number, number, number];
    rot: [number, number, number];
    scale: number;
    materialIndex: number;
    stats: { vertices: number; triangles: number; boundaryEdges: number; components: number };
  } | null {
    return this.gizmo.getObjectState(index);
  }

  getSubMeshCount(index: number): number {
    return this.gizmo.getSubMeshCount(index);
  }

  setObjectPos(index: number, axis: 0 | 1 | 2, v: number): void {
    this.gizmo.setObjectPos(index, axis, v);
  }

  setObjectRotDeg(index: number, axis: 0 | 1 | 2, deg: number): void {
    this.gizmo.setObjectRotDeg(index, axis, deg);
  }

  setObjectQuat(index: number, q: m4.Quat): void {
    this.gizmo.setObjectQuat(index, q);
  }

  // ===================== Gizmo 控制 API =====================

  setGizmoMode(mode: GizmoMode): void {
    this.gizmo.setGizmoMode(mode);
  }

  setGizmoSpace(space: GizmoSpace): void {
    this.gizmo.setGizmoSpace(space);
  }

  setGizmoActiveAxis(axis: number | null): void {
    this.gizmo.setGizmoActiveAxis(axis);
  }

  /**
   * 返回当前帧算好的 gizmo 变换信息，供 main.ts 做命中测试与拖拽。
   * 无选中时返回 null。
   */
  getGizmoInfo():
    | {
        model: m4.Mat4;
        k: number;
        origin: [number, number, number];
        axes: [number, number, number][];
        mode: GizmoMode;
        space: GizmoSpace;
      }
    | null {
    return this.gizmo.getGizmoInfo();
  }

  setObjectScale(index: number, v: number): void {
    this.gizmo.setObjectScale(index, v);
  }

  /** 当前帧相机世界坐标（用于 gizmo 拖拽平面定向） */
  getEye(): [number, number, number] {
    return this.picking.getEye();
  }

  /**
   * canvas 在视口里的矩形。每帧只量一次并缓存 ——
   * gizmo 命中测试一次要投影上百个点（圆环采样），每次都读 getBoundingClientRect
   * 会在鼠标移动时反复触发布局计算，是悬停卡顿的主因。
   */
  public canvasRect(): DOMRect {
    if (this.state.cachedRect === null || this.state.cacheFrame !== this.state.frameCounter) {
      this.state.cachedRect = this.canvas.getBoundingClientRect();
      this.state.cacheFrame = this.state.frameCounter;
    }
    return this.state.cachedRect;
  }

  /** 指针屏幕坐标 → 世界射线（near=o，远点用于求方向）。client 取 canvas 实时矩形换算 NDC */
  pointerRay(clientX: number, clientY: number): { o: [number, number, number]; d: [number, number, number] } | null {
    return this.picking.pointerRay(clientX, clientY);
  }

  /** 世界坐标 → 屏幕像素（clientX/clientY 同一坐标系）。behind=true 表示在相机背后（投影翻转，不可用于命中） */
  worldToScreen(p: readonly [number, number, number], rect?: ProjectionRect): { x: number; y: number; behind: boolean } {
    return this.picking.worldToScreen(p, rect);
  }

  /**
   * 给整个物体换共享材质（Unity：给所有 slot 换 sharedMaterial）。
   * 会清掉所有子网格的 override —— 换材质是一次显式重绑，局部覆盖再留着只会让人困惑。
   */
  setObjectMaterial(index: number, materialIndex: number): void {
    this.materialPanel.setObjectMaterial(index, materialIndex);
  }

  // ===================== 材质槽 API（Mesh 材质面板）=====================

  /** 挂上参数引用：材质 API 要按 id 回查共享材质。params 对象引用全程恒定（重置也是 Object.assign 就地改） */
  attachParams(p: LabParams): void {
    this.materialPanel.attachParams(p);
  }

  /** 材质库下拉项：6 个共享材质 + 用户实例 */
  getMaterialLibrary(): MaterialRef[] {
    return this.materialPanel.getMaterialLibrary();
  }

  /** 当前材质槽信息；越界或无该槽返回 null */
  getSlotMaterial(objIndex: number, subIndex: number): MaterialSlotInfo | null {
    return this.materialPanel.getSlotMaterial(objIndex, subIndex);
  }

  /** 把槽位换成材质库里已有的一条（共享或实例），并清掉本地覆盖 */
  assignSlotMaterial(objIndex: number, subIndex: number, id: string): void {
    this.materialPanel.assignSlotMaterial(objIndex, subIndex, id);
  }

  createSlotInstance(objIndex: number, subIndex: number): void {
    this.materialPanel.createSlotInstance(objIndex, subIndex);
  }

  ensureOverride(objIndex: number, subIndex: number): void {
    this.materialPanel.ensureOverride(objIndex, subIndex);
  }

  promoteOverride(objIndex: number, subIndex: number): void {
    this.materialPanel.promoteOverride(objIndex, subIndex);
  }

  discardOverride(objIndex: number, subIndex: number): void {
    this.materialPanel.discardOverride(objIndex, subIndex);
  }

  renameMaterial(id: string, name: string): void {
    this.materialPanel.renameMaterial(id, name);
  }

  removeMaterial(id: string): void {
    this.materialPanel.removeMaterial(id);
  }

  exportInstances(): MaterialInstance[] {
    return this.materialPanel.exportInstances();
  }

  /** 全场景材质槽绑定（JSON 导出用）：谁用了哪条材质、有没有局部覆盖；身份信息供重导对齐 */
  exportSlots(): {
    object: string;
    mesh: string;
    materialId: string;
    materialName: string;
    source: MaterialSource;
    override: MaterialState | null;
    nodeId: string;
    nodePath: string[];
    primitiveKey: string;
  }[] {
    return this.materialPanel.exportSlots();
  }

  /** 焊点（Merge Points）：按位置量化合并重合顶点，重映射索引 */
  weldObject(index: number): void {
    const o = this.state.objects[index];
    if (o !== undefined && o.prototypeIndex === undefined) this.setMesh(index, weldMesh(o.mesh));
  }

  getMeshStats(index: number): { vertices: number; triangles: number; boundaryEdges: number; components: number } | null {
    const o = this.state.objects[index];
    return o === undefined ? null : meshStats(o.mesh);
  }

  /** 世界空间 AABB：用缓存的局部包围盒变 8 个角点，无需遍历顶点 */
  public worldAabb(o: {
    modelMatrix: m4.Mat4;
    localMin: [number, number, number];
    localMax: [number, number, number];
  }): { min: [number, number, number]; max: [number, number, number] } {
    const M = o.modelMatrix;
    const [ax, ay, az] = o.localMin;
    const [bx, by, bz] = o.localMax;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let c = 0; c < 8; c++) {
      const x = c & 1 ? bx : ax;
      const y = c & 2 ? by : ay;
      const z = c & 4 ? bz : az;
      const wx = M[0]! * x + M[4]! * y + M[8]! * z + M[12]!;
      const wy = M[1]! * x + M[5]! * y + M[9]! * z + M[13]!;
      const wz = M[2]! * x + M[6]! * y + M[10]! * z + M[14]!;
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wy < minY) minY = wy;
      if (wy > maxY) maxY = wy;
      if (wz < minZ) minZ = wz;
      if (wz > maxZ) maxZ = wz;
    }
    return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
  }

  /** 物体世界空间包围盒与包围球。双击/F 聚焦取景用（复用缓存，不遍历顶点） */
  getObjectBounds(index: number): { center: [number, number, number]; radius: number } | null {
    const o = this.state.objects[index];
    if (o === undefined) return null;
    const bb = this.worldAabb(o);
    const center: [number, number, number] = [
      (bb.min[0] + bb.max[0]) / 2,
      (bb.min[1] + bb.max[1]) / 2,
      (bb.min[2] + bb.max[2]) / 2,
    ];
    const radius =
      0.5 * Math.hypot(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]);
    return { center, radius };
  }


  /**
   * 鼠标 NDC（x,y ∈ [-1,1]，y 已翻转）反投影成世界射线，与所有可拾取物体逐三角形求交，
   * 返回命中列表（每物体取最小 t），按距离近→远排序。穿透拾取（Alt+点击循环）用。
   */
  pickAtAll(ndcX: number, ndcY: number): { index: number; t: number }[] {
    return this.picking.pickAtAll(ndcX, ndcY);
  }

  /** 最近命中物体索引（普通点击拾取） */
  pickAt(ndcX: number, ndcY: number): number | null {
    return this.picking.pickAt(ndcX, ndcY);
  }

  /** 反投影：NDC(x,y,z) → 世界坐标（列主序矩阵） */
  public unproject(m: m4.Mat4, x: number, y: number, z: number): [number, number, number] {
    const wx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
    const wy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
    const wz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
    const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
    const iw = Math.abs(w) < 1e-9 ? 1 : 1 / w;
    return [wx * iw, wy * iw, wz * iw];
  }

  /** 画布尺寸变更：委托引擎核心重建 HDR/AUX/Depth 纹理与后处理 bind group（ADR-001） */
  resize(width: number, height: number): void {
    this.core.resize(width, height);
    this.state.stats.width = this.core.width;
    this.state.stats.height = this.core.height;
  }

  /** 高亮描边用的材质：指定了子网格就取那一条的生效材质，否则取第 0 条 */
  private highlightMaterial(objIndex: number, sub: number | null): MaterialState {
    const o = this.state.objects[objIndex];
    const sm = o?.subMeshes[sub ?? 0] ?? o?.subMeshes[0];
    return sm === undefined ? this.state.params.materials[0]! : this.resolveMaterial(sm);
  }

  /**
   * 帧绘制入口。
   *
   * 编辑器负责「CPU 端语义」：材质解析 / 变换装箱 / 蒙皮推进 / 高亮描边数据上传，
   * 并把一份已完全解析的帧（RenderFrameInput）交给 RendererCore 编码 4 个 pass
   * （ADR-001：编辑器是消费者，不内嵌渲染器）。相机矩阵与 4-pass 命令编码都在 core 内完成。
   */
  climateFrame: ClimateFrame | null = null;
  playerLightFrame: import('@aether/render').LightPackParams['playerLight'];
  private hadAtmosphere = false;
  private lastWash: import('@aether/render').LightPackParams['directionalWash'];
  private lastEdgeFog: WorldEdgeFog | undefined;
  render(p: LabParams, camera: CameraState, time: number, dpr: number, perspectiveFar = 200, fitNear = false,
    atmosphere?: { seconds: number; flash: { color: string; intensity: number; range: number; position: [number, number, number] } | null;
      player: readonly [number, number, number] | null }, afterPose?: (frameStamp: number) => void): void {
    this.state.params = p; // 引用恒定，材质 API 靠它回查共享材质
    this.state.frameCounter++; // canvas 矩形缓存按帧刷新
    // 动画推进用的 dt（首帧为 0，避免大跳变）；夹取到 [0,0.1] 防卡顿后暴冲
    const dt = this.state.lastFrameTime < 0 ? 0 : Math.min(0.1, Math.max(0, time - this.state.lastFrameTime));
    this.state.lastFrameTime = time;

    // ---- CPU 端装箱：灯光 / toon / 后处理（引擎层，见 ADR-001）----
    // 装箱与 layout 常量同在 packages/render/src/frame-uniforms.ts，编辑器只传 UI 参数与画布尺寸。
    const env = this.document?.environment;
    const paving = env?.climate;
    const climate = this.climateFrame = env && atmosphere ? sampleClimate(env, atmosphere.seconds) : null;
    const edgeFog = env?.fog.worldEdge;
    if (edgeFog !== this.lastEdgeFog) {
      packWorldEdgeFog(this.frameData, edgeFog);
      this.lastEdgeFog = edgeFog;
    }
    if (edgeFog) packWorldEdgeFogTime(this.frameData, atmosphere?.seconds ?? 0, climate?.rain ?? 0);
    const authoredChanged = this.uniformSources.frameChanged(p, this.core.width, this.core.height);
    const flash = atmosphere?.flash;
    const authoredFocus = env?.playerLight, player = atmosphere?.player;
    const playerLight = this.playerLightFrame = authoredFocus && player ? {
      position: [player[0] + authoredFocus.offset[0], player[1] + authoredFocus.offset[1], player[2] + authoredFocus.offset[2]] as const,
      color: authoredFocus.color, intensity: authoredFocus.intensity, range: authoredFocus.range,
      ...(authoredFocus.portrait && { portrait: authoredFocus.portrait }),
    } : undefined;
    const wash = env?.directionalWash;
    const movingLight = !!(climate || flash || playerLight);
    const packedFrame = authoredChanged || movingLight || this.hadAtmosphere || wash !== this.lastWash;
    this.hadAtmosphere = movingLight;
    this.lastWash = wash;
    const uniformChanges: NonNullable<RenderFrameInput['uniformChanges']> = {
      packedFrame, materialSlots: [], transformSlots: [], primaryToon: false, primaryMat: false, secondaryToon: false, secondaryMat: false,
    };
    if (packedFrame) packFrameUniforms({
      lights: this.lightsData,
      toon: this.toonData,
      post: this.postData,
      params: movingLight || wash ? { ...p, ...(playerLight && { playerLight }), ...(wash && { directionalWash: wash }),
        ...(climate && { keyAzimuth: climate.keyAzimuth, keyElevation: climate.keyElevation, keyColor: climate.keyColor,
          keyIntensity: p.keyIntensity * climate.sun, fillSkyColor: climate.fillSkyColor, ambientColor: climate.ambientColor,
          fogColor: climate.fogColor, fogDensity: p.fogDensity * climate.fog, exposure: p.exposure * climate.exposure,
          wetness: climate.wetness, reflection: paving?.reflection ?? 0, daylight: climate.daylight,
          rain: climate.rain * (paving?.rainContrast ?? 1), rainTime: atmosphere!.seconds }),
        ...(flash && { pointEnabled: true, pointColor: flash.color, pointIntensity: flash.intensity, pointRange: flash.range, pointPosition: flash.position }),
      } : p,
      time,
      width: this.core.width,
      height: this.core.height,
    });

    const focusNode = playerLight ? this.document?.playerStart : undefined;
    for (let i = 0; i < this.state.objects.length; i++) {
      const o = this.state.objects[i]!;
      if (o.removed) continue; // 墓碑：不画不拾取，不占槽位
      // 材质按「子网格」装箱：每条子网格一个槽，各自解析 override > instance > shared。
      // 解析结果存进 resolvedBySlot，绘制阶段直接读 —— 同一子网格每帧只解析一次。
      const materialCount = o.prototypeIndex === undefined || o.prototypeIndex === i ? o.subMeshes.length : 0;
      const weathering = o.nodeId && o.prototypeIndex === undefined && o.skinState === null
        ? this.surfaceWeathering.get(o.nodeId) : undefined;
      for (let s = 0; s < materialCount; s++) {
        const slot = o.slotBase + s;
        if (slot >= MAX_MATERIAL_SLOTS) break; // 槽位预算见 applySubMeshes，这里是最后防线
        const m = this.resolveMaterial(o.subMeshes[s]!);
        this.resolvedBySlot[slot] = m;
        const pavingSize = paving && paving.wetSurface === o.nodeId ? paving.pavingSizeM * (paving.coating === 'texture' ? -1 : 1) : 0;
        const focus = focusNode !== undefined && focusNode === o.nodeId;
        if (this.uniformSources.materialChanged(slot, m, o.useTex, pavingSize, focus, weathering)) {
          const base = slot * SLOT_FLOATS;
          packMaterial(this.materialData, base, m, weathering);
          this.materialData[base + 7] = focus ? 1 : 0;
          // flags.z：有贴图的角色槽位切到纹理采样（见 scene.wgsl fs_main）
          if (o.useTex) this.materialData[base + 18] = 1;
          this.materialData[base + 19] = pavingSize;
          uniformChanges.materialSlots.push(slot);
        }
      }

      const bobY = o.bob !== 0 ? Math.sin(time * 1.6 + o.bob) * 0.05 : 0;
      const y = o.pos[1] + bobY;
      const poseChanged = this.uniformSources.poseChanged(o, y);
      if (poseChanged) m4.composeQuat(o.modelMatrix, o.pos[0], y, o.pos[2], o.quat, o.scale);
      // 变换按「物体」装箱：同一物体的所有子网格共享同一个 model 矩阵
      if (o.transformSlot !== undefined) {
        if (this.uniformSources.slotChanged(o.transformSlot, o)) {
          this.transformData.set(o.modelMatrix, o.transformSlot * SLOT_FLOATS);
          uniformChanges.transformSlots.push(o.transformSlot);
        }
      }

      // 蒙皮：推进动画 → 求关节矩阵 → 写进 storage buffer（binding 7）。
      // 每帧重算，姿势随片段变化；未播或 bind pose 时 jointMatrix 退化为 I，顶点原样。
      if (o.skinState !== null && o.skinBuffer !== null) {
        skinAdvance(o.skinState, dt);
        const mounted = o.nodeId ? this.poseDrawPort?.frameFor(o.nodeId,this.state.frameCounter) : undefined;
        const effect = o.nodeId && o.visible ? this.effectPoseObserver?.frameFor(o.nodeId,o.skinState.skeleton,this.state.frameCounter) : undefined;
        const frame = mounted ?? effect;
        const mountNodes = mounted?.nodes;
        if (mounted && effect) mounted.nodes = [...new Set([...mounted.nodes,...effect.nodes])];
        evalJointMatrices(o.skinState, o.skinScratch,frame);
        this.device.queue.writeBuffer(o.skinBuffer, 0, o.skinScratch);
        if (mounted && o.nodeId) {
          mounted.nodes = mountNodes!;
          this.poseDrawPort?.afterPose(o.nodeId,o.modelMatrix,mounted);
        }
        if (frame && effect) this.effectPoseObserver?.afterPose(o.modelMatrix,frame);
      }
    }

    // 材质、变换和高亮表统一由 RendererCore 在编码前上传。

    // 悬停高亮的 toon / material：绿色细描边（与选中同规格，只是换个颜色）
    if (
      this.state.hoveredIndex !== null &&
      this.state.hoveredIndex !== this.state.selectedIndex &&
      this.state.hoverBindGroup !== null
    ) {
      const o = this.state.objects[this.state.hoveredIndex];
      if (o !== undefined) {
        uniformChanges.secondaryToon=packedFrame || !this.secondaryOutlineCurrent;
        this.secondaryOutlineCurrent=true;
        if (uniformChanges.secondaryToon) {
        this.hoverToonData.set(this.toonData);
        this.hoverToonData[16] = Math.max((this.toonData[16] ?? 0) * 1.15, (2.5 * this.core.height) / 1080);
        const c = m4.hexToRgb(HOVER_COLOR);
        this.hoverToonData[20] = c[0];
        this.hoverToonData[21] = c[1];
        this.hoverToonData[22] = c[2];
        }

        const m = this.highlightMaterial(this.state.hoveredIndex, this.state.hoveredSub);
        uniformChanges.secondaryMat=this.uniformSources.materialChanged(-2,m,false);
        if(uniformChanges.secondaryMat){packMaterial(this.hoverMatData, 0, m);
          this.hoverMatData[17] = Math.max((this.hoverMatData[17] ?? 0) * 1.1, 0.8);}
      }
    } else this.secondaryOutlineCurrent=false;

    // 选中高亮的 toon / material：白色细描边，仅比原生墨线轻微加强（细腻优先，不糊轮廓）
    if (this.state.selectedIndex !== null && this.state.selBindGroup !== null) {
      const o = this.state.objects[this.state.selectedIndex];
      if (o !== undefined) {
        uniformChanges.primaryToon=packedFrame || !this.primaryOutlineCurrent;
        this.primaryOutlineCurrent=true;
        if (uniformChanges.primaryToon) {
        this.selToonData.set(this.toonData);
        const boosted = Math.max((this.toonData[16] ?? 0) * 1.15, (2.5 * this.core.height) / 1080);
        this.selToonData[16] = boosted;
        const c = m4.hexToRgb(SEL_COLOR);
        this.selToonData[20] = c[0];
        this.selToonData[21] = c[1];
        this.selToonData[22] = c[2];
        }

        const m = this.highlightMaterial(this.state.selectedIndex, this.state.selectedSub);
        uniformChanges.primaryMat=this.uniformSources.materialChanged(-1,m,false);
        if(uniformChanges.primaryMat){packMaterial(this.selMatData, 0, m);
          this.selMatData[17] = Math.max((this.selMatData[17] ?? 0) * 1.1, 0.8);}
      }
    } else this.primaryOutlineCurrent=false;

    // ---- 构造 RenderFrameInput：一份已完全解析的帧 ----
    const objects: CoreObjectDraw[] = this.state.objects.map((o, i) => ({
      ...(o.prototypeIndex !== undefined ? { instance: { model: o.modelMatrix, bounds: this.worldAabb(o) } } : {}),
      vertexBuffer: o.vertexBuffer,
      skinVb: o.skinVb,
      indexBuffer: o.indexBuffer,
      visible: o.visible && !o.removed,
      subMeshes: o.subMeshes.map((sm, s) => {
        const slot = o.slotBase + s;
        const mat = this.resolvedBySlot[slot] ?? this.state.params.materials[0]!;
        return {
          indexStart: sm.indexStart,
          indexCount: sm.indexCount,
          visible: sm.visible,
          bindGroup: this.state.bindGroups[i]?.[s],
          outline: mat.outlineScale > 0.001,
        } satisfies CoreSubMeshDraw;
      }),
    }));

    const eye = m4.orbitEye(camera.target, camera.distance, camera.yaw, p.cameraElevation);
    let clearanceSquared = Infinity;
    if (fitNear) {
      // 复用实例剔除的世界包围盒。独立模型同样可能贴近镜头，进入包围盒时退回近景裁剪。
      for (const [index, draw] of objects.entries()) {
        if (!draw.visible) continue;
        const { min, max } = draw.instance?.bounds ?? this.worldAabb(this.state.objects[index]!);
        const dx = Math.max(min[0]! - eye[0], eye[0] - max[0]!, 0);
        const dy = Math.max(min[1]! - eye[1], eye[1] - max[1]!, 0);
        const dz = Math.max(min[2]! - eye[2], eye[2] - max[2]!, 0);
        clearanceSquared = Math.min(clearanceSquared, dx * dx + dy * dy + dz * dz);
        if (clearanceSquared === 0) break;
      }
    }
    objects.push(...(this.poseDrawPort?.drawObjects()??[]));
    // 高亮描边与 gizmo 的帧输入由 features 组装（编辑器侧语义，引擎零改动）
    const highlight = buildSelectionOutline(this);
    const gizmo = buildGizmo(this);

    // 骨骼 X-ray 叠加（主视图）：开启时，对「选中的带骨骼物体」（否则退回角色槽位）
    // 用其本帧已求值的关节矩阵构造 line-list 线段；颜色用尸绿，与主视图白/绿高亮区分。
    let mainSkeleton: CoreSkeletonOverlay | null = null;
    if (this.skeletonVisible) {
      const src = this.getSkeletonOverlaySource();
      if (src !== null) {
        mainSkeleton = {
          positions: buildSkeletonPositions(src.jointMatrices, src.skeleton, src.modelMatrix),
          color: [0.56, 0.82, 0.31],
        };
      }
    }

    const decals = this.decalFrames.build(this.document, id => {
      const index = this.findObjectIndexByNodeId(id);
      const o = index === null ? null : this.state.objects[index];
      return o && !o.removed && o.visible ? o.modelMatrix : null;
    }, this.runtimeDecals, eye);
    const input: RenderFrameInput = {
      decals,
      sky: climate?.sky ?? env?.sky ?? null,
      contacts: this.document?.environment.comic ? {
        data: () => this.sceneContacts.read(this.state.objects, this.dynamicBatches, object => this.uniformSources.poseVersion(object)),
        persistent: true,
        color: m4.hexToLinear(this.document.environment.comic.shadowTint),
        opacity: this.document.environment.comic.contactShadowOpacity,
      } : null,
      p: {
        outlineEnabled: p.outlineEnabled,
        debugMode: p.debugMode,
        cameraElevation: p.cameraElevation,
        // 主视图恒为透视（正交只给绑定面板的正/侧视用）
        orthoHalfHeight: null,
        perspectiveFar,
        perspectiveClearance: fitNear
          ? frameClearance(eye, Math.sqrt(clearanceSquared), this.dynamicBatches, decals) : 0,
      },
      camera: { target: camera.target, distance: camera.distance, yaw: camera.yaw },
      time,
      dpr,
      uniformChanges,
      uniforms: {
        frame: this.frameData,
        lights: this.lightsData,
        toon: this.toonData,
        post: this.postData,
        material: this.materialData,
        transform: this.transformData,
        // 编辑器语义 → 引擎中性槽位的映射点：选中=第一层，悬停=第二层（见 CoreHighlight 注释）
        primaryToon: this.selToonData,
        primaryMat: this.selMatData,
        secondaryToon: this.hoverToonData,
        secondaryMat: this.hoverMatData,
      },
      objects,
      highlight,
      gizmo,
      skeleton: mainSkeleton,
      // 蒙皮包裹器圆柱体：由 main.ts 每帧从绑定模块算好后注入（渲染器不认识绑定）
      cylinders: this.cylinderOverlay,
      // 动态实例（运行时热实体）：由 main.ts 每帧从 RuntimeBridge 注入，
      // 走独立 instancing 路径，不占 transformBuf 的静态槽位
      dynamicBatches: this.dynamicBatches,
      stats: { drawCalls: 0 },
    };

    afterPose?.(this.state.frameCounter);
    this.core.drawFrame(input);
    this.state.stats.drawCalls = input.stats.drawCalls;
  }

  /**
   * 释放本渲染器持有的**全部** GPU 资源。
   *
   * 之前这里只放了 5 个对象，其余十几块 buffer 全漏掉 —— 编辑器是 HMR 驱动的，
   * 每次热更新重建一个 LabRenderer 就等于永久泄漏一套 uniform / 顶点 / gizmo 缓冲，
   * 编辑十几分钟就能吃掉上 G 显存。所以这里逐个显式释放，且做成幂等。
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    // 引擎核心持有的全部 GPU 资源（HDR/AUX/Depth 纹理、uniform buffer、gizmo 几何）由 core 释放
    this.skyTextures.destroy();
    this.core.destroy();

    // 编辑器侧独占资源：白图、角色贴图、物体网格与独占贴图
    // （GPUSampler 在 @webgpu/types 0.1.49 无 destroy 方法，跟随 device 释放即可，不显式销毁）
    this.whiteTex.destroy();
    this.destroySceneGpuResources();
    this.gridTex.destroy();
  }
}
