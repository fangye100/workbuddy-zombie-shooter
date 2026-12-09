import type { WorldMapGrid, WorldMapPort, WorldMapRotation, WorldMapUnitSpec } from './world-map';

export const WORLD_MAP_SIDES = ['N', 'E', 'S', 'W'] as const;

/** 俯视顺时针旋转。每次旋转后重新以占地左上格为原点。 */
export function rotateWorldMapUnit(unit: WorldMapUnitSpec, rotation: WorldMapRotation) {
  let { width, height } = unit;
  let ports = unit.ports.map(port => ({ ...port }));
  for (let turn = 0; turn < rotation; turn++) {
    ports = ports.map(({ x, z, side, socket }) => ({
      x: height - 1 - z,
      z: x,
      side: WORLD_MAP_SIDES[(WORLD_MAP_SIDES.indexOf(side) + 1) % 4]!,
      socket,
    }));
    [width, height] = [height, width];
  }
  return { width, height, ports };
}

/** 按北东南西排列。空串是封边，null 是同一落位内部的接缝。 */
type Edges = (string | null)[];

export function worldMapFootprint(unit: WorldMapUnitSpec, rotation: WorldMapRotation) {
  const { width, height, ports } = rotateWorldMapUnit(unit, rotation);
  const cells: Edges[] = Array.from({ length: width * height }, (_, index) => {
    const x = index % width;
    const z = Math.floor(index / width);
    return [z === 0 ? '' : null, x === width - 1 ? '' : null,
      z === height - 1 ? '' : null, x === 0 ? '' : null];
  });
  for (const port of ports) {
    cells[port.z * width + port.x]![WORLD_MAP_SIDES.indexOf(port.side)] = port.socket;
  }
  return { width, height, cells };
}

export function worldMapNeighbor(index: number, side: number, width: number, height: number): number {
  switch (side) {
    case 0: return index >= width ? index - width : -1;
    case 1: return index % width < width - 1 ? index + 1 : -1;
    case 2: return index + width < width * height ? index + width : -1;
    default: return index % width > 0 ? index - 1 : -1;
  }
}

/** 未声明的外边界必须封闭。键与格子的四向边一一对应。 */
export function worldMapBoundary(width: number, ports: readonly WorldMapPort[]) {
  const boundary = new Map<number, string>();
  for (const port of ports) {
    boundary.set((port.z * width + port.x) * 4 + WORLD_MAP_SIDES.indexOf(port.side), port.socket);
  }
  return boundary;
}

/** Tarjan 点双连通分量。单独一条桥也是一个分量，但不能提供两条路。 */
export function worldMapHasAlternateRoutes<T>(links: ReadonlyMap<T, ReadonlySet<T>>, targets: readonly T[]): boolean {
  if (targets.some(id => !links.has(id))) return false;
  if (targets.length < 2) return true;
  const required = new Set(targets);
  if (required.size !== targets.length) return false;
  const entered = new Map<T, number>();
  const stack: T[] = [];
  let found = false;
  function visit(id: T, parent: T): number {
    const order = entered.size;
    entered.set(id, order);
    stack.push(id);
    let low = order;
    for (const next of links.get(id)!) {
      if (next === parent) continue;
      const seen = entered.get(next);
      if (seen !== undefined) {
        low = Math.min(low, seen);
        continue;
      }
      const childLow = visit(next, id);
      low = Math.min(low, childLow);
      if (childLow < order) continue;
      // 此子树不能绕过 id 返回祖先，弹出一个完整分量，保留公共割点 id。
      let size = 1;
      let count = Number(required.has(id));
      let member: T;
      do {
        member = stack.pop()!;
        size++;
        if (required.has(member)) count++;
      } while (member !== next);
      if (size >= 3 && count === required.size) found = true;
    }
    return low;
  }
  visit(targets[0]!, targets[0]!);
  return found;
}

/**
 * 调用方先校验字段、引用和接口定义。草稿可有空格，已落位的相邻边与外界仍须吻合。
 * 一个单元的全部接口视为内部互通，实际几何通行性由投影后的导航校验负责。
 */
export function validateWorldMapLayout(map: WorldMapGrid, complete: boolean): string[] {
  const { width, height } = map;
  const units = new Map(map.units.map(unit => [unit.id, unit]));
  const boundary = worldMapBoundary(width, map.ports);
  const occupied = new Map<number, { id: string; edges: Edges }>();
  const links = new Map<string, Set<string>>();
  const errors: string[] = [];
  for (const placement of map.placements) {
    const { id, unitId, rotation, x, z } = placement;
    const unit = units.get(unitId);
    if (!unit || !unit.rotations.includes(rotation)) {
      errors.push(`落位 ${id} 的单元或旋转无效`);
      continue;
    }
    const shape = worldMapFootprint(unit, rotation);
    if (x < 0 || z < 0 || x + shape.width > width || z + shape.height > height) {
      errors.push(`落位 ${id} (${x}, ${z}) 超出地图边界`);
      continue;
    }
    if (unit.ports.length) links.set(id, new Set());
    shape.cells.forEach((edges, offset) => {
      const cx = x + offset % shape.width;
      const cz = z + Math.floor(offset / shape.width);
      const index = cz * width + cx;
      const previous = occupied.get(index);
      if (previous) errors.push(`(${cx}, ${cz}) 落位 ${id} 与 ${previous.id} 重叠`);
      occupied.set(index, { id, edges });
    });
  }
  if (errors.length) return errors;
  if (complete && occupied.size !== width * height) {
    errors.push(`地图还有 ${width * height - occupied.size} 格未铺设`);
  }
  for (const [index, cell] of occupied) {
    for (let side = 0; side < 4; side++) {
      const next = worldMapNeighbor(index, side, width, height);
      const other = occupied.get(next);
      if (next >= 0 && (!other || index > next)) continue;
      const actual = cell.edges[side];
      const expected = other ? other.edges[(side + 2) % 4] : boundary.get(index * 4 + side) ?? '';
      if (actual !== expected) {
        const position = `(${index % width}, ${Math.floor(index / width)})${WORLD_MAP_SIDES[side]}`;
        errors.push(`${position} 落位 ${cell.id} 接口 ${actual || '封闭'} 与 ${other?.id ?? '边界'} 的 ${expected || '封闭'} 不匹配`);
      } else if (actual && other) {
        links.get(cell.id)!.add(other.id);
        links.get(other.id)!.add(cell.id);
      }
    }
  }
  const rules = map.constraints;
  for (const road of rules?.roads ?? []) {
    const cell = occupied.get(road.z * width + road.x);
    if (cell && cell.edges[WORLD_MAP_SIDES.indexOf(road.side)] !== road.socket) {
      errors.push(`道路骨架 (${road.x}, ${road.z})${road.side} 缺少 ${road.socket} 接口`);
    }
  }
  if (!complete || errors.length) return errors;
  if (!links.size) return ['地图缺少可通行接口'];
  if (rules) {
    let roads = 0;
    for (const cell of occupied.values()) if (links.has(cell.id)) roads++;
    const ratio = roads / (width * height);
    if (ratio < (rules.minRoadRatio ?? 0) || ratio > (rules.maxRoadRatio ?? 1)) {
      return [`道路占地 ${roads}/${width * height} 不符合占比范围`];
    }
    const targets = rules.targets ?? [];
    const ids = targets.map(p => occupied.get(p.z * width + p.x)!.id);
    if (!worldMapHasAlternateRoutes(links, ids)) return ['目标必须属于不同的通行单元，且任意两处之间有两条内部单元不重合的路线'];
  }
  const visited = new Set<string>([links.keys().next().value!]);
  for (const id of visited) {
    for (const next of links.get(id)!) visited.add(next);
  }
  const missing = [...links.keys()].find(id => !visited.has(id));
  return missing ? [`落位 ${missing} 与其他通行单元不连通`] : [];
}
