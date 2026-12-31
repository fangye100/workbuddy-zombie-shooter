export type VfxVector = [number, number, number];

export function subtractVector(out: VfxVector, a: readonly number[], b: readonly number[]): void {
  out[0] = a[0]! - b[0]!;
  out[1] = a[1]! - b[1]!;
  out[2] = a[2]! - b[2]!;
}

export function crossVector(out: VfxVector, a: readonly number[], b: readonly number[]): void {
  const x = a[1]! * b[2]! - a[2]! * b[1]!;
  const y = a[2]! * b[0]! - a[0]! * b[2]!;
  const z = a[0]! * b[1]! - a[1]! * b[0]!;
  out[0] = x;
  out[1] = y;
  out[2] = z;
}

export function dotVector(a: readonly number[], b: readonly number[]): number {
  return ((0 + a[0]! * b[0]!) + a[1]! * b[1]!) + a[2]! * b[2]!;
}

export function normalizeVector(out: VfxVector): void {
  const length = Math.hypot(out[0], out[1], out[2]);
  if (length > 1e-8) {
    out[0] /= length;
    out[1] /= length;
    out[2] /= length;
  } else {
    out[0] = 1;
    out[1] = 0;
    out[2] = 0;
  }
}

export function scaleVector(out: VfxVector, n: number): void {
  out[0] *= n;
  out[1] *= n;
  out[2] *= n;
}
