/** 场景独立静态变换和子网格材质的共享容量。实例矩阵单独上传。 */
export const STATIC_TRANSFORM_SLOTS = 64;
export const STATIC_MATERIAL_SLOTS = 256;

/** 每个独立物件或共享原型至少占一个材质槽，模型解码后再按实际子网格复核。 */
export function staticBudgetError(keys: Iterable<string | undefined>): string | null {
  let ordinary = 0;
  const prototypes = new Set<string>();
  for (const key of keys) {
    if (key === undefined) ordinary++;
    else prototypes.add(key);
  }
  if (ordinary > STATIC_TRANSFORM_SLOTS) return `场景独立静态物件不能超过 ${STATIC_TRANSFORM_SLOTS} 个`;
  const materials = ordinary + prototypes.size;
  if (materials > STATIC_MATERIAL_SLOTS) return `场景至少需要 ${materials} 个材质槽，上限为 ${STATIC_MATERIAL_SLOTS}`;
  return null;
}
