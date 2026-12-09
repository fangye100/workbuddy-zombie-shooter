import { UNREACHABLE } from '@aether/ai';
import type { ZombieCrowdNavigation } from './crowd-navigation';
import type { EntityView, RuntimeSession } from './session';

export type FlowNpcIdentity = Readonly<Pick<EntityView, 'runId' | 'id' | 'generation'>>;

type Point = readonly [number, number, number];

export interface FlowDiagnosticCell {
  /** 格心世界坐标，单位米。 */
  x: number;
  z: number;
  blocked: boolean;
  reachable: boolean;
  /** 本格通行代价和已发布的累计代价。不可达时 integration 为 UNREACHABLE。 */
  cost: number;
  integration: number;
  flowX: number;
  flowZ: number;
}

export interface FlowDiagnosticNpc extends FlowNpcIdentity {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly height: number;
  readonly yaw: number;
  /** 最近固定步的水平净位移除以步长，含接触修正和后续外力，单位米/秒。 */
  readonly vx: number;
  readonly vz: number;
  readonly cell: number;
  /** 当前位置的已发布流场插值。所在格不可达或采样失败时为零向量。 */
  readonly flowX: number;
  readonly flowZ: number;
}

/** 当前会话的实时只读视图。同步读取，跨步重新检查 runId 和 version。 */
export interface FlatFlowDiagnostics {
  readonly runId: number;
  readonly tick: number;
  readonly width: number;
  readonly height: number;
  readonly cellSize: number;
  readonly originX: number;
  readonly originZ: number;
  readonly version: number;
  readonly pending: boolean;
  /** 行优先格索引，越界或缺失为 -1。目标在整场发布后切换，可能滞后于玩家。 */
  readonly playerCell: number;
  readonly publishedGoal: number;
  cellIndexAtWorld(x: number, z: number): number;
  /** 写入调用方可复用的输出。索引无效时返回 false，保留原输出。 */
  readCell(index: number, out: FlowDiagnosticCell): boolean;
  npc(identity: FlowNpcIdentity): FlowDiagnosticNpc | null;
  /** 沿世界空间单位向量查询当前场景碰撞体遮挡，距离单位米。 */
  occluded(origin: Point, dir: Point, distance: number): boolean;
}

export function createFlatFlowDiagnostics(
  session: Pick<RuntimeSession, 'runId' | 'tick' | 'fixedStep' | 'table' | 'playerEntityId'>,
  navigation: ZombieCrowdNavigation,
  isNpc: (id: number) => boolean,
  height: (id: number) => number,
  occluded: FlatFlowDiagnostics['occluded'],
): FlatFlowDiagnostics {
  const { field } = navigation;
  const sample = { x: 0, z: 0, confidence: 0 };
  const view: FlatFlowDiagnostics = {
    width: field.width, height: field.height, cellSize: field.cellSize,
    originX: field.originX, originZ: field.originZ,
    get runId() { return session.runId; },
    get tick() { return session.tick; },
    get version() { return field.version; },
    get pending() { return navigation.pending; },
    get publishedGoal() { return navigation.publishedGoal; },
    get playerCell() {
      const { table } = session;
      const id = session.playerEntityId;
      return id >= 0 && table.isAlive(id) ? field.cellIndexAtWorld(table.posX[id]!, table.posZ[id]!) : -1;
    },
    cellIndexAtWorld: (x, z) => field.cellIndexAtWorld(x, z),
    readCell(index, out) {
      if (!Number.isInteger(index) || index < 0 || index >= field.cellCount) return false;
      field.cellCenter(index, out);
      out.blocked = field.isBlocked(index);
      out.cost = field.cost[index]!;
      out.integration = field.integration[index]!;
      out.reachable = !out.blocked && out.integration !== UNREACHABLE;
      out.flowX = field.flowX[index]!;
      out.flowZ = field.flowZ[index]!;
      return true;
    },
    npc({ runId, id, generation }) {
      // reset 会替换整张角色表。每次通过会话读取，避免跨局持有旧槽位。
      const { table } = session;
      if (runId !== session.runId || !isNpc(id) || !table.isAlive(id) || table.generation[id] !== generation) return null;
      const x = table.posX[id]!, z = table.posZ[id]!;
      const cell = field.cellIndexAtWorld(x, z);
      // 与移动策略一样先看所在格，避免插值把隔墙另一侧的流向带到不可达点。
      const hasFlow = cell >= 0 && field.integration[cell] !== UNREACHABLE && field.sampleFlow(x, z, sample);
      return {
        runId, id, generation, x, y: table.posY[id]!, z, yaw: table.yaw[id]!,
        radius: table.radius[id]!, height: height(id),
        ...navigation.lastStepVelocity(table, id, session.fixedStep),
        cell, flowX: hasFlow ? sample.x : 0, flowZ: hasFlow ? sample.z : 0,
      };
    },
    occluded,
  };
  return Object.freeze(view);
}
