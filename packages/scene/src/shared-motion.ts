/** Shared source motions and per-asset runtime retarget bindings. No generated tracks here. */
import type { AssetRef } from './document';

export const MOTION_LIBRARY_VERSION = 1;
export const DEFAULT_MOTION_TRANSITION_SEC = .2;
const MAX_POSE_LAYER_JOINTS = 64;
const uniqueJointNames = (a: unknown, required: boolean): boolean =>
  Array.isArray(a) && (!required || a.length > 0) && a.length <= MAX_POSE_LAYER_JOINTS &&
  a.every(n => typeof n === 'string' && n.trim().length > 0) && new Set(a).size === a.length;
/** Joint-weight overrides: normalized bone name -> [0,1]; applied inside the resolved subtree mask. */
function collectBoneWeights(v: unknown, label: string, errors: string[]): void {
  if (v === undefined) return;
  if (!record(v) || Array.isArray(v)) { errors.push(`${label} must be an object of joint weights`); return; }
  const joints = Object.entries(v);
  if (joints.length > MAX_POSE_LAYER_JOINTS) errors.push(`${label} allows at most ${MAX_POSE_LAYER_JOINTS} joints`);
  for (const [bone, weight] of joints) {
    if (!bone.trim()) errors.push(`${label} requires non-empty joint names`);
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1)
      errors.push(`${label} weight for '${bone || '(empty)'}' must be in [0,1]`);
  }
}
/** Named mask profile stored in the shared motion library. Subtree default weight 1; bones override per joint. */
export interface PoseLayerPreset {
  roots: string[];
  exclude?: string[];
  bones?: Record<string, number>;
}
export function validatePoseLayerPreset(v: unknown): string[] {
  if (!record(v)) return ['Pose preset must be an object'];
  const errors: string[] = [];
  if (!uniqueJointNames(v.roots, true) || (v.exclude !== undefined && !uniqueJointNames(v.exclude, false)))
    errors.push('Pose preset requires unique roots and excluded subtree names');
  collectBoneWeights(v.bones, 'Pose preset bones', errors);
  return errors;
}
/** Generic, opt-in skeletal region. Preset references a library mask profile and is mutually
 * exclusive with inline roots; binding-level exclude/bones override the preset; weight defaults to 1. */
export interface PoseLayerBinding {
  preset?: string;
  roots?: string[];
  exclude?: string[];
  /** Global strength multiplier in [0,1]; defaults to 1. */
  weight?: number;
  /** Normalized joint name -> [0,1] weight override for gradual masks. */
  bones?: Record<string, number>;
  transitionSec: number;
}
export function validatePoseLayerBinding(v: unknown): string[] {
  if (!record(v)) return ['Pose layer must be an object'];
  const errors: string[] = [];
  const hasPreset = v.preset !== undefined, hasRoots = v.roots !== undefined;
  if (hasPreset && (typeof v.preset !== 'string' || !v.preset.trim())) errors.push('Pose layer preset must be a non-empty name');
  if (hasPreset === hasRoots) errors.push('Pose layer requires exactly one of preset or roots');
  if (hasRoots && !uniqueJointNames(v.roots, true)) errors.push('Pose layer requires unique roots subtree names');
  if (v.exclude !== undefined && !uniqueJointNames(v.exclude, false)) errors.push('Pose layer requires unique excluded subtree names');
  if (v.weight !== undefined && (typeof v.weight !== 'number' || !Number.isFinite(v.weight) || v.weight < 0 || v.weight > 1))
    errors.push('Pose layer weight must be in [0,1]');
  collectBoneWeights(v.bones, 'Pose layer bones', errors);
  if (typeof v.transitionSec !== 'number' || !Number.isFinite(v.transitionSec) || v.transitionSec < 0 || v.transitionSec > 5)
    errors.push('Pose layer transitionSec must be in [0,5]');
  return errors;
}
export interface SharedMotionBinding {
  /** Absent preserves the legacy full-body selector; configured zero weight retains base playback. */
  poseLayer?: PoseLayerBinding;
  /** Pose transition duration in simulation seconds. Zero selects immediately. */
  transitionSec?: number;
  library: AssetRef;
  profile: string;
  defaultState: string;
  speed: number;
}
export interface SharedMotionClip {
  source: AssetRef;
  loop: boolean;
  rootPolicy: 'in-place' | 'trajectory';
  /** Optional authored gait speed, measured in source metres per second. */
  nominalSpeedMps?: number;
  /** A static ready pose sampled from an existing source, without duplicating that source. */
  poseAtS?: number;
}
export interface SharedMotionLibrary {
  schemaVersion: number;
  id: string;
  clips: Record<string, SharedMotionClip>;
  /** State name -> source clip id. Profiles may share the same source. */
  profiles: Record<string, Record<string, string>>;
  /** Named pose-layer mask profiles referenced by bindings via PoseLayerBinding.preset. */
  presets?: Record<string, PoseLayerPreset>;
}

function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function asset(v: unknown): boolean {
  return record(v) && typeof v.path === 'string' && v.path.startsWith('assets/') &&
    !v.path.split('/').includes('..') && !v.path.includes('\\') && typeof v.guid === 'string' && v.guid.length > 0;
}
export function validateSharedMotionBinding(v: unknown): string[] {
  if (!record(v)) return ['Shared motion binding must be an object'];
  const errors: string[] = [];
  if (!asset(v.library)) errors.push('Motion library requires an assets/ path and guid');
  if (typeof v.profile !== 'string' || !v.profile) errors.push('Motion profile is required');
  if (typeof v.defaultState !== 'string' || !v.defaultState) errors.push('Default motion state is required');
  if (typeof v.speed !== 'number' || !Number.isFinite(v.speed) || v.speed <= 0) errors.push('Motion speed must be positive');
  if (v.transitionSec !== undefined && (typeof v.transitionSec !== 'number' || !Number.isFinite(v.transitionSec) || v.transitionSec < 0 || v.transitionSec > 5)) errors.push('Motion transitionSec must be in [0,5] seconds');
  if (v.poseLayer !== undefined) errors.push(...validatePoseLayerBinding(v.poseLayer));
  return errors;
}
export function validateSharedMotionLibrary(v: unknown): string[] {
  if (!record(v)) return ['Motion library must be an object'];
  const errors: string[] = [];
  if (v.schemaVersion !== MOTION_LIBRARY_VERSION) errors.push('Unsupported motion library version');
  if (typeof v.id !== 'string' || !v.id) errors.push('Motion library id is required');
  if (!record(v.clips) || !Object.keys(v.clips).length) errors.push('Motion library has no clips');
  else for (const [id, c] of Object.entries(v.clips)) {
    if (!record(c) || !asset(c.source) || typeof c.loop !== 'boolean' ||
      (c.rootPolicy !== 'in-place' && c.rootPolicy !== 'trajectory')) errors.push(`Invalid clip ${id}`);
    else if (c.nominalSpeedMps !== undefined && (typeof c.nominalSpeedMps !== 'number' ||
      !Number.isFinite(c.nominalSpeedMps) || c.nominalSpeedMps <= 0)) errors.push(`Invalid gait speed ${id}`);
    else if (c.poseAtS !== undefined && (typeof c.poseAtS !== 'number' || !Number.isFinite(c.poseAtS) || c.poseAtS < 0)) errors.push(`Invalid pose sample ${id}`);
  }
  if (!record(v.profiles) || !Object.keys(v.profiles).length) errors.push('Motion library has no profiles');
  else for (const [id, profile] of Object.entries(v.profiles)) {
    if (!record(profile) || !Object.keys(profile).length) { errors.push(`Invalid profile ${id}`); continue; }
    for (const [state, clip] of Object.entries(profile)) if (typeof clip !== 'string' || !record(v.clips) || !v.clips[clip]) errors.push(`Unknown clip ${id}.${state}`);
  }
  if (v.presets !== undefined) {
    if (!record(v.presets) || !Object.keys(v.presets).length) errors.push('Motion library presets must be a non-empty object');
    else for (const [id, preset] of Object.entries(v.presets)) {
      if (!id.trim()) errors.push(`Invalid pose preset id '${id}'`);
      for (const error of validatePoseLayerPreset(preset)) errors.push(`Pose preset '${id}': ${error}`);
    }
  }
  return errors;
}
