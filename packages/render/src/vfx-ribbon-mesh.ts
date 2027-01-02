import type { RibbonTrail } from '@aether/runtime';
import { crossVector, dotVector, normalizeVector, subtractVector, type VfxVector } from './vfx-vector';
import { sampleVfxVisual } from './vfx-visual';

export interface RibbonSegment { firstIndex: number; indexCount: number; depth: number; texture: string; blend: 'alpha' | 'additive'; key: string; luminous: boolean }
const UP = [0, 1, 0] as const, RIGHT = [1, 0, 0] as const, SIDES = [-1, 1] as const;

/** Two vertices per sample. Adjacent indexed triangles truly share the joint edge. */
export function buildRibbonMesh(trails: readonly RibbonTrail[], eye: readonly number[], view: Float32Array, capacity = 2048) {
  const vertices: number[] = [], indices: number[] = [], segments: RibbonSegment[] = [];
  const tangent: VfxVector = [0, 0, 0], side: VfxVector = [0, 0, 0], toEye: VfxVector = [0, 0, 0];
  const edge: VfxVector = [0, 0, 0], edgeSide: VfxVector = [0, 0, 0];
  let dropped = 0, degenerate = 0;
  for (const trail of trails) {
    const e = trail.effect, config = e.ribbon;
    if (!config) continue;
    const points = trail.points, count = Math.min(points.length, Math.trunc(Math.max(0, capacity - vertices.length / 18)) || 0);
    dropped += points.length - count;
    const start = vertices.length / 9;
    let phaseBase = 0;
    for (let i = 0; i < count; i++) {
      const p = points[i]!, previous = i > 0 && !p.breakBefore ? points[i - 1] : undefined;
      const next = i + 1 < count && !points[i + 1]!.breakBefore ? points[i + 1] : undefined;
      subtractVector(tangent, next?.position ?? p.position, previous?.position ?? p.position);
      if (Math.hypot(...tangent) < 1e-8) {
        if (next) subtractVector(tangent, next.position, p.position);
        else subtractVector(tangent, p.position, previous?.position ?? p.position);
      }
      normalizeVector(tangent);
      subtractVector(toEye, eye, p.position);
      crossVector(side, tangent, toEye);
      if (Math.hypot(...side) < 1e-8) crossVector(side, tangent, Math.abs(tangent[1]) < .9 ? UP : RIGHT);
      normalizeVector(side);
      let miter = 1;
      if (previous && next) {
        subtractVector(edge, next.position, p.position);
        normalizeVector(edge);
        crossVector(edgeSide, edge, toEye);
        if (Math.hypot(...edgeSide) > 1e-8) {
          normalizeVector(edgeSide);
          miter = Math.min(2, 1 / Math.max(.5, Math.abs(dotVector(side, edgeSide))));
        }
      }
      const visual = sampleVfxVisual({ key: trail.key, effect: e, position: p.position, age: p.age, seed: 0, priority: 0 });
      const width = e.size[0] * visual.size * .5 * miter, alpha = Math.max(0, 1 - p.age / e.duration) * visual.alpha;
      const glow = config.glow ?? 1;
      if (i === 0 || p.breakBefore) phaseBase = Math.floor(p.distance / config.uvMetersPerTile) * config.uvMetersPerTile;
      const u = (p.distance - phaseBase) / config.uvMetersPerTile;
      for (const sign of SIDES) vertices.push(
        p.position[0] + side[0] * width * sign, p.position[1] + side[1] * width * sign, p.position[2] + side[2] * width * sign,
        u, sign === -1 ? 0 : 1, visual.color[0]!*glow, visual.color[1]!*glow, visual.color[2]!*glow, alpha,
      );
      if (previous) {
        subtractVector(edge, p.position, previous.position);
        if (Math.hypot(...edge) < 1e-8) { degenerate++; continue; }
        const b = start + i * 2, a = b - 2, firstIndex = indices.length;
        indices.push(a, a + 1, b, a + 1, b + 1, b);
        const x = (p.position[0] + previous.position[0]) / 2, y = (p.position[1] + previous.position[1]) / 2;
        const z = (p.position[2] + previous.position[2]) / 2, depth = view[2]! * x + view[6]! * y + view[10]! * z + view[14]!;
        segments.push({ firstIndex, indexCount: 6, depth, texture: e.texture.guid, blend: e.blend, key: trail.key, luminous: config.glow !== undefined });
      }
    }
  }
  return { vertices: new Float32Array(vertices), indices: new Uint32Array(indices), segments, dropped, degenerate };
}
