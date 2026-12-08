import {
  rotateWorldMapUnit, validateWorldMapGrid, validateWorldMapLayout,
  worldMapBoundary, worldMapFootprint, worldMapNeighbor, WORLD_MAP_SIDES,
  type WorldMapGrid, type WorldMapPlacement, type WorldMapRegion,
} from '@aether/scene';

export interface WorldMapSolveOptions {
  region?: WorldMapRegion;
  /** 首次尝试免费，0 表示遇到首个矛盾就返回。 */
  maxBacktracks?: number;
}

interface Failure {
  ok: false;
  code: 'invalid-input' | 'contradiction' | 'disconnected' | 'budget';
  message: string;
  x?: number;
  z?: number;
}

export type WorldMapSolveResult = (Failure | { ok: true; placements: WorldMapPlacement[] })
  & { backtracks: number };

// 外边缘用接口名匹配。内部接缝用本次候选落位的对象身份匹配，
// 因而只要任一格选中多格单元，传播就会强制其余格选中同一块。
interface Choice {
  placement: WorldMapPlacement;
  edges: (string | WorldMapPlacement)[];
  road: boolean;
  logWeight: number;
}
type Domains = Choice[][];

function problem(map: WorldMapGrid, index: number, code: Failure['code'], detail: string): Failure {
  const x = index % map.width;
  const z = Math.floor(index / map.width);
  return { ok: false, code, x, z, message: `(${x}, ${z}) ${detail}` };
}

function contains(region: WorldMapRegion, x: number, z: number, width = 1, height = 1) {
  return x >= region.x && z >= region.z
    && x + width <= region.x + region.width && z + height <= region.z + region.height;
}

function prepare(map: WorldMapGrid, region?: WorldMapRegion): Domains | Failure {
  const errors = validateWorldMapGrid(map);
  if (errors.length) return { ok: false, code: 'invalid-input', message: errors.join('；') };
  const { width, height } = map;
  const entire = { x: 0, z: 0, width, height };
  const area = region ?? entire;
  if (![area.x, area.z, area.width, area.height].every(Number.isInteger)
    || area.width < 1 || area.height < 1 || !contains(entire, area.x, area.z, area.width, area.height)) {
    return { ok: false, code: 'invalid-input', message: '重排范围须为地图内的非空整数矩形' };
  }

  const units = new Map(map.units.map(unit => [unit.id, unit]));
  const previousIds = new Map<number, string>();
  const reserved = new Set(map.placements.map(p => p.id));
  const fixed = new Map<number, WorldMapPlacement>();
  for (const p of map.placements) {
    const size = rotateWorldMapUnit(units.get(p.unitId)!, p.rotation);
    if (contains(entire, p.x, p.z)) previousIds.set(p.z * width + p.x, p.id);
    if (!p.locked && (!region || contains(area, p.x, p.z, size.width, size.height))) continue;
    if (!contains(entire, p.x, p.z, size.width, size.height)) {
      return { ok: false, code: 'contradiction', x: p.x, z: p.z, message: `保留落位 ${p.id} 超出地图` };
    }
    for (let z = p.z; z < p.z + size.height; z++) {
      for (let x = p.x; x < p.x + size.width; x++) {
        const index = z * width + x;
        if (fixed.has(index)) return problem(map, index, 'contradiction', '保留落位互相重叠');
        fixed.set(index, p);
      }
    }
  }

  const boundary = worldMapBoundary(width, map.ports);
  const domains: Domains = Array.from({ length: width * height }, () => []);
  const variants = map.units.flatMap(unit => unit.rotations.map(rotation => {
    const shape = worldMapFootprint(unit, rotation);
    // 权重属于整个单元，多方向和多格不能凭重复枚举额外提高概率。
    const logWeight = Math.log(unit.weight) - Math.log(unit.rotations.length * shape.cells.length);
    return { unit, rotation, shape, logWeight };
  }));
  let entries = 0;
  for (let index = 0; index < domains.length; index++) {
    const x = index % width;
    const z = Math.floor(index / width);
    const pin = fixed.get(index);
    if (pin && (pin.x !== x || pin.z !== z)) continue;
    if (!pin && !contains(area, x, z)) return problem(map, index, 'contradiction', '框外缺少原落位，请先生成整图');
    let id = previousIds.get(index);
    if (!id) {
      const base = `p_${x}_${z}`;
      id = base;
      for (let n = 1; reserved.has(id); n++) id = `${base}_${n}`;
    }
    for (const { unit, rotation, shape, logWeight } of variants) {
      if (pin && (pin.unitId !== unit.id || pin.rotation !== rotation)) continue;
      if (!contains(pin ? entire : area, x, z, shape.width, shape.height)) continue;
      const indices: number[] = [];
      const allowed = shape.cells.every((edges, offset) => {
        const cell = index + Math.floor(offset / shape.width) * width + offset % shape.width;
        if (fixed.get(cell) !== pin) return false;
        indices.push(cell);
        return edges.every((edge, side) => worldMapNeighbor(cell, side, width, height) >= 0
          || edge === (boundary.get(cell * 4 + side) ?? ''));
      });
      if (!allowed) continue;
      entries += indices.length;
      if (entries > 250_000) return problem(map, index, 'budget', '候选覆盖超过 250000 格次，请缩小地图或精简单元库');
      const placement = pin ? { ...pin } : { id, unitId: unit.id, x, z, rotation, locked: false };
      indices.forEach((cell, offset) => {
        const edges = shape.cells[offset]!.map(edge => edge ?? placement);
        domains[cell]!.push({ placement, edges, road: unit.ports.length > 0, logWeight });
      });
    }
  }
  return domains;
}

// 只替换发生变化的候选数组，让回溯帧共享未变的格子。
function propagate(map: WorldMapGrid, domains: Domains, queue: number[]): Failure | undefined {
  while (queue.length) {
    const index = queue.pop()!;
    const choices = domains[index]!;
    if (!choices.length) return problem(map, index, 'contradiction', '没有符合占地、边界和锁定条件的单元');
    for (let side = 0; side < 4; side++) {
      const next = worldMapNeighbor(index, side, map.width, map.height);
      if (next < 0) continue;
      const supported = new Set(choices.map(choice => choice.edges[side]));
      const old = domains[next]!;
      const remaining = old.filter(choice => supported.has(choice.edges[(side + 2) % 4]));
      if (remaining.length === old.length) continue;
      if (!remaining.length) return problem(map, index, 'contradiction', `${WORLD_MAP_SIDES[side]} 侧接口与邻格冲突`);
      domains[next] = remaining;
      queue.push(next);
    }
  }
  return undefined;
}

/** 乐观连通图包含所有尚有可能的通道。已隔绝的必经格无法靠后续坍塌恢复。 */
function constrain(map: WorldMapGrid, domains: Domains, queue: number[]): Failure | undefined {
  while (queue.length) {
    const error = propagate(map, domains, queue);
    if (error) return error;
    const start = domains.findIndex(options => options.every(choice => choice.road));
    if (start < 0) {
      if (!domains.some(options => options.some(choice => choice.road))) {
        return { ok: false, code: 'disconnected', message: '没有可通行路网' };
      }
      return undefined;
    }
    const reachable = new Set([start]);
    for (const index of reachable) {
      for (let side = 0; side < 4; side++) {
        const next = worldMapNeighbor(index, side, map.width, map.height);
        if (next < 0 || reachable.has(next)) continue;
        if (domains[index]!.some(choice => choice.road && choice.edges[side])) reachable.add(next);
      }
    }
    for (let index = 0; index < domains.length; index++) {
      if (reachable.has(index)) continue;
      const old = domains[index]!;
      const closed = old.filter(choice => !choice.road);
      if (!closed.length) return problem(map, index, 'disconnected', '该通行单元与其余路网隔绝');
      if (closed.length !== old.length) {
        domains[index] = closed;
        queue.push(index);
      }
    }
  }
  return undefined;
}

/** 返回传播后仍可放在指定锚点的候选。完整解是否存在由 solveWorldMap 判定。 */
export function worldMapCandidates(map: WorldMapGrid, x: number, z: number, region?: WorldMapRegion): WorldMapPlacement[] {
  if (!Number.isInteger(x) || !Number.isInteger(z)) return [];
  const domains = prepare(map, region);
  if (!Array.isArray(domains) || x < 0 || z < 0 || x >= map.width || z >= map.height) return [];
  if (constrain(map, domains, [...domains.keys()])) return [];
  return domains[z * map.width + x]!.map(choice => choice.placement).filter(p => p.x === x && p.z === z);
}

function randomSequence(seed: number) {
  // 独立的 32 位序列，0 也可作为有效种子。
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

interface Distribution { probabilities: number[]; entropy: number }

function distributionFor(choices: Choice[]) {
  const largest = choices.reduce((max, choice) => Math.max(max, choice.logWeight), -Infinity);
  const weights = choices.map(choice => Math.exp(choice.logWeight - largest));
  const sum = weights.reduce((a, b) => a + b, 0);
  const probabilities = weights.map(weight => weight / sum);
  const entropy = probabilities.reduce((sum, p) => p > 0 ? sum - p * Math.log(p) : sum, 0);
  return { probabilities, entropy };
}

function observe(domains: Domains, random: () => number, cache: WeakMap<Choice[], Distribution>) {
  let index = -1;
  let lowest = Infinity;
  let ties = 0;
  let distribution: number[] = [];
  domains.forEach((choices, cell) => {
    if (choices.length < 2) return;
    let metrics = cache.get(choices);
    if (!metrics) {
      metrics = distributionFor(choices);
      cache.set(choices, metrics);
    }
    const { entropy, probabilities } = metrics;
    if (entropy > lowest) return;
    if (entropy < lowest) ties = 0;
    ties++;
    if (random() * ties < 1) {
      lowest = entropy;
      index = cell;
      distribution = probabilities;
    }
  });
  if (index < 0) return undefined;
  let draw = random();
  let selected = 0;
  while (selected < distribution.length - 1 && draw >= distribution[selected]!) {
    draw -= distribution[selected]!;
    selected++;
  }
  return { index, selected };
}

export function solveWorldMap(map: WorldMapGrid, options: WorldMapSolveOptions = {}): WorldMapSolveResult {
  const limit = options.maxBacktracks ?? 4096;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    return { ok: false, code: 'invalid-input', message: '回溯预算必须为非负整数', backtracks: 0 };
  }
  const initial = prepare(map, options.region);
  if (!Array.isArray(initial)) return { ...initial, backtracks: 0 };
  const random = randomSequence(map.seed);
  // 传播和回溯都按引用替换候选数组。未变化格子的权重分布可以直接复用。
  const cache = new WeakMap<Choice[], Distribution>();
  const stack: { domains: Domains; index: number; selected: number }[] = [];
  let domains = initial;
  let queue = [...domains.keys()];
  let backtracks = 0;
  for (;;) {
    let error = constrain(map, domains, queue);
    if (!error) {
      const decision = observe(domains, random, cache);
      if (decision) {
        const { index, selected } = decision;
        stack.push({ domains, index, selected });
        domains = domains.slice();
        domains[index] = [domains[index]![selected]!];
        queue = [index];
        continue;
      }
      const placements = [...new Set(domains.map(choices => choices[0]!.placement))];
      const errors = validateWorldMapLayout({ ...map, placements }, true);
      if (errors.length === 0) return { ok: true, placements, backtracks };
      error = { ok: false, code: 'disconnected', message: errors[0]! };
    }
    const previous = stack.pop();
    if (!previous) return { ...error, backtracks };
    if (backtracks >= limit) {
      return { ...error, code: 'budget', message: `回溯达到上限 ${limit}。最后冲突：${error.message}`, backtracks };
    }
    backtracks++;
    domains = previous.domains;
    domains[previous.index] = domains[previous.index]!.filter((_, i) => i !== previous.selected);
    queue = [previous.index];
  }
}
