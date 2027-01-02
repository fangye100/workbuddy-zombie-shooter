import {decalReceivers} from './vfx-decal-receivers';
/**
 * PlayController —— 编辑器侧的**装配层**（WU-4）。
 *
 * 严格遵守 docs/17「编辑器入口只装配服务与按钮」：这里**没有任何玩法逻辑，也没有
 * 运行状态**。状态机在 `PlaySession`（runtime 包，纯 CPU 可测），渲染翻译在
 * `RuntimeBridge`。本类只做三件装配工作：
 *
 *   1. Play 前给作者状态打快照，Stop 时整份恢复（不从磁盘重载）；
 *   2. 把 PlaySession 的世界推进同步给 Bridge（推进后 refresh 一次）；
 *   3. 把状态变化通知给 UI（按钮启用/禁用、层级面板刷新）。
 *
 * ## 相机（ADR-018 P6，已改）
 *
 * 早期（docs/17 WU-4）定的是 A 方案：**不引入游戏相机**，编辑相机在 Play 中
 * 照常自由移动，理由是"改之前/改之后要能同机位对比"。
 *
 * 🔴 **该方案已被 P6 取代**：现在 Play 会切到场景的游戏相机（`entryCamera` →
 * 第一个启用的 Camera 组件），Stop 精确还原编辑机位。上面那段旧说明已作废，
 * 保留这段是为了说明"为什么变了"——别照旧注释理解现状。
 *
 * 不接管的情况（场景无可用 Camera / 未注入 viewCamera）仍保持编辑相机自由移动，
 * 即旧的 A 方案行为，所以调试对比能力没有丢。
 */

import { PlaySession, type PlayState, type RuntimeSession } from '@aether/zombie-game';
import type { BehaviorExecutor } from '@aether/runtime';
import { SceneGraph } from '@aether/scene';
import {
  attachFixedTick, bindFractureToPlay, createGlbConvexResolver, frozenFractureEvent, fractureEventKey, openFracturePreparation, prepareFractureActivation,
  type FractureAssetIO, type FractureEvent, type FracturePlayBinding, type FracturePlayResult, type FracturePreparation,
} from '@aether/runtime';
import { createEditorFractureIO } from './fracture-io';
import { PlayFractureRenderer } from './fracture-renderer';
import { MobileDebris } from './mobile-debris';
import {
  PlayCameraController,
  type ViewCameraControl,
  type WorldPosOf,
} from './play-camera';
import type { RuntimeBridge } from './runtime-bridge';
import type { AuthorSnapshot, LabRenderer } from '../renderer';
import type { PlayerPresentation } from './player-presentation';
import type { RuntimeSceneMotion } from './runtime-scene-motion';
import type { RuntimeBodyIk } from './runtime-body-ik';
import type { RuntimeWeapons } from './runtime-weapons';
import { characterYaw } from './character-facing';
import { PlayVfx } from './play-vfx';
import { ArenaTrailPose } from './arena-trail-pose';
import { syncGatePresentation } from './gate-presentation';
import type {RuntimeDecals} from './runtime-decals';
import { NpcPartPlayback } from './npc-part-playback';
import { ActorTransforms, type ActorTransform } from './actor-transforms';

export interface PlayControllerOptions {
  /** 碎片资产 IO（默认走编辑器 /__fs/file；测试注入内存实现）。 */
  readonly fractureIO?: FractureAssetIO;
  /** 手机 Play 只切换预载的静态废片，不启用实时碎片后端或 NPC 碎裂。 */
  readonly mobileDebris?: boolean;
  weapons?: RuntimeWeapons;
  decals?:RuntimeDecals;
  bodyIk?: RuntimeBodyIk;
  sharedMotions?: RuntimeSceneMotion;
  playerPresentation?: PlayerPresentation;
  seed?: number;
  capacity?: number;
  /**
   * 行为执行器（ADR-018 P3）。由**编辑器宿主**注入（`behavior-host.ts` 提供），
   * runtime 侧保持纯 CPU、不 import 行为代码。
   */
  executor?: BehaviorExecutor;
  /**
   * 主视图相机控制（ADR-018 P6）。传入后 Play 会切到场景的游戏相机。
   *
   * **不传 = 保持编辑相机不动**（此前的行为）。必须显式传入，避免"悄悄改了视角"
   * 这种没有声明的副作用。
   */
  viewCamera?: ViewCameraControl;
  /** 取场景节点世界坐标（Play 相机定位用） */
  worldPosOf?: WorldPosOf;
  /** 状态变化时回调（UI 据此刷新按钮与面板） */
  onStateChange?: () => void;
}

export class PlayController {
  readonly vfx:PlayVfx;
  readonly session: PlaySession;
  private readonly bridge: RuntimeBridge;
  private readonly renderer: LabRenderer;
  private readonly onStateChange: (() => void) | null;
  /** 碎片运行时绑定（R3：真实 Play 驱动；null = 未启用或已释放）。 */
  private fractureBinding: (FracturePlayBinding & { onFixedTick(dtSec: number): void }) | null = null;
  /** 碎片账目项是否已登记（每轮 Play 只登记一次，reset 复用同一项）。 */
  private fractureRegistered = false;
  /** 碎片资产 IO（默认走编辑器 /__fs/file；测试可注入）。 */
  private readonly fractureIO: FractureAssetIO;
  /** 碎片动态渲染装配（WU-05）：ActiveChunk → 原 CoreDynamicBatch。 */
  private fractureRenderer: PlayFractureRenderer | null = null;
  private mobileDebris: MobileDebris | null = null;
  private npcParts: NpcPartPlayback | null = null;
  private readonly useMobileDebris: boolean;
  /** 本 Play 内已破坏的稳定 NodeId（Reset/Stop 恢复完整显示）。 */
  private readonly brokenNodes = new Set<string>();
  private brokenMirrorsDirty = false;
  private readyRetryBinding: FracturePlayBinding | null = null;
  private pendingDestructibleEvents: FractureEvent[] = [];
  /** WU-07：combatEvents 的死亡碎裂消费游标（reset/stop 后缓冲变短自动归零） */
  private deathFractureCursor = 0;
  private readonly deathTakeovers = new Map<string, { identity: {runId:number;id:number;generation:number}; label:string; count:number; binding:FracturePlayBinding; request:number }>();
  private deathRequest = 0;
  private deathDiagnosticRequest = 0;
  /** WU-07：武器事实未带 vfx 序号时的死亡碎裂事件序号兜底 */
  private deathFractureSeq = 0;
  private lastDestructibleError: string | null = null;
  /** Play 相机控制器。null = 不接管相机（保持编辑相机） */
  private readonly playCamera: PlayCameraController | null;
  private readonly worldPosOf: WorldPosOf | null;
  private snap: AuthorSnapshot | null = null;
  private lastError: string | null = null;
  private readonly playerPresentation: PlayerPresentation | null;
  private readonly sharedMotions: RuntimeSceneMotion | null;
  private readonly bodyIk: RuntimeBodyIk | null;
  private readonly optionsWeapons: RuntimeWeapons | null;
  private readonly decals:RuntimeDecals|null;
  private readonly actorTransforms = new ActorTransforms();
  private readonly playerTransform: ActorTransform = { x: 0, y: 0, z: 0, yaw: 0 };
  private playerShown = false;
  private playerRevision = -1;
  private actorWeight = -1;
  private readonly beforeActorTick = (runtime: RuntimeSession) => {
    if (runtime.outcome === 'running' && !runtime.progress?.choosing && (!runtime.expedition || runtime.expedition.mode)) {
      this.actorTransforms.beforeTick(runtime);
    }
  };
  private readonly afterActorTick = (runtime: RuntimeSession) => {
    this.actorTransforms.completedTick();
    this.sharedMotions?.sync(runtime);
  };

  /** Feet and heading as sampled for the same frame's player node and camera. */
  get presentedPlayer(): Readonly<ActorTransform> | null { return this.playerShown ? this.playerTransform : null; }
  readonly sampleWeaponMuzzle = (frameStamp: number): void => {
    this.vfx.sampleWeaponMuzzle(this.session, this.presentedPlayer, this.optionsWeapons?.muzzleForFrame(frameStamp) ?? null);
  };
  readPresentedActor = (id: number, generation: number, out: ActorTransform): boolean => {
    const runtime = this.session.runtime;
    return !!runtime && this.actorTransforms.write(runtime, id, generation, this.actorWeight, out);
  };

  constructor(renderer: LabRenderer, bridge: RuntimeBridge, opts: PlayControllerOptions = {}) {
    this.renderer = renderer;
    this.vfx=new PlayVfx(renderer.core,doc=>decalReceivers(renderer,doc));
    renderer.effectPoseObserver = new ArenaTrailPose(() => this.vfx.ribbon.arena.sampleNodeId,
      arms => this.vfx.sampleArenaTrail(arms));
    this.decals=opts.decals??null;
    this.playerPresentation = opts.playerPresentation ?? null;
    this.sharedMotions = opts.sharedMotions ?? null;
    this.bodyIk = opts.bodyIk ?? null;
    this.optionsWeapons = opts.weapons ?? null;
    this.bridge = bridge;
    this.onStateChange = opts.onStateChange ?? null;
    // 没传 viewCamera 就是"不接管相机"，此时控制器存在但 attach 恒为 false
    this.playCamera =
      opts.viewCamera === undefined
        ? null
        : new PlayCameraController(opts.viewCamera);
    this.worldPosOf = opts.worldPosOf ?? null;
    this.fractureIO = opts.fractureIO ?? createEditorFractureIO();
    this.useMobileDebris = opts.mobileDebris ?? false;
    this.session = new PlaySession({
      seed: opts.seed ?? 1,
      capacity: opts.capacity ?? 512,
      ...(opts.executor !== undefined ? { executor: opts.executor } : {}),
    });
  }

  get state(): PlayState {
    return this.session.state;
  }

  /** 是否处于 Play 模式（含暂停）。Play 中要禁掉会改变物体数的编辑操作 */
  get isPlaying(): boolean {
    return this.session.state !== 'stopped';
  }

  get isPaused(): boolean {
    return this.session.state === 'paused';
  }
  get observing():boolean {return this.playCamera?.observation??false;}
  setObservation(on:boolean):boolean {return this.isPlaying&&(this.playCamera?.setObservation(on)??false);}

  get tick(): number {
    return this.session.tick;
  }

  /** 最近一次启动失败的原因；null = 没有失败 */
  get error(): string | null {
    return this.lastError;
  }

  get diagnostics() {
    return this.session.diagnostics;
  }

  /** 运行期诊断（容量不足整批拒绝等）。装载期诊断在 `diagnostics`，两者语义不同 */
  get runtimeDiagnostics() {
    return this.session.runtimeDiagnostics;
  }

  /** 资源账目。`pending === 0` = Stop 后无未释放的 Play 期资源 */
  get ledger() {
    return this.session.ledger;
  }

  /**
   * 进入 Play。
   *
   * 失败时**不动作者状态**（快照都还没打），只把原因留在 `error` 里给 UI 显示 ——
   * 装载失败还把场景快照一遍再恢复，是纯粹的自我感动。
   */
  start(): boolean {
    const doc = this.renderer.getDocument();
    if (doc === null) {
      this.lastError = '场景尚未加载，无法进入 Play';
      return false;
    }
    let playerNode: string | null = null;
    try { playerNode = this.playerPresentation?.prepare(doc) ?? null; }
    catch (error) { this.lastError = String(error); return false; }
    const r = this.session.play(doc);
    if (!r.ok) {
      this.lastError = r.errors.length > 0 ? r.errors.join('；') : '场景装载失败';
      return false;
    }
    // 未 Stop 就再次 Play（换场景）时，PlaySession 已经释放了旧登记资源
    // （含旧 fracture binding）。控制器必须同步清引用并允许重新登记，
    // 否则新 binding 不登记、Stop 时无人释放，账目 pending=0 是假账。
    this.fractureBinding = null;
    this.fractureRegistered = false;
    this.deathFractureCursor = 0;
    this.deathTakeovers.clear();
    // 快照必须在装载成功之后：装载失败不该动作者状态
    this.snap = this.renderer.snapshotAuthorState();
    for (const node of doc.nodes) {
      if (!node.components.some(c => c.kind === 'MeshRenderer' &&
        (c.editorOnly === true || (node.id === doc.playerStart && playerNode === null)))) continue;
      const index = this.renderer.findObjectIndexByNodeId(node.id);
      if (index !== null) this.renderer.setObjectVisible(index, false);
    }

    // Play 相机（ADR-018 P6）。相机不在 AuthorSnapshot 里，所以必须自己存/还原：
    // attach 内部先存编辑相机再切游戏相机，顺序反了就还原不回去。
    if (this.playCamera !== null && this.worldPosOf !== null) {
      const took = this.playCamera.attach(doc, this.worldPosOf);
      if (took) {
        // 🔴 登记顺序 = 释放顺序，勿随意调整。
        // 相机登记在 bridge-batches（下面）**之前**，是为了保证 Stop 时先还原相机、
        // 再摘 Bridge —— 反序会闪一下"关卡回到编辑态但视角还在游戏里"的鬼影。
        // stop() 里另有一句显式 detach 作为第一重保险；两重都在，去掉任一重仍成立，
        // 但**不要两重都去**。
        this.session.registerResource('play-camera', () => this.playCamera?.detach());
      }
    }

    this.actorTransforms.clear();
    this.bridge.attach(this.session.runtime, doc.playNpcMeshes === 'original', this.actorTransforms);
    const runtime = this.session.runtime;
    if (runtime) runtime.setReinforcementVisibility((x,y,z,radius,height) => {
      const {viewProj:m,width,height:rasterHeight} = this.renderer.core;
      if (width <= 0 || rasterHeight <= 0) return false;
      // Reject unless the whole conservative box lies beyond a single side of
      // the actual Play frustum. Solver bounds and editor aspect can differ.
      let outside=15;
      for (const sx of [-1,1]) for (const dz of [-1,1]) for (const dy of [-radius,height+radius]) {
        const px=x+sx*radius, py=y+dy, pz=z+dz*radius;
        const w=m[3]!*px+m[7]!*py+m[11]!*pz+m[15]!;
        const u=m[0]!*px+m[4]!*py+m[8]!*pz+m[12]!, v=m[1]!*px+m[5]!*py+m[9]!*pz+m[13]!;
        if (!(w>0)) return false;
        outside&=(u< -w?1:0)|(u>w?2:0)|(v< -w?4:0)|(v>w?8:0);
      }
      return outside!==0;
    });
    this.startNpcParts();
    if (runtime && this.npcParts) this.session.registerResource('npc-part-surfaces', () => {
      this.npcParts?.dispose(runtime);
      this.npcParts = null;
      this.bridge.bindNpcPartGeometry(null);
    });
    this.decals?.start(this.session.runtime);
    if(this.decals)this.session.registerResource('procedural-decals',()=>this.decals?.stop());
    this.syncGates();
    this.sharedMotions?.start(doc);
    this.bodyIk?.start(doc);
    this.optionsWeapons?.start(doc,this.session);
    this.bridge.setPlayerPresentation(this.playerPresentation ? playerNode : null, !!doc.environment.playerLight?.portrait);
    this.sharedMotions?.sync(this.session.runtime);
    this.syncActorPresentation(1, false);
    this.bodyIk?.sync(this.session.runtime, false, this.presentedPlayer);
    this.optionsWeapons?.sync(this.session.runtime, this.presentedPlayer?.yaw);
    // Play 期分配的句柄必须进 PlaySession 的账目（AGENTS.md §2.4），
    // 否则"Stop 后无残留"只能靠人眼观察 —— 项目正是这么踩过泄漏坑的。
    this.session.registerResource('bridge-batches', () => this.bridge.attach(null));
    // 🔴 渲染侧的动态实例资源也要进账目：只摘 CPU 侧 bridge 的话，账目显示 pending = 0
    // 而 GPU 上仍留着 Play 期分配的实例 buffer 与代理网格缓存（由 renderer-core 持有）。
    // 见 PR #3 review / AGENTS.md §2.4「Play 期每次 GPU 分配都必须登记并在 Stop 释放」。
    this.session.registerResource('dynamic-instances', () => this.renderer.core.releaseDynamicResources());
    this.session.registerResource('vfx-gpu-buffers-and-textures', () => this.vfx.stop());
    this.vfx.start(this.session,doc);
    this.prepareFractureVfx();

    // R3：碎片运行时接入真实 Play（装配→固定 tick 驱动→Stop 释放）。
    // 场景 collider 镜像从 doc 重建 SceneGraph（与 loader 同一真源）。
    {
      const graph = SceneGraph.fromDocument(doc);
      graph.updateWorldTransforms();
      // 单一账目项：只在首次装配时向 PlaySession 登记一次，回调释放"当前"绑定。
      // 这样 reset 换绑（旧代释放、新代接管）后 Stop 仍释放新绑定，
      // 也不会像之前那样每轮额外登记一项，把 pending 从 2/3 顶到 4/5。
      if (!this.useMobileDebris) this.fractureBinding = this.createFractureBinding(graph);
      // WU-05：碎片动态渲染装配。资源所有权仍在 renderer-core（Play 新分配由
      // PlaySession 账目在 Stop 时 releaseDynamicResources 统一 destroy）。
      this.renderer.core.resetDynamicDiagnostics?.();
      this.fractureRenderer?.dispose();
      this.fractureRenderer = new PlayFractureRenderer(this.fractureIO);
      this.session.registerResource('fracture-renderer', () => {
        this.mobileDebris?.dispose();
        this.mobileDebris = null;
        this.fractureRenderer?.dispose();
        this.fractureRenderer = null;
      });
      // 初始即开启的导航门（initialOpen:true）在运行时已处于开启姿态，而作者文档
      // 仍是关闭位置。binding ready 后、接受首个碎片 tick 前把当前门姿态灌进镜像，
      // 否则启动瞬间的静态可观察状态是错的（要等第一帧才纠正）。
      if (this.useMobileDebris) {
        this.mobileDebris = new MobileDebris(this.fractureRenderer, this.fractureIO, this.renderer.core);
        const debris = this.mobileDebris;
        void debris.preload(doc, graph).then(() => {
          if (this.mobileDebris === debris) this.notify();
        });
      }
      const binding = this.fractureBinding;
      if (binding) void binding.ready.then((ok) => {
        if (this.fractureBinding !== binding) return;
        if (ok) this.syncGateMirrors();
      });
    }

    this.lastError = null;
    this.notify();
    return true;
  }

  pause(): void {
    this.session.pause();
    this.notify();
  }

  resume(): void {
    this.session.resume();
    this.notify();
  }

  togglePause(): void {
    if (this.session.state === 'playing') this.pause();
    else if (this.session.state === 'paused') this.resume();
  }

  /** 碎片动态批次（WU-05；main 每帧与角色批次合并后交给 renderer）。 */
  get fractureBatches() {
    return this.fractureRenderer?.dynamicBatches ?? [];
  }

  get npcPartBatches() { return this.npcParts?.batches() ?? []; }

  private startNpcParts(): void {
    const rt = this.session.runtime;
    if (!rt?.desc.spawns.some(s => s.liveFracture) || !this.renderer.core.preloadDynamicGeometry) return;
    this.npcParts?.dispose(rt);
    const parts = new NpcPartPlayback(this.fractureIO, identity => this.bridge.presentedNpcPose(identity), this.renderer.core, rt,
      identity => this.bridge.fixedNpcPose(identity));
    this.npcParts = parts;
    this.bridge.bindNpcPartGeometry(parts);
    parts.start(rt);
  }

  /** 本 Play 会话累计的动态资源构建/绘制失败次数（新 Play 开始时清零）。 */
  get fractureRenderFailures(): number {
    return this.renderer.core.dynamicFailureCount;
  }

  /** 最近一次碎片网格准备失败的原因（null = 无失败；供 HUD/诊断读取）。 */
  get fractureRenderError(): string | null {
    // 当前仍失败：网格准备（碎片渲染装配）或 GPU 网格构建（renderer-core）。
    const current = this.fractureRenderer?.error ?? this.renderer.core.dynamicError;
    if (current !== null && current !== undefined) return current;
    // 曾经失败但已恢复：保留"发生过 N 次"的明确说明，不冒充当前仍坏。
    const failures = this.renderer.core.dynamicFailureCount;
    return failures > 0 ? ('曾发生 ' + failures + ' 次 GPU 动态资源构建/绘制失败（当前已恢复）') : null;
  }

  /** 碎片渲染统计（验收观察：已加载网格/实例/三角形）。 */
  get fractureRenderStats() {
    return this.fractureRenderer?.stats ?? {
      meshes: 0, instances: 0, triangles: 0, textures: 0,
      geometryBytes: 0, textureFileBytes: 0, textureUploadBytes: 0, textureResidentBytes: 0,
      uploadBytes: 0, residentBytes: 0, instanceBytes: 0,
    };
  }

  get mobileDebrisStats() { return this.mobileDebris?.stats ?? null; }

  get preparingMobileDebris(): boolean { return this.mobileDebris?.preparing ?? false; }

  get preparingFractureVfx(): boolean { return this.vfx.preparingFractureVfx; }
  get fractureVfxError(): string | null { return this.vfx.fractureVfxError; }

  private prepareFractureVfx(): void {
    const runtime=this.session.runtime,run=runtime?.runId;
    void this.vfx.prepareFractureVfx(this.session,this.fractureIO,this.useMobileDebris).then(()=>{
      if (runtime && this.session.runtime===runtime && runtime.runId===run) this.notify();
    });
  }

  /** 场景物体破坏→碎裂表现失败诊断（null = 无失败）。 */
  get destructibleError(): string | null {
    if (this.mobileDebris && this.renderer.core.dynamicBatchState(this.fractureBatches) === 'failed') {
      return '移动废片绘制失败' + (this.renderer.core.dynamicError ? '：' + this.renderer.core.dynamicError : '');
    }
    return this.lastDestructibleError;
  }

  /**
   * 消费游戏会话的一次性破坏事实：先切完整表现/碰撞，再走正式 spawnFracture。
   * 事实在会话侧已完成状态转换；表现失败不回滚，只记录诊断。
   */
  private consumeDestructibleEvents(): void {
    const rt = this.session.runtime;
    if (rt === null) return;
    this.pendingDestructibleEvents.push(...rt.takeDestructibleEvents());
    if (this.pendingDestructibleEvents.length === 0) {
      if (this.brokenMirrorsDirty) this.syncBrokenMirrors();
      return;
    }
    const queue = this.pendingDestructibleEvents;
    this.pendingDestructibleEvents = [];
    const binding = this.fractureBinding;
    for (const ev of queue) {
      if (ev.target.kind !== 'scene-object') continue;
      const nodeId = ev.target.nodeId;
      const firstBreak = !this.brokenNodes.has(nodeId);
      const index = firstBreak ? this.renderer.findObjectIndexByNodeId(nodeId) : null;
      // 表现切换先于后端就绪：玩法事实成立时完整对象必须立即不可见，且物理镜像同步移除。
      if (firstBreak) {
        this.brokenNodes.add(nodeId);
        this.vfx.playFractureFact(this.session,ev,index===null?undefined:this.renderer.state.objects[index]);
        this.brokenMirrorsDirty = !this.useMobileDebris;
        if (index !== null) this.renderer.setObjectVisible(index, false);
        if (!this.useMobileDebris) this.syncBrokenMirrors();
      }
      if (this.useMobileDebris) {
        if (firstBreak) {
          const error = this.mobileDebris?.show(ev, this.session.tick, index === null ? undefined : this.renderer.state.objects[index]) ?? null;
          this.lastDestructibleError = error ? nodeId + '：' + error : null;
        }
        continue;
      }
      if (binding?.failure) {
        this.brokenMirrorsDirty = false;
        this.lastDestructibleError = nodeId + '：碎片运行时不可用（' + binding.failure.stage + ' — ' + binding.failure.detail + '）';
        console.warn('[fracture] ' + this.lastDestructibleError);
        continue;
      }
      if (binding === null || binding.backend() === null) {
        this.pendingDestructibleEvents.push(ev);
        this.brokenMirrorsDirty = true;
        this.lastDestructibleError = nodeId + '：碎片运行时未就绪（等待重试）';
        // ready 完成时清理失败请求，或按去掉 broken 的运行图重同步并重试。
        if (binding !== null && this.readyRetryBinding !== binding) {
          this.readyRetryBinding = binding;
          void binding.ready.then(() => {
            if (this.fractureBinding !== binding) return;
            this.brokenMirrorsDirty = true;
            this.consumeDestructibleEvents();
          });
        }
        continue;
      }
      this.syncBrokenMirrors();
      void this.spawnFracture(ev).then((r) => {
        // Reset/Stop 换代后，旧 binding 的迟到失败不能写回新会话诊断。
        if (this.fractureBinding !== binding) return;
        if (!r.accepted) {
          const rej = r.rejection;
          // Reset/Stop 造成的旧代取消是预期取消，不是用户可见的破坏表现失败。
          if (rej !== null && rej.reason === 'session-closed') return;
          this.lastDestructibleError = nodeId + '：' + (rej === null ? 'fracture-rejected' : rej.reason + ' — ' + rej.detail);
          console.warn('[fracture] ' + this.lastDestructibleError);
        } else if (this.lastDestructibleError?.startsWith(nodeId + '：碎片运行时未就绪')) {
          this.lastDestructibleError = null;
        }
      });
    }
    if (this.brokenMirrorsDirty) this.syncBrokenMirrors();
  }

  /**
   * WU-07：消费 NPC 致死事实 → 冻结最后可见姿态 → 正式 spawnFracture。
   * 必须在 advance/stepOnce 之后、bridge.refresh 之前调用：bridge 的
   * lastPoses 仍是击杀前最后一帧的呈现行（活体姿态，而非死亡尾部 phase0）。
   * 死亡判定/奖励由会话在 applyDamage 内一次性完成——这里只做表现决策；
   * 任何失败（资产/姿态/后端）保留原死亡尾部，不回滚玩法事实。
   */
  private consumeDeathFractures(): void {
    if (this.useMobileDebris) return;
    const rt = this.session.runtime;
    if (rt === null) return;
    const events = rt.combatEvents;
    if (events.length < this.deathFractureCursor) this.deathFractureCursor = 0;
    for (; this.deathFractureCursor < events.length; this.deathFractureCursor++) {
      const ev = events[this.deathFractureCursor]!;
      if (ev.type !== 'kill' || ev.defeated === undefined || ev.defeated.kind !== 'npc') continue;
      const defeated = ev.defeated;
      // 身份三代同检（W07-03）：快照必须属于被杀的同一 run/slot/generation。
      if (defeated.runId !== ev.runId || defeated.id !== ev.slot || defeated.generation !== ev.generation) continue;
      const profile = rt.desc.spawns.find(s => s.nodeId === defeated.sourceNodeId)?.deathFracture?.profile ?? null;
      if (profile === null) continue; // 未配置致碎 → 原死亡表现，无需任何处理
      const binding = this.fractureBinding;
      const identity = { runId: ev.runId, id: ev.slot, generation: ev.generation };
      const label = defeated.characterId + '#' + ev.slot + '@' + ev.runId + ':' + ev.generation;
      const request = ++this.deathRequest;
      void this.playDeathFracture(profile, defeated, ev, identity, label, binding, request).catch(error => ({accepted:false,rejection:{reason:'prepare-failed',detail:String(error)}})).then((r) => {
        // 旧代迟到结果不写新会话（与 WU-06 spawnFracture 消费者同一守卫模式）。
        if (this.fractureBinding !== binding) return;
        if (!r.accepted && r.rejection !== null && r.rejection.reason !== 'session-closed' && request >= this.deathDiagnosticRequest) {
          this.deathDiagnosticRequest = request;
          this.lastDestructibleError = label + '：死亡碎裂 ' + r.rejection.reason + ' — ' + r.rejection.detail + '（保留原死亡表现）';
          console.warn('[fracture] ' + this.lastDestructibleError);
        }
      });
    }
  }

  private async playDeathFracture(
    profile: { path: string; guid: string },
    defeated: { characterId: string; x: number; y?: number; z: number; yaw: number; detachedPart?: string },
    ev: { weaponId?: string; weaponEvent?: number; damageKind?: 'burn'; tick: number; impact?: {readonly origin:readonly [number,number,number];readonly contact:readonly [number,number,number]} },
    identity: { runId: number; id: number; generation: number },
    label: string,
    binding: FracturePlayBinding | null,
    request: number,
  ): Promise<{ accepted: boolean; rejection: { reason: string; detail: string } | null }> {
    const snapshot = this.bridge.deathPoseSnapshot(identity);
    if (snapshot === null) {
      return { accepted: false, rejection: { reason: 'pose-unavailable', detail: '死亡姿态快照不可用（模型未装配或从未呈现）' } };
    }
    const opened = await openFracturePreparation(profile, {io:this.fractureIO,resolveConvexPoints:createGlbConvexResolver()}, true);
    // 读取期间可能 Reset/Stop/换场景：旧代事实不得进入新代 runtime（W07-09）。
    if (this.fractureBinding !== binding) {
      return { accepted: false, rejection: { reason: 'session-closed', detail: '死亡碎裂准备期间会话已换代，本次激活作废' } };
    }
    if (!opened.ok) return {accepted:false,rejection:{reason:opened.failure.stage,detail:opened.failure.detail}};
    const accepted = opened.preparation.profile, info = accepted.npc;
    if (accepted.kind !== 'npc' || !info) {
      return { accepted: false, rejection: { reason: 'target-kind', detail: '死亡碎裂 profile 缺少 npc 对齐块：' + profile.path } };
    }
    if (info.actorId !== defeated.characterId || snapshot.characterId !== defeated.characterId) {
      return { accepted: false, rejection: { reason: 'actor-mismatch', detail: 'profile actorId=' + info.actorId + ' 与被杀角色 ' + defeated.characterId + ' 不一致' } };
    }
    // boneMap 目标骨骼 → 快照关节矩阵（列主 16 floats，含过渡混合）。
    const npcPose: Record<string, number[]> = {};
    for (const bone of new Set([...Object.values(info.boneMap), ...snapshot.jointNames.filter((n): n is string => n !== null)])) {
      const joint = snapshot.jointNames.indexOf(bone);
      if (joint < 0 || joint >= snapshot.jointCount) {
        return { accepted: false, rejection: { reason: 'pose-missing', detail: '骨架缺少映射骨骼 ' + bone } };
      }
      npcPose[bone] = Array.from(snapshot.matrices.subarray(joint * 16, joint * 16 + 16));
    }
    // 世界 TRS：实例原点 = 脚底 + feetOffset（与 bridge 打包的实例行同一公式）。
    const yaw = snapshot.yaw;
    const position: [number, number, number] = [...snapshot.position];
    const half = yaw / 2;
    const rotation: [number, number, number, number] = [0, Math.sin(half), 0, Math.cos(half)];
    const contact: [number, number, number] | null = ev.impact ? [...ev.impact.contact] : null;
    const d = ev.impact ? ev.impact.contact.map((v,i)=>v-ev.impact!.origin[i]!) : null;
    const length = d ? Math.hypot(...d) : 0;
    const normal: [number,number,number] | null = d && length>1e-6 ? [d[0]!/length,d[1]!/length,d[2]!/length] : null;
    const impulse: [number, number, number] | null = normal ? [normal[0]*2,normal[1]*2,normal[2]*2] : null;
    let h = 2166136261; const sid = identity.runId + ':' + identity.id + ':' + identity.generation + ':' + ev.tick;
    for (let i = 0; i < sid.length; i++) h = Math.imul(h ^ sid.charCodeAt(i), 16777619);
    const excluded = defeated.detachedPart && accepted.chunks.some(c => c.chunkId === defeated.detachedPart) ? defeated.detachedPart : undefined;
    const event = frozenFractureEvent({
      sequence: identity.generation * 1000003 + identity.id,
      tick: ev.tick, seed: (h >>> 0) || 1,
      profile: { path: profile.path, guid: profile.guid },
      target: { kind: 'npc', runId: String(identity.runId), slot: identity.id, id: identity.id, generation: identity.generation },
      position, rotation, scale: [1, 1, 1],
      contact, normal, impulse,
      source: {
        weaponId: ev.weaponId ?? 'unknown',
        hitSequence: ev.weaponEvent ?? ++this.deathFractureSeq,
        ...(ev.damageKind !== undefined ? { damageKind: ev.damageKind } : {}),
      },
      npcPose,
      npcNormalization: Array.from(snapshot.normalization),
      ...(excluded === undefined ? {} : { npcExcludedChunkId: excluded }),
    });
    const r = await this.spawnFracture(event,opened.preparation);
    if (r.accepted && binding && this.fractureBinding === binding) {
      // accepted 仅代表入队；完整物理块、纹理与正式GPU资源可接管后才隐藏原death。
      this.deathTakeovers.set(fractureEventKey(event), {identity,label,count:accepted.chunks.length-(excluded === undefined ? 0 : 1),binding,request});
    }
    return r.accepted
      ? { accepted: true, rejection: null }
      : {
          accepted: false,
          rejection: r.rejection === null
            ? { reason: 'fracture-rejected', detail: '未知拒绝（无诊断体）' }
            : { reason: r.rejection.reason, detail: r.rejection.detail },
        };
  }

  /** 用去掉 broken 节点的运行图同步物理镜像；后端未就绪时保持 dirty 供重试。 */
  private syncBrokenMirrors(): boolean {
    const binding = this.fractureBinding;
    if (binding === null || binding.backend() === null) return false;
    const graph = this.runtimeGraphWithoutBroken();
    if (graph === null) return false;
    binding.syncScene(graph);
    this.brokenMirrorsDirty = false;
    return true;
  }

  /** 从作者文档派生运行期图：仅把已破坏节点标为不可见，用于移除其物理镜像。 */
  private runtimeGraphWithoutBroken(): SceneGraph | null {
    const doc = this.renderer.getDocument();
    if (doc === null) return null;
    const copy = structuredClone(doc);
    for (const n of copy.nodes) if (this.brokenNodes.has(n.id)) n.visible = false;
    const graph = SceneGraph.fromDocument(copy);
    graph.updateWorldTransforms();
    return graph;
  }

  private restoreBrokenNodes(): void {
    for (const nodeId of this.brokenNodes) {
      const index = this.renderer.findObjectIndexByNodeId(nodeId);
      if (index !== null) this.renderer.setObjectVisible(index, true);
    }
    this.brokenNodes.clear();
    this.brokenMirrorsDirty = false;
    this.readyRetryBinding = null;
    this.pendingDestructibleEvents = [];
    this.deathFractureCursor = 0;
    this.deathTakeovers.clear();
    this.lastDestructibleError = null;
  }

  /** 把当前运行时状态同步成动态批次（large 读后端快照，small 读简化 sim）。 */
  private syncFractureBatches(): void {
    if (this.useMobileDebris) {
      this.mobileDebris?.sync(this.session.tick, this.session.fixedStep);
      return;
    }
    const binding = this.fractureBinding;
    // 后端未就绪（WASM 加载中）时没有可画的碎片；不要碰 runtime getter（它会抛）。
    if (binding === null || binding.backend() === null) {
      this.fractureRenderer?.sync(null, null);
      return;
    }
    // 终态只消费已经成立的表现事实，不推进物理时钟；不能让最后一个击杀永远停在队列。
    if (this.deathTakeovers.size > 0 && this.session.outcome !== 'running') binding.runtime.tick(0);
    this.fractureRenderer?.sync(binding.runtime, binding.backend());
    for (const [key, takeover] of this.deathTakeovers) {
      if (takeover.binding !== binding) { this.deathTakeovers.delete(key); continue; }
      const active = binding.runtime.active.filter(c => c.eventKey === key);
      if (binding.runtime.stats.queuedEvents > 0 && active.length === 0) continue;
      const batches = this.fractureRenderer?.dynamicBatches.filter(b => active.some(c => b.vertices === c.bakedVertices)) ?? [];
      let failure = active.length !== takeover.count ? '物理接管失败或容量不足' : this.fractureRenderer?.error ?? null;
      if (failure === null && batches.length === 0) continue; // 原纹理/网格仍在异步装配
      if (failure === null && new Set(batches.map(b => b.meshId)).size !== takeover.count) continue;
      if (failure === null) {
        const state = this.renderer.core.dynamicBatchState(batches);
        if (state === 'pending') continue;
        if (state === 'failed') failure = this.renderer.core.dynamicError ?? 'GPU接管失败';
      }
      if (failure !== null) {
        binding.runtime.cancel(key);
        if (takeover.request >= this.deathDiagnosticRequest) {
          this.deathDiagnosticRequest = takeover.request;
          this.lastDestructibleError = takeover.label + '：死亡碎裂 ' + failure + '（保留原死亡表现）';
        }
        this.fractureRenderer?.sync(binding.runtime, binding.backend());
      } else {
        this.bridge.suppressDeath(takeover.identity);
        if (this.lastDestructibleError?.startsWith(takeover.label + '：')) this.lastDestructibleError = null;
        this.bridge.refresh();
      }
      this.deathTakeovers.delete(key);
    }
    // 每次姿态有唯一几何，退役后无法供下一次复用；按原GPU owner释放不再绘制的块。
    this.renderer.core.releaseDynamicMeshesWithPrefix?.('fracture:',new Set(this.fractureBatches.map(b=>b.meshId)));
  }

  /** 碎片绑定只读视图（调试/验收观察；Stop 后为 null）。 */
  get fracture(): (FracturePlayBinding & { onFixedTick(dtSec: number): void }) | null {
    return this.fractureBinding;
  }

  /**
   * 释放当前碎片绑定（不发会话账目；Stop 由登记的回调统一处理）。
   * 走 binding 的完整释放链：退役活动块/归还租约/清队列/标记 disposed，再销毁 World。
   * 只销毁 session 会把活动租约与排队请求留在旧代里（曾经的真实缺陷）。
   */
  private disposeFracture(): void {
    const b = this.fractureBinding;
    this.fractureBinding = null;
    if (b !== null) b.dispose();
  }

  /**
   * 装配/换绑碎片运行时。会话账目只登记一次：回调永远释放当时的 fractureBinding，
   * 因此 reset 后的新绑定同样会被 Stop 释放，且账目项数不随重跑增长。
   */
  private createFractureBinding(graph: SceneGraph): FracturePlayBinding & { onFixedTick(dtSec: number): void } {
    if (!this.fractureRegistered) {
      this.fractureRegistered = true;
      this.session.registerResource('fracture-runtime', () => {
        this.disposeFracture();
      });
    }
    return attachFixedTick(bindFractureToPlay(
      { fixedStepSec: this.session.fixedStep, registerResource: () => { /* 由上面的单一项统一登记 */ } },
      { initialScene: graph, onCompanionVfx: (companion, event) => this.vfx.playFractureCompanion(this.session, companion, event) },
    ));
  }

  /** reset 换绑：先释放旧代，再按当前作者场景重建（不新增账目项）。 */
  private rebuildFractureBinding(): void {
    this.disposeFracture();
    // Reset/换绑：让重置之前挂起的网格读取失效，不能写回新代的渲染缓存。
    this.fractureRenderer?.beginGeneration();
    // CPU 缓存已换代；core 的 fracture GPU mesh 也按前缀释放，下一次 sync 必须重新上传
    // 当前资产字节，不能复用同路径的旧 vbuf。
    this.renderer.core.releaseDynamicMeshesWithPrefix?.('fracture:');
    const doc = this.renderer.getDocument();
    if (doc === null) return;
    const graph = SceneGraph.fromDocument(doc);
    graph.updateWorldTransforms();
    this.fractureBinding = this.createFractureBinding(graph);
    // reset 后 NavigationGates 已恢复到 initialOpen 姿态；新 binding 的首次镜像仍来自
    // 作者文档，必须在 ready 后立刻对齐，不能等到下一次 update/step。
      const binding = this.fractureBinding;
      void binding.ready.then((ok) => {
        if (this.fractureBinding !== binding) return;
      if (ok) this.syncGateMirrors();
    });
  }

  /**
   * 生产激活入口：按碎裂事件读取 profile/资产、走正式准入，再交给碎片运行时播放。
   * WU-06/07 的伤害/死亡策略从这里喂事件；Preview 走同一 prepare 函数。
   */
  async spawnFracture(event: FractureEvent, preparation?: FracturePreparation): Promise<FracturePlayResult | { accepted: false; rejection: { reason: string; detail: string; eventKey: string }; activationGen: number }> {
    const binding = this.fractureBinding;
    if (binding?.failure) {
      const {stage, detail} = binding.failure;
      return { accepted: false, rejection: { reason: stage, detail, eventKey: '' }, activationGen: 0 };
    }
    if (binding === null || binding.backend() === null) {
      return { accepted: false, rejection: { reason: 'not-ready', detail: '碎片运行时未就绪', eventKey: '' }, activationGen: 0 };
    }
    const prepared = await prepareFractureActivation(event, {
      io: this.fractureIO,
      ...(preparation && {preparation}),
      resolveConvexPoints: createGlbConvexResolver(),
    });
    if (!prepared.ok) {
      return {
        accepted: false,
        rejection: { reason: prepared.failure.stage, detail: prepared.failure.detail, eventKey: '' },
        activationGen: 0,
      };
    }
    // IO 是异步的：读取期间可能发生 Stop/Reset/换场景。await 之后必须重新核对
    // 当前代，不能拿捕获的旧 binding 直接 play（否则要么复活旧代，要么抛未预期异常）。
    if (this.fractureBinding !== binding || binding.backend() === null) {
      return {
        accepted: false,
        rejection: {
          reason: 'session-closed',
          detail: '碎片资产读取期间会话已结束或换绑，本次激活作废（可重试）',
          eventKey: '',
        },
        activationGen: 0,
      };
    }
    try {
      return binding.runtime.play(prepared.activation);
    } catch (e) {
      return {
        accepted: false,
        rejection: { reason: 'runtime-unavailable', detail: String(e), eventKey: '' },
        activationGen: 0,
      };
    }
  }

  /** 单步。只在暂停下有效（语义由 PlaySession 保证） */
  step(): void {
    if (this.preparingMobileDebris || this.preparingFractureVfx) return;
    this.npcParts?.checkDraws();
    const tick = this.session.tick;
    this.session.stepOnce();
    if (this.session.tick !== tick) this.actorTransforms.clear();
    this.consumeDestructibleEvents();
    this.consumeDeathFractures();
    // 只在暂停态实际推进时驱动碎片（非暂停下 stepOnce 为空操作，不重复 tick）。
    if (this.session.state === 'paused' && this.session.outcome === 'running') {
      this.syncGateMirrors();
      this.fractureBinding?.onFixedTick(this.session.fixedStep);
    }
    this.syncGates();
    this.decals?.sync(this.session.runtime);
    this.sharedMotions?.sync(this.session.runtime);
    const weight = this.interpolationWeight();
    this.syncActorPresentation(weight);
    this.bodyIk?.sync(this.session.runtime, true, this.presentedPlayer);
    this.syncFractureBatches();
    this.optionsWeapons?.sync(this.session.runtime, this.presentedPlayer?.yaw);
    this.bridge.refresh(weight);
    this.vfx.update(this.session);
    this.notify();
  }

  /** 同种子重跑 */
  reset(): void {
    // 碎片绑定按 Play 代数隔离：重跑先释放旧代（session 仍活着，Stop 账目不会替你收），
    // 再按当前场景重建，避免旧代碎片跨重跑残留。
    if (this.useMobileDebris) this.mobileDebris?.reset();
    else this.rebuildFractureBinding();
    this.session.reset();
    this.actorTransforms.clear();
    this.startNpcParts();
    this.restoreBrokenNodes();
    this.decals?.start(this.session.runtime);
    this.syncGates();
    this.sharedMotions?.sync(this.session.runtime);
    this.syncActorPresentation(1);
    this.bodyIk?.sync(this.session.runtime, false, this.presentedPlayer);
    this.optionsWeapons?.sync(this.session.runtime, this.presentedPlayer?.yaw);
    this.bridge.refresh(1);
    this.vfx.start(this.session,this.renderer.getDocument()??undefined);this.prepareFractureVfx();this.vfx.update(this.session);
    this.notify();
  }

  /**
   * 退出 Play 并恢复作者状态。
   *
   * 顺序很关键：**先恢复场景，再断会话**。反过来做的话，恢复期间画面上还挂着
   * 上一帧的动态实例，会闪一下"僵尸还在但关卡回到编辑态"的鬼影。
   */
  stop(): void {
    this.optionsWeapons?.stop();
    this.bodyIk?.stop();
    this.sharedMotions?.stop();
    this.playerPresentation?.detach();
    if (this.snap !== null) {
      const res = this.renderer.restoreAuthorState(this.snap);
      if (res.mismatched) {
        console.warn(
          `[play] Stop 时物体数与快照不一致（快照 ${this.snap.count}，当前 ${res.restored} 起），` +
            'Play 期间发生过增删 —— 已按索引逐个恢复，请检查是否张冠李戴',
        );
      }
      this.snap = null;
    }
    this.brokenNodes.clear();
    this.brokenMirrorsDirty = false;
    this.readyRetryBinding = null;
    this.pendingDestructibleEvents = [];
    this.lastDestructibleError = null;
    this.deathFractureCursor = 0;
    this.deathTakeovers.clear();
    // 先还原相机，再断会话：反过来做的话，恢复期间画面还挂着游戏机位，
    // 会闪一下"关卡回到编辑态但视角还在游戏里"的鬼影。
    this.playCamera?.detach();
    this.session.stop();
    this.actorTransforms.clear();
    this.playerShown = false;
    this.fractureBinding = null;
    this.fractureRegistered = false;
    this.fractureRenderer = null;
    this.bridge.attach(null);
    this.notify();
  }

  /** 每帧调用：推进固定步 → 同步实例数据 → 跟随相机。返回本帧走的步数 */
  update(dt: number): number {
    if (this.preparingMobileDebris || this.preparingFractureVfx) return 0;
    this.npcParts?.checkDraws();
    const tick = this.session.tick;
    const outcome = this.session.outcome;
    const n = this.session.advance(dt, this.afterActorTick, this.beforeActorTick);
    this.consumeDestructibleEvents();
    this.consumeDeathFractures();
    if (n > 0) {
      // R3：真实固定步驱动碎片物理（渲染频率不反推物理时钟）。
      // 终态（game-over / floor-clear）时 PlaySession 仍可能返回步数，但世界已冻结：
      // 碎片必须跟随冻结，不能继续模拟（装饰物不该在结算画面里继续动）。
      if (this.session.outcome === 'running') {
        // 门等运行期 collider 的权威姿态先落到碎片镜像，再驱动本帧碎片 tick；
        // 反序会让每个碎片 tick 都用上一帧的门位置（catch-up 时连续用旧位置）。
        this.syncGateMirrors();
        for (let i = 0; i < n; i++) this.fractureBinding?.onFixedTick(this.session.fixedStep);
      }
      this.syncGates();
      this.decals?.sync(this.session.runtime);
    }
    const weight = this.interpolationWeight();
    const relocated = this.session.runtime?.playerTransformRevision !== this.playerRevision;
    const stepped = tick !== this.session.tick;
    if (stepped || outcome !== this.session.outcome) this.bridge.refresh(weight);
    else this.bridge.present(weight, relocated);
    if (this.session.runtime && (stepped || relocated || weight !== this.actorWeight)) this.syncActorPresentation(weight);
    if (n > 0) this.syncFractureBatches();
    if (n === 0 && (this.useMobileDebris || this.deathTakeovers.size > 0)) this.syncFractureBatches();
    if (this.session.state === 'playing') this.bodyIk?.sync(this.session.runtime, false, this.presentedPlayer);
    this.vfx.update(this.session);
    // 暂停只重建同一相位的装配请求；异步资产就绪与持握草稿预览不推进模拟/动画时钟。
    if (this.session.state !== 'stopped') this.optionsWeapons?.sync(this.session.runtime, this.presentedPlayer?.yaw);
    return n;
  }

  private interpolationWeight(): number {
    const runtime = this.session.runtime;
    return runtime && this.session.outcome === 'running' && this.actorTransforms.hasSegment(runtime)
      ? this.session.presentationOffset / this.session.fixedStep : 1;
  }

  private syncActorPresentation(weight: number, follow = true): void {
    const rt = this.session.runtime;
    const p = rt?.player() ?? null;
    this.actorWeight = weight;
    this.playerRevision = rt?.playerTransformRevision ?? -1;
    this.playerShown = !!(rt && p && p.hp > 0 && this.actorTransforms.write(rt, p.id, p.generation, weight, this.playerTransform));
    const pose = this.presentedPlayer;
    this.playerPresentation?.sync(p, this.bodyIk?.locomotion(p?.sourceNodeId ?? '') ?? false, pose, rt?.tick, weight);
    this.sharedMotions?.present(weight);
    if (follow && pose && this.playCamera?.active) {
      this.playCamera.update({ x: pose.x, y: pose.y, z: pose.z, yaw: characterYaw(pose.yaw) });
    }
  }

  private notify(): void {
    this.onStateChange?.();
  }
  private syncGates():void {
    const rt=this.session.runtime;
    syncGatePresentation(rt,id=>{const i=this.renderer.findObjectIndexByNodeId(id);return i===null?null:this.renderer.state.objects[i]??null;});
    this.syncGateMirrors();
  }
  /** 只把门的权威运行姿态同步进碎片静态镜像（不碰渲染表现）。 */
  private syncGateMirrors():void {
    const rt=this.session.runtime;
    // 门的权威运行姿态同时要进碎片静态镜像：只同步渲染对象会让碎片后端
    // 继续留在作者文档的初始位置，出现「门已升起、碎片仍被旧位置挡住」。
    this.fractureBinding?.syncRuntimePoses(rt?.gateSnapshot()??[]);
  }
}
