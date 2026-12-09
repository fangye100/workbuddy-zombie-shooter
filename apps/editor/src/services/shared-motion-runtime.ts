/** Runtime host adapter: shared BVH -> existing RetargetSession -> target-local clips.
 * Solves once per source/rig/calibration/recipe identity. Never writes target GLBs.
 * IO is injectable; this service owns CPU caches, while renderer owns GPU resources.
 */
import {
  retargetFingerprint, RETARGET_ALGORITHM_VERSION, validateAssetMeta,
  validateSharedMotionBinding, validateSharedMotionLibrary,
  DEFAULT_MOTION_TRANSITION_SEC,
  type AssetMeta, type SkeletonData,
  type SharedMotionBinding, type SharedMotionLibrary, type PoseLayerPreset,
} from '@aether/scene';
import { fileUrl } from '../asset-util';
import { SharedMotionError, type MotionSolveInput, type ResolvedMotion } from './shared-motion-solve';
import { SharedMotionSolver } from './shared-motion-worker-client';

export { SharedMotionError, type ResolvedMotion } from './shared-motion-solve';

type PreparedProfile = { sources: MotionSolveInput['sources']; fingerprint: string };

// Rejections are retryable; a late failure must not evict a newer read after beginLoad().
function memoRead<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const cached = cache.get(key);
  if (cached) return cached;
  const task = load();
  cache.set(key, task);
  void task.catch(() => { if (cache.get(key) === task) cache.delete(key); });
  return task;
}

export class SharedMotionRuntime {
  private reads = new Map<string, Promise<string>>();
  private libraries = new Map<string, Promise<SharedMotionLibrary>>();
  private profiles = new Map<string, Promise<PreparedProfile>>();
  private results = new Map<string, ResolvedMotion>();
  private pending = new Map<string, Promise<ResolvedMotion>>();
  private lifetime = new AbortController();
  readonly stats = { solves: 0, cacheHits: 0, failures: 0, workerResults: 0 };
  private readonly solver = new SharedMotionSolver(this.stats);
  constructor(private readonly read: (path: string) => Promise<string> = async path => {
    const r = await fetch(fileUrl(path), { cache: 'no-store' });
    if (!r.ok) throw new SharedMotionError(r.status === 404 ? 'MOTION_NOT_FOUND' : 'MOTION_IO', `${path}: HTTP ${r.status}`);
    return r.text();
  }) {}
  /** Re-read authoritative resources for a new Play; content-keyed solved clips remain reusable. */
  beginLoad(): void { this.reads.clear(); this.libraries.clear(); this.profiles = new Map(); }
  /** 创作保存成功后仅失效该资产元数据，动作求解缓存仍按内容身份复用。 */
  invalidateMeta(path:string):void { this.reads.delete(`${path}.meta.json`); this.profiles = new Map(); }
  /** Stop 取消尚在读取或求解的任务，按内容键保存已完成结果。 */
  cancelPending(): void {
    this.lifetime.abort();
    this.solver.stop(this.lifetime.signal.reason);
    this.pending.clear();
    this.lifetime = new AbortController();
  }
  clear(): void { this.cancelPending(); this.beginLoad(); this.results.clear(); }
  private text(path: string): Promise<string> {
    return memoRead(this.reads, path, () => this.read(path));
  }
  async assetMeta(path: string): Promise<AssetMeta | null> {
    // Legacy assets have no sidecar. A present but invalid configured binding must fail visibly.
    let text: string;
    try { text = await this.text(`${path}.meta.json`); } catch (error) {
      if (error instanceof SharedMotionError && error.code === 'MOTION_NOT_FOUND') return null;
      throw error;
    }
    const meta = JSON.parse(text) as AssetMeta;
    if (meta.sharedMotion || meta.bodyIk) {
      const errors = validateAssetMeta(meta).filter(d => d.severity === 'error');
      if (errors.length) throw new SharedMotionError('MOTION_META', errors.map(d => d.message).join('; '));
    }
    return meta;
  }
  private library(path: string): Promise<SharedMotionLibrary> {
    return memoRead(this.libraries, path, async () => {
      const library = JSON.parse(await this.text(path)) as SharedMotionLibrary;
      const errors = validateSharedMotionLibrary(library);
      if (errors.length) throw new SharedMotionError('MOTION_LIBRARY', errors.join('; '));
      return library;
    });
  }
  async libraryPresets(path: string): Promise<Record<string, PoseLayerPreset>> {
    return path ? (await this.library(path)).presets ?? {} : {};
  }
  async resolve(sk: SkeletonData, binding: SharedMotionBinding, meta: AssetMeta | null = null): Promise<ResolvedMotion> {
    const { signal } = this.lifetime;
    const bindingErrors = validateSharedMotionBinding(binding);
    if (bindingErrors.length) throw new SharedMotionError('MOTION_BINDING', bindingErrors.join('; '));
    const profiles = this.profiles;
    const library = await this.library(binding.library.path);
    signal.throwIfAborted();
    if (library.id !== binding.library.guid) throw new SharedMotionError('MOTION_IDENTITY', 'Library guid does not match binding');
    const profile = library.profiles[binding.profile];
    if (!profile || !profile[binding.defaultState]) throw new SharedMotionError('MOTION_PROFILE', `${binding.profile}.${binding.defaultState} is missing`);
    const presetName = binding.poseLayer?.preset;
    if (presetName && !library.presets?.[presetName]) throw new SharedMotionError('MOTION_PRESET', `Pose layer preset '${presetName}' is missing from library`);
    const profileKey = JSON.stringify([binding.library.path, binding.profile]);
    const prepared = await memoRead(profiles, profileKey, async () => {
      const sources = await Promise.all(Object.entries(profile).map(async ([state, id]) => {
        const config = library.clips[id]!;
        const [text, sourceMetaText] = await Promise.all([this.text(config.source.path), this.text(`${config.source.path}.meta.json`)]);
        const sourceMeta = JSON.parse(sourceMetaText) as AssetMeta;
        if (sourceMeta.guid !== config.source.guid) throw new SharedMotionError('MOTION_IDENTITY', `${id}: source guid mismatch`);
        const errors = validateAssetMeta(sourceMeta).filter(d => d.severity === 'error');
        if (errors.length) throw new SharedMotionError('MOTION_SOURCE_META', errors.map(d => d.message).join('; '));
        return { state, config, text, sourceMeta };
      }));
      const fingerprint = retargetFingerprint({ library, source: sources.map(s => [s.state, s.text, s.sourceMeta.retarget ?? null]) });
      return { sources, fingerprint };
    });
    signal.throwIfAborted();
    const key = retargetFingerprint({ algorithm: RETARGET_ALGORITHM_VERSION, libraryRef: binding.library, profile: binding.profile, content: prepared.fingerprint,
      target: { joints: sk.joints, names: sk.jointNames, parent: sk.parent, locals: sk.locals, roots: sk.roots,
        normalization: Array.from(sk.normalization), inverseBind: Array.from(sk.inverseBind) }, calibration: meta?.retarget?.calibration ?? null });
    const cached = this.results.get(key) ?? this.pending.get(key);
    const transitionSec = binding.transitionSec ?? DEFAULT_MOTION_TRANSITION_SEC;
    const present = (result: ResolvedMotion): ResolvedMotion => result.transitionSec === transitionSec ? result : { ...result, transitionSec };
    if (cached) { this.stats.cacheHits++; return present(await cached); }
    const task = this.solver.solve({ sk, key, sources: prepared.sources, meta }, signal).then(solved => {
      signal.throwIfAborted();
      const result = { ...solved, transitionSec: DEFAULT_MOTION_TRANSITION_SEC, presets: library.presets ?? {} };
      this.results.set(key, result);
      return result;
    });
    this.pending.set(key, task);
    try {
      return present(await task);
    } catch (error) {
      if (!signal.aborted) this.stats.failures++;
      throw error;
    } finally {
      if (this.pending.get(key) === task) this.pending.delete(key);
    }
  }
}
