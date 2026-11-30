/** 组装 GLB 容器：JSON chunk 补空格，BIN chunk 补零。 */
export function assembleGlb(json: unknown, bin: Uint8Array): ArrayBuffer {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jSize = (jsonBytes.byteLength + 3) & ~3, bSize = (bin.byteLength + 3) & ~3;
  const out = new Uint8Array(28 + jSize + bSize), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, out.length, true);
  dv.setUint32(12, jSize, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.fill(32, 20, 20 + jSize);
  out.set(jsonBytes, 20);
  dv.setUint32(20 + jSize, bSize, true);
  dv.setUint32(24 + jSize, 0x004e4942, true);
  out.set(bin, 28 + jSize);
  return out.buffer;
}
