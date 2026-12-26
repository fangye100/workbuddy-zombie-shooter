/** 可选的地图作者数据。世界按 worldId 分组，城区身份为所属场景节点的稳定 ID。 */
import type { AssetRef, MaterialBinding, NodeId, Vec3 } from './document';
import { validateMaterialBindings } from './material-bindings';
import { WORLD_MAP_SIDES, validateWorldMapLayout, worldMapNeighbor } from './world-map-geometry';

export type WorldMapRotation = 0 | 1 | 2 | 3;
export interface WorldMapRegion { x: number; z: number; width: number; height: number }
export interface WorldMapCell { x: number; z: number }
export interface WorldMapPort extends WorldMapCell {
  side: typeof WORLD_MAP_SIDES[number];
  socket: string;
}
export interface WorldMapUnitSpec {
  id: string;
  name: string;
  width: number;
  height: number;
  /** 模型原生格宽，米。模型原点按导入器的包围盒底面中心解释。 */
  cellSize: number;
  rotations: WorldMapRotation[];
  /** 新建地图的初始建议。已保存城区以 constraints.manualOnly 为准。 */
  manualByDefault?: boolean;
  /** 单元投影的场景材质绑定。缺省时沿用普通网格的默认材质。 */
  materials?: MaterialBinding[];
  ports: WorldMapPort[];
  colliders: { center: Vec3; halfExtents: Vec3 }[];
}
export interface WorldMapUnit extends WorldMapUnitSpec {
  model: AssetRef;
  weight: number;
}
export interface WorldMapPlacement {
  id: string;
  unitId: string;
  x: number;
  z: number;
  rotation: WorldMapRotation;
  locked: boolean;
}
export interface WorldMapConstraints {
  /** 内部必须贯通的格边，任意一端声明一次。 */
  roads?: WorldMapPort[];
  /** 以格子定位不同目标单元，任意两者之间应有两条内部单元互不重合的路线。 */
  targets?: WorldMapCell[];
  /** 带接口单元的占地格数比例，包含多格地标的完整占地。 */
  minRoadRatio?: number;
  maxRoadRatio?: number;
  /** 仅供手工选择的单元 ID。自动重排仍保留锁定或框外的此类单元。 */
  manualOnly?: string[];
}
export interface WorldMapGrid {
  width: number;
  height: number;
  seed: number;
  units: WorldMapUnit[];
  placements: WorldMapPlacement[];
  ports: WorldMapPort[];
  constraints?: WorldMapConstraints;
}
/** 一条双向连接仅声明一次，游戏可在其上附加通行条件。 */
export interface WorldMapLink {
  from: WorldMapPort;
  target: NodeId;
  to: WorldMapPort;
}
export interface WorldMapDressing {
  /** Dimensions in the native unit frame. Variants refer to these reusable models. */
  models: Record<string, { asset: AssetRef; radius: number; collider?: Vec3 }>;
  slots: Record<string, { position: Vec3; yaw: number; jitter: number; chance: number; variants: string[] }[]>;
}
export interface WorldMapComponent {
  kind: 'WorldMap';
  enabled: boolean;
  worldId: string;
  cellSize: number;
  grid: WorldMapGrid;
  links: WorldMapLink[];
  generated: NodeId[];
  /** Older layouts without a recipe project identically. */
  dressing?: WorldMapDressing;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const integer = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;
const vector = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const validMapModel = (ref: AssetRef | undefined): boolean => {
  const path = ref?.path;
  return text(path) && path.startsWith('assets/') && path.toLowerCase().endsWith('.glb')
    && !/[%?#:\\]/.test(path) && path.split('/').every(p => p && p !== '.' && p !== '..') && text(ref?.guid);
};

function validDressing(value: unknown, units: readonly WorldMapUnit[]): boolean {
  if (!record(value) || !record(value.models) || !record(value.slots)) return false;
  const { models, slots } = value as unknown as WorldMapDressing;
  const entries = Object.entries(models);
  if (!entries.length || entries.length > 24 || entries.some(([id, p]) => !/^[a-z0-9_-]{1,32}$/.test(id) || !p
    || !validMapModel(p.asset) || !positive(p.radius) || p.radius > 5 || (p.collider !== undefined
      && (!vector(p.collider) || !p.collider.every(positive) || Math.hypot(p.collider[0], p.collider[2]) > p.radius || p.collider[1] > 4)))) return false;
  const byId = new Map(units.map(unit => [unit.id, unit]));
  return Object.entries(slots).every(([id, spots]) => {
    const unit = byId.get(id);
    return unit && Array.isArray(spots) && spots.length <= 8 && spots.every(s => s && vector(s.position)
      && Math.abs(s.position[1]) <= 8 && Number.isFinite(s.yaw) && Math.abs(s.yaw) <= 360
      && Number.isFinite(s.jitter) && s.jitter >= 0 && s.jitter <= 1.5
      && Number.isFinite(s.chance) && s.chance > 0 && s.chance <= 1
      && Array.isArray(s.variants) && s.variants.length > 0 && s.variants.length <= 24
      && s.variants.every(k => Object.hasOwn(models, k) && [0,2].every(i =>
        Math.abs(s.position[i]!) + models[k]!.radius + s.jitter <= unit.cellSize * (i === 0 ? unit.width : unit.height) / 2)));
  });
}

function dimensions(w: unknown, h: unknown): boolean {
  return integer(w, 64) && integer(h, 64) && w * h > 0 && w * h <= 1024;
}

function validPort(p: unknown, width: number, height: number): p is WorldMapPort {
  if (!record(p) || !integer(p.x, width - 1) || !integer(p.z, height - 1) || !text(p.socket)) return false;
  return (p.side === 'N' && p.z === 0) || (p.side === 'S' && p.z === height - 1)
    || (p.side === 'W' && p.x === 0) || (p.side === 'E' && p.x === width - 1);
}

function portKey(p: WorldMapPort): string { return [p.x, p.z, p.side].join('/'); }

function validPorts(ports: unknown, width: number, height: number): boolean {
  return Array.isArray(ports) && ports.every(p => validPort(p, width, height))
    && new Set(ports.map(portKey)).size === ports.length;
}

function constraintErrors(grid: WorldMapGrid, units: ReadonlyMap<string, WorldMapUnit>): string[] {
  const rules = grid.constraints;
  if (rules === undefined) return [];
  if (!record(rules)) return ['地图约束必须是对象'];
  const errors: string[] = [];
  const inside = (cell: WorldMapCell) => cell && integer(cell.x, grid.width - 1) && integer(cell.z, grid.height - 1);
  const { roads = [], targets = [], minRoadRatio = 0, maxRoadRatio = 1, manualOnly = [] } = rules;
  if (typeof minRoadRatio !== 'number' || typeof maxRoadRatio !== 'number'
    || !Number.isFinite(minRoadRatio) || !Number.isFinite(maxRoadRatio)
    || minRoadRatio < 0 || maxRoadRatio > 1 || minRoadRatio > maxRoadRatio) errors.push('道路占比应为 0–1，且下限不得超过上限');
  if (!Array.isArray(manualOnly) || manualOnly.some(id => !units.has(id)) || new Set(manualOnly).size !== manualOnly.length) {
    errors.push('手工单元 ID 必须存在且不重复');
  }
  if (!Array.isArray(targets) || !targets.every(inside)
    || new Set(targets.map(p => p.z * grid.width + p.x)).size !== targets.length) errors.push('多路目标须在图内且不重复');
  if (!Array.isArray(roads)) return [...errors, '道路骨架必须是数组'];
  const seen = new Set<number>();
  for (const [i, road] of roads.entries()) {
    const side = WORLD_MAP_SIDES.indexOf(road?.side);
    if (!inside(road) || side < 0 || !text(road.socket)) {
      errors.push(`道路骨架[${i}] 坐标、方向或接口无效`);
      continue;
    }
    const from = road.z * grid.width + road.x;
    const to = worldMapNeighbor(from, side, grid.width, grid.height);
    const edge = Math.min(from, to) * 2 + side % 2;
    if (to < 0 || seen.has(edge)) errors.push(`道路骨架 (${road.x}, ${road.z})${road.side} 须在图内且每段仅声明一次`);
    seen.add(edge);
  }
  return errors;
}

export function validateWorldMapUnitSpec(value: unknown): string[] {
  if (!record(value)) return ['单元必须是对象'];
  const u = value as unknown as WorldMapUnitSpec;
  const errors: string[] = [];
  if (u.manualByDefault !== undefined && typeof u.manualByDefault !== 'boolean') errors.push('默认手工放置必须是布尔值');
  if (u.materials !== undefined) {
    validateMaterialBindings(u.materials, '', (path, _code, message) => errors.push(path + ' ' + message));
  }
  if (!text(u.id) || !text(u.name)) errors.push('单元 ID 和名称不能为空');
  if (!dimensions(u.width, u.height) || !positive(u.cellSize)) errors.push('单元占地或原生格宽无效');
  if (!Array.isArray(u.rotations) || !u.rotations.length || !u.rotations.every(r => integer(r, 3))
      || new Set(u.rotations).size !== u.rotations.length) errors.push('旋转应为不重复的 0、1、2、3 四分之一圈');
  if (!validPorts(u.ports, u.width, u.height)) errors.push('单元接口应位于外缘、类型非空且每条边段唯一');
  if (!Array.isArray(u.colliders) || !u.colliders.every(c => c && vector(c.center)
      && vector(c.halfExtents) && c.halfExtents.every(positive))) errors.push('碰撞盒需有限中心与正半尺寸');
  return errors;
}

/** 求解前只检查数据形状和身份。旧布局的空洞、接缝交由求解或完整布局检查处理。 */
export function validateWorldMapGrid(value: unknown): string[] {
  if (!record(value)) return ['缺少地图网格'];
  const g = value as unknown as WorldMapGrid;
  const errors: string[] = [];
  if (!dimensions(g.width, g.height)) errors.push('宽高各为 1–64，总格数最多 1024');
  if (!integer(g.seed, 0xffffffff)) errors.push('种子应为 0–4294967295 的整数');
  if (!validPorts(g.ports, g.width, g.height)) errors.push('城区出口应位于外缘、类型非空且每条边段唯一');
  if (!Array.isArray(g.units) || !g.units.length || !Array.isArray(g.placements)) return [...errors, '需提供单元库和落位数组'];
  const units = new Map<string, WorldMapUnit>();
  for (const [index, unit] of g.units.entries()) {
    const bad = validateWorldMapUnitSpec(unit);
    if (bad.length) { errors.push(...bad.map(e => `单元[${index}] ${e}`)); continue; }
    if (units.has(unit.id)) errors.push(`单元 ID 重复 ${unit.id}`);
    if (!positive(unit.weight)) errors.push(`单元 ${unit.id} 权重必须为正数`);
    const path = unit.model?.path;
    if (!text(path) || !/^assets\/(?:[^/\\]+\/)*[^/\\]+\.glb$/i.test(path)
        || /[%?#:]/.test(path) || path.split('/').some(p => p === '.' || p === '..') || !text(unit.model?.guid)) {
      errors.push(`单元 ${unit.id} 缺少合法 GLB 路径或 GUID`);
    }
    units.set(unit.id, unit);
  }
  errors.push(...constraintErrors(g, units));
  const ids = new Set<string>();
  for (const p of g.placements) {
    if (!p || !text(p.id) || ids.has(p.id)) { errors.push('落位 ID 为空或重复'); continue; }
    ids.add(p.id);
    if (!units.get(p.unitId)?.rotations.includes(p.rotation)) errors.push(`落位 ${p.id} 引用了未知单元或禁用的旋转`);
    if (!Number.isSafeInteger(p.x) || !Number.isSafeInteger(p.z) || typeof p.locked !== 'boolean') errors.push(`落位 ${p.id} 的坐标或锁定状态无效`);
  }
  return errors;
}

export function validateWorldMapComponent(map: WorldMapComponent): string[] {
  const errors = validateWorldMapGrid(map.grid);
  if (!text(map.worldId) || !positive(map.cellSize) || typeof map.enabled !== 'boolean') errors.push('世界 ID、格宽或启用状态无效');
  if (!Array.isArray(map.generated) || !map.generated.every(text) || new Set(map.generated).size !== map.generated.length) errors.push('生成节点 ID 列表无效');
  if (!Array.isArray(map.links)) errors.push('缺少跨区连接列表');
  if (!errors.length && map.dressing !== undefined && !validDressing(map.dressing, map.grid.units)) errors.push('路肩装饰模型、槽位或边界非法');
  if (!errors.length) {
    const representable = (n: number) => Number.isFinite(Math.fround(n)) && Math.fround(n) > 0;
    if (!representable(map.cellSize * Math.max(map.grid.width, map.grid.height))) errors.push('地图尺寸超出投影范围');
    for (const unit of map.grid.units) {
      const scale = map.cellSize / unit.cellSize;
      if (!representable(scale) || unit.colliders.some(box =>
        box.halfExtents.some(n => !representable(n * scale)) || box.center.some(n => !Number.isFinite(Math.fround(n * scale))))) {
        errors.push(`单元 ${unit.id} 缩放或碰撞超出投影范围`);
      }
    }
  }
  return errors.length ? errors : validateWorldMapLayout(map.grid, true);
}

export function validateWorldMapLinks(maps: Map<NodeId, WorldMapComponent>): string[] {
  const used = new Set<string>();
  const errors: string[] = [];
  for (const [id, map] of maps) {
    for (const link of map.links) {
      const target = maps.get(link?.target);
      if (!target || id === link.target || map.worldId !== target.worldId) {
        errors.push(`${id} 跨区连接必须指向同一世界的另一个城区`);
        continue;
      }
      const matches = (grid: WorldMapGrid, p: WorldMapPort) => validPort(p, grid.width, grid.height)
        && grid.ports.some(q => portKey(q) === portKey(p) && q.socket === p.socket);
      if (!matches(map.grid, link.from) || !matches(target.grid, link.to) || link.from.socket !== link.to.socket
          || (WORLD_MAP_SIDES.indexOf(link.from.side) + 2) % 4 !== WORLD_MAP_SIDES.indexOf(link.to.side)) {
        errors.push(`${id} 与 ${link.target} 的出口缺失、方向或类型不匹配`);
        continue;
      }
      for (const key of [id + '/' + portKey(link.from), link.target + '/' + portKey(link.to)]) {
        if (used.has(key)) errors.push(`出口重复连接 ${key}`);
        used.add(key);
      }
    }
  }
  return errors;
}
