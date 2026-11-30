import { MOBILE_DEBRIS_BUDGET, validateAssetMeta, type AssetMeta, type ColliderComponent, type SceneDocument, type SceneGraph } from '@aether/scene';
import { colliderWorldAabb } from '@aether/zombie-game';
import { readAcceptedFractureProfile, type FractureAssetIO, type FractureEvent, type FractureProfileRef } from '@aether/runtime';
import type { RendererCore } from '@aether/render';
import type { FractureRenderPose, PlayFractureRenderer } from './fracture-renderer';

/** 与触控 HUD 适配独立：触屏笔记本仍走桌面；iPad 桌面 UA 由触点数补足。 */
export function usesMobileDebris(device: { userAgent: string; maxTouchPoints: number }): boolean {
  return /Android|iPhone|iPad|iPod/i.test(device.userAgent)
    || (/Macintosh/i.test(device.userAgent) && device.maxTouchPoints > 1);
}

const keyOf = (ref: FractureProfileRef) => JSON.stringify([ref.guid, ref.path]);
const MAX_SETS = 16;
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

/** Play 范围内一次预载，破坏时只增加一行静态实例，无运行时轨迹、等待或回退物理。 */
export class MobileDebris {
  private readonly profiles = new Map<string, { path: string | null; error?: string }>();
  private readonly floors = new Map<string, number>();
  private readonly active: FractureRenderPose[] = [];
  private disposed = false;
  private pending = 0;
  private readonly preloadAbort = new AbortController();

  constructor(private readonly renderer: PlayFractureRenderer, private readonly io: FractureAssetIO,
    private readonly core: Pick<RendererCore, 'preloadStaticDynamicBatch' | 'releaseDynamicOwner' | 'dynamicError'>) {}

  get stats() {
    return { pending: this.pending, ready: [...this.profiles.values()].filter(v => v.path !== null).length, active: this.active.length };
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
    const meshes = new Map<string, string>();
    try {
      for (const [key, ref] of refs) {
        if (this.disposed) return;
        try {
          const admitted = await readAcceptedFractureProfile(ref, io);
          if (this.disposed) return;
          if (!admitted.ok) throw new Error(admitted.failure.detail);
          const asset = admitted.profile.mobileDebris;
          if (!asset) { this.profiles.set(key, { path: null }); continue; }
          const meshKey = keyOf(asset);
          if (!meshes.has(meshKey)) {
            if (meshes.size >= MAX_SETS) throw new Error('移动废片预载预算已满');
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
            const batch = decoded ? this.renderer.prepareDebris(asset.path) : null;
            if (!batch) throw new Error(this.renderer.error ?? '移动废片无法生成绘制批次');
            let uploaded: boolean;
            try {
              uploaded = await abortable(signal, () => this.core.preloadStaticDynamicBatch(batch, MAX_SETS));
            } catch (e) {
              if (!this.disposed) this.core.releaseDynamicOwner(batch.meshId);
              throw e;
            }
            if (!uploaded) throw new Error(this.core.dynamicError ?? '移动废片 GPU 预载失败');
            meshes.set(meshKey, asset.path);
          }
          this.profiles.set(key, { path: meshes.get(meshKey)! });
        } catch (e) {
          if (this.disposed) return;
          const error = e instanceof Error ? e.message : String(e);
          this.profiles.set(key, { path: null, error });
          console.warn('[fracture] ' + ref.path + '：' + error);
        } finally {
          if (!this.disposed) this.pending--;
        }
      }
    } finally { clearTimeout(deadline); }
  }

  /** 已完成的破坏事实只消费一次。失败不恢复完整物件，也不会事后补播。 */
  show(event: FractureEvent): string | null {
    if (this.disposed || event.target.kind !== 'scene-object') return null;
    const profile = this.profiles.get(keyOf(event.profile));
    if (!profile) return '移动废片未就绪';
    if (!profile.path) return profile.error ?? null;
    const floor = this.floors.get(event.target.nodeId);
    const [x, y, z, w] = event.rotation;
    const [sx, sy, sz] = event.scale;
    if (floor === undefined || !Number.isFinite(floor) || !event.position.every(Number.isFinite)
      || ![sx, sy, sz].every(v => Number.isFinite(v) && v > 0) || Math.abs(sx-sy)>1e-4 || Math.abs(sx-sz)>1e-4
      || Math.abs(x)>1e-4 || Math.abs(z)>1e-4 || Math.abs(Math.hypot(x,y,z,w)-1)>1e-4)
      return '移动废片只支持直立且等比缩放的对象';
    if (this.active.length >= MAX_SETS) this.active.shift();
    this.active.push({ path: profile.path, position: [event.position[0], floor, event.position[2]], rotation: event.rotation, scale: sx });
    this.renderer.syncPoses(this.active, false);
    return null;
  }

  reset(): void {
    this.active.length = 0;
    this.renderer.syncPoses(this.active, false);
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
