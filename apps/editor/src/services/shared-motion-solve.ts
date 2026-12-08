import type { AnimClip, AnimTrack, AssetMeta, PoseLayerPreset, SharedMotionClip, SkeletonData } from '@aether/scene';
import { RetargetSession } from './binding/retarget-session';
import { parseBvh } from './binding/bvh-parser';
import { buildSourceMotion } from './binding/motion-retarget/source-motion';
import { buildTargetRig } from './binding/motion-retarget/rig-calibration';
import type { RetargetDiagnostic, RetargetMetrics } from './binding/motion-retarget/contracts';

export interface ResolvedMotion {
  transitionSec?: number;
  key: string;
  clips: AnimClip[];
  states: Record<string, { loop: boolean; nominalSpeedMps?: number }>;
  /** Library pose-layer mask profiles; attached by resolve() and keyed with the solve fingerprint. */
  presets?: Record<string, PoseLayerPreset>;
  reports: { state: string; status: string; diagnostics: RetargetDiagnostic[]; metrics: RetargetMetrics | null }[];
}
export class SharedMotionError extends Error {
  constructor(readonly code: string, readonly detail: string) { super(`${code}: ${detail}`); }
}
const noWrites = {
  read: async () => ({ ok: false, json: null, error: 'Runtime uses supplied metadata' }),
  patch: async () => ({ ok: false, error: 'Runtime cannot write assets' }),
};

export interface MotionSolveInput {
  sk: SkeletonData;
  key: string;
  sources: { state: string; config: SharedMotionClip; text: string; sourceMeta: AssetMeta }[];
  meta: AssetMeta | null;
}

export interface MotionSolveRequest { id: number; input: MotionSolveInput }
export type MotionSolveReply = { id: number; solves: number } & (
  | { result: ResolvedMotion }
  | { error: { code: string | null; message: string } }
);

/** Worker 和无 Worker 的宿主共用完全相同的求解与烘焙逻辑。 */
export async function solveSharedMotion(
  { sk, key, sources, meta }: MotionSolveInput,
  stats: { solves: number },
  beforeClip?: () => Promise<void>,
): Promise<ResolvedMotion> {
  const clips: AnimClip[] = [], states: ResolvedMotion['states'] = {}, reports: ResolvedMotion['reports'] = [];
  for (const source of sources) {
    if (beforeClip) await beforeClip();
    const session = new RetargetSession(noWrites);
    const load = session.loadSourceBvh(source.text, source.state, { unitScale: 1, forceUpAxis: 1 });
    if (!load.ok) throw new SharedMotionError('MOTION_SOURCE', load.diagnostics.map(d => d.message).join('; '));
    if (source.sourceMeta.retarget?.calibration) {
      const cal = session.setSourceCalibration(source.sourceMeta.retarget.calibration);
      if (!cal.ok) throw new SharedMotionError('MOTION_SOURCE_CALIBRATION', cal.diagnostics.map(d => d.message).join('; '));
    }
    const target = session.setTarget({ skeleton: sk, name: 'runtime-target', assetKey: key });
    if (!target.ok) throw new SharedMotionError('MOTION_TARGET', target.diagnostics.map(d => d.message).join('; '));
    if (meta?.retarget?.calibration) {
      const cal = session.setTargetCalibration(meta.retarget.calibration);
      if (!cal.ok) throw new SharedMotionError('MOTION_TARGET_CALIBRATION', cal.diagnostics.map(d => d.message).join('; '));
    }
    session.updateRecipeSettings({ spaceMode: 'normalize-gait' });
    const outcome = session.solve(); stats.solves++;
    if (outcome.status === 'failed') throw new SharedMotionError('MOTION_SOLVE', outcome.diagnostics.map(d => `${d.code}: ${d.message}`).join('; '));
    const baked = session.bake();
    if (!baked.ok) throw new SharedMotionError('MOTION_BAKE', baked.message);
    // Local tracks already identify the real target nodes, including intermediate hierarchy.
    const tracks: AnimTrack[] = [];
    for (const t of baked.tracks) {
      const node = t.nodeIndex;
      const times = Float32Array.from(t.times);
      tracks.push({ node, path: 'rotation', times, values: Float32Array.from(t.rotations), stride: 4, interpolation: 'LINEAR' });
      if (t.translations) {
        const values = Float32Array.from(t.translations);
        if (source.config.rootPolicy === 'in-place' && t.bone === 'Hips') {
          // Retain vertical body motion; horizontal navigation remains owned by gameplay.
          for (let f = 0; f < times.length; f++) { values[f * 3] = values[0]!; values[f * 3 + 2] = values[2]!; }
        }
        tracks.push({ node, path: 'translation', times, values, stride: 3, interpolation: 'LINEAR' });
      }
    }
    if (!tracks.length) throw new SharedMotionError('MOTION_NO_TRACKS', source.state);
    let duration = tracks[0]!.times.at(-1) ?? 0;
    if (source.config.poseAtS !== undefined) {
      if (source.config.poseAtS > duration) throw new SharedMotionError('MOTION_POSE_RANGE', source.state);
      for (const track of tracks) {
        let f = 0;
        while (f + 1 < track.times.length && track.times[f + 1]! <= source.config.poseAtS) f++;
        const value = track.values.slice(f * track.stride, (f + 1) * track.stride);
        track.times = new Float32Array([0, 1]); track.values = new Float32Array(track.stride * 2);
        track.values.set(value); track.values.set(value, track.stride);
      }
      duration = 1;
    }
    clips.push({ name: source.state, duration, tracks });
    let nominalSpeedMps: number | undefined;
    if (source.config.nominalSpeedMps !== undefined) {
      const motion = buildSourceMotion(parseBvh(source.text), { unitScale: 1, forceUpAxis: 1 });
      const cal = source.sourceMeta.retarget?.calibration;
      const sourceHeight = cal?.pelvisHeightM ?? Math.max(.1, motion.worldPositions[motion.rootBone]![1]! - (cal?.supportPlane?.origin[1] ?? 0));
      const targetHeight = buildTargetRig({ skeleton: sk, calibration: meta?.retarget?.calibration ?? null }).rig.pelvisHeightM;
      nominalSpeedMps = source.config.nominalSpeedMps * targetHeight / sourceHeight;
    }
    states[source.state] = { loop: source.config.loop, ...(nominalSpeedMps === undefined ? {} : { nominalSpeedMps }) };
    reports.push({ state: source.state, status: outcome.status, diagnostics: [...target.diagnostics, ...outcome.diagnostics], metrics: outcome.metrics });
  }
  return { key, clips, states, reports };
}
