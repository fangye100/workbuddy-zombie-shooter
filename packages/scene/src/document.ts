/**
 * SceneDocument —— 场景文件格式的唯一真源（引擎层，packages/scene）。
 *
 * 设计前提（详见 docs/14）：
 * 1. **场景是游戏开发的唯一数据载体**。一切内容（网格 / 灯光 / 相机 / 刷怪点 / 房间语义）
 *    都必须是场景文件里的节点与组件，任何"在代码里 new 一个地面"的做法都是违规。
 * 2. **本文件只描述数据，不描述运行时**。文件里没有 GPUBuffer、没有 Float32Array 顶点、
 *    没有对象引用——只有路径引用、标量和可静态校验的结构。运行时表示见 graph.ts（S1）。
 * 3. **扁平节点表 + parent 引用，不用嵌套树**。理由：
 *    - diff 友好：嵌套树改一个节点会整块位移，git diff 无法阅读（项目吃过 1700 行整文件 diff 的亏）；
 *    - 无递归：JSON.parse / 序列化 / 遍历都不用担心深嵌套栈；
 *    - 与 prefab override 的 propertyPath 寻址（'/nd_x8fk/transform.position'）天然一致。
 * 4. **稳定 NodeId，禁用数组下标做引用**。编辑器现有 `SceneObject[]` 用下标寻址，
 *    注释里已写明"索引一变就打乱 uniform 槽位"——序列化格式必须在数据层根除这个隐患。
 *
 * 依赖方向：本文件是 L4 契约，只能向下依赖（无 import 即是最强保证）。
 * 它不认识 WebGPU、不认识 roster、不认识编辑器——保持"纯数据 schema"。
 */

import { validateSharedMotionBinding, type SharedMotionBinding } from './shared-motion';
import { validateWorldMapComponent, validateWorldMapLinks, type WorldMapComponent } from './world-map';
import { worldMapProjectionError } from './world-map-projection';
import { validateMaterialBindings } from './material-bindings';
import { validWeaponArsenal, type WeaponArsenal } from './weapons';
import { validGameplayAudio, type GameplayAudioConfig } from './audio';
import { validateBodyIkBinding, type BodyIkBinding } from './body-ik';
import {validVfxBindings,validVfxEmitter,validVfxDecal,type VfxDecalComponent,type VfxEmitterComponent,type VfxBindingsComponent} from './vfx';
import {validDestructible,validFractureProfileRef,type DestructibleComponent} from './fracture';
import { validBoneSockets, type BoneSockets } from './model-attachments';
import { validateDecalMark, validateDecalEmitter, MAX_AUTHORED_DECALS, type DecalComponent, type DecalEmitterComponent } from './decals';

// ---------------------------------------------------------------- 基础标量

/** 场景文件格式版本。每次结构性变更 +1，并必须在 MIGRATIONS 里补一条升级函数 */
export const SCHEMA_VERSION = 27;

export const SCENE_FILE_EXT = '.scene.json';
/** 预制体：可复用的节点子树（僵尸 / 房间 / 门 / 掉落物） */
export const PREFAB_FILE_EXT = '.prefab.json';

/** 节点稳定 id。人类可读短串，如 `'nd_x8fk2a'`。全场景唯一，跨文件引用也靠它 */
export type NodeId = string;
/** 仓库根相对 POSIX 路径，如 `'assets/characters/E-04/rigged.glb'` */
export type AssetPath = string;
/** `#rrggbb`，与 assets/style/tokens.json 的色值约定一致 */
export type ColorHex = string;

export type Vec3 = [number, number, number];
/** 四元数 xyzw（与 m4.Quat 一致），不用欧拉角存盘：欧拉角有万向锁且插值不唯一 */
export type Quat = [number, number, number, number];

// ---------------------------------------------------------------- 资源与材质引用

/**
 * 资产引用：路径 + 资产内部子资源定位。
 *
 * 只存引用、绝不内联资产——一个 40MB 的 GLB 内联进 JSON 会同时毁掉 git diff 与 LFS。
 */
export interface AssetRef {
  path: AssetPath;
  /** Stable sidecar identity; optional for backward-compatible path-only scenes. */
  guid?: string;
  /**
   * 资产内部定位。GLB 约定（与 packages/scene/gltf.ts 的 SubMeshRange 对齐）：
   *   `'prim:Body#0'`  primitiveKey（最稳，首选）
   *   `'node:/Armature/Body'`  nodePath
   *   `'name:Body'`  nodeName
   *   `'index:3'`  兜底
   */
  sub?: string;
}

/**
 * 材质三层语义（与 packages/render/materials.ts 的 shared / instance / override 一一对应）。
 * 场景文件不存材质全量定义，只存"引用 + 覆盖"，共享材质活在材质库文件里。
 *
 * ⚠️ 命名：叫 `MaterialBindingRef` 而不叫 `MaterialRef` ——
 * `packages/render/src/materials.ts` 已经有一个同名的 `MaterialRef { id, name, kind }`
 * （材质库下拉项）。两个包都经 `@aether/*` 星号导出，同名会在编辑器侧撞车。
 */
export type MaterialBindingRef =
  /** 直接引用材质库里的共享材质（改库即全场景生效） */
  | { type: 'shared'; id: string }
  /** 由共享材质实例化出的场景内材质（独立可调，仍记录来源） */
  | { type: 'instance'; id: string; base: string }
  /** 在任意 base 之上打补丁（override 层，可丢弃回滚） */
  | { type: 'override'; base: MaterialBindingRef; patch: MaterialPatch };

/**
 * 材质可覆盖字段。**字段名与 `MaterialState` 严格一一对齐**
 * （packages/render/src/materials.ts）——不对齐就会在赋值时静默丢字段，
 * 这类 bug 只在画面上表现为"某个参数调了没反应"，极难定位。
 *
 * 与 `MaterialState` 唯一的区别：这里是 `Partial`（覆盖语义，未列出的字段沿用 base）。
 */
export interface MaterialPatch {
  albedo?: ColorHex;
  roughness?: number;
  metallic?: number;
  emissiveColor?: ColorHex;
  emissiveStrength?: number;
  /** 材质级分阶阈值；< 0 = 跟随全局 */
  shadowEnd?: number;
  /** 材质级高光混合；< 0 = 跟随全局 */
  specMix?: number;
  /** 软边倍率（布料等柔和材质放大） */
  softnessScale?: number;
  /** 半调强度倍率 */
  halftoneScale?: number;
  /** 描边宽度倍率；<= 0 = 本子网格不描边 */
  outlineScale?: number;
  /** 自发光：跳过全部分阶 */
  unlit?: boolean;
  /** albedo 贴图。存在时渲染置 mat.flags.z = 1 走贴图采样（MaterialState 无此字段，是槽位级选项） */
  texture?: AssetRef;
}

/** MaterialState 的全部可写字段名（与 packages/render 的契约，用于校验器比对） */
export const MATERIAL_STATE_FIELDS: readonly string[] = [
  'albedo',
  'roughness',
  'metallic',
  'emissiveColor',
  'emissiveStrength',
  'shadowEnd',
  'specMix',
  'softnessScale',
  'halftoneScale',
  'outlineScale',
  'unlit',
];

/** 子网格 → 材质的绑定。匹配优先级：primitiveKey > nodePath > nodeName > index */
export type MaterialMatch =
  | { by: 'primitiveKey'; value: string }
  | { by: 'nodePath'; value: string }
  | { by: 'nodeName'; value: string }
  | { by: 'index'; value: number };

export interface MaterialBinding {
  match: MaterialMatch;
  material: MaterialBindingRef;
}

// ---------------------------------------------------------------- 变换

/**
 * 变换存 TRS 而非矩阵：
 * - 可编辑（Inspector 显示 position/rotation/scale 三行）；
 * - 可插值、可局部修改；
 * - 矩阵会在反复编辑后累积剪切，不可逆。
 */
export interface TransformData {
  position: Vec3;
  rotation: Quat;
  scale: Vec3;
}

export function identityTransform(): TransformData {
  return { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
}

// ---------------------------------------------------------------- 组件

export const ComponentKind = {
  WorldMap: 'WorldMap',
  MeshRenderer: 'MeshRenderer',
  Light: 'Light',
  Camera: 'Camera',
  Collider: 'Collider',
  SpawnPoint: 'SpawnPoint',
  RoomVolume: 'RoomVolume',
  NavZone: 'NavZone',
  NavSurface: 'NavSurface',
  NavigationGate: 'NavigationGate',
  Decal: 'Decal',
  DecalEmitter: 'DecalEmitter',
  Script: 'Script',
  RunRules: 'RunRules',
  VfxBindings: 'VfxBindings',
  VfxEmitter: 'VfxEmitter',
  VfxDecal: 'VfxDecal',
  Destructible: 'Destructible',
} as const;
export type ComponentKind = (typeof ComponentKind)[keyof typeof ComponentKind];

export interface ComponentBase {
  kind: ComponentKind;
  enabled: boolean;
}

/** Runtime world-space surface layers. The owning MeshRenderer's node is the receiver. */
export interface SurfaceWeathering {
  profile: 'paving' | 'structure';
  scaleM: number;
  strength: number;
}

/**
 * 网格渲染。
 *
 * 粒度决策：**一个节点 = 一个可变换对象 = 一个 SceneObject**，GLB 内部的骨骼/组节点
 * **不提升为场景节点**（一个 80k 面角色有 30+ 骨骼节点，全提升会淹没 Hierarchy 并撑爆文件）。
 * 模型内部层级保留在资产的 nodeTree 里，只用于材质匹配与层级面板展示（现有行为不变）。
 */
export interface MeshRendererComponent extends ComponentBase {
  /** 按 key 覆盖角色 sidecar 默认；null 显式禁用；引用骨名称，不保存下标。 */
  boneSockets?: BoneSockets | null;
  /** Undefined inherits the asset assembly; null disables procedural controls. */
  bodyIk?: BodyIkBinding | null;
  /** Undefined inherits the asset default; null explicitly disables shared motions for this node. */
  sharedMotion?: SharedMotionBinding | null;
  /** Reuse this authored mesh for the single player during Play. Only valid on playerStart.
   * Runtime updates its presentation transform; physics remains owned by the player entity.
   * Missing binding preserves the legacy capsule. Stop restores the author transform.
   */
  playBinding?: 'player';
  /** Authoring helper mesh. Hidden only in Play; restored with the author snapshot. */
  editorOnly?: boolean;
  kind: typeof ComponentKind.MeshRenderer;
  source: MeshSource;
  /** 逐子网格材质绑定；未列出者回落资产自带默认材质 */
  materials: MaterialBinding[];
  visible: boolean;
  /** 渲染层（引擎保留字段，当前 shader 未消费，先占位以免后期改 schema） */
  layer: number;
  /**
   * 导入期烘焙系数：GLB 归一化到 MODEL_RULER_HEIGHT_M 的缩放。
   * 存盘是为了换模型时保持身高一致，也便于审计"这个物体被缩放过"。
   */
  importScale: number;
  /** 上下浮动动画相位（渲染期）；0 = 不浮动 */
  bob?: number;
  /** 顶点 AO 烘焙范围（局部 Y 下限），配合 aoMax 烘接地 AO */
  aoMin?: number;
  /** 顶点 AO 烘焙范围（局部 Y 上限） */
  aoMax?: number;
  /** 背景物体标记（天空穹顶 / 网格底）：不进层级 / 不拾取 / 不可选 */
  background?: boolean;
  /** Opt-in static surface material; no new texture or collision data. */
  surfaceWeathering?: SurfaceWeathering;
}

export type BuiltinShape = 'box' | 'sphere' | 'cylinder' | 'capsule' | 'plane';

/**
 * 每种程序化几何的参数**名与个数**（校验器与 instantiate 共用 —— 单一真源）。
 *
 * 必须与 `packages/scene/src/geometry.ts` 的 createXxx 签名一致：
 * box(w,h,d) / sphere(radius,segments,rings) / cylinder(radius,height,segments) /
 * capsule(radius,cylinderHeight,segments,rings) / plane(size,subdivisions)。
 * 不一致的后果是"文件里写了 4 个数、造网格时只传了 3 个"这类静默错位。
 */
export const BUILTIN_SHAPE_PARAMS: Readonly<Record<BuiltinShape, readonly string[]>> = {
  box: ['width', 'height', 'depth'],
  sphere: ['radius', 'segments', 'rings'],
  cylinder: ['radius', 'height', 'segments'],
  capsule: ['radius', 'cylinderHeight', 'segments', 'rings'],
  plane: ['size', 'subdivisions'],
};

export type MeshSource =
  /** 程序化几何（地面 / 碰撞盒 / 占位体），参数按 BUILTIN_SHAPE_PARAMS 约定 */
  | { type: 'builtin'; shape: BuiltinShape; params: number[] }
  /** 外部资产 */
  | { type: 'asset'; ref: AssetRef };

/**
 * 灯光。
 *
 * 能力约束（必须写在类型旁边，否则会被当成 bug）：
 * 当前 packages/render 的 Lights uniform 只有 40 floats（10×vec4），
 * 硬件上只支持 **1 盏 directional（key）+ 1 盏 point**。
 * 场景文件**允许声明任意多盏**（数据层不设上限），运行时按 `priority` 降序取 top-N，
 * 落选者降级并在编辑器里标黄提示。等 Phase 2 clustered 落地后自动支持多灯。
 */
export interface LightComponent extends ComponentBase {
  kind: typeof ComponentKind.Light;
  type: 'directional' | 'point' | 'spot';
  color: ColorHex;
  intensity: number;
  /** point / spot 的有效半径（米）；directional 忽略 */
  range: number;
  /** spot 张角（度）；其他类型忽略 */
  spotAngle: number;
  /** 是否投影（当前引擎未实现阴影，占位字段） */
  castShadow: boolean;
  /** 降级排序权重，越大越优先占用 shader 槽位。默认 0 */
  priority: number;
}

/**
 * 相机（Play mode 的游戏相机）。
 *
 * Edit mode 用编辑器轨道相机（存在 SceneDocument.editorCamera），**两者互不相干**——
 * 编辑时怎么转视角都不该影响玩家看到的画面。
 */
export interface CameraComponent extends ComponentBase {
  kind: typeof ComponentKind.Camera;
  fovDeg: number;
  near: number;
  far: number;
  /** GDD：第三人称俯视、mobile 横屏 */
  mode: 'orbit-follow' | 'fixed';
  /** orbit-follow 跟随的目标节点 */
  followTarget: NodeId | null;
  /** 俯角（度，正值向下看） */
  pitchDeg: number;
  /** 跟随距离（米） */
  distance: number;
  /** 相对目标朝向的偏航偏移（度） */
  yawOffsetDeg: number;
  /**
   * 偏航跟随模式（v5）。**它决定了玩家转身时相机转不转**：
   *
   * - `'world'`（缺省）：相机朝向锁定为**世界方向** —— 进入 Play 时由
   *   `yawOffsetDeg` 定好，之后玩家怎么转身相机都不动。第三人称俯视上帝视角
   *   （GDD：mobile 横屏、虚拟摇杆 + 右侧动作键）必须是这个行为：屏幕方向恒定，
   *   "上"永远是世界的"上"，否则摇杆方向感随角色朝向漂移，操作直接崩坏。
   * - `'target'`：相机朝向 = 目标朝向 + `yawOffsetDeg`（肩后跟随视角，玩家转身
   *   相机跟着转）。适合过肩视角玩法，不是本项目的默认形态。
   *
   * 可选字段：v4 及之前的场景没有它，迁移链补 `'world'`（2026-10-02 用户实测：
   * 旧实现无条件跟随目标朝向，俯视下左右移动会让整个上帝视角旋转 —— 这是 bug）。
   */
  yawMode?: 'world' | 'target';
}

export interface ColliderComponent extends ComponentBase {
  kind: typeof ComponentKind.Collider;
  shape:
    | { type: 'box'; halfExtents: Vec3 }
    | { type: 'sphere'; radius: number }
    | { type: 'capsule'; radius: number; height: number };
  /** 触发器：不产生物理响应，只发事件（门 / 拾取范围 / 房间入口） */
  isTrigger: boolean;
  layer: number;
}

/**
 * 刷怪点。characterId 直接引用 assets/characters/roster.json 的角色 id。
 *
 * 注意：roster.json 是**资料库**（美术/设计数据），不能派生出运行时 CharacterDef
 * （缺胶囊半径/质量/转向速率等 11 项，见 roster.generated.ts 头部）。
 * 因此角色 prefab 是必需的一环：roster 管"长什么样/数值多少"，prefab 管"怎么摆进场景"。
 */
export interface SpawnPointComponent extends ComponentBase {
  kind: typeof ComponentKind.SpawnPoint;
  /** roster.json 的角色 id：E-01..E-05 / B-01..B-03 */
  characterId: string;
  count: number;
  /** 波次索引，0 = 初始波 */
  wave: number;
  trigger: 'room-enter' | 'wave-clear' | 'timer' | 'manual';
  /** trigger 触发后的延迟（秒） */
  delaySec: number;
  /** 生成散布半径（米），避免重叠穿模 */
  radius: number;
  /** Optional deterministic centered formation; uses X columns and Z rows instead of radius. */
  formation?: { columns: number; spacingM: number; staggerRows?: boolean; yawDeg?: number; jitterM?: number };
  /** 显式指定 prefab；null = 按 characterId 查默认角色 prefab */
  prefab: AssetRef | null;
  /**
   * NPC 致死碎裂（WU-01 冻结的数据契约；运行接线属 WU-07）：
   * undefined = 未配置，保持原死亡表现（既有场景的默认语义）；
   * null = 显式禁用（作者明确关闭；prefab 覆盖可用它禁用继承配置）；
   * 对象 = 启用：该刷怪点生成的 NPC 致死时使用此 profile，
   * 必须解析为 kind='npc' 且 status='accepted' 的 .fracture.json（跨文件门禁校验）。
   * 可复用选择即资产引用本身（跨场景共享同一 profile）；场景特有覆盖落在本组件。
   */
  deathFracture?: { profile: AssetRef & { guid: string } } | null;
  /** Opt-in to one pre-cut NPC part on direct bullet hits. */
  liveFracture?: LiveFractureConfig | null;
}

export interface LiveFractureConfig {
  profile: AssetRef & { guid: string };
  chunkId: string;
}

/** 房间语义体（对应 GDD §4.2 房间池 / §4.3 楼层主题） */
export interface RoomVolumeComponent extends ComponentBase {
  kind: typeof ComponentKind.RoomVolume;
  roomType: 'combat' | 'event' | 'elite' | 'shop' | 'rest' | 'boss';
  theme: 'fire' | 'swarm' | 'corrosion' | 'dark' | 'none';
  bounds: AabbData;
  /** 清场条件（GDD §4.2 表格） */
  clearRule: 'kill-all' | 'elite-dead' | 'interact' | 'none';
  /** SpawnPoint NodeId whose full cohort must die for elite-dead. null means unconfigured. */
  clearTarget?: NodeId | null;
  /** Cycle this room's timer groups while below the scene-authored living NPC cap. */
  reinforcements?: { intervalSec: number; maxAlive: number };
  /** 楼层深度 1..3（GDD §4.1 固定 3 层） */
  depth: number;
}

/** 通用导航配置；攻击距离、占位和解堵决策由各游戏策略负责。 */
export interface NavigationSettings {
  maxNeighbors: number;
  timeHorizonSec: number;
  skinM: number;
  acceleration: number;
  collisionIterations: number;
  stuckWindowSec: number;
  stuckProgressRatio: number;
  flowCellBudget: number;
}
export function defaultNavigationSettings(): NavigationSettings {
  return { maxNeighbors: 12, timeHorizonSec: .8, skinM: .02, acceleration: 8,
    collisionIterations: 4, stuckWindowSec: .5, stuckProgressRatio: .15, flowCellBudget: 2048 };
}
export function validNavigationSettings(value: unknown): value is NavigationSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as NavigationSettings;
  return Number.isInteger(v.maxNeighbors) && v.maxNeighbors >= 1 && v.maxNeighbors <= 32
    && Number.isFinite(v.timeHorizonSec) && v.timeHorizonSec >= .05 && v.timeHorizonSec <= 3
    && Number.isFinite(v.skinM) && v.skinM >= 0 && v.skinM <= .2
    && Number.isFinite(v.acceleration) && v.acceleration > 0 && v.acceleration <= 100
    && Number.isInteger(v.collisionIterations) && v.collisionIterations >= 1 && v.collisionIterations <= 12
    && Number.isFinite(v.stuckWindowSec) && v.stuckWindowSec >= .1 && v.stuckWindowSec <= 10
    && Number.isFinite(v.stuckProgressRatio) && v.stuckProgressRatio >= 0 && v.stuckProgressRatio <= 1
    && Number.isInteger(v.flowCellBudget) && v.flowCellBudget >= 64 && v.flowCellBudget <= 65536;
}

/** 导航区：packages/ai 流场寻路的网格作用域 */
export interface NavZoneComponent extends ComponentBase {
  kind: typeof ComponentKind.NavZone;
  bounds: AabbData;
  /** 流场网格分辨率（米）。越小越精确、内存越炸 */
  cellSize: number;
  /** 离线烘焙产物（可选）；null = 运行时按碰撞体实时烘焙 */
  baked: AssetRef | null;
  /** v16 场景必填；可选类型仅用于接受旧版迁移输入。 */
  crowd?: NavigationSettings;
  /** 可选三维地表模式；省略时保留旧平面场景。 */
  surface?: SurfaceNavigationSettings;
}

export interface SurfaceNavigationSettings {
  maxSlopeDeg:number; maxStepM:number; agentRadius:number; agentHeight:number;
}
export function validSurfaceNavigationSettings(value:unknown):value is SurfaceNavigationSettings {
  if(!value||typeof value!=='object')return false;
  const v=value as SurfaceNavigationSettings;
  return Object.keys(v).length===4&&Number.isFinite(v.maxSlopeDeg)&&v.maxSlopeDeg>0&&v.maxSlopeDeg<=60
    &&Number.isFinite(v.maxStepM)&&v.maxStepM>=0&&v.maxStepM<=1
    &&Number.isFinite(v.agentRadius)&&v.agentRadius>0&&v.agentRadius<=5
    &&Number.isFinite(v.agentHeight)&&v.agentHeight>0&&v.agentHeight<=10;
}
/** 可编辑的导航语义矩形，沿节点 local XZ 平面；旋转生成坡道，平移生成楼梯踏面。 */
export interface NavSurfaceComponent extends ComponentBase {
  kind:typeof ComponentKind.NavSurface;
  size:[number,number];
  /** 该面所属的地板碰撞体；仍参与射线/顶棚判定，不能笼统删除。 */
  supportCollider?:NodeId;
}
/** 平移式运动学门：节点作者变换是关门姿态，偏移在节点局部空间；Play 状态不落盘。 */
export interface NavigationGateComponent extends ComponentBase {
  kind:typeof ComponentKind.NavigationGate;
  openOffset:[number,number,number];
  travelSec:number;
  initialOpen:boolean;
}

/** 行为参数的标量类型。与 ScriptComponent.params 的取值域一致 */
export type BehaviorScalar = number | string | boolean;

/**
 * 行为参数的**元数据**——Inspector 靠它自动生成控件。
 *
 * 这是"脚本"这块最容易漏掉的一环：如果行为只有 `run(ctx, params)` 而没声明参数结构，
 * Inspector 就画不出控件（不知道 `count` 该是 slider 还是文本框、范围多少），
 * 结果就是 Script 组件只能靠手改 JSON 编辑 —— 那就退化成了不可用的功能。
 *
 * 参数 schema 由行为定义（`defineBehavior`）**在代码里声明**，不落盘；
 * 场景文件只存 `params` 的**值**。加载时按 schema 校验，失效项报 warning 而非阻塞。
 */
export interface BehaviorParamSchema {
  key: string;
  label: string;
  kind: 'number' | 'int' | 'bool' | 'string' | 'color' | 'nodeRef' | 'assetRef' | 'enum';
  default: BehaviorScalar;
  /** number / int 的取值域（Inspector 画 slider） */
  min?: number;
  max?: number;
  step?: number;
  /** enum 的候选值 */
  options?: string[];
  /** 悬浮说明 */
  hint?: string;
}

/** 行为定义（代码资产，注册表条目）。schema 不落盘，运行期由注册表提供 */
export interface BehaviorDef {
  id: string;
  label: string;
  /** 分类（Inspector 下拉分组） */
  category?: string;
  params: BehaviorParamSchema[];
}

/**
 * 脚本行为。**只存行为 id + 参数值，绝不存代码字符串**——
 * 一旦允许场景文件携带可执行文本：① JSON 就成了远程代码执行入口（打开下载来的
 * .scene.json 即中招）；② 无法静态校验；③ 重构时改个函数名要全局搜 JSON。
 *
 * 行为本体是代码资产（`assets/behaviors/*.ts` 或引擎内置注册表），
 * 由 `BehaviorDef.params` 声明参数结构，Inspector 据此画控件。
 */
export interface ScriptComponent extends ComponentBase {
  kind: typeof ComponentKind.Script;
  /** 行为注册表的 key。加载时未找到对应 BehaviorDef → 报 warning，组件降级为空操作 */
  behavior: string;
  /** 参数值。键必须能在 BehaviorDef.params 里找到；多余/缺失项加载时报 warning */
  params: Record<string, BehaviorScalar>;
}

/** Authored run economy and upgrade tuning. Values are prototype hypotheses, not measured balance. */
export interface RunTalent {
  id: string;
  name: string;
  description: string;
  effect: 'damage' | 'haste' | 'leech' | 'blast' | 'speed';
  value: number;
  maxStacks: number;
  unlockCost?: number;
}
export interface RunRulesComponent extends ComponentBase {
  kind: 'RunRules';
  /** Concurrent attackers. Outside the arena, elites/bosses keep their authored encounter slot. */
  attackTokenCount: number;
  npcTiming: { decisionMinSec: number; decisionMaxSec: number; recoveryMinSec: number; recoveryMaxSec: number; windupJitterFrac: number; cooldownJitterFrac: number };
  /** Omitted/sight retains normal acquisition and disengagement (per roster). */
  npcAggro?: 'sight' | 'global';
  campaign: string;
  scrapPerKill: number;
  firstChoiceKills: number;
  choiceEveryKills: number;
  eventScrap: number;
  healCost: number;
  healAmount: number;
  talentCost: number;
  floorEssence: number;
  aimAssist: boolean;
  talents: RunTalent[];
  weapon: { magazineSize: number; reserveRounds: number; reloadSec: number; ammoPerKill: number; ammoCost: number; ammoSupply: number };
  arsenal: WeaponArsenal;
  /** Opt-in scene-owned cue mapping; missing/null retains silent legacy playback. */
  audio?: GameplayAudioConfig | null;
  bossAttack?: { source: NodeId; radius: number; windupSec: number; cooldownSec: number; damage: number } | null;
  /** Optional arena combat and demonstration policy. */
  arena?: ArenaRules;
}

export interface ArenaSkill {
  motion: string;
  radiusM: number;
  /** Degrees; 360 is an all-around skill and ignores facing. */
  arcDeg: number;
  damage: number;
  maxTargets: number;
  windupSec: number;
  recoverySec: number;
}

export interface ArenaRules {
  autoDemonstrate: boolean;
  orbitCenter: [number, number];
  orbitRadiusM: number;
  comboWindowSec: number;
  combo: [ArenaSkill, ArenaSkill, ArenaSkill];
  ultimate: ArenaSkill;
  energyPerHit: number;
  energyPerKill: number;
  slowScale: number;
  slowSec: number;
  focusCooldownSec: number;
}

const within = (n: unknown, min: number, max: number): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;

function validArenaRules(r: ArenaRules): boolean {
  const skill = (s: ArenaSkill) => !!s && typeof s.motion === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(s.motion)
    && within(s.radiusM, 0.5, 40) && within(s.arcDeg, 10, 360)
    && within(s.damage, 1, 1000) && Number.isInteger(s.maxTargets) && within(s.maxTargets, 1, 64)
    && within(s.windupSec, 0.03, 2) && within(s.recoverySec, 0.03, 2);
  return !!r && typeof r.autoDemonstrate === 'boolean' && Array.isArray(r.orbitCenter) && r.orbitCenter.length === 2
    && r.orbitCenter.every(n => within(n, -10000, 10000)) && within(r.orbitRadiusM, 2, 30)
    && within(r.comboWindowSec, .2, 5) && Array.isArray(r.combo) && r.combo.length === 3
    && r.combo.every(s => skill(s) && s.recoverySec < r.comboWindowSec) && skill(r.ultimate)
    && within(r.energyPerHit, .1, 30) && within(r.energyPerKill, 0, 25)
    && within(r.slowScale, .12, .9) && within(r.slowSec, .15, 3) && within(r.focusCooldownSec, 2, 60);
}

export function validRunRules(value: unknown): value is RunRulesComponent {
  if (!value || typeof value !== 'object') return false;
  const r = value as RunRulesComponent;
  if (!validWeaponArsenal(r.arsenal)) return false;
  if (r.audio != null && !validGameplayAudio(r.audio)) return false;
  if (r.arena !== undefined && !validArenaRules(r.arena)) return false;
  if (r.kind !== 'RunRules' || typeof r.enabled !== 'boolean' || typeof r.campaign !== 'string' || !r.campaign.trim() || typeof r.aimAssist !== 'boolean') return false;
  if (r.npcAggro !== undefined && r.npcAggro !== 'sight' && r.npcAggro !== 'global') return false;
  if (!Number.isSafeInteger(r.attackTokenCount) || r.attackTokenCount < 1 || r.attackTokenCount > 32) return false;
  const timing=r.npcTiming;
  if (!timing || ![timing.decisionMinSec,timing.decisionMaxSec,timing.recoveryMinSec,timing.recoveryMaxSec].every(n=>Number.isFinite(n)&&n>=0&&n<=5) || timing.decisionMaxSec < timing.decisionMinSec || timing.recoveryMaxSec < timing.recoveryMinSec || ![timing.windupJitterFrac,timing.cooldownJitterFrac].every(n=>Number.isFinite(n)&&n>=0&&n<=1)) return false;
  const positive = [r.firstChoiceKills, r.choiceEveryKills, r.healCost, r.healAmount, r.talentCost];
  const nonnegative = [r.scrapPerKill, r.eventScrap, r.floorEssence];
  if (!positive.every(n => Number.isSafeInteger(n) && n > 0 && n <= 100000) || !nonnegative.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100000)) return false;
  if (!Array.isArray(r.talents) || r.talents.length < 3 || r.talents.length > 32) return false;
  if (!r.weapon || ![r.weapon.magazineSize, r.weapon.reserveRounds, r.weapon.ammoCost, r.weapon.ammoSupply].every(n => Number.isSafeInteger(n) && n > 0 && n <= 10000)
    || !Number.isSafeInteger(r.weapon.ammoPerKill) || r.weapon.ammoPerKill < 0 || r.weapon.ammoPerKill > 1000
    || !Number.isFinite(r.weapon.reloadSec) || r.weapon.reloadSec <= 0 || r.weapon.reloadSec > 30) return false;
  if (r.talents.filter(t => t && t.unlockCost === undefined).length < 3) return false;
  if (r.bossAttack != null && (typeof r.bossAttack.source !== 'string' || !r.bossAttack.source
    || ![r.bossAttack.radius, r.bossAttack.windupSec, r.bossAttack.cooldownSec, r.bossAttack.damage].every(n => Number.isFinite(n) && n > 0 && n <= 1000))) return false;
  const ids = new Set<string>();
  return r.talents.every(t => {
    if (!t || typeof t.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(t.id) || ids.has(t.id)) return false;
    ids.add(t.id);
    return typeof t.name === 'string' && !!t.name.trim() && typeof t.description === 'string'
      && ['damage', 'haste', 'leech', 'blast', 'speed'].includes(t.effect)
      && Number.isFinite(t.value) && t.value > 0 && t.value <= 5
      && (t.unlockCost === undefined || (Number.isSafeInteger(t.unlockCost) && t.unlockCost > 0 && t.unlockCost <= 100000))
      && Number.isInteger(t.maxStacks) && t.maxStacks >= 1 && t.maxStacks <= 10;
  });
}

export type ComponentData =
  | WorldMapComponent
  | DestructibleComponent
  | VfxBindingsComponent
  | VfxDecalComponent
  | VfxEmitterComponent
  | RunRulesComponent
  | MeshRendererComponent
  | LightComponent
  | CameraComponent
  | ColliderComponent
  | SpawnPointComponent
  | RoomVolumeComponent
  | NavZoneComponent
  | NavSurfaceComponent
  | NavigationGateComponent
  | DecalComponent
  | DecalEmitterComponent
  | ScriptComponent;

/**
 * 同一节点上允许重复的组件类型。
 * 其余类型每种最多一个——一盏节点挂两盏灯是设计错误，不是特性。
 */
export const REPEATABLE_COMPONENTS: ReadonlySet<ComponentKind> = new Set<ComponentKind>([
  ComponentKind.Script,
]);

// ---------------------------------------------------------------- 节点与预制体

export interface AabbData {
  center: Vec3;
  size: Vec3;
}

/**
 * 预制体实例。
 *
 * override 寻址用 propertyPath：`'/nd_x8fk/transform.position'`、`'/nd_x8fk/Light.intensity'`
 * （节点 id + 组件类型 + 字段名）。用 id 而非下标，prefab 内部增删节点不会打乱路径。
 */
export interface PrefabInstance {
  ref: AssetRef;
  overrides: Record<string, unknown>;
  /** 断链：true 后不再跟随源 prefab 的更新（一次性特化） */
  disconnected: boolean;
}

export interface SceneNode {
  id: NodeId;
  name: string;
  /** 父节点；null = 根节点。扁平表 + parent 引用，不用 children 嵌套 */
  parent: NodeId | null;
  transform: TransformData;
  /** 层级面板显隐（编辑语义：隐藏 = 不画 + 不拾取，与组件 enabled 正交） */
  visible: boolean;
  /** 是否可被鼠标拾取。地面/天空设 false，避免点空白就选中地板 */
  pickable: boolean;
  /** 层级面板分类标签（环境 / 角色 / 道具 / 敌人…）；纯展示，不影响渲染行为 */
  category?: string;
  components: ComponentData[];
  /** 非 null 时本节点是预制体实例：components 只存 override 子集 */
  prefab: PrefabInstance | null;
  /**
   * 非标准自由标注（Inspector 不解释，原样透传）。
   *
   * v2 起 `bob` / `aoMin` / `aoMax` / `background` / `category` 已转正为正式字段
   * （bob、ao*、background 落在 MeshRendererComponent，category 落在 SceneNode），
   * 这里只保留无法归类的自由标注。读取方一律走正式字段，userData 仅作兜底。
   */
  userData?: Record<string, number | string | boolean>;
}

// ---------------------------------------------------------------- 环境

/**
 * 场景级环境（不是组件——它是全局单例，不属于任何节点）。
 *
 * 这些字段原本散落在编辑器的 LabParams 里当"渲染调试参数"。
 * 引入场景后它们成为**场景内容**：每个场景（火场 / 暗巷）可以有自己的环境，
 * 见 GDD §4.3 楼层主题。
 */
/** Infinite, camera-centred atmosphere. No scene object slots or baked geometry. */
export interface ComicSkyData {
  /** Authored cloud-band texture; runtime fades it toward the poles and horizon. */
  texture?: AssetRef | null;
  textureMix?: number;
  textureYaw?: number;
  zenith: ColorHex;
  horizon: ColorHex;
  ground: ColorHex;
  cloud: ColorHex;
  cloudCoverage: number;
  cloudScale: number;
  cloudSpeed: number;
  sunColor: ColorHex;
  sunDirection: [number, number, number];
  sunSize: number;
}

/** Authored art direction; field names also identify the editor's render controls. */
export interface ComicStyleData {
  tonemapMode: number;
  contactShadowOpacity: number;
  outlineWidth: number;
  inkColor: ColorHex;
  shadowMult: number;
  shadowMix: number;
  shadowTint: ColorHex;
  litSat: number;
  halftoneStrength: number;
  halftoneSize: number;
  vignette: number;
}

/** Low mist authored at the map boundary in world XZ; height is relative to baseY. */
export interface WorldEdgeFog {
  centerXZ: [number, number];
  innerHalfSize: [number, number];
  outerHalfSize: [number, number];
  baseY: number;
  heightM: number;
  color: ColorHex;
  opacity: number;
  driftMps: [number, number];
}

export interface EnvironmentData {
  sky?: ComicSkyData | null;
  comic?: ComicStyleData | null;
  /** Optional continuous weather and solar cycle. Surface receiver uses stable node identity. */
  climate?: ClimateData;
  /** 独立的随玩家补光；偏移使用场景世界轴，米。 */
  playerLight?: {
    offset: Vec3; color: ColorHex; intensity: number; range: number;
    /** 玩家原网格的局部头肩受光色，起点以标准化模型的离地米数计。 */
    portrait?: { lit: ColorHex; shade: ColorHex; coat?: ColorHex; strength: number; shoulderM: number };
  };
  /** 沿世界横向渐变的主光通道，零点和半宽以米计。 */
  directionalWash?: {
    azimuth: number; centerM: number; featherM: number;
    shadeColor: ColorHex; shadeStrength: number;
    lightColor: ColorHex; dayStrength: number; nightStrength: number;
  };
  ambient: { color: ColorHex; intensity: number };
  /** 半球补光：天空色 + 地面反弹色 */
  hemisphere: {
    sky: ColorHex;
    skyIntensity: number;
    ground: ColorHex;
    groundIntensity: number;
  };
  /** `heightFalloff`：高度雾衰减（越高越淡）。原属 LabParams，随场景落盘 */
  fog: {
    color: ColorHex;
    density: number;
    heightFalloff: number;
    /** 屏幕外围混入雾色的强度，缺省为 0。 */
    edgeStrength?: number;
    worldEdge?: WorldEdgeFog;
  };
  rim: { color: ColorHex; intensity: number; power: number; topBias: number };
  /** 曝光。原属 LabParams（UI 可调的渲染调试参数），成为场景内容后每个场景可不同 */
  exposure: number;
  /**
   * 风格 / 后处理覆写：引用 assets/style/*.post.json。
   * null = 用引擎默认（由 tokens.json 生成，经 UI 层注入，见 ADR-007）。
   */
  postOverride: AssetPath | null;
}

export interface ClimateData {
  dayLengthSec: number;
  startHour: number;
  weatherPeriodSec: number;
  rain: [number, number];
  wetSurface: NodeId;
  pavingSizeM: number;
  reflection: number;
  /** Art controls. Weather still drives the same wetness and rain cycle. */
  rainContrast?: number;
  coating?: 'texture';
  sunTint?: ColorHex;
  /** Optional night adaptation. Missing values preserve the standard blue night. */
  nightFill?: ColorHex;
  nightExposure?: number;
}

export function defaultEnvironment(): EnvironmentData {
  return {
    ambient: { color: '#2a2f3a', intensity: 0.35 },
    hemisphere: {
      sky: '#8fb4d9',
      skyIntensity: 0.45,
      ground: '#3a2f28',
      groundIntensity: 0.18,
    },
    fog: { color: '#0e1013', density: 0.012, heightFalloff: 0.08 },
    rim: { color: '#ffffff', intensity: 0.5, power: 2.5, topBias: 0.35 },
    exposure: 1,
    postOverride: null,
  };
}

// ---------------------------------------------------------------- 文档

/** 编辑器相机（Edit mode 专用）。Play mode 完全不读它 */
export interface EditorCameraData {
  target: Vec3;
  distance: number;
  /** 弧度 */
  yaw: number;
  /** 弧度 */
  elevation: number;
}

export interface SceneDocument {
  schemaVersion: number;
  /** 场景唯一标识，跨场景引用（如"通关后去 xx 场景"）用 */
  id: string;
  name: string;
  /** 所属幕（GDD 4 幕：Act1 城郊公路 / Act2 / Act3 / Act4 生化医院） */
  act: string | null;
  environment: EnvironmentData;
  editorCamera: EditorCameraData;
  /** Play 动态实体容量（包括玩家）；留空沿用宿主默认容量。 */
  playCapacity?: number;
  /** Dedicated Play fixtures may pin the original models at every distance. */
  playNpcMeshes?: 'original';
  /** Play mode 启动相机；null = 取场景里第一个启用的 Camera 组件，再没有就回落 EditorCamera */
  entryCamera: NodeId | null;
  /**
   * 玩家出生点。**必须显式指定，不允许隐式推导。**
   *
   * 为什么需要它：玩家起点是玩法真源。没有它，装载方只能去猜 ——
   * 「取第一个房间」「取 rooms[0] 的中心」这类推导会把顺序耦合进语义，
   * 一旦有人在层级面板里拖一下节点顺序，玩家出生位置就变了。
   * 与其让三个宿主各自猜一遍且猜得不一样，不如让它成为必须填的字段。
   *
   * null = 作者尚未指定。装载阶段必须产出 error diagnostic 并拒绝建立运行世界，
   * 不得回落到任何隐式默认值（ADR-010：静默修数据是最坏的做法）。
   */
  playerStart: NodeId | null;
  /**
   * 失败条件（P5，docs/23 §2.6）。第一步只硬编码 `'player-death'` 这一种；
   * 留扩展位（护送/限时/波次生存等将来加 union 成员）。
   *
   * 🔴 **必填**（v4 起，评审 4166691678）：可选会允许一个"版本号写着 4/5、
   * 却根本没有失败条件"的文档通过校验，绕过 v3→v4 迁移链；而运行时
   * `loseCondition` 是真被消费的（`RuntimeSession.applyDamage` 据此判 game-over），
   * 缺字段 = 玩家死了却不判负。老文档由迁移链负责补，不由校验器放行。
   */
  loseCondition: 'player-death';
  /** 资源依赖清单。保存时由引用收集自动重算——预加载与打包都靠它 */
  dependencies: AssetPath[];
  nodes: SceneNode[];
  meta: SceneMeta;
}

export function validPlayCapacity(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 2 && value <= 2048;
}

export interface SceneMeta {
  createdAt?: string;
  updatedAt?: string;
  author?: string;
  notes?: string;
}

/** 预制体文档：一棵可复用的节点子树（内部结构复用 SceneNode，prefab 字段可嵌套） */
export interface PrefabDocument {
  schemaVersion: number;
  id: string;
  name: string;
  /** 根节点 id */
  root: NodeId;
  nodes: SceneNode[];
  dependencies: AssetPath[];
  meta: SceneMeta;
}

// ---------------------------------------------------------------- 工厂

/** 新场景的最小合法形态：一个默认环境 + 一盏主光 + 一台游戏相机，零网格 */
export function createEmptySceneDocument(name: string): SceneDocument {
  const keyLightId = 'nd_key0000';
  const cameraId = 'nd_cam0000';
  const now = new Date().toISOString();

  return {
    schemaVersion: SCHEMA_VERSION,
    id: `sc_${Math.random().toString(36).slice(2, 10)}`,
    name,
    act: null,
    environment: defaultEnvironment(),
    editorCamera: { target: [0, 1, 0], distance: 8, yaw: 0.6, elevation: 0.45 },
    entryCamera: cameraId,
    playerStart: null,
    loseCondition: 'player-death',
    dependencies: [],
    nodes: [
      {
        id: keyLightId,
        name: 'Key Light',
        parent: null,
        transform: identityTransform(),
        visible: true,
        pickable: false,
        prefab: null,
        components: [
          {
            kind: ComponentKind.Light,
            enabled: true,
            type: 'directional',
            color: '#fff3e0',
            intensity: 1.2,
            range: 0,
            spotAngle: 0,
            castShadow: false,
            priority: 100,
          },
        ],
      },
      {
        id: cameraId,
        name: 'Main Camera',
        parent: null,
        transform: identityTransform(),
        visible: true,
        pickable: false,
        prefab: null,
        components: [
          {
            kind: ComponentKind.Camera,
            enabled: true,
            fovDeg: 45,
            near: 0.1,
            far: 200,
            mode: 'orbit-follow',
            followTarget: null,
            pitchDeg: 55,
            distance: 9,
            yawOffsetDeg: 0,
            yawMode: 'world',
          },
        ],
      },
    ],
    meta: { createdAt: now, updatedAt: now },
  };
}

// ---------------------------------------------------------------- 校验

export interface SceneDiagnostic {
  severity: 'error' | 'warning';
  /** JSON Pointer 风格定位，如 `/nodes/3/transform/rotation` */
  path: string;
  code: string;
  message: string;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function isVec3(v: unknown): v is Vec3 {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function isQuat(v: unknown): v is Quat {
  return Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

/** Validate authored environment against the owning scene nodes, without revalidating unrelated data. */
export function validateSceneEnvironment(environment: unknown, nodes: readonly SceneNode[]): SceneDiagnostic[] {
  const diagnostics: SceneDiagnostic[] = [];
  const err = (path: string, code: string, message: string) => diagnostics.push({ severity: 'error', path, code, message });
  const env = environment as EnvironmentData;
  if (typeof env !== 'object' || env === null) {
    err('/environment', 'E_ENV', 'environment 缺失或不是对象');
  } else {
    const group = (
      key: 'ambient' | 'hemisphere' | 'fog' | 'rim',
      fields: readonly string[],
      numeric: readonly string[],
    ): void => {
      const bag = env as unknown as Record<string, unknown>;
      const g = bag[key];
      if (typeof g !== 'object' || g === null) {
        err(`/environment/${key}`, 'E_ENV_GROUP', `${key} 缺失或不是对象`);
        return;
      }
      const o = g as Record<string, unknown>;
      for (const f of fields) {
        if (!HEX_RE.test(String(o[f]))) {
          err(`/environment/${key}/${f}`, 'E_COLOR', `${key}.${f} 颜色格式非法：${String(o[f])}`);
        }
      }
      for (const f of numeric) {
        if (typeof o[f] !== 'number' || !Number.isFinite(o[f])) {
          err(`/environment/${key}/${f}`, 'E_ENV_NUM', `${key}.${f} 必须是有限数`);
        }
      }
    };
    group('ambient', ['color'], ['intensity']);
    group('hemisphere', ['sky', 'ground'], ['skyIntensity', 'groundIntensity']);
    group('fog', ['color'], ['density', 'heightFalloff']);
    const edgeStrength = env.fog?.edgeStrength;
    if (edgeStrength !== undefined && (!Number.isFinite(edgeStrength) || edgeStrength < 0 || edgeStrength > 1)) {
      err('/environment/fog/edgeStrength', 'E_ENV_NUM', '边缘雾强度必须在 0–1 范围内');
    }
    const edge = env.fog?.worldEdge;
    const xy = (v: unknown, min: number, max: number): v is [number, number] =>
      Array.isArray(v) && v.length === 2 && within(v[0], min, max) && within(v[1], min, max);
    if (edge !== undefined && (!edge || !xy(edge.centerXZ, -10000, 10000) || !xy(edge.innerHalfSize, .5, 2000)
      || !xy(edge.outerHalfSize, 1, 4000) || edge.outerHalfSize[0] - edge.innerHalfSize[0] < .5
      || edge.outerHalfSize[1] - edge.innerHalfSize[1] < .5 || !within(edge.baseY, -10000, 10000)
      || !within(edge.heightM, .1, 40) || !within(edge.opacity, 0, .9) || !xy(edge.driftMps, -4, 4)
      || typeof edge.color !== 'string' || !HEX_RE.test(edge.color)
      || Object.keys(edge).some(key => !['centerXZ', 'innerHalfSize', 'outerHalfSize', 'baseY', 'heightM', 'color', 'opacity', 'driftMps'].includes(key)))) {
      err('/environment/fog/worldEdge', 'E_WORLD_EDGE_FOG', '地图低雾需要有效的世界内外缘、高度和漂移；外缘必须大于内缘');
    }
    group('rim', ['color'], ['intensity', 'power', 'topBias']);
    const climate = env.climate;
    if (climate !== undefined && (!climate || !within(climate.dayLengthSec, 12, 86400)
      || !within(climate.startHour, 0, 24) || !within(climate.weatherPeriodSec, 6, 86400)
      || !Array.isArray(climate.rain) || climate.rain.length !== 2 || !climate.rain.every(n => within(n, 0, 1))
      || climate.rain[1] < climate.rain[0] || !within(climate.pavingSizeM, .5, 20)
      || !within(climate.reflection, 0, 1)
      || (climate.rainContrast !== undefined && !within(climate.rainContrast, 0.05, 1))
      || (climate.coating !== undefined && climate.coating !== 'texture')
      || (climate.sunTint !== undefined && (typeof climate.sunTint !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(climate.sunTint)))
      || (climate.nightFill !== undefined && (typeof climate.nightFill !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(climate.nightFill)))
      || (climate.nightExposure !== undefined && !within(climate.nightExposure, .35, 1.5))
      || !nodes.some(n => n?.id === climate.wetSurface
        && Array.isArray(n.components) && n.components.some(c => c?.kind === 'MeshRenderer' && c.enabled)))) {
      err('/environment/climate', 'E_CLIMATE', '日夜、雨势、湿地参数非法或湿地接收节点无启用网格');
    }
    const colorHex = (v: unknown) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
    const playerLight = env.playerLight;
    if (playerLight !== undefined && (!playerLight || !Array.isArray(playerLight.offset) || playerLight.offset.length !== 3
      || !playerLight.offset.every(n => within(n, -20, 20)) || !colorHex(playerLight.color)
      || !within(playerLight.intensity, 0, 12) || !within(playerLight.range, .25, 30))) {
      err('/environment/playerLight', 'E_PLAYER_LIGHT', '随玩家补光需要有效的世界偏移、颜色、强度和范围');
    }
    const portrait = playerLight?.portrait;
    if (portrait !== undefined && (!portrait || !colorHex(portrait.lit) || !colorHex(portrait.shade)
      || (portrait.coat !== undefined && !colorHex(portrait.coat))
      || !within(portrait.strength, 0, 1) || !within(portrait.shoulderM, .25, 3))) {
      err('/environment/playerLight/portrait', 'E_PLAYER_PORTRAIT', '玩家头肩受光需要有效的明暗色、强度和模型高度');
    }
    const wash = env.directionalWash;
    if (wash !== undefined && (!wash || !within(wash.azimuth, 0, 360) || !within(wash.centerM, -10000, 10000)
      || !within(wash.featherM, .5, 2000) || !colorHex(wash.shadeColor) || !colorHex(wash.lightColor)
      || !within(wash.shadeStrength, 0, 1) || !within(wash.dayStrength, 0, 4) || !within(wash.nightStrength, 0, 4))) {
      err('/environment/directionalWash', 'E_DIRECTIONAL_WASH', '侧向环境光需要有效的朝向、过渡宽度、颜色和强度');
    }
    const artRef = (ref: unknown, at: string) => {
      if (ref === undefined || ref === null) return;
      const r = ref as AssetRef;
      if (typeof ref !== 'object' || typeof r.path !== 'string' || !r.path.startsWith('assets/')
        || r.path.split('/').includes('..') || !/^as_[0-9a-z]{4,16}$/.test(r.guid ?? '')) {
        err(at, 'E_ART_REF', '美术贴图必须引用项目 assets 路径和稳定 guid');
      }
    };
    for (const key of ['sky', 'comic'] as const) {
      const value = env[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'object' || Array.isArray(value)) {
        err(`/environment/${key}`, 'E_ENV_GROUP', `${key} 必须是对象或 null`); continue;
      }
      const colors = key === 'sky' ? ['zenith', 'horizon', 'ground', 'cloud', 'sunColor'] : ['inkColor', 'shadowTint'];
      for (const field of colors) {
        if (!HEX_RE.test(String((value as unknown as Record<string, unknown>)[field]))) err(`/environment/${key}/${field}`, 'E_COLOR', `${field} 颜色格式非法`);
      }
      const ranges: Record<string, [number, number]> = key === 'sky'
        ? { cloudCoverage: [0, 1], cloudScale: [0.1, 20], cloudSpeed: [0, 0.1], sunSize: [0.005, 0.5] }
        : { tonemapMode: [0, 3], contactShadowOpacity: [0, 0.8], outlineWidth: [0, 8], shadowMult: [0, 1.5], shadowMix: [0, 1], litSat: [0, 2], halftoneStrength: [0, 0.25], halftoneSize: [2, 12], vignette: [0, 1] };
      for (const [field, [min, max]] of Object.entries(ranges)) {
        const n = (value as unknown as Record<string, unknown>)[field];
        if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) err(`/environment/${key}/${field}`, 'E_ENV_NUM', `${field} 必须在 ${min}–${max} 范围内`);
      }
      if (key === 'sky') {
        artRef(env.sky!.texture, '/environment/sky/texture');
        for (const [field, max] of [['textureMix', 1], ['textureYaw', 360]] as const) {
          const v = env.sky![field];
          if (v !== undefined && (!Number.isFinite(v) || v < 0 || v > max)) err(`/environment/sky/${field}`, 'E_ENV_NUM', `${field} 必须在 0–${max} 范围内`);
        }
        const dir = env.sky!.sunDirection;
        if (!isVec3(dir) || Math.hypot(...dir) < 0.001) err('/environment/sky/sunDirection', 'E_ENV_SKY', '太阳方向必须是非零的有限三维向量');
      }
      if (key === 'comic' && !Number.isInteger(env.comic!.tonemapMode)) err('/environment/comic/tonemapMode', 'E_ENV_NUM', '色调映射必须是整数枚举');
    }
    if (typeof env.exposure !== 'number' || !Number.isFinite(env.exposure)) {
      err('/environment/exposure', 'E_ENV_NUM', 'exposure 必须是有限数');
    }
  }
  return diagnostics;
}

/**
 * 结构校验。**不抛异常**，返回诊断列表——加载时应当把 warning 也展示给用户
 * （静默修数据是最坏的做法：用户以为保存成功，实际被偷偷改了）。
 */
export function validateSceneDocument(doc: unknown): SceneDiagnostic[] {
  const out: SceneDiagnostic[] = [];
  const err = (path: string, code: string, message: string): void => {
    out.push({ severity: 'error', path, code, message });
  };
  const warn = (path: string, code: string, message: string): void => {
    out.push({ severity: 'warning', path, code, message });
  };

  if (typeof doc !== 'object' || doc === null) {
    err('', 'E_NOT_OBJECT', '场景文件根节点必须是对象');
    return out;
  }
  const d = doc as Partial<SceneDocument>;

  if (typeof d.schemaVersion !== 'number' || !Number.isInteger(d.schemaVersion)) {
    err('/schemaVersion', 'E_VERSION', 'schemaVersion 缺失或不是整数');
  } else if (d.schemaVersion > SCHEMA_VERSION) {
    err(
      '/schemaVersion',
      'E_VERSION_FUTURE',
      `场景版本 ${d.schemaVersion} 高于当前支持的 ${SCHEMA_VERSION}，请升级编辑器或补迁移链`,
    );
  } else if (d.schemaVersion < SCHEMA_VERSION) {
    warn('/schemaVersion', 'W_VERSION_OLD', `场景版本 ${d.schemaVersion}，加载时将自动迁移到 ${SCHEMA_VERSION}`);
  }

  if (typeof d.id !== 'string' || d.id.length === 0) err('/id', 'E_ID', 'id 必须是非空字符串');
  if (typeof d.name !== 'string' || d.name.length === 0) err('/name', 'E_NAME', 'name 必须是非空字符串');
  if (d.playCapacity !== undefined && !validPlayCapacity(d.playCapacity))
    err('/playCapacity', 'E_PLAY_CAPACITY', 'Play 动态实体容量必须为 2–2048 的整数');
  if (d.playNpcMeshes !== undefined && d.playNpcMeshes !== 'original')
    err('/playNpcMeshes', 'E_PLAY_NPC_MESHES', 'playNpcMeshes 仅支持 original 或省略');

  if (!Array.isArray(d.nodes)) {
    err('/nodes', 'E_NODES', 'nodes 必须是数组（扁平节点表）');
    return out;
  }

  // ---- id 唯一性 ----
  const byId = new Map<NodeId, number>();
  d.nodes.forEach((n, i) => {
    if (typeof n?.id !== 'string' || n.id.length === 0) {
      err(`/nodes/${i}/id`, 'E_NODE_ID', '节点 id 必须是非空字符串');
      return;
    }
    if (byId.has(n.id)) {
      err(`/nodes/${i}/id`, 'E_NODE_ID_DUP', `节点 id 重复：${n.id}（首次出现在 /nodes/${byId.get(n.id)}）`);
    } else {
      byId.set(n.id, i);
    }
  });

  // ---- TRS ----
  d.nodes.forEach((n, i) => {
    const t = n?.transform;
    if (t === undefined) {
      err(`/nodes/${i}/transform`, 'E_TRS', 'transform 缺失');
      return;
    }
    if (!isVec3(t.position)) err(`/nodes/${i}/transform/position`, 'E_TRS_POS', 'position 必须是 3 个有限数');
    if (!isQuat(t.rotation)) {
      err(`/nodes/${i}/transform/rotation`, 'E_TRS_ROT', 'rotation 必须是 4 个有限数（四元数 xyzw）');
    } else {
      const [x, y, z, w] = t.rotation;
      if (Math.hypot(x, y, z, w) < 1e-6) {
        err(`/nodes/${i}/transform/rotation`, 'E_TRS_ROT_ZERO', '四元数为零向量，无法表示旋转');
      }
    }
    if (!isVec3(t.scale)) {
      err(`/nodes/${i}/transform/scale`, 'E_TRS_SCALE', 'scale 必须是 3 个有限数');
    } else if (t.scale.some((s) => Math.abs(s) < 1e-6)) {
      warn(`/nodes/${i}/transform/scale`, 'W_TRS_SCALE_ZERO', 'scale 含 0 分量，矩阵不可逆（拾取与法线都会退化）');
    }
  });

  // ---- parent 存在性 + 环检测 ----
  d.nodes.forEach((n, i) => {
    const p = n?.parent;
    if (p === null || p === undefined) return;
    if (!byId.has(p)) {
      err(`/nodes/${i}/parent`, 'E_PARENT_MISSING', `parent 指向不存在的节点：${p}`);
      return;
    }
    // 沿 parent 链上溯，回到自己 = 成环
    let cur: NodeId | null = p;
    let guard = 0;
    while (cur !== null && guard++ <= d.nodes!.length) {
      if (cur === n!.id) {
        err(`/nodes/${i}/parent`, 'E_PARENT_CYCLE', `parent 链成环，节点 ${n!.id} 是自己的祖先`);
        break;
      }
      cur = d.nodes!.find((x) => x?.id === cur)?.parent ?? null;
    }
  });

  // ---- 组件 ----
  const maps = new Map<NodeId, WorldMapComponent>();
  d.nodes.forEach((n, i) => {
    const comps = n?.components;
    if (!Array.isArray(comps)) {
      err(`/nodes/${i}/components`, 'E_COMPONENTS', 'components 必须是数组');
      return;
    }
    const seen = new Map<string, number>();
    comps.forEach((c, ci) => {
      const at = `/nodes/${i}/components/${ci}`;
      if (typeof c?.kind !== 'string') {
        err(at, 'E_COMPONENT_KIND', '组件缺少 kind');
        return;
      }
      if (!(Object.values(ComponentKind) as string[]).includes(c.kind)) {
        err(at, 'E_COMPONENT_UNKNOWN', `未知组件类型：${c.kind}`);
        return;
      }
      const prev = seen.get(c.kind);
      if (prev !== undefined && !REPEATABLE_COMPONENTS.has(c.kind as ComponentKind)) {
        err(at, 'E_COMPONENT_DUP', `组件 ${c.kind} 在同一节点上重复（首次出现在 ${prev}）`);
      } else {
        seen.set(c.kind, ci);
      }

      if (c.kind === ComponentKind.WorldMap) {
        const errors = validateWorldMapComponent(c);
        for (const message of errors) err(at, 'E_WORLD_MAP', message);
        if (!errors.length) maps.set(n.id, c);
      }
      if (c.kind === ComponentKind.NavZone) {
        const nav = c as NavZoneComponent;
        if(nav.surface!==undefined&&!validSurfaceNavigationSettings(nav.surface))err(`${at}/surface`,'E_NAV_SURFACE_SETTINGS','三维导航配置非法');
        if (!Number.isFinite(nav.cellSize) || nav.cellSize <= 0) err(`${at}/cellSize`, 'E_NAV_CELL', '导航格尺寸必须是有限正数');
        const size = nav.bounds?.size;
        if (!Array.isArray(size) || size.length !== 3 || !size.every(v => Number.isFinite(v) && v > 0)
          || !Array.isArray(nav.bounds?.center) || nav.bounds.center.length !== 3 || !nav.bounds.center.every(Number.isFinite)) {
          err(`${at}/bounds`, 'E_NAV_BOUNDS', '导航范围必须具有有限中心和正尺寸');
        } else if (nav.cellSize > 0 && Math.ceil(size[0]! / nav.cellSize) * Math.ceil(size[2]! / nav.cellSize) > 262144) {
          err(`${at}/cellSize`, 'E_NAV_CAPACITY', '导航网格超过 262144 格上限');
        }
        if ((d.schemaVersion ?? 0) >= 16 || nav.crowd !== undefined) {
          if (!validNavigationSettings(nav.crowd)) err(`${at}/crowd`, 'E_NAV_CROWD', '导航避让配置缺失或越界，请迁移旧场景或修正配置');
        }
      }
      if(c.kind===ComponentKind.NavSurface){
        const surface=c as NavSurfaceComponent;
        if(!Array.isArray(surface.size)||surface.size.length!==2||!surface.size.every(v=>Number.isFinite(v)&&v>0&&v<=1000))
          err(`${at}/size`,'E_NAV_SURFACE_SIZE','导航面尺寸必须是两个有限正数，且不超过 1000m');
        if(surface.supportCollider!==undefined&&!d.nodes!.some(n=>n.id===surface.supportCollider&&n.components?.some(c=>c.kind==='Collider'&&!c.isTrigger)))
          err(`${at}/supportCollider`,'E_NAV_SUPPORT_REF','支撑碰撞体必须引用具有非触发 Collider 的 NodeId');
      }
      if(c.kind===ComponentKind.NavigationGate){
        if(!isVec3(c.openOffset)||Math.hypot(...c.openOffset)<.01||Math.hypot(...c.openOffset)>100
          ||!Number.isFinite(c.travelSec)||c.travelSec<.05||c.travelSec>120||typeof c.initialOpen!=='boolean')
          err(at,'E_NAV_GATE_SETTINGS','门必须声明有限局部偏移（0.01–100m）、运动时间（0.05–120s）和初始开关状态');
        const solids=comps.filter(other=>other.kind==='Collider'&&other.enabled&&!other.isTrigger);
        if(solids.length!==1||solids[0]?.kind!=='Collider'||solids[0].shape.type!=='box')err(at,'E_NAV_GATE_COLLIDER','运动门必须有且仅有一个启用的非触发 box Collider');
        if(n.parent!==null||d.nodes!.some(other=>other.parent===n.id))err(at,'E_NAV_GATE_HIERARCHY','当前运动门必须是无子节点的根节点，避免子层级位置与碰撞失配');
        if(c.enabled&&!d.nodes!.some(other=>other.components?.some(nav=>nav.kind==='NavZone'&&nav.enabled&&nav.surface)))err(at,'E_NAV_GATE_MODE','运动门需要显式三维地表导航');
        if(d.nodes!.some(other=>other.components?.some(s=>s.kind==='NavSurface'&&s.supportCollider===n.id)))err(at,'E_NAV_GATE_SUPPORT','运动门不能同时作为静态导航面的支撑碰撞体');
      }
      if(c.kind===ComponentKind.Decal){
        if(typeof c.enabled!=='boolean')err(at,'E_DECAL_ENABLED','贴花 enabled 必须是布尔值');
        if(!Array.isArray(c.marks)||c.marks.length===0||c.marks.length>MAX_AUTHORED_DECALS)err(at,'E_DECAL_MARKS','贴花 marks 必须是非空有界数组');
        else {
          const ids=new Set<string>();
          for(const [mi,mark]of c.marks.entries()){
            for(const message of validateDecalMark(mark))err(`${at}/marks/${mi}`,'E_DECAL_MARK',message);
            if(ids.has(mark?.id))err(`${at}/marks/${mi}`,'E_DECAL_ID','同一接收节点的贴花 id 不能重复');ids.add(mark?.id);
          }
        }
        const receiver=comps.find(x=>x.kind==='MeshRenderer'&&x.enabled);
        if(receiver?.kind!=='MeshRenderer'||receiver.playBinding||receiver.sharedMotion||receiver.bodyIk||n.id===d.playerStart)err(at,'E_DECAL_RECEIVER','贴花必须挂在启用的静态 MeshRenderer 接收节点，不能挂玩家/蒙皮代理');
      }
      if(c.kind===ComponentKind.DecalEmitter){
        for(const message of validateDecalEmitter(c))err(at,'E_DECAL_EMITTER',message);
        if(c.enabled&&d.nodes!.some((other,ni)=>ni<i&&other?.components?.some(x=>x.kind==='DecalEmitter'&&x.enabled)))err(at,'E_DECAL_EMITTER_DUP','一个场景只能启用一个贴花事件配置');
      }
      if (c.kind === ComponentKind.RunRules) {
        if (!validRunRules(c)) err(at, 'E_RUN_RULES', 'RunRules 的经济数值或天赋定义不合法');
        if (c.bossAttack && !d.nodes!.find(n => n.id === c.bossAttack!.source)?.components.some(x => x.kind === 'SpawnPoint')) err(at, 'E_BOSS_SOURCE', 'Boss 技能必须引用一个有效刷怪点 NodeId');
        if (c.enabled && d.nodes!.some((other, ni) => ni < i && other?.components?.some(x => x.kind === 'RunRules' && x.enabled))) err(at, 'E_RUN_RULES_DUP', '一个场景只能启用一份 RunRules');
      }
      if(c.kind===ComponentKind.VfxDecal){
        if(!validVfxDecal(c))err(at,'E_VFX_DECAL','贴花资源/接收NodeId列表/layerMask/优先级或播放参数非法');
        else for(const id of c.receivers)if(!byId.has(id) || !Array.isArray(d.nodes![byId.get(id)!]?.components) || !d.nodes![byId.get(id)!]!.components.some(x=>x.kind==='MeshRenderer'))err(at+'/receivers','E_VFX_RECEIVER',`贴花接收节点不存在或不是MeshRenderer：${id}`);
      }
      if(c.kind===ComponentKind.VfxEmitter && !validVfxEmitter(c))err(at,'E_VFX_EMITTER','VFX发射器的引用、seed、direction、motion轨迹或播放参数非法');
      if(c.kind===ComponentKind.VfxBindings){
        if(!validVfxBindings(c))err(at,'E_VFX_BINDINGS','VFX 绑定必须包含合法 tag、资源 GUID/path 和 effectKey');
        if(c.enabled && d.nodes!.some((other,ni)=>ni<i && other?.components?.some(x=>x.kind==='VfxBindings' && x.enabled)))err(at,'E_VFX_BINDINGS_DUP','场景只能启用一份 VfxBindings');
      }
      if(c.kind===ComponentKind.Destructible){
        if(!validDestructible(c))err(at,'E_DESTRUCTIBLE','可破坏组件的 profile 引用、耐久、破坏策略或范围伤害非法');
        else if(!comps.some(x=>x.kind==='MeshRenderer' && x.enabled) || n.id===d.playerStart)err(at,'E_DESTRUCTIBLE_MESH','可破坏组件必须挂在启用 MeshRenderer 的非玩家物体节点');
      }
      if (c.kind === ComponentKind.Light) {
        const l = c as LightComponent;
        if (!HEX_RE.test(l.color)) err(`${at}/color`, 'E_COLOR', `灯光颜色格式非法：${String(l.color)}`);
        if (l.intensity < 0) err(`${at}/intensity`, 'E_LIGHT_INTENSITY', '灯光强度不能为负');
        if ((l.type === 'point' || l.type === 'spot') && !(l.range > 0)) {
          err(`${at}/range`, 'E_LIGHT_RANGE', `${l.type} 光的 range 必须 > 0`);
        }
      }
      if (c.kind === ComponentKind.SpawnPoint) {
        const s = c as SpawnPointComponent;
        if (typeof s.characterId !== 'string' || s.characterId.length === 0) {
          err(`${at}/characterId`, 'E_SPAWN_CHAR', 'characterId 必须引用 roster.json 的角色 id');
        }
        if (!Number.isInteger(s.count) || s.count < 0) {
          err(`${at}/count`, 'E_SPAWN_COUNT', 'count 必须是非负整数');
        }
        const formation = s.formation;
        if (formation !== undefined && (!formation || !Number.isSafeInteger(formation.columns) || formation.columns < 1
          || formation.columns > 128 || !Number.isFinite(formation.spacingM) || formation.spacingM <= 0 || formation.spacingM > 20
          || (formation.staggerRows !== undefined && typeof formation.staggerRows !== 'boolean')
          || (formation.yawDeg !== undefined && !within(formation.yawDeg, -180, 180))
          || (formation.jitterM !== undefined && !within(formation.jitterM, 0, formation.spacingM / 4)))) {
          err(at, 'E_SPAWN_FORMATION', 'formation 需要 1–128 列、0–20m 正间距；交错须为布尔值、朝向 ±180°，抖动不得超过间距的四分一');
        }
        // wave 语义（P5 C4）：≤0 = 旧数据（装载时归 1，触发即全量），**正值必须是整数**。
        // 小数（如 1.5）是致命的：调度器按整数 nextWave 推进，1.5 会参与 lastWave 的
        // max 计算却永远匹配不上任何 nextWave —— 这个刷怪点被**静默跳过**，
        // 作者看到的只是"怪怎么少了一批"。宁可校验期报错，也不让它在运行时消失。
        if (s.trigger === 'timer' && s.enabled && (!Number.isSafeInteger(s.wave) || s.wave < 1)) {
          err(`${at}/wave`, 'E_SPAWN_WAVE', '定时补波的波号必须为正整数');
        } else if (typeof s.wave === 'number' && s.wave > 0 && !Number.isInteger(s.wave)) {
          err(`${at}/wave`, 'E_SPAWN_WAVE', `wave=${s.wave} 不是整数：正值波号必须是整数（≤0 才按旧数据归 1）`);
        }
        if (s.deathFracture !== undefined && s.deathFracture !== null && !validFractureProfileRef(s.deathFracture.profile)) {
          err(`${at}/deathFracture/profile`, 'E_SPAWN_DEATH_FRACTURE', 'NPC 致死碎裂引用必须是带 GUID 的 .fracture.json 资产');
        }
        if (s.liveFracture != null && (!validFractureProfileRef(s.liveFracture.profile)
          || typeof s.liveFracture.chunkId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(s.liveFracture.chunkId))) {
          err(`${at}/liveFracture`, 'E_SPAWN_LIVE_FRACTURE', '部位配置需要带 GUID 的碎裂配方和有效的 chunkId');
        }
      }
      if (c.kind === ComponentKind.RoomVolume) {
        const r = c as RoomVolumeComponent;
        if (r.reinforcements !== undefined && (!r.reinforcements || !Number.isFinite(r.reinforcements.intervalSec)
          || r.reinforcements.intervalSec < .25 || r.reinforcements.intervalSec > 3600
          || !Number.isSafeInteger(r.reinforcements.maxAlive) || r.reinforcements.maxAlive < 1
          || r.reinforcements.maxAlive >= (d.playCapacity ?? 512))) {
          err(at, 'E_ROOM_REINFORCEMENTS', '持续补波需要 0.25–3600 秒间隔，活体上限需为正整数并给玩家留一个席位');
        }
        if ((d.schemaVersion ?? 0) >= 6 && r.clearTarget === undefined) err(`${at}/clearTarget`, 'E_CLEAR_TARGET', 'v6 房间必须声明 clearTarget（无目标用 null）');
        if (r.clearTarget != null && !d.nodes!.some(n => n?.id === r.clearTarget && Array.isArray(n.components) && n.components.some(c => c?.kind === ComponentKind.SpawnPoint))) {
          err(`${at}/clearTarget`, 'E_CLEAR_TARGET', 'clearTarget 必须指向有效的 SpawnPoint 节点');
        }
        if (r.clearTarget != null) {
          let target = d.nodes!.find(candidate => candidate?.id === r.clearTarget);
          let owner: string | null = null;
          for (let guard = 0; target && guard <= d.nodes!.length; guard++) {
            target = d.nodes!.find(candidate => candidate?.id === target?.parent);
            if (Array.isArray(target?.components) && target.components.some(component => component?.kind === ComponentKind.RoomVolume)) { owner = target.id; break; }
          }
          if (owner !== n.id) err(`${at}/clearTarget`, 'E_CLEAR_TARGET_OWNER', '精英清场目标必须属于当前房间');
        }
      }
    });
  });

  // ---- entryCamera 指向 ----
  if (d.entryCamera !== null && d.entryCamera !== undefined && !byId.has(d.entryCamera)) {
    err('/entryCamera', 'E_ENTRY_CAMERA', `entryCamera 指向不存在的节点：${d.entryCamera}`);
  }

  // ---- playerStart ----
  // undefined = 旧版本场景（迁移链会补 null）；这里只对"填了但填错"报 error。
  // null 本身是合法的存储态（新场景还没指定），但装载阶段会拒绝建立运行世界，
  // 所以给 warning 让 scene:check 能在作者忘填时提醒，而不是等到 Play 才炸。
  if (d.playerStart === null) {
    warn('/playerStart', 'W_PLAYER_START_UNSET', 'playerStart 未指定，Play 将拒绝启动（玩家出生点不能靠隐式推导）');
  } else if (d.playerStart !== undefined && !byId.has(d.playerStart)) {
    err('/playerStart', 'E_PLAYER_START', `playerStart 指向不存在的节点：${d.playerStart}`);
  }

  // ---- loseCondition（v4 起的必填字段；老版本交给迁移链）----
  // 只对 **schemaVersion >= 4** 的文档强制：v3 及更早没有这个字段是合法的，
  // 迁移链会补默认值，此时报 error 等于把"需要迁移"误判成"数据坏"。
  // 反过来，v4/v5 文档缺它就说明有人手改过文件绕过了迁移 —— 必须显式报错。
  if (typeof d.schemaVersion === 'number' && d.schemaVersion >= 4) {
    if (d.loseCondition === undefined) {
      err('/loseCondition', 'E_LOSE_CONDITION', `v${d.schemaVersion} 场景必须显式声明 loseCondition（当前只支持 'player-death'）`);
    } else if (d.loseCondition !== 'player-death') {
      err('/loseCondition', 'E_LOSE_CONDITION', `未知的 loseCondition：${String(d.loseCondition)}（当前只支持 'player-death'）`);
    }
  }

  out.push(...validateSceneEnvironment(d.environment, d.nodes));

  // ---- editorCamera ----
  const cam = d.editorCamera;
  if (typeof cam !== 'object' || cam === null) {
    err('/editorCamera', 'E_EDITOR_CAM', 'editorCamera 缺失或不是对象');
  } else {
    if (!isVec3(cam.target)) err('/editorCamera/target', 'E_EDITOR_CAM_TARGET', 'target 必须是 3 个有限数');
    if (!(cam.distance > 0)) err('/editorCamera/distance', 'E_EDITOR_CAM_DIST', 'distance 必须 > 0');
    for (const k of ['yaw', 'elevation'] as const) {
      if (typeof cam[k] !== 'number' || !Number.isFinite(cam[k])) {
        err(`/editorCamera/${k}`, 'E_EDITOR_CAM_ANGLE', `${k} 必须是有限数（弧度）`);
      }
    }
  }

  // ---- MeshRenderer 组件内部（source / materials）----
  d.nodes.forEach((n, i) => {
    const comps = n?.components;
    if (!Array.isArray(comps)) return;
    comps.forEach((c, ci) => {
      if (c?.kind !== ComponentKind.MeshRenderer) return;
      const at = `/nodes/${i}/components/${ci}`;
      const m = c as Partial<MeshRendererComponent>;
      const weathering = m.surfaceWeathering;
      if (weathering !== undefined && (!weathering ||
        (weathering.profile !== 'paving' && weathering.profile !== 'structure') ||
        !Number.isFinite(weathering.scaleM) || weathering.scaleM < .35 || weathering.scaleM > 20 ||
        !Number.isFinite(weathering.strength) || weathering.strength <= 0 || weathering.strength > 1 ||
        m.playBinding || m.sharedMotion || m.bodyIk || n.id === d.playerStart)) {
        err(`${at}/surfaceWeathering`, 'E_SURFACE_WEATHERING', '程序化风化需要静态接收面、有效类型、0.35–20 米尺度及 0–1 强度（不含 0）');
      }
      if(m.boneSockets!==undefined&&m.boneSockets!==null){
        if(!validBoneSockets(m.boneSockets))err(`${at}/boneSockets`,'E_BONE_SOCKETS','骨 socket 变换无效');
        if(m.source?.type!=='asset')err(`${at}/boneSockets`,'E_BONE_SOCKETS_SOURCE','骨 socket 需要资产网格');
      }
      if (m.bodyIk !== undefined && m.bodyIk !== null) {
        const errors = validateBodyIkBinding(m.bodyIk);
        for (const message of errors) err(`${at}/bodyIk`, 'E_BODY_IK', message);
        if (m.source?.type !== 'asset') err(`${at}/bodyIk`, 'E_BODY_IK_SOURCE', 'Body IK requires a skinned asset mesh');
        if (!errors.length) for (const control of m.bodyIk.controls) {
          const target = control.target;
          if (target.kind === 'node' && !d.nodes!.some(node => node?.id === target.nodeId))
            err(`${at}/bodyIk/${control.id}`, 'E_BODY_IK_TARGET', 'Body IK target NodeId is missing');
        }
      }
      if (m.sharedMotion !== undefined && m.sharedMotion !== null) {
        for (const message of validateSharedMotionBinding(m.sharedMotion)) err(`${at}/sharedMotion`, 'E_SHARED_MOTION', message);
        if (m.source?.type !== 'asset') err(`${at}/sharedMotion`, 'E_SHARED_MOTION_SOURCE', '共享动作需要带骨架的资产网格');
      }
      if (m.playBinding !== undefined) {
        if (m.playBinding !== 'player' || n.id !== d.playerStart) {
          err(`${at}/playBinding`, 'E_PLAY_BINDING', 'player 绑定只允许配置在 playerStart 节点');
        }
        if (m.editorOnly === true || m.source?.type !== 'asset') {
          err(`${at}/playBinding`, 'E_PLAY_BINDING_SOURCE', '玩家外观必须使用非 editorOnly 的资产网格');
        }
      }
      if (m.editorOnly !== undefined && typeof m.editorOnly !== 'boolean') {
        err(`${at}/editorOnly`, 'E_EDITOR_ONLY', 'editorOnly 必须是布尔值');
      }

      const src = m.source;
      if (typeof src !== 'object' || src === null) {
        err(`${at}/source`, 'E_MESH_SOURCE', 'MeshRenderer 缺少 source');
        return;
      }
      if (src.type === 'builtin') {
        if (!(src.shape in BUILTIN_SHAPE_PARAMS)) {
          err(`${at}/source/shape`, 'E_MESH_SHAPE', `未知的 builtin 形状：${String(src.shape)}`);
        } else {
          const want = BUILTIN_SHAPE_PARAMS[src.shape];
          if (!Array.isArray(src.params) || src.params.length !== want.length) {
            err(
              `${at}/source/params`,
              'E_MESH_PARAMS',
              `${src.shape} 需要 ${want.length} 个参数 [${want.join(', ')}]，实际 ${Array.isArray(src.params) ? src.params.length : '非数组'} 个`,
            );
          } else if (src.params.some((p) => typeof p !== 'number' || !Number.isFinite(p))) {
            err(`${at}/source/params`, 'E_MESH_PARAMS_NUM', 'params 必须全是有限数');
          }
        }
      } else if (src.type === 'asset') {
        const ref = src.ref;
        if (typeof ref !== 'object' || ref === null || typeof ref.path !== 'string') {
          err(`${at}/source/ref`, 'E_MESH_REF', 'asset 类型的 source 必须有 ref.path');
        } else if (ref.guid !== undefined && (typeof ref.guid !== 'string' || ref.guid.length === 0)) {
          err(`${at}/source/ref/guid`, 'E_MESH_GUID', 'asset ref.guid 必须为非空字符串');
        }
      } else {
        err(`${at}/source/type`, 'E_MESH_SOURCE_TYPE', `source.type 必须是 'builtin' 或 'asset'`);
      }

      validateMaterialBindings(m.materials, at, err);
    });
  });

  // ---- Camera 组件内部（yawMode 枚举；v5）----
  // 文件是外部输入，类型断言不构成保证。手写 JSON 塞脏值必须显式报错，
  // 不能靠运行时 `=== 'target'` 的安全退化静默吞掉（脏数据静默放行 = 说谎）。
  d.nodes.forEach((n, i) => {
    const comps = n?.components;
    if (!Array.isArray(comps)) return;
    comps.forEach((c, ci) => {
      if (c?.kind !== ComponentKind.Camera) return;
      const at = `/nodes/${i}/components/${ci}`;
      const cam = c as Partial<CameraComponent>;
      if (cam.yawMode !== undefined && cam.yawMode !== 'world' && cam.yawMode !== 'target') {
        err(
          `${at}/yawMode`,
          'E_CAM_YAW_MODE',
          `未知的 yawMode：${String(cam.yawMode)}（只接受 'world' | 'target'，缺省按 'world' 处理）`,
        );
      }
    });
  });

  const decalCount=d.nodes.reduce((sum,n)=>sum+(Array.isArray(n?.components)?n.components:[]).reduce((count,c)=>count+(c?.kind==='Decal'&&Array.isArray(c.marks)?c.marks.length:0),0),0);
  if(decalCount>MAX_AUTHORED_DECALS)err('/nodes','E_DECAL_CAPACITY',`作者贴花超过 ${MAX_AUTHORED_DECALS} 个实例`);
  for (const message of validateWorldMapLinks(maps)) err('/nodes', 'E_WORLD_MAP_LINK', message);
  if (maps.size) {
    const nodes = new Map(d.nodes.filter(Boolean).map(n => [n.id, n]));
    for (const [id, map] of maps) {
      const message = worldMapProjectionError(id, map, nodes);
      if (message) err('/nodes/' + byId.get(id), 'E_WORLD_MAP_PROJECTION', message);
    }
  }
  return out;
}

/** 只关心"能不能加载"时的快捷判定 */
export function isSceneDocumentValid(doc: unknown): boolean {
  return validateSceneDocument(doc).every((x) => x.severity !== 'error');
}
