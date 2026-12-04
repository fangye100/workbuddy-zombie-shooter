/** Share the existing Play notice slot, keeping the original debris warning first. */
export function playFractureNotice(debris: string | null, vfx: string | null): string | null {
  const warnings = [];
  if (debris) warnings.push('破坏表现失败：' + debris);
  if (vfx) warnings.push('破坏特效不可用：' + vfx);
  return warnings.join('；') || null;
}
