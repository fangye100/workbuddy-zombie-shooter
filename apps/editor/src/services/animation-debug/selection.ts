import type { palettePlayerMotionChoice, sceneMotionChoice, SceneMotionInput } from '@aether/zombie-game/presentation/player-motion';
import { behaviorClipName } from '@aether/zombie-game/presentation/npc-motion';
import type { DebugDecision } from './contracts';

export function describeSceneChoice(i: SceneMotionInput, choice: ReturnType<typeof sceneMotionChoice>): DebugDecision {
  const has = (name: string): boolean => !!i.states[name];
  const { requested, state, stamp, weaponClip, candidates, legacyShoot, locomotion } = choice;
  const weapon = i.weapon;
  return { requested, actual: state, source: weaponClip ? 'weapon' : legacyShoot ? 'legacy-fire' : 'locomotion',
    fallback: state !== requested ? `${requested} → ${state}` : null, actionStamp: stamp, rules: [
      { id: 'weapon', label: '武器动作（最高自动优先级）', matched: candidates.length > 0, selected: weaponClip !== undefined,
        reason: weapon ? `action=${weapon.action}; ${candidates.map(s => `${s}:${has(s) ? '有片' : '缺片'}`).join(' → ') || (i.keepGait && weapon.action === 'fire' ? '有效瞄准 IK 保留步态' : '动作 idle')}` : '无武器动作系统' },
      { id: 'legacy-fire', label: '旧开火输入', matched: !!i.firing, selected: legacyShoot,
        reason: weapon ? '武器系统已接管，输入本身不触发动画' : i.keepGait ? '有效瞄准 IK 保留步态' : `shoot=${has('shoot')}` },
      { id: 'run', label: '跑步 speed > 2.5', matched: i.speed > 2.5 && has('run'), selected: !weaponClip && !legacyShoot && locomotion === 'run', reason: `${i.speed.toFixed(3)} m/s; run=${has('run')}` },
      { id: 'walk', label: '行走 speed > 0.05', matched: i.speed > .05, selected: !weaponClip && !legacyShoot && locomotion === 'walk', reason: `${i.speed.toFixed(3)} m/s; walk=${has('walk')}` },
      { id: 'idle', label: '静止', matched: i.speed <= .05, selected: !weaponClip && !legacyShoot && locomotion === 'idle', reason: `${i.speed.toFixed(3)} m/s` },
    ] };
}

export function describePaletteChoice(clips: readonly { name: string }[], behavior: number, clipIndex: number,
  weapon: ReturnType<typeof palettePlayerMotionChoice> | undefined): DebugDecision {
  const behaviorName = behaviorClipName(behavior);
  const candidates = weapon?.candidates ?? [];
  const weaponSelected = (weapon?.weaponIndex ?? -1) >= 0;
  const requested = candidates[0] ?? behaviorName, actual = clips[clipIndex]?.name ?? 'bind pose';
  const usedClipZero = clipIndex === 0 && !weaponSelected && actual !== behaviorName && !(behavior === 4 && actual === 'idle');
  return { requested, actual, source: weaponSelected ? 'weapon' : 'behavior',
    fallback: actual !== requested ? `${requested} → ${actual}${usedClipZero ? ' (clip 0)' : ''}` : null,
    actionStamp: weapon?.stamp ?? '', rules: [
      { id: 'weapon', label: '武器片段、动作别名、显式回退', matched: candidates.length > 0, selected: weaponSelected,
        reason: candidates.length ? candidates.map(name => `${name}:${clips.some(c => c.name === name) ? '有片' : '缺片'}`).join(' → ') : 'NPC / 无活动武器动作' },
      { id: 'behavior', label: '行为映射', matched: true, selected: !weaponSelected,
        reason: `behavior=${behavior}; requested=${behaviorName}; 缺片回 clip 0，空库回 bind pose` },
    ] };
}
