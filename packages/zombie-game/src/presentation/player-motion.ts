/** Player presentation policy: locomotion and accepted weapon actions have separate outputs. */
import type { WeaponAnimation, WeaponSystem } from '@aether/runtime';
import type { Vec3 } from '@aether/core';
import type { RuntimeSession } from '../session';

/** Adapt arena phase to the existing clip sampler; the weapon state stays untouched. */
export function playerAction(runtime: RuntimeSession): WeaponAnimation | undefined {
  const skill = runtime.arena?.animation(runtime.tick);
  return skill ? { action: 'fire', weaponId: 'arena-' + skill.move, clip: skill.motion, fallback: 'attack',
    phase: skill.phase, startTick: skill.startTick } : runtime.weapons?.animation;
}

function weaponClipCandidates(weapon: WeaponAnimation): string[] {
  return [weapon.clip, weapon.action === 'fire' ? 'shoot' : weapon.action, weapon.fallback];
}

function weaponActionStamp(runId: number, weapon: WeaponAnimation): string {
  return `${runId}:${weapon.weaponId}:${weapon.action}:${weapon.startTick}`;
}

function fullBodyWeaponChoice(weapon: PlayerMotionInput['weapon'], runId: number, has: (name: string) => boolean, keepGait = false) {
  const active = weapon && weapon.action !== 'idle';
  const candidates = active && !(weapon.action === 'fire' && keepGait) ? weaponClipCandidates(weapon) : [];
  const weaponClip = candidates.find(has);
  return { candidates, weaponClip, stamp: active ? weaponActionStamp(runId, weapon) : '',
    phase: weaponClip && weapon ? weapon.phase : null };
}

export interface PlayerMotionInput {
  states: Record<string, unknown>;
  defaultState: string;
  speed: number;
  locomotionState?: string;
  weapon: WeaponAnimation | null | undefined;
  runId: number;
}

export interface SceneMotionInput extends PlayerMotionInput {
  keepGait: boolean;
  firing: boolean;
}

/** Full-body playback for a scene skeleton without an authored region layer. */
export function sceneMotionChoice(i: SceneMotionInput) {
  const has = (name: string): boolean => !!i.states[name];
  const weapon = fullBodyWeaponChoice(i.weapon, i.runId, has, i.keepGait);
  const legacyShoot = !i.weapon && i.firing && !i.keepGait && has('shoot');
  const locomotion = i.speed > .05 && i.locomotionState && has(i.locomotionState) ? i.locomotionState
    : i.speed > 2.5 && has('run') ? 'run' : i.speed > .05 ? 'walk' : 'idle';
  const desired = weapon.weaponClip ?? (legacyShoot ? 'shoot' : locomotion);
  return { ...weapon, state: has(desired) ? desired : i.defaultState, requested: weapon.candidates[0] ?? desired, legacyShoot, locomotion };
}

/** A palette samples the same weapon candidates and otherwise uses its existing behavior clip. */
export function palettePlayerMotionChoice(clips: readonly { name: string }[], weapon: WeaponAnimation, runId: number, behaviorIndex: number) {
  const choice = fullBodyWeaponChoice(weapon, runId, name => clips.some(c => c.name === name));
  const weaponIndex = choice.weaponClip ? clips.findIndex(c => c.name === choice.weaponClip) : -1;
  return { ...choice, weaponIndex, index: weaponIndex >= 0 ? weaponIndex : behaviorIndex };
}

export function playerMotionChoice(i: PlayerMotionInput) {
  const has = (state: string): boolean => !!i.states[state];
  const moving = i.speed > .05;
  const candidates = moving ? [i.locomotionState ?? '', ...(i.speed > 2.5 ? ['run'] : []), 'walk', i.defaultState] : ['idle', i.defaultState];
  const base = candidates.find(has) ?? i.defaultState;
  const w = i.weapon, active = !!w && w.action !== 'idle';
  const requested = w?.clip || 'ready';
  const isLocomotion = (name: string): boolean => ['idle','walk','run','jump',i.defaultState].includes(name) || name.startsWith('walk_');
  const actionCandidates = (active ? weaponClipCandidates(w) : [requested, 'ready']).filter(s => !isLocomotion(s));
  const actual = actionCandidates.find(has) ?? (has('ready') ? 'ready' : null);
  const missing = active ? !actionCandidates.some(has) : !!w && requested !== 'ready' && (!has(requested) || isLocomotion(requested));
  return { base, upper: actual, requested, action: w?.action ?? 'idle', phase: active ? w.phase : null,
    stamp: active ? weaponActionStamp(i.runId, w) : '',
    fallback: actual !== requested ? `${requested} → ${actual ?? 'base only'}` : null,
    diagnostics: missing ? [`WEAPON_CLIP_MISSING: ${requested}; base ${base} retained; procedural pose available only with configured IK`] : [] };
}
/** Maps authoritative weapon markers/recoil/switch phase into world-space hand goals.
 * Forward follows the same atan2(z,x) convention as combat and the held-weapon overlay. */
export function weaponHandGoals(pose: WeaponSystem['poseIntent'], position: Vec3, yaw: number): { right: Vec3; left: Vec3 } {
  const phase = Math.max(0, Math.min(1, pose.phase));
  const lowered = pose.action === 'unequip' ? phase : pose.action === 'equip' ? 1 - phase : 0;
  const project = (v: Vec3): Vec3 => {
    const pitch = pose.recoil.pitchDeg * Math.PI / 180;
    const x = v[0] + pose.recoil.translation[0], y = v[1] + Math.sin(pitch) * v[0] - lowered * .25;
    return [position[0] + Math.cos(yaw) * x - Math.sin(yaw) * v[2], position[1] + y, position[2] + Math.sin(yaw) * x + Math.cos(yaw) * v[2]];
  };
  const left = pose.reload.leftHandTarget as 'magazine' | 'chamber' | 'supportGrip';
  return { right: project(pose.markers.primaryGrip.position), left: project(pose.markers[left].position) };
}
