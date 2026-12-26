import type { ArenaCast, CombatEvent } from '@aether/zombie-game';
import { arenaMoveName } from './vfx-planner';
import { gameText as g } from './game-language';

const INK = '#14110f';
const PAPER = '#fff6e2';
const GOLD = '#ffc531';
const POINTER_BASE = 22;
const POINTER_TIP = 46;
const POINTER_EDGE = '#101923';
const POINTER_LIGHT = '#dffaff';
export const IMPACT_SECONDS = 0.7;
/** Burn numbers remain visible even when its surface feedback has no particle resource. */
export const damageBurstVisible=(event:CombatEvent,gpuReady:boolean)=>event.damageKind!=='burn' && !gpuReady;

/** Keep event positions after despawn; never resolve recycled entity slots to draw a hit. */
export function visibleImpacts(events: readonly CombatEvent[], runId: number, tick: number, step: number, arena = false) {
  if (arena) {
    const result: CombatEvent[] = [];
    // A cast may produce up to 64 hit facts, but it occupies one callout and no individual label.
    for (let i = events.length - 1, floor = Math.max(0, events.length - 88); i >= floor && result.length < 6; i--) {
      const e = events[i]!, age = (tick - e.tick) * step;
      if (age >= IMPACT_SECONDS) break;
      if (!e.arenaCast && e.runId === runId && age >= 0 && Number.isFinite(e.x) && Number.isFinite(e.z) && Number.isFinite(e.amount) && e.amount > 0) result.push(e);
    }
    return result.reverse();
  }
  return events.slice(-24).filter(e => {
    const age = (tick - e.tick) * step;
    return e.runId === runId && age >= 0 && age < IMPACT_SECONDS
      && Number.isFinite(e.x) && Number.isFinite(e.z) && Number.isFinite(e.amount) && e.amount > 0;
  });
}

/** Screen-space footprint shared by the direction needle, result lettering and danger arcs. */
export function arenaPointerFocus(x: number, y: number, angle: number) {
  const offset = (POINTER_BASE + POINTER_TIP) / 2;
  return { x: x + Math.cos(angle) * offset, y: y + Math.sin(angle) * offset, radius: 21 };
}

/** Compact cast result stays beside the effect, clear of the current direction needle. */
export function drawArenaImpact(c: CanvasRenderingContext2D, x: number, y: number, age: number, cast: ArenaCast, width: number, height: number, playerX: number, focus?: ReturnType<typeof arenaPointerFocus>): void {
  const start = cast.move === 'ultimate' ? .12 : .04;
  if (cast.hits === 0 || age < start || age >= .68) return;
  const offset = x > width * .66 || playerX - x > 17 ? -1 : 1;
  c.save();
  c.globalAlpha = Math.min(1, (.68 - age) * 4, .5 + (age - start) * 9);
  c.textAlign = 'left'; c.textBaseline = 'middle';
  c.font = '750 14px system-ui';
  const label = arenaMoveName[cast.move] + ' · −' + Math.round(cast.damage) + ' / ' + cast.hits + ' 中' + (cast.kills ? ' / ' + cast.kills + ' 击杀' : '');
  const labelWidth = c.measureText(label).width + 14;
  const labelX = (side: number) => Math.max(8, Math.min(width - labelWidth - 8, x + (side > 0 ? 62 : -62 - labelWidth)));
  let atX = labelX(offset);
  let atY = Math.max(56, Math.min(height - 56, y - 46 - age * 14));
  if (focus && atY + 11 > focus.y - focus.radius && atY - 10 < focus.y + focus.radius) {
    const overlaps = (left: number) => left + labelWidth > focus.x - focus.radius && left < focus.x + focus.radius;
    if (overlaps(atX)) {
      const other = labelX(-offset);
      if (!overlaps(other)) atX = other;
      else {
        const above = focus.y - focus.radius - 15;
        atY = above >= 56 ? above : Math.min(height - 56, focus.y + focus.radius + 15);
      }
    }
  }
  c.fillStyle = '#101b21dc'; c.fillRect(atX, atY - 10, labelWidth, 21);
  c.fillStyle = cast.move === 'ultimate' ? '#f2c98e' : '#bce6df'; c.fillText(label, atX + 7, atY);
  c.restore();
}

/** The foot arc and detached, two-tone compass needle sit above all combat feedback. */
export function drawArenaReticle(c: CanvasRenderingContext2D, x: number, y: number, angle: number): void {
  c.save(); c.translate(x,y); c.rotate(angle); c.lineJoin = 'round'; c.lineCap = 'round';
  c.beginPath(); c.arc(0,0,15,2.05,4.23);
  c.strokeStyle=POINTER_EDGE; c.lineWidth=8; c.stroke();
  c.strokeStyle=POINTER_LIGHT; c.lineWidth=3.5; c.stroke();
  c.beginPath(); c.moveTo(POINTER_TIP,0); c.lineTo(POINTER_BASE,-11); c.lineTo(POINTER_BASE+6,0); c.lineTo(POINTER_BASE,11); c.closePath();
  c.strokeStyle='#b6e1ed'; c.lineWidth=8; c.stroke();
  c.strokeStyle=POINTER_EDGE; c.lineWidth=5.5; c.stroke();
  c.fillStyle=POINTER_LIGHT; c.fill(); c.restore();
}

function burst(c: CanvasRenderingContext2D, x: number, y: number, radius: number, turn: number, fill: string): void {
  c.beginPath();
  for (let i = 0; i < 16; i++) {
    const angle = turn + i * Math.PI / 8;
    const r = radius * (i % 2 ? 0.38 : (i % 4 ? 0.72 : 1));
    const px = x + Math.cos(angle) * r, py = y + Math.sin(angle) * r;
    if (i === 0) c.moveTo(px, py); else c.lineTo(px, py);
  }
  c.closePath(); c.lineJoin = 'round'; c.lineWidth = 2.5;
  c.strokeStyle = INK; c.fillStyle = fill; c.fill(); c.stroke();
}

/** A transient illustration of an actual shot, not an authored emitter or a damage source. */
export function drawShotInk(c: CanvasRenderingContext2D, a: {x:number;y:number}, b: {x:number;y:number}, age: number): void {
  if (age < 0 || age >= 0.28) return;
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  c.save(); c.lineCap = 'round';
  if (age < 0.1) {
    c.globalAlpha = 1 - age / 0.1;
    c.beginPath(); c.moveTo(a.x,a.y); c.lineTo(b.x,b.y);
    c.strokeStyle = INK; c.lineWidth = 6; c.stroke();
    c.strokeStyle = GOLD; c.lineWidth = 3.5; c.stroke();
    c.strokeStyle = PAPER; c.lineWidth = 1.2; c.stroke();
    c.globalAlpha = 1 - age / 0.15;
    burst(c,a.x,a.y,21 * (1 - age * 4),angle,GOLD);
    burst(c,a.x,a.y,10 * (1 - age * 4),angle + 0.2,PAPER);
  }
  // A short ink-edged powder puff; anchored to the recorded origin and simulation clock.
  const t = age / 0.28;
  for (let i = 0; i < 3; i++) {
    const x = a.x - Math.cos(angle) * (i * 5 + t * 8);
    const y = a.y - Math.sin(angle) * i * 4 - t * 17;
    c.globalAlpha = (1 - t) * 0.3;
    c.beginPath(); c.arc(x,y,3 + t * 7 + i,0,Math.PI * 2);
    c.fillStyle = '#d3c9b7'; c.strokeStyle = INK; c.lineWidth = 1;
    c.fill(); c.stroke();
  }
  c.restore();
}

export function drawImpactInk(c: CanvasRenderingContext2D, x: number, y: number, age: number, amount: number, killed: boolean, player: boolean, seed: number, showBurst = true): void {
  if (age < 0 || age >= IMPACT_SECONDS) return;
  c.save();
  const t = age / IMPACT_SECONDS;
  c.globalAlpha = Math.min(1, (1 - t) * 3);
  const accent = player ? '#ef6745' : GOLD;
  if (showBurst && age < 0.24) {
    const impact = age / 0.24;
    c.save(); c.globalAlpha *= 1 - impact;
    burst(c,x,y,(killed ? 32 : 23) * (0.7 + impact * 0.5),seed * 0.7,accent);
    // Deliberate, deterministic speed strokes, without a random frame-to-frame shimmer.
    c.strokeStyle = INK; c.lineWidth = 3;
    for (let i = 0; i < 5; i++) {
      const a = seed + i * Math.PI * 0.4, r = 26 + impact * 22;
      c.beginPath(); c.moveTo(x + Math.cos(a)*r,y + Math.sin(a)*r);
      c.lineTo(x + Math.cos(a)*(r+9),y + Math.sin(a)*(r+9)); c.stroke();
    }
    c.restore();
  }
  // Damage and kill labels use separate baselines; neither fabricates a critical hit.
  c.translate(x,y - 22 - 36 * t); c.rotate((seed % 3 - 1) * 0.055);
  const pop = 1 + 0.18 * Math.max(0,1 - age / 0.12); c.scale(pop,pop);
  c.textAlign = 'center'; c.textBaseline = 'middle'; c.lineJoin = 'round';
  c.font = '900 25px system-ui, sans-serif'; c.lineWidth = 5; c.strokeStyle = INK;
  const label = `−${Number(amount.toFixed(1))}`;
  c.strokeText(label,0,0); c.fillStyle = player ? '#ff917b' : PAPER; c.fillText(label,0,0);
  if (killed) {
    c.font = '900 16px system-ui, sans-serif'; c.lineWidth = 4;
    const caption = g(player ? '倒下' : '击杀！');
    c.strokeText(caption,0,-27); c.fillStyle = accent; c.fillText(caption,0,-27);
  }
  c.restore();
}
