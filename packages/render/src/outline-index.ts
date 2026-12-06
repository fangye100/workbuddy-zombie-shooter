/** Collapse only identical outline inputs, keeping every triangle and its winding
 * and order. UV seams and face normals are deliberately absent: the ink vertex
 * entry reads position, smooth normal and skin; the cap flag preserves part masks.
 */
export function remapSkinnedOutline(vertices: Float32Array, indices: Uint32Array,
  joints: Uint16Array, weights: Float32Array): Uint32Array<ArrayBuffer> | null {
  const count = vertices.length / 15;
  if (!Number.isInteger(count) || joints.length !== count*4 || weights.length !== count*4) return null;
  const bits = new Uint32Array(vertices.buffer, vertices.byteOffset, vertices.length);
  const weightBits = new Uint32Array(weights.buffer, weights.byteOffset, weights.length);
  const seen = new Map<string, number>(), remap = new Uint32Array(count);
  for (let v=0; v<count; v++) {
    const p=v*15, j=v*4;
    const key = [bits[p],bits[p+1],bits[p+2],bits[p+6],bits[p+7],bits[p+8],bits[p+14],
      joints[j],joints[j+1],joints[j+2],joints[j+3],weightBits[j],weightBits[j+1],weightBits[j+2],weightBits[j+3]].join(',');
    const old = seen.get(key);
    if (old !== undefined) remap[v]=old;
    else { seen.set(key,v); remap[v]=v; }
  }
  if (seen.size===count) return null;
  return Uint32Array.from(indices, i => remap[i] ?? i);
}
