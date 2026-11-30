import { VERTEX_FLOATS, type MeshData } from '@aether/scene';
import type { BakedPalette } from './pose-palette';

type Vec3 = [number, number, number];

function affineComponent(m: ArrayLike<number>, i: number, x: number, y: number, z: number): number {
  return m[i]! * x + m[i + 4]! * y + m[i + 8]! * z + m[i + 12]!;
}

/** Convert pre-cut source binding coordinates into the active actor's normalized mesh space. */
export function skinBindingPoint(normalization: ArrayLike<number>, x: number, y: number, z: number): Vec3 {
  return [0, 1, 2].map(i => affineComponent(normalization, i, x, y, z)) as Vec3;
}

/** Dynamic shader's four original weights, on already normalized binding positions. */
export function posedSkinPositions(mesh: MeshData, matrices: Float32Array): Float32Array {
  const count = mesh.vertices.length / VERTEX_FLOATS;
  const result = new Float32Array(count * 3);
  const { vertices, joints, weights } = mesh;
  for (let i = 0; i < count; i++) {
    const v = i * VERTEX_FLOATS;
    const x = vertices[v]!, y = vertices[v + 1]!, z = vertices[v + 2]!;
    for (let k = i * 4; k < i * 4 + 4; k++) {
      const w = weights![k]!;
      if (w <= 0) continue;
      const j = joints![k]! * 16;
      for (let a = 0; a < 3; a++) {
        const p = i * 3 + a;
        result[p] = result[p]! + w * affineComponent(matrices, j + a, x, y, z);
      }
    }
  }
  return result;
}

/** Conservative across baked and blended poses. Each weighted vertex lies in the union
 * of its joints' transformed binding bounds, and snapshots are convex blends of those poses. */
export function skinPaletteBounds(mesh: MeshData, palette: BakedPalette): { min: Vec3; max: Vec3 } {
  const bounds = Array.from({ length: palette.jointCount }, () => ({
    min: [Infinity, Infinity, Infinity] as Vec3, max: [-Infinity, -Infinity, -Infinity] as Vec3,
  }));
  for (let i = 0; i < mesh.vertices.length / VERTEX_FLOATS; i++) {
    for (let k = i * 4; k < i * 4 + 4; k++) {
      if (mesh.weights![k]! <= 0) continue;
      const box = bounds[mesh.joints![k]!]!;
      for (let a = 0; a < 3; a++) {
        const v = mesh.vertices[i * VERTEX_FLOATS + a]!;
        box.min[a] = Math.min(box.min[a]!, v);
        box.max[a] = Math.max(box.max[a]!, v);
      }
    }
  }
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const { data, jointCount } = palette;
  for (let base = 0; base < data.length; base += jointCount * 16) {
    for (let j = 0; j < jointCount; j++) {
      const box = bounds[j]!;
      if (!Number.isFinite(box.min[0])) continue;
      for (let a = 0; a < 3; a++) {
        const m = base + j * 16 + a;
        let lo = data[m + 12]!, hi = lo;
        for (let k = 0; k < 3; k++) {
          const l = data[m + k * 4]! * box.min[k]!, h = data[m + k * 4]! * box.max[k]!;
          lo += Math.min(l, h);
          hi += Math.max(l, h);
        }
        min[a] = Math.min(min[a]!, lo - 0.001);
        max[a] = Math.max(max[a]!, hi + 0.001);
      }
    }
  }
  return { min, max };
}
