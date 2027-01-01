/**
 * RuntimeBridge —— 编辑器里「看得见的运行时」（docs/17 WU-3）。
 *
 * 职责边界（严格）：
 *   - 本模块**不产玩法**，只把 headless `RuntimeSession` 的纯数据视图翻译成渲染批次。
 *     同一个 session 在 CLI / vitest / 编辑器里跑出完全一样的结果，靠的就是这层
 *     不做任何"编辑器特供"的语义解释。
 *   - 不碰 SceneGraph、不碰 `transformBuf`：动态实体的变换走 storage 实例数组，
 *     **一个静态槽位都不占**（MAX_OBJECTS = 64 是静态关卡的硬上限，500 只僵尸挤进去
 *     会把关卡本身挤掉）。
 *
 * 真模型（ActorLibrary，docs/20 §5）：装配好的 characterId 用真网格 + GPU 蒙皮
 * （实例 flags bit0=1），未装配的退胶囊代理。胶囊仍是「临时可视化」——但降级
 * 本身是**设计行为**（B-02 无 rigged 档 / 加载失败 / 远处 LOD 退档），不是待修 bug。
 */

import { createCapsule, DEFAULT_MOTION_TRANSITION_SEC } from '@aether/scene';
import { rayCapsuleY } from '@aether/gameplay';
import { lookupCharacterStats } from '@aether/content';
import type { RuntimeSession, EntityView, NpcPartIdentity } from '@aether/zombie-game';
import { behaviorClipIndex, NpcMotionPresentation } from '@aether/zombie-game/presentation/npc-motion';
import { palettePlayerMotionChoice } from '@aether/zombie-game/presentation/player-motion';
import { DYNAMIC_INSTANCE_FLOATS, DYNAMIC_PART_DETACHED, DYNAMIC_PART_MASK, DYNAMIC_PLAYER_PORTRAIT, DYNAMIC_POSE_INTERPOLATION, PalettePoseTransitions, poseIndexAt, poseTransitionWeight, readPalettePose, reserveDynamicPoseRows, samplePaletteFrames, type CoreDynamicBatch, type PalettePoseSample } from '@aether/render';
import type { ActorMesh, ActorClipMeta } from './runtime-actors';
import { characterYaw } from './character-facing';
import { describePaletteChoice } from './animation-debug/selection';
import { deliver, noIk, type AnimationIdentity, type AnimationSink, type AnimationSnapshot } from './animation-debug/contracts';
import type { NpcPartPlayback } from './npc-part-playback';
import type { ActorTransform, ActorTransforms } from './actor-transforms';

export interface PresentedNpcPose {
  characterId: string;
  actor: ActorMesh;
  poseIndex: number;
  nextPoseIndex?: number;
  frameWeight?: number;
  from: Float32Array<ArrayBuffer> | null;
  weight: number;
  position: [number, number, number];
  yaw: number;
  tick: number;
}

interface PresentedNpcPoseRow extends Omit<PresentedNpcPose, 'nextPoseIndex' | 'frameWeight'>, PalettePoseSample {
  snapshot?: PresentedNpcPose | undefined;
  packed: number;
  clip: number; loop: boolean; frameCount: number; basePose: number;
  phase: number; phaseFrom: number; phaseTo: number;
  elapsed: number; duration: number;
  fixed?: PresentedNpcPose;
}

/**
 * Bridge 对装配库的全部依赖（窄接口）：只问「这个角色有没有真模型」。
 * ActorLibrary 是正式实现；测试用手搓桩，不需要真 GLB / fetch。
 */
export interface ActorSource {
  get(characterId: string): ActorMesh | null;
  request?(characterId: string): void;
}

/** 实例的 CPU 端打包宽度（float），与 CoreDynamicBatch 契约一致 */
const F = DYNAMIC_INSTANCE_FLOATS;

/** WebGPU 的默认 storage binding 上限，含兼容模式。桥接层未持有 GPUDevice。 */
const DEFAULT_POSE_STORAGE_BYTES = 128 * 1024 * 1024;

/** 实例 flags：bit0 = 蒙皮（docs/20 §3.1；0 = 胶囊代理走老路径） */
const FLAG_SKINNED = 1;

/** 行为状态 → 片段名（EntityView.behavior：0 = idle、1 = chase；docs/20 M3） */

/** 黄金比共轭 φ⁻¹：实体相位偏移乘子（id × φ⁻¹ mod 1 分布均匀，避免全员机械同步） */
const PHASE_OFFSET_GOLDEN = 0.6180339887498949;

/**
 * 动画相位（docs/20 M3，确定性红线）：
 *
 *     phase = (世界时间 / 片段时长 + id × φ⁻¹ mod 1) mod 1
 *
 * - 世界时间 = `tick × fixedStep`（RuntimeSession 固定步长 1/30s —— 渲染帧率
 *   不影响动画相位，Node 与浏览器同 tick 同实体必然同值）；
 * - 偏移在**周期单位**上：无论片段时长多少，实体间均匀错开；
 * - 纯函数：无随机、无 Date —— 这是「同种子世界逐位可重放」的一部分。
 */
export function animPhase(tick: number, fixedStepSec: number, entityId: number, durationSec: number): number {
  if (!(durationSec > 0)) return 0; // 时长 0 的退化片：相位恒 0（最近帧语义下静止）
  const offset = (entityId * PHASE_OFFSET_GOLDEN) % 1;
  const phase = (tick * fixedStepSec) / durationSec + offset;
  return phase - Math.floor(phase);
}

/**
 * 按行为状态选片（docs/20 M3）：chase → 'walk'（移动）、idle → 'idle'（站立）。
 * 名字匹配不到回退 clip 0（真 GLB 六片 idle/run/attack/walk/hit/death 全有，
 * 兜底防资产改名）；一个片都没有返回 -1，调用方回 bind pose（restPose）。
 */
export function clipIndexForBehavior(clips: readonly ActorClipMeta[], behavior: number): number {
  return behaviorClipIndex(clips, behavior);
}

/**
 * 代理体配色。**不是真源**——等真模型接进来后由材质决定，这里只为了让不同 NPC
 * 在灰盒阶段能被区分开。key 是 characterId，未登记者退回尸绿。
 */
const PROXY_COLORS: Record<string, [number, number, number]> = {
  'P-01': [0.35, 0.72, 1.0], // 玩家：冷蓝，一眼跟敌人分开
  'E-01': [0.52, 0.66, 0.36], // 游荡者：尸绿
  'E-02': [0.78, 0.62, 0.30], // 扑跃者：土黄
  'E-03': [0.62, 0.48, 0.70], // 呕吐者：酸紫
  'E-04': [0.42, 0.52, 0.66], // 盾卫：钢蓝（对应 E-04 shield-guard）
  'E-05': [0.86, 0.36, 0.28], // 爆尸：警戒红
  'B-01': [0.72, 0.24, 0.20], // 屠夫：暗血
  'B-02': [0.55, 0.30, 0.62], // 母体：深紫
  'B-03': [0.90, 0.85, 0.80], // 零号：惨白
};

/** 未登记角色的兜底色（尸绿，与编辑器高亮色系一致） */
const FALLBACK_COLOR: [number, number, number] = [0.56, 0.72, 0.38];
const TEXTURED_COLOR = [1, 1, 1] as const;

function capsuleMeshId(radius: number, height: number): string {
  return `capsule:r${radius.toFixed(3)}:h${height.toFixed(3)}`;
}

/**
 * LodTier.Proxy 的数值（= 2）。
 *
 * 🔴 不直接 `import { LodTier }`：那是 `const enum`，跨模块引用在 esbuild/vite 的
 * isolatedModules 下不可靠（编译期内联，运行时取不到）。这里用普通常量并对齐注释。
 */
const LOD_TIER_PROXY = 2;


/** 一批实例 + 它对应的实体身份（供选中反查） */
interface BatchSlot {
  /** Selection already made when packing the GPU player, retained for observation. */
  playerMotion?: ReturnType<typeof palettePlayerMotionChoice>;
  poseTransitions?: { data: Float32Array<ArrayBuffer>; revision: number; changedRanges: number[] };
  poseSources?: (Float32Array<ArrayBuffer> | null)[];
  poseRows?: (PresentedNpcPoseRow | undefined)[];
  meshId: string;
  vertices: Float32Array<ArrayBuffer>;
  indices: Uint32Array<ArrayBuffer>;
  /** 蒙皮顶点数据；胶囊代理为 null（core 上传全零 skin slot 占位） */
  skin: { joints: Uint16Array; weights: Float32Array } | null;
  instances: Float32Array<ArrayBuffer>;
  instanceRevision: number;
  count: number;
  /** 该槽已装配的真模型（null = 胶囊槽）；实例打包要用 paletteBase / flags */
  actor: ActorMesh | null;
  feetOffset: number;
  /** Actors have one character per slot; a proxy can group several characters. */
  anchored?: boolean;
  behaviorClips?: readonly number[];
  /** 与 instances 行号一一对应的实体视图，选中反查用 */
  entities: EntityView[];
}

export class RuntimeBridge {
  readonly instanceStride = DYNAMIC_INSTANCE_FLOATS;
  private readonly poseTransitions = new PalettePoseTransitions();
  private readonly npcMotion = new NpcMotionPresentation();
  private liveRows: (EntityView | undefined)[] = [];
  private previousRows: (EntityView | undefined)[] = [];
  private readonly presentedEntities: EntityView[] = [];
  private readonly poseKeys = new Set<string>();
  private packed = 0;
  private readonly burningGenerations: number[] = [];
  /** WU-07：每个 NPC 身份最近一次呈现的姿态行（杀死瞬间读取 = 最后可见姿态）。 */
  private readonly lastPoses = new Map<string, PresentedNpcPoseRow>();
  private readonly partSources = new Set<string>();
  private partGeometry: Pick<NpcPartPlayback, 'body' | 'isPresenting'> | null = null;

  bindNpcPartGeometry(parts: Pick<NpcPartPlayback, 'body' | 'isPresenting'> | null): void { this.partGeometry = parts; }
  private gait = new Map<string, { x: number; z: number; clip: string; cycles: number; packed: number }>();
  private presentedPlayerSource: string | null = null;
  private playerPortrait = false;
  get presentedPlayerNodeId(): string | null { return this.presentedPlayerSource; }
  private debugIdentity: Extract<AnimationIdentity, { kind: 'entity' }> | null = null;
  private debugSink: AnimationSink | null = null;
  private debugLast: AnimationSnapshot | null = null;
  private presentedTick = 0;
  private transforms: ActorTransforms | null = null;
  private presentationWeight = 1;
  private readonly transform: ActorTransform = { x: 0, y: 0, z: 0, yaw: 0 };
  /** Independent of viewport selection/highlighting. No batch rebuild or animation control. */
  watchDebug(identity: Extract<AnimationIdentity, { kind: 'entity' }> | null, sink: AnimationSink | null): void {
    this.debugIdentity = identity ? { ...identity } : null; this.debugSink = sink; this.debugLast = null;
  }
  debugSnapshot(): AnimationSnapshot | null {
    const identity = this.debugIdentity;
    if (!identity || !this.debugSink || this.session?.runId !== identity.runId) return null;
    if (this.debugLast) return structuredClone(this.debugLast);
    // First subscription can happen while paused. Read the existing CPU instance
    // rows and transition metadata; never rebuild batches or sample a new pose.
    for (const slot of this.slots.values()) {
      for (let row = 0; row < slot.count; row++) {
        const e = slot.entities[row];
        if (e && e.id === identity.id && e.generation === identity.generation && e.runId === identity.runId) return this.describePresented(slot, row, this.presentedTick);
      }
    }
    return null;
  }
  private describePresented(slot: BatchSlot, row: number, tick: number): AnimationSnapshot {
    const e = slot.entities[row]!, actor = slot.actor, o = row * F;
    const tr = this.poseTransitions.describe(`${e.runId}:${e.id}:${e.generation}`);
    const clipIndex = tr?.clip ?? -1, clip = actor?.clips[clipIndex], phase = slot.poseRows?.[row]?.phase ?? slot.instances[o + 13]!;
    const stats = lookupCharacterStats(e.characterId);
    const behavior = e.behavior === 1 && stats?.moveSpeed === 0 ? 0 : e.behavior;
    const decision = actor ? describePaletteChoice(actor.clips, behavior, clipIndex, e.kind === 'player' ? slot.playerMotion : undefined) : null;
    if (decision) {
      const cue = this.npcMotion.cue(e, tick, this.session!.fixedStep);
      if (cue && clip && (clip.name === cue.state || cue.state === 'hit_b' && clip.name === 'hit')) {
        decision.requested = cue.state; decision.source = e.alive && e.motionCue ? 'game-cue' : 'combat-event'; decision.fallback = clip.name === cue.state ? null : `${cue.state} → ${clip.name}`;
        decision.rules.unshift({ id: decision.source, label: '游戏动作表现', matched: true, selected: true, reason: `身份含 runId / generation；${cue.state} phase=${cue.phase.toFixed(3)}；不修改模拟` });
      }
      decision.rules.unshift({ id: 'anchor', label: '静止角色行为归一化', matched: e.behavior === 1 && stats?.moveSpeed === 0,
        selected: e.behavior === 1 && stats?.moveSpeed === 0, reason: `原始 behavior=${e.behavior}; 实际 behavior=${behavior}; moveSpeed=${stats?.moveSpeed ?? '未知'}` });
    }
    return { identity: { kind: 'entity', id: e.id, runId: e.runId, generation: e.generation }, label: `${e.characterId} #${e.id}`,
      characterId: e.characterId, tick, revision: tr?.revision ?? 0, pipeline: actor ? 'gpu-palette' : 'proxy', status: actor ? 'ready' : 'unavailable',
      decision: decision ?? { requested: '—', actual: '胶囊代理', source: 'proxy', fallback: '未执行骨架动画', actionStamp: '', rules: [] },
      clip: clip ? { name: clip.name, index: clipIndex, time: phase * clip.durationSec, duration: clip.durationSec, phase, loop: null } : null,
      transition: tr?.active ? { from: actor?.clips[tr.fromClip]?.name ?? 'bind pose', to: clip?.name ?? 'bind pose', elapsed: tr.elapsed,
        duration: tr.duration, weight: slot.instances[o + 16]!, source: 'palette-matrix-snapshot' } : null,
      ik: noIk('unsupported'), diagnostics: actor ? ['GPU 实例管线不执行身体 IK；调色板为加载时烘焙，未读取 GPU'] : [
        !this.keepOriginalMeshes && this.lodEnabled && e.lodTier >= LOD_TIER_PROXY ? 'LOD Proxy：未执行骨架动画' : '模型未装配：可能加载中、无 rig 或加载失败；显示胶囊代理',
      ] };
  }

  /** Suppress only the player proxy whose authored mesh is bound by the host. */
  setPlayerPresentation(nodeId: string | null, portrait = false): void {
    this.presentedPlayerSource = nodeId;
    this.playerPortrait = portrait;
    this.notifyActorsChanged();
  }
  private session: RuntimeSession | null = null;
  /** 真角色装配库（null = 纯胶囊模式，Node 测试 / 资产缺失时） */
  private readonly actors: ActorSource | null;
  /** 按 characterId 分组的批次（网格不同 → 不同 meshId） */
  private readonly slots = new Map<string, BatchSlot>();
  /** LOD 降级是否启用（宿主调过 refreshLod 才算启用，见 refreshLod 注释） */
  private lodEnabled = false;
  private keepOriginalMeshes = false;

  /** 当前选中的实体（runId + id + generation 才是操作引用，跨代次必然失效） */
  private selected: { id: number; generation: number; runId: number } | null = null;

  constructor(actors: ActorSource | null = null) {
    this.actors = actors;
  }

  /**
   * 按相机位置刷新 LOD（P4 M4 降级）。转发给会话；会话未建（编辑态）时 no-op。
   *
   * 🔴 必须在 `batches()` **之前**调用 —— 批次是按 lodTier 分流的，顺序反了
   * LOD 会晚一帧生效（200 只压测时这一帧的抖动会污染帧率采样）。
   */
  refreshLod(cameraX: number, cameraZ: number): number {
    // 🔴 调用即视为宿主启用 LOD。未启用的宿主（Node 测试、无相机回路）必须保持
    // 「按 characterId 分组」的旧行为：CharacterTable.alloc 把 lodTier 初始化成
    // Proxy(2)（语义 = 尚未定档），若不看这个开关就分流，所有实体会一上来就退胶囊，
    // 真模型批次的断言全废（2026-10-02 M4 接线时实测踩到）。
    if (this.keepOriginalMeshes) return 0;
    this.lodEnabled = true;
    return this.session?.refreshLod(cameraX, cameraZ) ?? 0;
  }

  get active(): boolean {
    return this.session !== null;
  }

  get currentTick(): number {
    return this.session?.tick ?? 0;
  }

  get entities(): EntityView[] {
    return this.session?.view() ?? [];
  }

  /**
   * 挂接（或摘下）一个会话。
   *
   * **本模块不拥有运行状态** —— 播放/暂停/单步/停止都由 `PlaySession` 管，
   * 这里只认「给我一个世界，我把它翻译成批次」（docs/18 §1.5：每类状态只能有一个 owner）。
   * 传 null 即摘下：批次立刻变空，渲染侧自动跳过 pass 1b。
   */
  attach(session: RuntimeSession | null, keepOriginalMeshes = false, transforms: ActorTransforms | null = null): void {
    this.debugLast = null; deliver(this.debugSink, null);
    this.session = session;
    this.transforms = transforms;
    this.presentationWeight = 1;
    this.keepOriginalMeshes = keepOriginalMeshes;
    this.gait.clear();
    this.poseTransitions.clear();
    this.npcMotion.clear();
    this.lastPoses.clear();
    this.partSources.clear();
    if (session && transforms) for (const spawn of session.desc.spawns) if (spawn.liveFracture) this.partSources.add(spawn.nodeId);
    this.poseKeys.clear();
    this.liveRows.length = 0;
    this.previousRows.length = 0;
    this.presentedEntities.length = 0;
    this.burningGenerations.length = 0;
    for (const s of this.slots.values()) s.entities.length = 0;
    if (session === null) {
      this.presentedPlayerSource = null;
      this.playerPortrait = false;
      this.slots.clear();
      this.selected = null;
      return;
    }
    this.selected = null;
    // 会话一挂上就已经刷了第一间房（进入即触发），立刻打包一次：
    // 否则首帧到第一次推进之间画面上是「运行时启动了但一个实体都没有」
    this.rebuildSlots();
  }

  /**
   * 世界推进后必须调一次：实体位置变了，实例数组要重打包。
   *
   * 由 `PlayController` 在 `PlaySession.advance()` / `stepOnce()` 之后调用 ——
   * 不放在 `batches()` 里隐式做，是因为「读批次」不该有推进世界的副作用。
   */
  refresh(weight = this.presentationWeight): void {
    this.presentationWeight = weight;
    this.rebuildSlots();
  }

  /** Same completed tick: write only visible transforms, phase and transition weight. */
  present(weight: number, force = false): void {
    if (!this.transforms || !this.session || (!force && weight === this.presentationWeight)) return;
    this.presentationWeight = weight;
    for (const slot of this.slots.values()) {
      let changed = false;
      for (let i = 0; i < slot.count; i++) {
        changed = this.writePresentedRow(slot, i, slot.poseRows?.[i]) || changed;
        const e = slot.entities[i]!;
        if (this.debugSink && this.debugIdentity?.id === e.id && this.debugIdentity.generation === e.generation && this.debugIdentity.runId === e.runId) {
          this.debugLast = this.describePresented(slot, i, this.presentedTick);
          deliver(this.debugSink, structuredClone(this.debugLast));
        }
      }
      if (changed) slot.instanceRevision++;
    }
  }

  private writePresentedRow(slot: BatchSlot, row: number, pose?: PresentedNpcPoseRow): boolean {
    const e = slot.entities[row]!, inst = slot.instances, o = row * F, t = this.transform;
    const moved = e.alive && this.transforms!.write(this.session!, e.id, e.generation, this.presentationWeight, t);
    const x = Math.fround(moved ? t.x : e.x), z = Math.fround(moved ? t.z : e.z);
    const y = Math.fround((moved ? t.y : e.y ?? 0) + (slot.actor?.feetOffset ?? slot.feetOffset!));
    const yaw = Math.fround(characterYaw(moved ? t.yaw : e.yaw));
    let changed = inst[o] !== x || inst[o + 1] !== y || inst[o + 2] !== z || inst[o + 3] !== yaw;
    inst[o] = x; inst[o + 1] = y; inst[o + 2] = z; inst[o + 3] = yaw;
    if (pose) {
      const w = this.presentationWeight;
      const phase = pose.phaseFrom + (pose.phaseTo - pose.phaseFrom) * w;
      pose.phase = pose.loop ? phase - Math.floor(phase) : phase;
      if (pose.frameCount) samplePaletteFrames(pose.basePose, pose.frameCount, phase, pose.loop, pose);
      const blend = pose.from ? Math.fround(poseTransitionWeight(pose.elapsed + w * this.session!.fixedStep, pose.duration)) : 1;
      changed = changed || inst[o + 11] !== pose.poseIndex || inst[o + 12] !== pose.nextPoseIndex
        || inst[o + 13] !== pose.frameWeight || inst[o + 16] !== blend;
      inst[o + 11] = pose.poseIndex; inst[o + 12] = pose.nextPoseIndex;
      inst[o + 13] = pose.frameWeight; inst[o + 16] = pose.weight = blend;
      pose.position[0] = x; pose.position[1] = y; pose.position[2] = z; pose.yaw = yaw;
      pose.snapshot = undefined;
    }
    return changed;
  }

  /** 生成渲染批次。没有会话时返回 null（渲染器据此跳过整段 pass 1b） */
  batches(): CoreDynamicBatch[] | null {
    if (this.session === null || this.slots.size === 0) return null;
    const out: CoreDynamicBatch[] = [];
    for (const s of this.slots.values()) {
      if (s.count <= 0) continue;
      const part = s.actor && this.partGeometry?.body(s.actor);
      const syncPartFlags = part ? () => {
        for (let i = 0; i < s.count; i++) {
          const e = s.entities[i]!;
          const rt = this.session;
          const detached = rt?.runId === e.runId && (e.alive
            ? rt.npcDetachedPart(e.id, e.generation) || this.partGeometry?.isPresenting(e)
            : e.detachedPart);
          const lane = i * F + 14;
          s.instances[lane] = (s.instances[lane]! & ~DYNAMIC_PART_DETACHED) | DYNAMIC_PART_MASK | (detached ? DYNAMIC_PART_DETACHED : 0);
        }
      } : undefined;
      syncPartFlags?.();
      out.push({
        meshId: s.meshId,
        vertices: s.vertices,
        indices: s.indices,
        skin: s.skin,
        ...(s.actor ? { opaqueSkin: true } : {}),
        albedo: s.actor?.albedo ?? null,
        instances: s.instances,
        count: s.count,
        outline: true,
        ...(s.poseTransitions ? { poseTransitions: s.poseTransitions } : {}),
        ...part,
        ...(syncPartFlags ? { syncPartFlags } : { instanceRevision: s.instanceRevision }),
      });
    }
    return out.length > 0 ? out : null;
  }

  /**
   * ActorLibrary 注册了新角色后调用：作废全部网格槽缓存，让下一次 rebuild
   * 用真模型网格重建（Play 期异步加载完成 → 胶囊原地换真模型）。
   * 只清 CPU 槽位；旧胶囊的 GPU buffer 仍留在 core 的 dynamicMeshes 缓存里
   * （Play 期与真模型并存，几十 KB 一次性开销，Stop 时统一释放）。
   */
  notifyActorsChanged(): void {
    this.slots.clear();
    if (this.session !== null) this.rebuildSlots();
  }

  /**
   * WU-07 死亡姿态快照：取该身份**最后呈现帧**的逐关节蒙皮矩阵（模型空间、
   * 列主），含 pose-transition 混合——与 GPU 实例当帧显示的是同一份数学。
   * 在 kill 消费时（advance 之后、下一次 refresh 之前）读取，得到的即击杀瞬间
   * 实体最后的可见姿态，而非死亡尾部/下一代实体的姿态。
   */
  presentedNpcPose({ runId, id, generation }: NpcPartIdentity): PresentedNpcPose | null {
    const pose = this.lastPoses.get(`${runId}:${id}:${generation}`);
    // Loose parts retain this snapshot while the living body continues to move.
    if (!pose) return null;
    return pose.snapshot ??= {
      characterId: pose.characterId, actor: pose.actor, poseIndex: pose.poseIndex, nextPoseIndex: pose.nextPoseIndex, frameWeight: pose.frameWeight, from: pose.from,
      weight: pose.weight, position: [...pose.position], yaw: pose.yaw, tick: pose.tick,
    };
  }

  /** Only the original fixed-step pose is used by shot and part hit tests. */
  fixedNpcPose({ runId, id, generation }: NpcPartIdentity): PresentedNpcPose | null {
    return this.lastPoses.get(`${runId}:${id}:${generation}`)?.fixed ?? null;
  }

  deathPoseSnapshot(identity: NpcPartIdentity):
    { characterId: string; feetOffset: number; jointNames: (string | null)[]; jointCount: number; matrices: Float32Array<ArrayBuffer>; normalization: Float32Array<ArrayBuffer>; position: [number,number,number]; yaw: number; tick: number } | null {
    const rec = this.presentedNpcPose(identity);
    if (!rec) return null;
    const p = rec.actor.palette;
    const count = p.jointCount;
    const out = readPalettePose(p, rec.poseIndex, rec.from, rec.weight, rec.nextPoseIndex, rec.frameWeight);
    if (!out) return null;
    return { characterId: rec.characterId, feetOffset: rec.actor.feetOffset, jointNames: [...rec.actor.jointNames], jointCount: count, matrices: out,
      normalization: rec.actor.normalization ? new Float32Array(rec.actor.normalization) : new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]),
      position: [...rec.position], yaw: rec.yaw, tick: rec.tick };
  }

  /** WU-07：碎裂成功接管后隐藏该身份的死亡尾部（转发表现策略 owner）。 */
  suppressDeath(identity: { runId: number; id: number; generation: number }): boolean {
    return this.npcMotion.suppress(identity);
  }

  /**
   * 选中一个实体。身份必须带**运行代次**（`runId + id + generation`）。
   *
   * 只比 `id + generation` 是逻辑身份 —— 它在跨会话里会重复，重跑之后旧引用
   * 会被新世界里同槽位的实体冒名顶替（复审 #6）。所以选中必须三代同检：
   * runId 不一致（来自旧会话 / 旧 reset 的引用）一律拒绝。
   */
  select(id: number, generation: number, runId: number): boolean {
    const v = this.session?.view().find((e) => e.id === id);
    if (v === undefined || v.generation !== generation || v.runId !== runId) return false;
    this.selected = { id, generation, runId };
    this.rebuildSlots();
    return true;
  }

  clearSelection(): boolean {
    if (this.selected === null) return false;
    this.selected = null;
    this.rebuildSlots();
    return true;
  }

  clearExpiredSelection(): boolean {
    return this.selected !== null && this.selectedIdentity === null && this.clearSelection();
  }

  /**
   * 射线 vs 实体胶囊求交，返回最近命中的实体（null = 没打中）。
   *
   * 用竖直胶囊的解析解（无限圆柱 + 两端球），**不走 GPU 拾取**：动态实体根本不在
   * 静态场景的拾取表里，GPU 拾取也拿不到它们。这是 WU-3 的「最小选择入口」。
   */
  pickRay(
    origin: readonly [number, number, number],
    dir: readonly [number, number, number],
    occluded?: (hitDistance: number) => boolean,
  ): EntityView | null {
    if (this.session === null) return null;
    let best: EntityView | null = null;
    let bestT = Infinity;
    for (const e of this.session.view()) {
      const stats = lookupCharacterStats(e.characterId);
      const r = stats?.capsuleRadius ?? 0.35;
      const h = stats?.capsuleHeight ?? 1.8;
      const t = rayCapsuleY([origin[0],origin[1]-(e.y??0),origin[2]],dir,e.x,e.z,r,h);
      if (t !== null && t < bestT) {
        bestT = t;
        best = e;
      }
    }
    return best && occluded?.(bestT) ? null : best;
  }

  /** 高频绘制只读身份与代次，避免为取一个选中角色构造全员视图。 */
  get selectedIdentity(): Readonly<Pick<EntityView, 'id' | 'generation' | 'runId'>> | null {
    const s = this.session, key = this.selected;
    if (!key || !s || s.runId !== key.runId || !s.table.isAlive(key.id) || s.table.generation[key.id] !== key.generation) return null;
    return key;
  }

  get selectedEntity(): EntityView | null {
    const key = this.selectedIdentity;
    return key ? this.session!.view().find(e => e.id === key.id) ?? null : null;
  }

  /**
   * 把实体视图按 characterId 分组成实例批次。
   *
   * 装配了真模型的角色用 `actor:<id>` 网格 + 蒙皮实例（flags bit0=1，paletteBase /
   * poseIndex 指向烘焙调色板）；未装配的走胶囊（`capsule:r…:h…`，按体型缓存，
   * 改体型即换 key，core 侧按需上传一次，之后每帧只重传实例数组）。
   */
  private rebuildSlots(): void {
    // 复用各批次的网格、实例及实体行；只重置写入游标。
    for (const s of this.slots.values()) s.count = 0;
    if (this.session === null) return;
    const currentRows = this.liveRows;
    this.liveRows = this.previousRows;
    this.previousRows = currentRows;
    this.session.writeLiveViews(currentRows);
    // 动画相位的两个输入（M3）：tick 与固定步长都来自会话 —— 纯数据，
    // 不读墙钟，Node 与浏览器逐位一致（docs/20 §5「动画相位 = f(tick)」）
    const tick = this.session.tick;
    const fixedStep = this.session.fixedStep;
    this.npcMotion.framesInto(currentRows, this.session.combatEvents, tick, fixedStep, this.session.runId, this.presentedEntities);
    const packed = ++this.packed;
    let debugSeen = false;

    for (const e of this.presentedEntities) {
      if (e.kind === 'player' && this.presentedPlayerSource !== null && e.sourceNodeId === this.presentedPlayerSource) continue;
      // P4 M4 降级：远处（Proxy）实体一律退胶囊 —— 真模型批次的实例数与顶点量
      // 是 200 只压测能不能跑的决定项，而 60m 外的僵尸玩家根本分辨不出模型。
      // 胶囊 key 按**体型**（不是 characterId）：同体型的落同一批，draw call 不涨。
      const proxy = !this.keepOriginalMeshes && this.lodEnabled && e.lodTier >= LOD_TIER_PROXY && !e.detachedPart;
      const shape = proxy ? lookupCharacterStats(e.characterId) : undefined;
      const key = proxy ? capsuleMeshId(shape?.capsuleRadius ?? 0.35, shape?.capsuleHeight ?? 1.8) : e.characterId;
      let slot = this.slots.get(key);
      if (slot === undefined) {
        const actor = proxy ? null : (this.actors?.get(e.characterId) ?? null);
        if (!proxy && actor === null) this.actors?.request?.(e.characterId);
        if (actor !== null) {
          // 真模型：meshId 换 actor 档，蒙皮数据来自装配库（数组共享，不拷贝）
          slot = {
            meshId: actor.meshId,
            vertices: actor.vertices,
            indices: actor.indices,
            skin: { joints: actor.joints, weights: actor.weights },
            instances: new Float32Array(0),
            instanceRevision: 0,
            count: 0,
            actor,
            feetOffset: actor.feetOffset,
            anchored: lookupCharacterStats(e.characterId)?.moveSpeed === 0,
            behaviorClips: [0, 1, 2, 4].map(behavior => behaviorClipIndex(actor.clips, behavior)),
            entities: [],
          };
        } else {
          // 胶囊代理：中心在原点，总高 = cylinderHeight + 2*radius
          const stats = shape ?? lookupCharacterStats(e.characterId);
          const radius = stats?.capsuleRadius ?? 0.35;
          const height = stats?.capsuleHeight ?? 1.8;
          const meshId = proxy ? key : capsuleMeshId(radius, height);
          const mesh = createCapsule(radius, Math.max(0.01, height - 2 * radius), 16, 6);
          slot = {
            meshId,
            vertices: mesh.vertices,
            indices: mesh.indices,
            skin: null,
            instances: new Float32Array(0),
            instanceRevision: 0,
            count: 0,
            actor: null,
            feetOffset: height / 2,
            entities: [],
          };
        }
        this.slots.set(key, slot);
      }
      slot.entities[slot.count++] = e;
    }

    const burning = this.session.weaponCombat?.burning;
    if (burning?.length) {
      this.burningGenerations.fill(-1);
      for (const status of burning) this.burningGenerations[status.id] = status.generation;
    }
    const time = tick * fixedStep;
    for (const slot of this.slots.values()) {
      const n = slot.count;
      slot.entities.length = n;
      if (slot.instances.length < n * F) slot.instances = new Float32Array(n * F);
      const inst = slot.instances;
      const sel = this.selected;
      const actor = slot.actor;
      const interpolated = this.transforms !== null;
      const poseRows = interpolated && actor ? slot.poseRows ??= [] : undefined;
      if (poseRows) poseRows.length = n;
      let poseChanged = false;
      for (let i = 0; i < n; i++) {
        const e = slot.entities[i]!;
        const observing = !!this.debugSink && this.debugIdentity?.id === e.id && this.debugIdentity.generation === e.generation && this.debugIdentity.runId === e.runId;
        if (observing) debugSeen = true;
        const o = i * F;
        // 真模型网格贴脚底（feetOffset 把 mesh 最低点抬到 y=0）；胶囊中心在
        // 原点 → 抬到脚底之上半高。实体 (x, z) 才是它站的位置
        inst[o] = e.x;
        inst[o + 1] = (e.y??0)+slot.feetOffset;
        inst[o + 2] = e.z;
        inst[o + 3] = characterYaw(e.yaw);
        // 网格已按真尺寸生成（胶囊按体型、真模型按资产），缩放恒为 1
        inst[o + 4] = 1;
        inst[o + 5] = 1;
        inst[o + 6] = 1;
        // [7] paletteBase: global matrix offset; [11] is a local pose, [15] its joint stride.
        inst[o + 7] = actor !== null ? actor.paletteBase : 0;
        const base = actor?.albedo ? TEXTURED_COLOR : (PROXY_COLORS[e.characterId] ?? FALLBACK_COLOR);
        // 选中 = 提亮。没有第二套高亮管线，成本最低且不会误伤静态关卡的高亮层。
        // 🔴 必须三代同检：reset() 后 runId 变了，但槽位 id 与 generation 会被复用，
        // 只比后两者的话「旧引用已失效」的实体仍会被画成选中态（视口与 Inspector 打架）。
        // 与 selectedEntity 的判定保持一致，见 PR #3 review。
        const k = sel !== null && sel.runId === e.runId
          && sel.id === e.id && sel.generation === e.generation ? 1.9 : 1;
        const pulse=this.npcMotion.impact(e,tick,fixedStep);
        const flash = e.kind==='npc' && pulse<=0 ? 0 : Math.min(1, Math.max(0, e.hitFlash / 0.15));
        inst[o + 8] = base[0] * k * (1 - flash) + flash;
        inst[o + 9] = base[1] * k * (1 - flash) + flash * 0.82;
        inst[o + 10] = base[2] * k * (1 - flash) + flash * 0.55;
        // [11] poseIndex（相对 paletteBase，局部量）：M3 按行为选片 + tick 推相位查表
        //（poseIndexAt 返回本角色 palette 内的下标；shader 端 matrix = base + pose * stride，
        //  与 restPose 同语义）。选不到片（资产改名 / 退化空片）回 bind pose。
        let poseIdx = 0;
        let frameCount = 0;
        let phase01 = 0;
        inst[o + 16] = 1; inst[o + 17] = 0; inst[o + 18] = e.kind==='npc'?pulse:flash;
        inst[o + 19] = burning?.length && e.alive && this.burningGenerations[e.id] === e.generation ? time+1 : 0;
        if (actor !== null) {
          // Anchored actors can acquire a chase target while their authored speed
          // remains zero. Their idle motion uses time, not a frozen walking gait.
          const behavior = e.behavior === 1 && slot.anchored ? 0 : e.behavior;
          const behaviorIndex = slot.behaviorClips![behavior === 1 ? 1 : behavior === 2 ? 2 : behavior === 4 ? 3 : 0]!;
          const playerMotion = e.kind === 'player' ? palettePlayerMotionChoice(actor.clips, this.session.weapons.animation, e.runId, behaviorIndex) : undefined;
          if (playerMotion) slot.playerMotion = playerMotion;
          const cue = this.npcMotion.cue(e, tick, fixedStep);
          let cueIndex = cue ? actor.clips.findIndex(c => c.name === cue.state) : -1;
          if (cueIndex < 0 && cue?.state === 'hit_b') cueIndex = actor.clips.findIndex(c => c.name === 'hit');
          const clipIdx = cueIndex >= 0 ? cueIndex : playerMotion?.index ?? behaviorIndex;
          const clip = clipIdx >= 0 ? actor.clips[clipIdx]! : null;
          phase01 = clip !== null ? animPhase(tick, fixedStep, e.id, clip.durationSec) : 0;
          if (behavior===2 || behavior===4 && clip?.name==='recover') phase01=Math.min(.999,Math.max(0,e.behaviorPhase??0));
          if (playerMotion?.phase != null) phase01 = Math.min(.999, playerMotion.phase);
          if(cueIndex >= 0)phase01=cue!.phase;
          const nominal = clip ? actor.motion?.states[clip.name]?.nominalSpeedMps : undefined;
          const poseKey = this.npcMotion.key(e);
          if (clip && nominal && clip.durationSec > 0 && playerMotion?.phase == null) {
            const previous = this.gait.get(poseKey);
            const cycles = previous?.clip === clip.name ? previous.cycles + Math.hypot(e.x - previous.x, e.z - previous.z) / (nominal * clip.durationSec) : phase01;
            if (previous) { previous.x = e.x; previous.z = e.z; previous.clip = clip.name; previous.cycles = cycles; previous.packed = packed; }
            else this.gait.set(poseKey, { x: e.x, z: e.z, clip: clip.name, cycles, packed });
            phase01 = cycles % 1;
          }
          poseIdx = clip !== null ? poseIndexAt(actor.palette, clipIdx, phase01) : actor.restPose;
          frameCount = clip !== null ? clip.frameCount : 0;
          const previous = this.lastPoses.get(poseKey);
          const transition = this.poseTransitions.sample(poseKey, actor.palette, clipIdx, poseIdx,
            time, actor.motion?.transitionSec ?? DEFAULT_MOTION_TRANSITION_SEC);
          // WU-07：记录该身份本帧呈现的姿态行（快照在 kill 消费时按需混合读取）。
          {
            const pose = previous ?? {
              characterId: e.characterId, actor, poseIndex: poseIdx, nextPoseIndex: poseIdx, frameWeight: 0, from: null, weight: 1,
              position: [0, 0, 0] as [number, number, number], yaw: 0, tick, packed,
              clip: -1, loop: false, frameCount: 0, basePose: 0, phase: 0, phaseFrom: 0, phaseTo: 0, elapsed: 0, duration: 0,
            };
            const loop = !cue && playerMotion?.phase == null && behavior !== 2 && !(behavior === 4 && clip?.name === 'recover')
              && (clip && actor.motion?.states[clip.name]?.loop !== false);
            let phaseFrom = phase01, phaseTo = phase01;
            if (interpolated && previous?.actor === actor && previous.clip === clipIdx && previous.loop === !!loop) {
              if (previous.tick === tick) {
                // LOD, selection and asset notifications can repack the same tick.
                phaseFrom = previous.phaseFrom; phaseTo = previous.phaseTo;
              } else {
                const oldTo = previous.loop ? previous.phaseTo - Math.floor(previous.phaseTo) : previous.phaseTo;
                const delta = phase01 - oldTo;
                const forward = loop && delta < 0 ? delta + 1 : delta;
                phaseTo = oldTo + forward;
                phaseFrom = phaseTo - forward / (tick - previous.tick);
              }
            }
            let from = transition.from;
            if (interpolated && previous?.actor === actor && from) {
              if (previous.clip === clipIdx) from = previous.from ?? from;
              else from = readPalettePose(actor.palette, previous.poseIndex, previous.from, previous.weight, previous.nextPoseIndex, previous.frameWeight) ?? from;
            }
            if (e.sourceNodeId !== null && this.partSources.has(e.sourceNodeId)) {
              // A ray query can hold the pose for a burst; keep its previous snapshot immutable.
              pose.fixed = { characterId: e.characterId, actor, poseIndex: poseIdx, from: transition.from, weight: Math.fround(transition.weight),
                position: [inst[o]!, inst[o+1]!, inst[o+2]!], yaw: inst[o+3]!, tick };
            }
            pose.actor = actor; pose.poseIndex = pose.nextPoseIndex = poseIdx; pose.frameWeight = 0; pose.from = from;
            pose.weight = Math.fround(transition.weight); pose.position[0] = inst[o]!; pose.position[1] = inst[o+1]!;
            pose.position[2] = inst[o+2]!; pose.yaw = inst[o+3]!; pose.tick = tick; pose.snapshot = undefined; pose.packed = packed;
            pose.clip = clipIdx; pose.loop = !!loop; pose.frameCount = frameCount; pose.basePose = clip?.basePose ?? 0;
            pose.phase = phase01; pose.phaseFrom = phaseFrom; pose.phaseTo = phaseTo;
            pose.elapsed = time - transition.start; pose.duration = transition.duration;
            if (poseRows) poseRows[i] = pose;
            if (!previous) {
              this.poseKeys.add(poseKey);
              this.lastPoses.set(poseKey, pose);
            }
          }
          inst[o + 16] = transition.weight;
          const from = this.lastPoses.get(poseKey)!.from;
          if (from) {
            const stride = actor.palette.jointCount * 16;
            if (!slot.poseTransitions || slot.poseTransitions.data.length < n * stride) {
              const reserved = reserveDynamicPoseRows(n);
              const capacity = reserved * stride * Float32Array.BYTES_PER_ELEMENT <= DEFAULT_POSE_STORAGE_BYTES ? reserved : n;
              slot.poseTransitions = { data: new Float32Array(capacity * stride), revision: 0, changedRanges: [] };
              slot.poseSources = [];
            }
            if (slot.poseSources?.[i] !== from) {
              const pose = slot.poseTransitions, start = i * stride, end = start + stride;
              pose.data.set(from, start);
              if (!poseChanged) { pose.revision++; pose.changedRanges.length = 0; poseChanged = true; }
              const ranges = pose.changedRanges;
              if (ranges[ranges.length - 1] === start) ranges[ranges.length - 1] = end;
              else ranges.push(start, end);
            }
            (slot.poseSources ??= [])[i] = from;
            inst[o + 17] = i * actor.palette.jointCount;
          } else if (slot.poseSources) slot.poseSources[i] = null;
        }
        inst[o + 11] = poseIdx;
        // [12..15] clipFrameCount / phase01 / flags / jointStride.
        inst[o + 12] = frameCount;
        inst[o + 13] = phase01;
        inst[o + 14] = (actor !== null ? FLAG_SKINNED : 0) | (poseRows ? DYNAMIC_POSE_INTERPOLATION : 0)
          | (this.playerPortrait && e.kind === 'player' ? DYNAMIC_PLAYER_PORTRAIT : 0);
        // Each actor has its own palette stride; 22- and 27-joint rigs coexist.
        inst[o + 15] = actor?.palette.jointCount ?? 0;
        if (interpolated) this.writePresentedRow(slot, i, poseRows?.[i]);
        if (observing) {
          this.debugLast = this.describePresented(slot, i, tick);
          deliver(this.debugSink, structuredClone(this.debugLast));
        }
      }
      if (n > 0) slot.instanceRevision++;
    }
    this.presentedTick = tick;
    this.gait.forEach((gait, key) => { if (gait.packed !== packed) this.gait.delete(key); });
    this.lastPoses.forEach((pose, key) => {
      if (pose.packed === packed) return;
      this.lastPoses.delete(key);
      this.poseKeys.delete(key);
    });
    this.poseTransitions.prune(this.poseKeys);
    if (this.debugSink && !debugSeen) { this.debugLast = null; deliver(this.debugSink, null); }
  }
}
