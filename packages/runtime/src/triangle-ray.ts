import { rayTri } from '@aether/core';
import type { WeaponPoint } from './weapon-combat';

/** Hit a finite segment against indexed, tightly packed XYZ positions. */
export function nearestTriangleHit(positions: Float32Array, indices: Uint32Array,
  origin: WeaponPoint, direction: WeaponPoint, limit: number): number | null {
  let nearest = limit;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]! * 3, b = indices[i + 1]! * 3, c = indices[i + 2]! * 3;
    const t = rayTri(...origin, ...direction, positions[a]!, positions[a + 1]!, positions[a + 2]!,
      positions[b]!, positions[b + 1]!, positions[b + 2]!, positions[c]!, positions[c + 1]!, positions[c + 2]!);
    if (t >= 0 && t < nearest) nearest = t;
  }
  return nearest < limit ? nearest : null;
}
