import { MOBILE_DEBRIS_BUDGET, VERTEX_FLOATS, validateAssetMeta, type AssetMeta, type ColliderComponent, type MobileFractureMotion, type SceneDocument, type SceneGraph } from '@aether/scene';
import { colliderWorldAabb } from '@aether/zombie-game';
import { readAcceptedFractureProfile, type FractureAssetIO, type FractureEvent, type FractureProfileRef } from '@aether/runtime';
import { quatMul } from '@aether/core';
import { sampleTrack, type CoreDynamicBatch, type RendererCore } from '@aether/render';
import { basisFromQuat, type FractureRenderPose, type PlayFractureRenderer } from './fracture-renderer';
import type { SceneObject } from '../renderer';

/** 与触控 HUD 适配独立：触屏笔记本仍走桌面；iPad 桌面 UA 由触点数补足。 */
export function usesMobileDebris(device: { userAgent: string; maxTouchPoints: number }): boolean {
  return /Android|iPhone|iPad|iPod/i.test(device.userAgent)
    || (/Macintosh/i.test(device.userAgent) && device.maxTouchPoints > 1);
}

const keyOf = (ref: FractureProfileRef) => JSON.stringify([ref.guid, ref.path]);
const MAX_SETS = 16;
const MAX_ASSETS = 4;
const PRELOAD_TIMEOUT_MS = 5000;

/** 包装注入 IO：即使测试或别的宿主不响应 signal，Play 等待也会按时结束。 */
async function abortable<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    return await Promise.race([new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    }), read()]);
  } finally { signal.removeEventListener('abort', abort); }
}

type ReadyMotion = { path: string; motion: MobileFractureMotion; launchBottom: number; settledBottoms: number[] };
type IntactMesh = Pick<SceneObject, 'loadedAssetPath' | 'pos' | 'scale' | 'localMin' | 'bob' | 'skinState'>;
type PlayingMotion = ReadyMotion & { start: number; origin: readonly [number,number,number]; yaw: FractureEvent['rotation']; scale: number };

/** 预载时从实际索引范围读几何。默认节点平移已并入顶点，旋转前须扣回 pivot。 */
function replayBottoms(batches: readonly CoreDynamicBatch[], motion: MobileFractureMotion) {
  let launchBottom = Infinity;
  const basis = new Float32Array(12);
  const settledBottoms = motion.pieces.map((p, i) => {
    const b = batches[i]!;
    const to = sampleTrack(p.translation, motion.duration).value as [number,number,number];
    const q = sampleTrack(p.rotation, motion.duration).value as [number,number,number,number];
    basisFromQuat(q, 1, basis, 0);
    let bottom = Infinity;
    const start = b.indexStart ?? 0, end = start + (b.indexCount ?? b.indices.length);
    for (let k = start; k < end; k++) {
      const v = b.indices[k]! * VERTEX_FLOATS;
      launchBottom = Math.min(launchBottom, b.vertices[v + 1]!);
      bottom = Math.min(bottom, to[1] + basis[1]! * (b.vertices[v]! - p.pivot[0])
        + basis[5]! * (b.vertices[v + 1]! - p.pivot[1]) + basis[9]! * (b.vertices[v + 2]! - p.pivot[2]));
    }
    return bottom;
  });
  if (![launchBottom, ...settledBottoms].every(Number.isFinite)) throw new Error('移动废片网格没有可用的首末帧底部');
  return { launchBottom, settledBottoms };
}

/** Play 只采样已烘焙的 TR 关键帧；不创建刚体或求解接触。 */
export class MobileDebris {
  private readonly profiles = new Map<string, { asset: ReadyMotion | null; sourcePath?: string; error?: string }>();
  private readonly floors = new Map<string, number>();
  private readonly active: PlayingMotion[] = [];
  private renderingDirty = false;
  private hasMotion = false;
  private lastSampleTick = -1;
  private disposed = false;
  private pending = 0;
  private readonly preloadAbort = new AbortController();

  constructor(private readonly renderer: PlayFractureRenderer, private readonly io: FractureAssetIO,
    private readonly core: Pick<RendererCore, 'preloadStaticDynamicBatch' | 'releaseDynamicOwner' | 'dynamicError'>) {}

  get stats() {
    return { pending: this.pending, ready: [...this.profiles.values()].filter(v => v.asset !== null).length, active: this.active.length };
  }

  get preparing(): boolean { return this.pending > 0; }

  async preload(doc: SceneDocument, graph: SceneGraph): Promise<void> {
    const refs = new Map<string, FractureProfileRef>();
    for (const node of doc.nodes) {
      if (!graph.isEffectivelyVisible(node.id)) continue;
      const destructible = node.components.find(c => c.kind === 'Destructible' && c.enabled);
      const collider = node.components.find((c): c is ColliderComponent => c.kind === 'Collider' && c.enabled && !c.isTrigger);
      if (destructible?.kind !== 'Destructible' || !collider) continue;
      this.floors.set(node.id, colliderWorldAabb(graph, node.id, collider.shape).minY);
      refs.set(keyOf(destructible.profile), destructible.profile);
    }
    this.pending = refs.size;
    if (refs.size === 0) return;
    const signal = this.preloadAbort.signal;
    const deadline = setTimeout(() => this.preloadAbort.abort(new Error('移动废片预载超时')), PRELOAD_TIMEOUT_MS);
    const io: FractureAssetIO = {
      readText: path => abortable(signal, () => this.io.readText(path, signal)),
      readBinary: path => abortable(signal, () => this.io.readBinary(path, signal)),
    };
    // 同一配方只处理一次；串行预读限制低端机的解析/上传峰值。
    const meshes = new Map<string, ReadyMotion>();
    try {
      for (const [key, ref] of refs) {
        if (this.disposed) return;
        try {
          const admitted = await readAcceptedFractureProfile(ref, io);
          if (this.disposed) return;
          if (!admitted.ok) throw new Error(admitted.failure.detail);
          const asset = admitted.profile.mobileDebris;
          if (!asset || admitted.profile.kind !== 'object') { this.profiles.set(key, { asset: null }); continue; }
          const meshKey = keyOf(asset);
          if (!meshes.has(meshKey)) {
            if (meshes.size >= MAX_ASSETS) throw new Error('移动爆炸动画预载预算已满');
            const meta = JSON.parse(await io.readText(asset.path + '.meta.json')) as AssetMeta;
            if (this.disposed) return;
            if (validateAssetMeta(meta).some(d => d.severity === 'error') || meta.guid !== asset.guid
              || meta.kind !== 'gltf' || meta.userData?.status === 'quarantined') throw new Error('移动废片 sidecar 无效或身份不匹配');
            const bytes = await io.readBinary(asset.path);
            if (this.disposed) return;
            if (bytes.byteLength > MOBILE_DEBRIS_BUDGET.bytes) throw new Error('移动废片超过 32 KiB');
            const digest = await abortable(signal, () => crypto.subtle.digest('SHA-256', bytes));
            if (this.disposed) return;
            const hash = 'sha256:' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
            if (hash !== meta.sourceHash) throw new Error('移动废片字节与 sidecar 不匹配');
            const decoded = await abortable(signal, () => this.renderer.preloadDebris(asset.path, bytes));
            if (this.disposed) return;
            if (!decoded) throw new Error(this.renderer.error ?? '移动爆炸动画无法解析');
            const batches = this.renderer.prepareDebris(asset.path, decoded);
            if (batches.length !== decoded.pieces.length) throw new Error('移动爆炸动画无法生成完整碎块批次');
            const bottoms = replayBottoms(batches, decoded);
            const acquired: string[] = [];
            try {
              for (const batch of batches) {
                acquired.push(batch.meshId);
                if (!await abortable(signal, () => this.core.preloadStaticDynamicBatch(batch, MAX_SETS)))
                  throw new Error(this.core.dynamicError ?? '移动爆炸动画 GPU 预载失败');
              }
            } catch (e) {
              if (!this.disposed) for(const id of acquired)this.core.releaseDynamicOwner(id);
              throw e;
            }
            meshes.set(meshKey, { path:asset.path, motion:decoded, ...bottoms });
          }
          this.profiles.set(key, { asset: meshes.get(meshKey)!, sourcePath: admitted.profile.source.model.path });
        } catch (e) {
          if (this.disposed) return;
          const error = e instanceof Error ? e.message : String(e);
          this.profiles.set(key, { asset: null, error });
          console.warn('[fracture] ' + ref.path + '：' + error);
        } finally {
          if (!this.disposed) this.pending--;
        }
      }
    } finally { clearTimeout(deadline); }
  }

  /** 已完成的破坏事实只消费一次。失败不恢复完整物件，也不会事后补播。 */
  show(event: FractureEvent, tick: number, intact: IntactMesh | undefined): string | null {
    if (this.disposed || event.target.kind !== 'scene-object') return null;
    const profile = this.profiles.get(keyOf(event.profile));
    if (!profile) return '移动废片未就绪';
    if (!profile.asset) return profile.error ?? null;
    const floor = this.floors.get(event.target.nodeId);
    const [x, y, z, w] = event.rotation;
    const [sx, sy, sz] = event.scale;
    if (floor === undefined || !Number.isFinite(floor) || !event.position.every(Number.isFinite) || !event.rotation.every(Number.isFinite)
      || ![sx, sy, sz].every(v => Number.isFinite(v) && v > 0) || Math.abs(sx-sy)>1e-4 || Math.abs(sx-sz)>1e-4
      || Math.abs(x)>1e-4 || Math.abs(z)>1e-4 || Math.abs(Math.hypot(x,y,z,w)-1)>1e-4)
      return '移动废片只支持直立且等比缩放的对象';
    if (!intact?.loadedAssetPath || intact.loadedAssetPath !== profile.sourcePath || intact.bob !== 0 || intact.skinState !== null
      || ![...intact.pos, intact.scale, intact.localMin[1]].every(Number.isFinite) || Math.abs(intact.scale-sx)>1e-4)
      return '移动废片缺少与配方匹配的原始静态网格';
    // 直接读渲染器当前 TRS 和已加载网格，避免 Play 首帧使用尚未刷新的 modelMatrix。
    // 原碰撞体底部仍是场景的支撑约定；只准入能从网格原位落回该平面的离线片段。
    const originY = intact.pos[1] + intact.localMin[1] * intact.scale - profile.asset.launchBottom * sx;
    if (profile.asset.settledBottoms.some(bottom => Math.abs(originY + bottom * sx - floor) > .02))
      return '移动废片烘焙落点与原碰撞体支撑高度不符';
    if (this.active.length >= MAX_SETS) this.active.shift();
    this.active.push({ ...profile.asset, start:tick, origin:[intact.pos[0],originY,intact.pos[2]], yaw:event.rotation, scale:sx });
    this.renderingDirty = true;
    return null;
  }

  sync(tick: number, stepSec: number): void {
    if (!this.renderingDirty && (!this.hasMotion || this.lastSampleTick === tick)) return;
    this.lastSampleTick = tick;
    this.renderingDirty = false;
    this.hasMotion = false;
    const poses: FractureRenderPose[] = [];
    for (const a of this.active) {
      const elapsed = Math.max(0, (tick-a.start)*stepSec);
      if (elapsed < a.motion.duration) this.hasMotion = true;
      const t=Math.min(elapsed,a.motion.duration), [ox,oy,oz]=a.origin, [,y,,w]=a.yaw;
      const cos=1-2*y*y, sin=2*y*w;
      for (const p of a.motion.pieces) {
        const [x,dy,z]=sampleTrack(p.translation,t).value as [number,number,number];
        const q=sampleTrack(p.rotation,t).value as [number,number,number,number];
        poses.push({path:a.path,piece:p.name,pivot:p.pivot,rotation:quatMul(a.yaw,q),scale:a.scale,
          position:[ox+(cos*x+sin*z)*a.scale,oy+dy*a.scale,oz+(cos*z-sin*x)*a.scale]});
      }
    }
    this.renderer.syncPoses(poses,false);
  }

  reset(): void {
    this.active.length = 0;
    this.hasMotion = this.renderingDirty = false;
    this.renderer.syncPoses([], false);
  }

  dispose(): void {
    this.disposed = true;
    this.preloadAbort.abort();
    this.pending = 0;
    this.profiles.clear();
    this.floors.clear();
    this.active.length = 0;
  }
}
