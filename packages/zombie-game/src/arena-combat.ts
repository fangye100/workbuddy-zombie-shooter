import type { ArenaRules, ArenaSkill, Vec3 } from '@aether/scene';

export type ArenaMove = 'first' | 'second' | 'finisher' | 'ultimate';
export interface ArenaCast {
  move: ArenaMove;
  sequence: number;
  tick: number;
  origin: Vec3;
  yaw: number;
  radius: number;
  hits: number;
  kills: number;
  /** Total HP actually removed, so the aggregate excludes overkill. */
  damage: number;
}

interface PendingCast { move: ArenaMove; start: number; impact: number; end: number; skill: ArenaSkill; sequence: number }
const COMBO = ['first', 'second', 'finisher'] as const;
const HP_ENERGY_MAX = 100;

/** The arena machine owns cast timing and charge. Damage and target identity stay in RuntimeSession. */
export class ArenaCombat {
  auto: boolean;
  energy = 0;
  comboLevel = 0;
  private comboUntil = 0;
  private pending: PendingCast | null = null;
  private queued: 'combo' | 'ultimate' | null = null;
  private sequence = 0;
  private slowLeft = 0;
  private focusLeft = 0;
  private choiceElapsed = 0;
  private impactDone = false;
  readonly casts: ArenaCast[] = [];

  constructor(readonly rules: ArenaRules, private readonly fixedStep: number) { this.auto = rules.autoDemonstrate; }

  get ultimateReady(): boolean { return this.energy >= HP_ENERGY_MAX; }
  get timeScale(): number { return this.slowLeft > 0 ? this.rules.slowScale : 1; }
  get focusReady(): boolean { return this.focusLeft <= 0; }
  get casting(): boolean { return this.pending !== null; }

  takeControl(): void { if (this.auto) { this.auto = false; this.queued = null; this.choiceElapsed = 0; } }
  toggleDemo(): void { if (this.auto) this.takeControl(); else this.auto = true; }

  request(key: 'combo' | 'ultimate'): boolean {
    if (key === 'ultimate' && !this.ultimateReady) return false;
    if (key === 'ultimate' || this.queued === null) this.queued = key;
    return true;
  }

  focus(): boolean {
    if (!this.focusReady) return false;
    this.slowLeft = this.rules.slowSec;
    this.focusLeft = this.rules.focusCooldownSec;
    return true;
  }

  /** Slow motion and automatic draft delay use real Play time; pausing advances neither. */
  advance(dt: number, choices: readonly string[], choose: (id: string) => boolean): number {
    const scaled = dt - Math.min(dt, this.slowLeft) * (1 - this.rules.slowScale);
    this.slowLeft = Math.max(0, this.slowLeft - dt);
    this.focusLeft = Math.max(0, this.focusLeft - dt);
    if (this.auto && choices.length) {
      this.choiceElapsed += dt;
      if (this.choiceElapsed >= 1.05 && choose(choices[this.sequence % choices.length]!)) this.choiceElapsed = 0;
    } else this.choiceElapsed = 0;
    return scaled;
  }

  charge(kill: boolean): void {
    this.energy = Math.min(HP_ENERGY_MAX, this.energy + this.rules.energyPerHit + (kill ? this.rules.energyPerKill : 0));
  }

  step(tick: number, autoTargetNear: boolean, resolve: (move: ArenaMove, skill: ArenaSkill) => Omit<ArenaCast, 'move' | 'sequence' | 'tick'>): void {
    if (tick > this.comboUntil) this.comboLevel = 0;
    if (this.pending && tick >= this.pending.end) this.pending = null;
    if (!this.pending) {
      const key = this.queued ?? (this.auto && autoTargetNear ? (this.ultimateReady ? 'ultimate' : 'combo') : null);
      this.queued = null;
      if (key) {
        const move = key === 'ultimate' ? 'ultimate' : COMBO[this.comboLevel] ?? COMBO[0];
        if (move !== 'ultimate' || this.ultimateReady) {
          if (move === 'ultimate') this.energy = 0;
          const skill = move === 'ultimate' ? this.rules.ultimate : this.rules.combo[COMBO.indexOf(move)]!;
          const impact = tick + Math.ceil(skill.windupSec / this.fixedStep);
          this.pending = { move, start: tick, impact, end: impact + Math.ceil(skill.recoverySec / this.fixedStep), skill, sequence: ++this.sequence };
          this.impactDone = false;
        }
      }
    }
    const cast = this.pending;
    if (!cast || this.impactDone || tick < cast.impact) return;
    this.impactDone = true;
    const outcome = resolve(cast.move, cast.skill);
    this.casts.push({ ...outcome, move: cast.move, sequence: cast.sequence, tick });
    if (this.casts.length > 8) this.casts.shift();
    if (cast.move !== 'ultimate') {
      this.comboLevel = cast.move === 'finisher' ? 0 : COMBO.indexOf(cast.move) + 1;
      this.comboUntil = tick + Math.ceil(this.rules.comboWindowSec / this.fixedStep);
    }
    if (outcome.kills && (cast.move === 'finisher' || cast.move === 'ultimate')) this.focus();
  }

  animation(tick: number): { move: ArenaMove; motion: string; startTick: number; phase: number } | null {
    const cast = this.pending;
    if (!cast) return null;
    return { move: cast.move, motion: cast.skill.motion, startTick: cast.start, phase: Math.min(1, (tick - cast.start) / (cast.end - cast.start)) };
  }
}
