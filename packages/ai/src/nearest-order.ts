/** 按距离、稳定 ID 插入。满额时调用方先检查末项，再传入末项下标覆盖。 */
export function insertNearest(
  indices: Int32Array, distances: Float64Array, ids: Int32Array,
  at: number, index: number, distance: number,
): void {
  while (at > 0) {
    const previous = at - 1;
    const priorDistance = distances[previous]!;
    const priorIndex = indices[previous]!;
    if (distance > priorDistance || (distance === priorDistance && ids[index]! >= ids[priorIndex]!)) break;
    indices[at] = priorIndex;
    distances[at] = priorDistance;
    at--;
  }
  indices[at] = index;
  distances[at] = distance;
}
