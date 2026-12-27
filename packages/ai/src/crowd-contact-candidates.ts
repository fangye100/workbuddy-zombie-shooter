import type { AvoidanceBuffers, AvoidanceOptions } from './crowd-avoidance';
import type { SpatialHash } from './navigation';

// The list stores pairs that can become contacts while both ends stay within
// this distance of the reference positions. It never limits the narrow phase.
const MOTION_MARGIN_M = 0.12;
const SEARCH_MARGIN_M = 2 * MOTION_MARGIN_M + 1e-6;
const MIN_ACTORS = 128;
const INDEX_BITS = 12;
const MAX_ACTORS = 1 << INDEX_BITS;
export const CONTACT_INDEX_MASK = MAX_ACTORS - 1;
const PAIR_BUDGET_PER_ACTOR = 96;

export class CrowdContactCandidates {
  static supports(count: number, capacity: number, iterations: number): boolean {
    return count >= MIN_ACTORS && capacity <= MAX_ACTORS && iterations > 1;
  }

  readonly offsets: Int32Array;
  readonly referenceOrder: Int32Array;
  private readonly cells: Uint32Array;
  private readonly baseX: Float32Array;
  private readonly baseZ: Float32Array;
  readonly order: Uint32Array;

  constructor(capacity: number) {
    this.offsets = new Int32Array(capacity + 1);
    this.referenceOrder = new Int32Array(capacity * PAIR_BUDGET_PER_ACTOR);
    this.cells = new Uint32Array(capacity);
    this.baseX = new Float32Array(capacity);
    this.baseZ = new Float32Array(capacity);
    this.order = new Uint32Array(capacity);
  }

  /** The caller has built the original hash for these positions. Overflow
   * invalidates the entire list; the caller uses the exact original queries. */
  rebuild(b: AvoidanceBuffers, p: Readonly<AvoidanceOptions>, maxRadius: number, hash: SpatialHash, scratch: Int32Array): boolean {
    const {nextX, nextZ, radius, layer, minY, maxY} = b;
    const {offsets, referenceOrder} = this;
    offsets[0] = 0;
    let end = 0;
    for (let i = 0; i < b.count; i++) {
      const x = nextX[i]!, z = nextZ[i]!, rr = radius[i]! + p.skinM;
      const count = hash.queryRange(x, z, rr + maxRadius + SEARCH_MARGIN_M, scratch, i);
      for (let k = 0; k < count; k++) {
        const j = scratch[k]!, dx = x - nextX[j]!, dz = z - nextZ[j]!;
        const reach = rr + radius[j]! + SEARCH_MARGIN_M;
        if (dx * dx + dz * dz >= reach * reach || layer[i] !== layer[j] || maxY[i]! < minY[j]! || maxY[j]! < minY[i]!) continue;
        if (end === referenceOrder.length) return false;
        referenceOrder[end++] = j;
      }
      offsets[i + 1] = end;
    }
    // Only the active prefix belongs to this solver. Larger caller buffers are valid.
    if (nextX.length === this.baseX.length && nextZ.length === this.baseZ.length) {
      this.baseX.set(nextX);
      this.baseZ.set(nextZ);
    } else {
      this.baseX.set(nextX.subarray(0, b.count));
      this.baseZ.set(nextZ.subarray(0, b.count));
    }
    return true;
  }

  /** 在同一轮扫描判断候选有效性和当前桶序。 */
  updateCells(b: AvoidanceBuffers, hash: SpatialHash): 'reference' | 'current' | 'rebuild' {
    let unchanged = true;
    for (let i = 0; i < b.count; i++) {
      const x=b.nextX[i]!,z=b.nextZ[i]!,dx=x-this.baseX[i]!,dz=z-this.baseZ[i]!;
      if (dx*dx+dz*dz > MOTION_MARGIN_M*MOTION_MARGIN_M) return 'rebuild';
      const cell = hash.cellOf(x,z);
      this.cells[i] = cell;
      if (cell !== hash.builtCell(i)) unchanged = false;
    }
    return unchanged ? 'reference' : 'current';
  }

  query(i: number): number {
    const {cells, order, offsets, referenceOrder} = this, start = offsets[i]!, end = offsets[i + 1]!;
    let last = -1, needsSort = false;
    // Restore the original row-major bucket order after any crossing, then
    // stable packed index within bucket. Float64 correction addition is ordered.
    for (let k = start; k < end; k++) {
      // At most 2^18 buckets and a 12-bit input index fit in a u32.
      const j = referenceOrder[k]!, key = cells[j]! * MAX_ACTORS + j;
      order[k - start] = key;
      if (key < last) needsSort = true;
      last = key;
    }
    const count = end - start;
    if (needsSort) order.subarray(0, count).sort();
    return count;
  }
}
