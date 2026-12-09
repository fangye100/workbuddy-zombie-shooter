import type { Vec3 } from '@aether/scene';
import type { ScriptDesc } from '@aether/runtime';

export const SURVIVAL_WAVES = 'survival-waves';

/** 玩家周围的作者入口选择，节奏仍由既有房间波次调度器持有。 */
export interface SurvivalWaveConfig {
  batchSize: number;
  minDistanceM: number;
  maxDistanceM: number;
  burstWaves: number;
  restSec: number;
}

export function readSurvivalWaves(script: ScriptDesc): SurvivalWaveConfig {
  const fields = [
    ['batchSize', 1, 1000, true], ['minDistanceM', 0, 256, false],
    ['maxDistanceM', 1, 256, false], ['burstWaves', 1, 60, true], ['restSec', 0, 60, false],
  ] as const;
  for (const [key, min, max, integer] of fields) {
    const value = script.params[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max
      || (integer && !Number.isInteger(value))) throw new Error(script.nodeId + ' 的 ' + key + ' 配置无效');
  }
  const config = { ...script.params } as unknown as SurvivalWaveConfig;
  if (config.minDistanceM >= config.maxDistanceM) throw new Error('补波最小距离必须小于最大距离');
  return config;
}

export interface SurvivalCandidate<T> { source: T; point: Vec3 }

/** 近处入口优先，四向交错取点，每波旋转起始方向以免剩余容量偏向同一侧。 */
export function orderSurvivalCandidates<T>(
  candidates: SurvivalCandidate<T>[], player: Vec3, wave: number, config: SurvivalWaveConfig,
): SurvivalCandidate<T>[] {
  const sides: Array<Array<{ candidate: SurvivalCandidate<T>; distance: number }>> = [[], [], [], []];
  for (const candidate of candidates) {
    const dx = candidate.point[0] - player[0], dz = candidate.point[2] - player[2];
    const distance = Math.hypot(dx, dz);
    if (distance < config.minDistanceM || distance > config.maxDistanceM) continue;
    const side = Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 1 : 3) : (dz > 0 ? 2 : 0);
    sides[side]!.push({ candidate, distance });
  }
  for (const side of sides) side.sort((a, b) => a.distance - b.distance);
  const result: SurvivalCandidate<T>[] = [];
  const longest = Math.max(...sides.map(s => s.length));
  for (let row = 0; row < longest; row++) for (let side = 0; side < 4; side++) {
    const item = sides[(side + wave) % 4]![row];
    if (item) result.push(item.candidate);
  }
  return result;
}
