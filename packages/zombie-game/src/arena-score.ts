import type { ArenaCast, ArenaMove } from './arena-combat';

/** Presentation timing shared by light, world effects and audio. The combat clock owns the hit. */
export const arenaScore = {
  first: { pressure: .09, residue: .20, flashLife: .18, flashGain: 4.6 },
  second: { pressure: .12, residue: .24, flashLife: .20, flashGain: 4.9 },
  finisher: { pressure: .15, residue: .36, flashLife: .23, flashGain: 6.35 },
  ultimate: { pressure: .22, residue: .64, flashLife: .23, flashGain: 7.6 },
} satisfies Record<ArenaMove, { pressure: number; residue: number; flashLife: number; flashGain: number }>;

export const arenaStageTick = (cast: ArenaCast, delay: number, step: number) => cast.tick + 1 + Math.ceil(delay / step - 1e-7);
