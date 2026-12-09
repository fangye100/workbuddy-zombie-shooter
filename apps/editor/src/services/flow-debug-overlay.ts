import type { FlatFlowDiagnostics, FlowDiagnosticCell, FlowDiagnosticNpc, FlowNpcIdentity, RuntimeSession } from '@aether/zombie-game';
import type { LabRenderer } from '../renderer';
import { t } from '../i18n';
import { isInCameraDepthRange } from './picking';
import './flow-debug-overlay.css';

type Point = { x: number; y: number };
type Camera = Pick<LabRenderer, 'worldToScreen' | 'pointerRay'> & {
  core: Pick<LabRenderer['core'], 'viewProj'>;
};
const color = {
  flow: '#55e5ef', movement: '#ff9a45', blocked: '#ff6873',
  unreachable: '#d6a2ff', player: '#ffffff', goal: '#ffe16d',
};
const stationary = .02;
const radius = 8; // 以当前视野或选中角色为中心，最多读取 17×17 个格。
const outline = '#07131df2';

function stroke(ctx: CanvasRenderingContext2D, path: Path2D, ink: string, width: number) {
  ctx.strokeStyle = outline;
  ctx.lineWidth = width + 2.6;
  ctx.stroke(path);
  ctx.strokeStyle = ink;
  ctx.lineWidth = width;
  ctx.stroke(path);
}

// 先把地面方向投到当前视图，再用 CSS 像素控制箭长。俯视、绕转和缩放都沿用主相机。
function arrow(path: Path2D, origin: Point, target: Point | null, length: number, centered: boolean) {
  if (!target) return;
  const dx = target.x - origin.x, dy = target.y - origin.y;
  const magnitude = Math.hypot(dx, dy);
  if (magnitude < 1e-5) return;
  const u = dx / magnitude, v = dy / magnitude;
  const start = centered ? -length / 2 : 0;
  const x = origin.x + (start + length) * u, y = origin.y + (start + length) * v;
  const head = Math.min(10, length * .38), wing = head * .65;
  path.moveTo(origin.x + start * u, origin.y + start * v);
  path.lineTo(x, y);
  path.moveTo(x - head * u - wing * v, y - head * v + wing * u);
  path.lineTo(x, y);
  path.lineTo(x - head * u + wing * v, y - head * v - wing * u);
}

/** 只读调试层。网格透视显示建筑占格，所选角色另做一次实时遮挡检查。 */
export class FlowDebugOverlay {
  private readonly layer = document.createElement('canvas');
  private readonly legend = document.createElement('div');
  private readonly reading = document.createElement('span');
  private readonly ctx: CanvasRenderingContext2D;
  private readonly cell: FlowDiagnosticCell = {
    x: 0, z: 0, blocked: false, reachable: false, cost: 0, integration: 0, flowX: 0, flowZ: 0,
  };
  private readonly viewport = { left: 0, top: 0, width: 0, height: 0 };
  private readonly lastMatrix = new Float32Array(16);
  private lastDraw = -Infinity;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly camera: Camera, legendHost: HTMLElement) {
    this.layer.id = 'flow-debug-overlay';
    this.layer.setAttribute('aria-hidden', 'true');
    this.ctx = this.layer.getContext('2d')!;
    this.legend.id = 'flow-debug-legend';
    this.legend.setAttribute('role', 'group');
    this.legend.setAttribute('aria-label', t('导航流场图例'));
    this.legend.innerHTML = [
      ['→', color.flow, t('流场')], ['➜', color.movement, t('实际移动')], ['×', color.blocked, t('障碍')],
      ['◇', color.unreachable, t('不可达')], ['○', color.player, t('玩家格')], ['□', color.goal, t('已发布目标')],
    ].map(([symbol, ink, name]) => `<span><b style="color:${ink}">${symbol}</b> ${name}</span>`).join('');
    this.reading.className = 'flow-reading';
    this.legend.append(this.reading);
    this.clear();
    canvas.after(this.layer);
    legendHost.prepend(this.legend);
  }

  clear(): void {
    this.layer.hidden = this.legend.hidden = true;
    if (this.layer.width !== 1) this.layer.width = 1;
    if (this.layer.height !== 1) this.layer.height = 1;
    this.reading.textContent = '';
    this.lastDraw = -Infinity;
  }

  dispose(): void {
    this.layer.remove();
    this.legend.remove();
  }

  render(runtime: Pick<RuntimeSession, 'flowDiagnostics'>, now: number, selection: FlowNpcIdentity | null): void {
    const flow = runtime.flowDiagnostics();
    if (!flow) { this.clear(); return; }
    const rect = this.canvas.getBoundingClientRect();
    const { width, height } = rect;
    if (width < 1 || height < 1) { this.clear(); return; }
    const scale = Math.min(window.devicePixelRatio || 1, 1.5, 2048 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const matrix = this.camera.core.viewProj;
    // 静止镜头限频。相机或画布变化时立即对齐，避免平移期间标记滞后。
    if (now - this.lastDraw < 40 && w === this.layer.width && h === this.layer.height
      && matrix.every((v, i) => v === this.lastMatrix[i])) return;
    this.lastDraw = now;
    this.lastMatrix.set(matrix);
    const { offsetLeft, offsetTop } = this.canvas;
    if (this.legend.hidden) this.legend.hidden = false;
    if (this.layer.hidden) this.layer.hidden = false;
    if (this.layer.width !== w) this.layer.width = w;
    if (this.layer.height !== h) this.layer.height = h;
    const style = this.layer.style;
    style.left = offsetLeft + 'px';
    style.top = offsetTop + 'px';
    style.width = width + 'px';
    style.height = height + 'px';
    this.viewport.width = width;
    this.viewport.height = height;
    this.ctx.setTransform(w / width, 0, 0, h / height, 0, 0);
    this.ctx.clearRect(0, 0, width, height);
    this.ctx.lineCap = this.ctx.lineJoin = 'round';

    const npc = selection && flow.npc(selection);
    const focus = npc && this.visible(this.project(npc.x, npc.y, npc.z)) ? npc.cell : this.centerCell(flow, rect);
    const stride = this.drawGrid(flow, focus);
    this.markCell(flow, flow.publishedGoal, true);
    this.markCell(flow, flow.playerCell, false);
    const detail = npc ? this.drawNpc(flow, npc, rect) : t('点选僵尸对照移动');
    const sampling = stride === 1 ? t('逐格') : t('采样间隔') + ' ×' + stride;
    const text = `${t('透视网格')} · ${sampling}${flow.pending ? ' · ' + t('更新中') : ''} · ${detail}`;
    if (this.reading.textContent !== text) this.reading.textContent = text;
  }

  private project(x: number, y: number, z: number): Point | null {
    if (!isInCameraDepthRange(this.camera.core.viewProj, x, y, z)) return null;
    return this.camera.worldToScreen([x, y, z], this.viewport);
  }

  private visible(point: Point | null): point is Point {
    return !!point && point.x >= 0 && point.x <= this.viewport.width && point.y >= 0 && point.y <= this.viewport.height;
  }

  private centerCell(flow: FlatFlowDiagnostics, rect: DOMRect): number {
    const ray = this.camera.pointerRay(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (ray && Math.abs(ray.d[1]) > 1e-6) {
      const t = -ray.o[1] / ray.d[1];
      const index = flow.cellIndexAtWorld(ray.o[0] + t * ray.d[0], ray.o[2] + t * ray.d[2]);
      if (t >= 0 && index >= 0) return index;
    }
    return flow.playerCell;
  }

  // 仅着色实际读出的单格。抽稀时保留间隙，跨裁面的格子保留中心符号。
  private tile(path: Path2D, x: number, z: number, half: number) {
    const a = this.project(x - half, 0, z - half), b = this.project(x + half, 0, z - half);
    const c = this.project(x + half, 0, z + half), d = this.project(x - half, 0, z + half);
    if (!a || !b || !c || !d) return;
    path.moveTo(a.x, a.y);
    path.lineTo(b.x, b.y);
    path.lineTo(c.x, c.y);
    path.lineTo(d.x, d.y);
    path.closePath();
  }

  private drawGrid(flow: FlatFlowDiagnostics, focus: number): number {
    const c = this.cell;
    if (!flow.readCell(focus, c)) return 1;
    const size = flow.cellSize;
    const center = this.project(c.x, 0, c.z);
    const east = this.project(c.x + size, 0, c.z), south = this.project(c.x, 0, c.z + size);
    if (!center || !east || !south) return 1;
    const dx = east.x - center.x, dy = east.y - center.y;
    const sx = south.x - center.x, sy = south.y - center.y;
    // 地面投影为斜网格；用较短的垂直格距避免低视角下箭头挤成一条线。
    const pitch = Math.abs(dx * sy - dy * sx) / Math.max(.001, Math.hypot(dx, dy), Math.hypot(sx, sy));
    const stride = Math.min(Math.max(flow.width, flow.height), Math.ceil(24 / Math.max(.001, pitch)));
    const arrows = new Path2D(), blocked = new Path2D(), unreachable = new Path2D();
    const blockedTiles = new Path2D(), unreachableTiles = new Path2D();
    const { playerCell, publishedGoal } = flow;
    const cx = focus % flow.width, cz = Math.floor(focus / flow.width);
    for (let dz = -radius; dz <= radius; dz++) {
      const z = cz + dz * stride;
      if (z < 0 || z >= flow.height) continue;
      for (let dx = -radius; dx <= radius; dx++) {
        const x = cx + dx * stride;
        if (x < 0 || x >= flow.width) continue;
        const index = z * flow.width + x;
        if (!flow.readCell(index, c)) continue;
        const p = this.project(c.x, 0, c.z);
        if (!this.visible(p)) continue;
        if (c.blocked) {
          this.tile(blockedTiles, c.x, c.z, size / 2);
          blocked.moveTo(p.x - 4, p.y - 4); blocked.lineTo(p.x + 4, p.y + 4);
          blocked.moveTo(p.x - 4, p.y + 4); blocked.lineTo(p.x + 4, p.y - 4);
        } else if (!c.reachable) {
          this.tile(unreachableTiles, c.x, c.z, size / 2);
          unreachable.moveTo(p.x, p.y - 5); unreachable.lineTo(p.x + 5, p.y);
          unreachable.lineTo(p.x, p.y + 5); unreachable.lineTo(p.x - 5, p.y);
          unreachable.closePath();
        } else if (index !== playerCell && index !== publishedGoal) {
          arrow(arrows, p, this.project(c.x + c.flowX * size, 0, c.z + c.flowZ * size), 15, true);
        }
      }
    }
    this.ctx.fillStyle = color.blocked + '38';
    this.ctx.fill(blockedTiles);
    this.ctx.fillStyle = color.unreachable + '42';
    this.ctx.fill(unreachableTiles);
    stroke(this.ctx, arrows, color.flow, 1.8);
    stroke(this.ctx, blocked, color.blocked, 2.2);
    stroke(this.ctx, unreachable, color.unreachable, 2);
    return stride;
  }

  private markCell(flow: FlatFlowDiagnostics, index: number, goal: boolean) {
    if (!flow.readCell(index, this.cell)) return;
    const p = this.project(this.cell.x, 0, this.cell.z);
    if (!this.visible(p)) return;
    const path = new Path2D();
    if (goal) path.rect(p.x - 14, p.y - 14, 28, 28);
    else path.arc(p.x, p.y, 8, 0, 2 * Math.PI);
    stroke(this.ctx, path, goal ? color.goal : color.player, 2.6);
  }

  private drawNpc(flow: FlatFlowDiagnostics, npc: FlowDiagnosticNpc, rect: DOMRect): string {
    const speed = Math.hypot(npc.vx, npc.vz);
    const motion = speed < stationary ? t('静止') : t('移动');
    const status = `#${npc.id} · ${motion} ${speed.toFixed(2)} m/s`;
    const p = this.project(npc.x, npc.y, npc.z);
    const torso = this.project(npc.x, npc.y + npc.height / 2, npc.z);
    if (!this.visible(p) || !this.visible(torso)) return status + ' · ' + t('视野外');
    const ray = this.camera.pointerRay(rect.left + torso.x, rect.top + torso.y);
    if (!ray) return status + ' · ' + t('无法投影');
    const distance = Math.hypot(npc.x - ray.o[0], npc.y + npc.height / 2 - ray.o[1], npc.z - ray.o[2]);
    if (flow.occluded(ray.o, ray.d, distance)) return status + ' · ' + t('被遮挡');

    const ring = new Path2D();
    ring.arc(p.x, p.y, 9, 0, 2 * Math.PI);
    stroke(this.ctx, ring, color.flow, 2);
    const hasFlow = Math.hypot(npc.flowX, npc.flowZ) > 1e-5;
    if (hasFlow) {
      const guide = new Path2D();
      arrow(guide, p, this.project(npc.x + npc.flowX, npc.y, npc.z + npc.flowZ), 48, false);
      stroke(this.ctx, guide, color.flow, 3);
    }
    const movement = new Path2D();
    if (speed < stationary) {
      movement.arc(p.x, p.y, 5, 0, 2 * Math.PI);
      this.ctx.fillStyle = color.movement;
      this.ctx.fill(movement);
    } else {
      arrow(movement, p, this.project(npc.x + npc.vx / speed, npc.y, npc.z + npc.vz / speed), 32, false);
      stroke(this.ctx, movement, color.movement, 3.5);
    }
    return hasFlow ? status : status + ' · ' + t('无流向');
  }
}
