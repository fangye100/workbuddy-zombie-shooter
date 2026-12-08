import {
  DECAL_INSTANCE_FLOATS, DYNAMIC_INSTANCE_FLOATS, RIGID_INSTANCE_FLOATS, type CoreDynamicBatch,
} from '@aether/render';

// 接触阴影和近裁面共用同一份局部范围。只在首次遇到这份几何时扫描顶点。
const meshBounds = new WeakMap<Float32Array, { minY: number; rx: number; rz: number; radius: number }>();

export function dynamicMeshBounds(vertices: Float32Array) {
  const cached = meshBounds.get(vertices);
  if (cached) return cached;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  let radiusSquared = 0;
  for (let i = 0; i < vertices.length; i += 15) {
    const x = vertices[i]!, y = vertices[i + 1]!, z = vertices[i + 2]!;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxZ = Math.max(maxZ, z);
    radiusSquared = Math.max(radiusSquared, x * x + y * y + z * z);
  }
  const bounds = { minY, rx: (maxX - minX) / 2, rz: (maxZ - minZ) / 2, radius: Math.sqrt(radiusSquared) };
  meshBounds.set(vertices, bounds);
  return bounds;
}

/** 从已有静态净空继续收紧。按实例行检查，贴花以实际提交的两根半轴包围。 */
export function frameClearance(eye: readonly number[], clearance: number,
  batches: readonly CoreDynamicBatch[] | null, decals: Float32Array): number {
  if (clearance <= 0) return 0;
  for (const batch of batches ?? []) {
    const v = batch.instances, rigid = batch.rigid;
    const count = Math.min(batch.count, Math.floor(v.length / DYNAMIC_INSTANCE_FLOATS));
    if (count <= 0) continue;
    const { radius } = dynamicMeshBounds(batch.vertices);
    for (let i = 0; i < count; i++) {
      const p = i * DYNAMIC_INSTANCE_FLOATS;
      let scale = Math.max(Math.abs(v[p + 4]!), Math.abs(v[p + 5]!), Math.abs(v[p + 6]!));
      if (rigid && (v[p + 14]! & 2) && rigid.length >= (i + 1) * RIGID_INSTANCE_FLOATS) {
        // 刚体以三根基向量代替 yaw 和缩放。矩阵的 Frobenius 范数给出伸缩上界。
        const r = i * RIGID_INSTANCE_FLOATS;
        scale = Math.hypot(rigid[r]!, rigid[r + 1]!, rigid[r + 2]!,
          rigid[r + 4]!, rigid[r + 5]!, rigid[r + 6]!, rigid[r + 8]!, rigid[r + 9]!, rigid[r + 10]!);
      }
      const dx = eye[0]! - v[p]!, dy = eye[1]! - v[p + 1]!, dz = eye[2]! - v[p + 2]!;
      const extent = radius * scale;
      const squared = dx * dx + dy * dy + dz * dz;
      if (squared < (clearance + extent) ** 2) clearance = Math.sqrt(squared) - extent;
      if (clearance <= 0) return 0;
    }
  }
  for (let i = 0; i < decals.length; i += DECAL_INSTANCE_FLOATS) {
    const distance = Math.hypot(eye[0]! - decals[i]!, eye[1]! - decals[i + 1]!, eye[2]! - decals[i + 2]!);
    const u = Math.hypot(decals[i + 4]!, decals[i + 5]!, decals[i + 6]!);
    const v = Math.hypot(decals[i + 8]!, decals[i + 9]!, decals[i + 10]!);
    clearance = Math.min(clearance, distance - u - v);
    if (clearance <= 0) return 0;
  }
  return Number.isFinite(clearance) ? clearance : 0;
}
