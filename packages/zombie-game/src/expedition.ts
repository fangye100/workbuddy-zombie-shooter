import {
  canonicalJson, composeTransform, identityTransform, worldToLocalTransform,
  type NodeId, type SceneDocument, type SceneGraph, type TransformData, type Vec3, type WorldMapComponent,
} from '@aether/scene';
import { sceneFingerprint } from '@aether/runtime';
import type { LevelRuntimeDesc } from './loader';
import type { RunCarry } from './run-progress';

export const DISTRICT_MISSION = 'district-mission';
export type ExpeditionMode = 'free' | 'story';
interface District {
  id: NodeId;
  name: string;
  world: TransformData;
  map: WorldMapComponent;
}
interface Site {
  id: NodeId;
  name: string;
  district: NodeId;
  position: Vec3;
}
interface Objective extends Site { order: number }
interface Exit extends Site { radius: number; required: number }
interface Crossing extends Site { radius: number; target: Site }
export interface ExpeditionPlan {
  scene: string;
  revision: string;
  layout: string;
  districts: District[];
  objectives: Objective[];
  exits: Exit[];
  crossings: Crossing[];
}
export interface ExpeditionSave {
  version: 1;
  scene: string;
  revision: string;
  layout: string;
  mode: ExpeditionMode;
  runId: string;
  seed: number;
  visited: string[];
  cleared: NodeId[];
  position: Vec3;
  carry: RunCarry;
}

function localCell(d: District, position: Vec3): string | null {
  const point = identityTransform();
  point.position = position;
  const local = worldToLocalTransform(d.world, point, identityTransform());
  if (!local) return null;
  const x = Math.floor(local.position[0] / d.map.cellSize + .5);
  const z = Math.floor(local.position[2] / d.map.cellSize + .5);
  return x >= 0 && z >= 0 && x < d.map.grid.width && z < d.map.grid.height ? JSON.stringify([d.id, x, z]) : null;
}

function crossingEnd(d: District, x: number, z: number, side: string): Site {
  const point = identityTransform();
  point.position = [x * d.map.cellSize, 0, z * d.map.cellSize];
  return {
    id: JSON.stringify([d.id, x, z, side]), name: d.name, district: d.id,
    position: composeTransform(d.world, point, identityTransform()).position,
  };
}

export function compileExpedition(
  doc: SceneDocument, graph: SceneGraph, scripts: LevelRuntimeDesc['scripts'], rooms: LevelRuntimeDesc['rooms'],
): ExpeditionPlan | null {
  const markers = scripts.filter(s => s.behavior === DISTRICT_MISSION);
  if (!markers.length) return null;
  const districts = new Map<NodeId, District>();
  for (const n of doc.nodes) {
    const map = n.components.find(c => c.kind === 'WorldMap');
    if (map?.enabled && graph.isEffectivelyVisible(n.id)) {
      districts.set(n.id, { id: n.id, name: n.name, map, world: graph.getNode(n.id)!.world });
    }
  }
  const objectives: Objective[] = [], exits: Exit[] = [], crossings: Crossing[] = [];
  const ids = new Set<NodeId>();
  for (const { nodeId, params } of markers) {
    const { district, role, order, radius, required } = params;
    const owner = typeof district === 'string' ? districts.get(district) : undefined;
    if (!owner || ids.has(nodeId)) throw new Error(`${nodeId} 的城区引用不可用或行动标记重复`);
    ids.add(nodeId);
    const node = graph.getNode(nodeId)!;
    const site = { id: nodeId, name: node.name, district: owner.id, position: node.world.position };
    if (role === 'objective') {
      const room = rooms.find(r => r.enabled && r.nodeId === nodeId);
      if (!room || typeof order !== 'number' || !Number.isSafeInteger(order) || order < 0) {
        throw new Error(`${nodeId} 需要启用的房间及非负整数剧情顺序`);
      }
      site.position = [(room.minX + room.maxX) / 2, node.world.position[1], (room.minZ + room.maxZ) / 2];
      objectives.push({ ...site, order });
    } else if (role === 'exit' && typeof radius === 'number' && Number.isFinite(radius) && radius > 0
        && typeof required === 'number' && Number.isSafeInteger(required) && required > 0) {
      exits.push({ ...site, radius, required });
    } else throw new Error(`${nodeId} 行动类型、撤离半径或目标数量无效`);
    if (!localCell(owner, site.position)) throw new Error(`${nodeId} 位于指定城区之外`);
  }
  objectives.sort((a, b) => a.order - b.order);
  const story = objectives.filter(o => o.order > 0);
  if (!story.length || new Set(story.map(o => o.order)).size !== story.length) throw new Error('至少需要一个剧情目标，顺序不可重复');
  if (!exits.length || exits.some(e => e.required > objectives.length)) throw new Error('缺少撤离点或撤离所需目标数超过可用数量');
  for (const d of districts.values()) {
    for (const link of d.map.links) {
      const other = districts.get(link.target);
      if (!other) throw new Error(`${d.name} 的跨区连接目标未启用`);
      const a = crossingEnd(d, link.from.x, link.from.z, link.from.side);
      const b = crossingEnd(other, link.to.x, link.to.z, link.to.side);
      crossings.push({ ...a, target: b, radius: d.map.cellSize / 4 }, { ...b, target: a, radius: other.map.cellSize / 4 });
    }
  }
  const areas = [...districts.values()];
  const reachable = new Set([story[0]!.district]);
  for (const id of reachable) {
    for (const crossing of crossings) if (crossing.district === id) reachable.add(crossing.target.district);
  }
  const isolated = [...objectives, ...exits].find(site => !reachable.has(site.district));
  if (isolated) throw new Error(`目标「${isolated.name}」所属城区缺少可达的跨区连接`);
  const layout = canonicalJson(areas.map(d => ({ id: d.id, world: d.world, grid: d.map.grid, links: d.map.links })));
  return { scene: doc.id, revision: sceneFingerprint(doc), layout, districts: areas, objectives, exits, crossings };
}

export function distanceTo(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export interface ExpeditionAction { label: string; blocked: string | null; destination: Vec3 | null }

/** 房间清理及已领奖状态由会话持有。这里只记录探索范围和路线选择。 */
export class Expedition {
  mode: ExpeditionMode | null = null;
  runId = '';
  readonly visited = new Set<string>();
  notice = '';
  constructor(readonly plan: ExpeditionPlan) {}

  begin(mode: ExpeditionMode, runId: string): void {
    if (this.mode || !['story', 'free'].includes(mode) || !runId.trim()) throw new Error('行动已开始或模式无效');
    this.mode = mode;
    this.runId = runId;
  }

  district(position: Vec3): District | undefined {
    return this.plan.districts.find(d => localCell(d, position) !== null);
  }

  visit(position: Vec3): void {
    const d = this.district(position);
    if (d) this.visited.add(localCell(d, position)!);
  }

  nextStory(cleared: NodeId[]): Objective | undefined {
    return this.plan.objectives.find(o => o.order > 0 && !cleared.includes(o.id));
  }

  canEnter(room: NodeId, cleared: NodeId[]): boolean {
    if (this.mode !== 'story') return this.mode !== null;
    const objective = this.plan.objectives.find(o => o.id === room);
    return !objective?.order || this.nextStory(cleared)?.id === room;
  }

  completed(cleared: NodeId[]): number {
    return this.plan.objectives.filter(o => cleared.includes(o.id)).length;
  }

  private exitBlock(exit: Exit, cleared: NodeId[]): string | null {
    const next = this.nextStory(cleared);
    if (this.mode === 'story') return next ? `先完成「${next.name}」` : null;
    const missing = exit.required - this.completed(cleared);
    return missing > 0 ? `还需完成 ${missing} 处目标` : null;
  }

  private crossingBlock(crossing: Crossing, cleared: NodeId[]): string | null {
    if (this.mode !== 'story') return null;
    const next = this.nextStory(cleared);
    const first = this.plan.objectives.find(o => o.order && o.district === crossing.target.district);
    return next && first && next.order < first.order ? `先完成「${next.name}」` : null;
  }

  action(position: Vec3, cleared: NodeId[]): ExpeditionAction | null {
    if (!this.mode) return null;
    const exit = this.plan.exits.find(e => distanceTo(position, e.position) <= e.radius);
    if (exit) return { label: `确认撤离 · ${exit.name}`, blocked: this.exitBlock(exit, cleared), destination: null };
    const crossing = this.plan.crossings.find(c => distanceTo(position, c.position) <= c.radius);
    return crossing ? {
      label: `前往${crossing.target.name}`, blocked: this.crossingBlock(crossing, cleared), destination: crossing.target.position,
    } : null;
  }

  /** 按城区连接找下一处出口，跨区目标指向本区实际可交互的入口。 */
  destinations(position: Vec3, cleared: NodeId[]): Site[] {
    const current = this.district(position)?.id;
    const firstHop = new Map<NodeId, Crossing>();
    const queue = current ? [current] : [];
    for (const id of queue) {
      for (const crossing of this.plan.crossings) {
        const next = crossing.target.district;
        if (crossing.district !== id || next === current || firstHop.has(next) || this.crossingBlock(crossing, cleared)) continue;
        firstHop.set(next, firstHop.get(id) ?? crossing);
        queue.push(next);
      }
    }
    const goals: Site[] = this.plan.objectives.filter(o => !cleared.includes(o.id) && this.canEnter(o.id, cleared)
      && (this.mode !== 'story' || o.order > 0));
    const exits = this.plan.exits.filter(e => !this.exitBlock(e, cleared));
    const nearby = exits.filter(e => e.district === current);
    if (nearby.length) return nearby.sort((a, b) => distanceTo(position, a.position) - distanceTo(position, b.position));
    goals.push(...exits);
    const result = new Map<string, Site>();
    for (const goal of goals) {
      if (goal.district === current) result.set(goal.id, goal);
      else {
        const hop = firstHop.get(goal.district);
        if (hop) result.set(hop.id, { ...hop, name: `通往${hop.target.name}` });
      }
    }
    return [...result.values()].sort((a, b) => distanceTo(position, a.position) - distanceTo(position, b.position));
  }

  validateSave(value: unknown, seed: number, rooms: LevelRuntimeDesc['rooms']): ExpeditionSave {
    const s = value as ExpeditionSave;
    if (!s || s.version !== 1 || s.scene !== this.plan.scene || s.revision !== this.plan.revision || s.layout !== this.plan.layout || s.seed !== seed) {
      throw new Error('存档版本、场景、种子或城区布局已改变，请打开原场景或明确开始新行动');
    }
    const unique = (list: unknown): list is string[] => Array.isArray(list) && new Set(list).size === list.length && list.every(v => typeof v === 'string');
    if (!['story', 'free'].includes(s.mode) || typeof s.runId !== 'string' || !s.runId.trim()
        || !Array.isArray(s.position) || s.position.length !== 3 || !s.position.every(Number.isFinite) || !this.district(s.position)
        || !unique(s.cleared) || !unique(s.visited) || s.cleared.some(id => !rooms.some(r => r.enabled && r.nodeId === id))) {
      throw new Error('行动存档缺少有效位置、探索或清理记录');
    }
    const validCells = new Set<string>();
    for (const d of this.plan.districts) {
      for (let x = 0; x < d.map.grid.width; x++) for (let z = 0; z < d.map.grid.height; z++) validCells.add(JSON.stringify([d.id, x, z]));
    }
    if (s.visited.some(id => !validCells.has(id))) throw new Error('存档中的探索格已失效');
    const next = this.nextStory(s.cleared);
    if (s.mode === 'story' && next && this.plan.objectives.some(o => o.order > next.order && s.cleared.includes(o.id))) {
      throw new Error('存档中的剧情进度不连续');
    }
    return s;
  }
}
