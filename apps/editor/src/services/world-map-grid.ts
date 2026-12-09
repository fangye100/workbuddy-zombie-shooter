import { rotateWorldMapUnit, type WorldMapGrid, type WorldMapPlacement, type WorldMapPort, type WorldMapRegion } from '@aether/scene';

export type Cell = { x: number; z: number };

export function selectionRegion(a: Cell, b: Cell): WorldMapRegion {
  return {
    x: Math.min(a.x, b.x), z: Math.min(a.z, b.z),
    width: Math.abs(a.x - b.x) + 1, height: Math.abs(a.z - b.z) + 1,
  };
}

export function overlaps(a: WorldMapRegion, b: WorldMapRegion): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.z < b.z + b.height && b.z < a.z + a.height;
}

export function footprint(grid: WorldMapGrid, placement: WorldMapPlacement): WorldMapRegion {
  const unit = grid.units.find(u => u.id === placement.unitId);
  if (!unit) throw new Error(`找不到单元 ${placement.unitId}`);
  const { width, height } = rotateWorldMapUnit(unit, placement.rotation);
  return { x: placement.x, z: placement.z, width, height };
}

export function selectedPlacements(grid: WorldMapGrid, region: WorldMapRegion): WorldMapPlacement[] {
  return grid.placements.filter(p => overlaps(footprint(grid, p), region));
}

export function fitsGrid(grid: WorldMapGrid, placement: WorldMapPlacement): boolean {
  const area = footprint(grid, placement);
  return area.x >= 0 && area.z >= 0 && area.x + area.width <= grid.width && area.z + area.height <= grid.height;
}

/** 只提出同侧最近边段。目标被占时保留两个出口，由作者决定如何处理。 */
export function displacedPorts(grid: WorldMapGrid): { port: WorldMapPort; target: WorldMapPort | null }[] {
  return grid.ports.flatMap(port => {
    const { side } = port;
    const x = side === 'W' ? 0 : side === 'E' ? grid.width - 1 : Math.min(port.x, grid.width - 1);
    const z = side === 'N' ? 0 : side === 'S' ? grid.height - 1 : Math.min(port.z, grid.height - 1);
    if (x === port.x && z === port.z) return [];
    const occupied = grid.ports.some(p => p.side === side && p.x === x && p.z === z);
    return [{ port, target: occupied ? null : { ...port, x, z } }];
  });
}

export function pinPlacement(grid: WorldMapGrid, candidate: WorldMapPlacement): WorldMapGrid {
  const area = footprint(grid, candidate);
  const covered = new Set(selectedPlacements(grid, area));
  if ([...covered].some(p => p.locked)) throw new Error('请先解锁重叠的单元');
  return {
    ...grid,
    placements: [...grid.placements.filter(p => !covered.has(p)), { ...candidate, locked: true }],
  };
}

const offsets = { N: [0, -.5], E: [.5, 0], S: [0, .5], W: [-.5, 0] } as const;

/** 仅绘制接口拓扑。实际几何、材质和碰撞仍由场景视口投影。 */
export class WorldMapGridView {
  readonly canvas = document.createElement('canvas');
  private grid: WorldMapGrid | null = null;
  private selection: WorldMapRegion = { x: 0, z: 0, width: 1, height: 1 };
  private anchor: Cell = { x: 0, z: 0 };
  private cursor: Cell = { x: 0, z: 0 };
  private conflict: Cell | null = null;
  private readonly observer = new ResizeObserver(() => this.draw());

  constructor(private readonly select: (region: WorldMapRegion) => void) {
    const canvas = this.canvas;
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', '城区格网，拖动或按住 Shift 配合方向键框选');
    canvas.onpointerdown = e => {
      if (!this.grid || !e.isPrimary || e.button !== 0) return;
      canvas.focus();
      canvas.setPointerCapture(e.pointerId);
      const cell = this.pointerCell(e);
      if (!e.shiftKey) this.anchor = cell;
      this.move(cell);
    };
    canvas.onpointermove = e => {
      if (this.grid && canvas.hasPointerCapture(e.pointerId)) this.move(this.pointerCell(e));
    };
    canvas.onkeydown = e => {
      if (!this.grid) return;
      const delta: Record<string, Cell> = {
        ArrowUp: {x: 0, z: -1}, ArrowRight: {x: 1, z: 0},
        ArrowDown: {x: 0, z: 1}, ArrowLeft: {x: -1, z: 0},
      };
      const step = delta[e.key];
      if (!step) return;
      e.preventDefault();
      const cell = this.clamp(this.cursor.x + step.x, this.cursor.z + step.z);
      if (!e.shiftKey) this.anchor = cell;
      this.move(cell);
    };
    this.observer.observe(canvas);
  }

  destroy(): void { this.observer.disconnect(); }

  update(grid: WorldMapGrid, selection: WorldMapRegion, conflict: Cell | null): void {
    this.grid = grid;
    this.selection = selection;
    this.conflict = conflict;
    if (!overlaps(selection, { ...this.cursor, width: 1, height: 1 })) {
      this.anchor = this.cursor = { x: selection.x, z: selection.z };
    }
    this.canvas.style.setProperty('--map-ratio', String(grid.width / grid.height));
    this.draw();
  }

  private clamp(x: number, z: number): Cell {
    return {
      x: Math.max(0, Math.min(this.grid!.width - 1, Math.floor(x))),
      z: Math.max(0, Math.min(this.grid!.height - 1, Math.floor(z))),
    };
  }

  private pointerCell(e: PointerEvent): Cell {
    const box = this.canvas.getBoundingClientRect();
    return this.clamp((e.clientX - box.left) * this.grid!.width / box.width,
      (e.clientY - box.top) * this.grid!.height / box.height);
  }

  private move(cell: Cell): void {
    if (cell.x === this.cursor.x && cell.z === this.cursor.z
      && this.selection.width === 1 && this.selection.height === 1) return;
    this.cursor = cell;
    const region = selectionRegion(this.anchor, cell);
    this.select(region);
  }

  private draw(): void {
    const grid = this.grid;
    const canvas = this.canvas;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!grid || !width || !height) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr)) canvas.width = Math.round(width * dpr);
    if (canvas.height !== Math.round(height * dpr)) canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#151e23';
    ctx.fillRect(0, 0, width, height);
    const w = width / grid.width, h = height / grid.height, size = Math.min(w, h);
    ctx.strokeStyle = '#354149';
    ctx.lineWidth = 1;
    for (let x = 0; x < grid.width; x++) {
      for (let z = 0; z < grid.height; z++) ctx.strokeRect(x * w, z * h, w, h);
    }
    const units = new Map(grid.units.map(u => [u.id, u]));
    for (const placement of grid.placements) {
      const unit = units.get(placement.unitId);
      if (!unit) continue;
      const rotated = rotateWorldMapUnit(unit, placement.rotation);
      const x = placement.x * w, y = placement.z * h;
      const spanX = rotated.width * w, spanY = rotated.height * h;
      ctx.fillStyle = placement.locked ? '#604622' : '#30434b';
      ctx.fillRect(x + 1, y + 1, spanX - 2, spanY - 2);
      for (const port of rotated.ports) {
        const [dx, dz] = offsets[port.side];
        ctx.beginPath();
        ctx.moveTo(x + spanX / 2, y + spanY / 2);
        ctx.lineTo(x + (port.x + .5 + dx) * w, y + (port.z + .5 + dz) * h);
        ctx.lineWidth = Math.max(2, size * .15);
        ctx.lineCap = 'round';
        ctx.strokeStyle = '#9ec3ce';
        ctx.stroke();
      }
      if (size >= 56) {
        ctx.font = '12px system-ui';
        ctx.textAlign = 'center';
        const label = unit.name;
        const labelWidth = Math.min(spanX - 10, ctx.measureText(label).width + 10);
        ctx.fillStyle = '#102026df';
        ctx.fillRect(x + (spanX - labelWidth) / 2, y + spanY - 23, labelWidth, 18);
        ctx.fillStyle = '#eef7f5';
        ctx.fillText(label, x + spanX / 2, y + spanY - 10, labelWidth - 6);
      }
      if (placement.locked) {
        ctx.fillStyle = '#ffbe55';
        ctx.fillRect(x + 3, y + 3, Math.min(10, size / 4), Math.min(10, size / 4));
      }
    }
    ctx.strokeStyle = ctx.fillStyle = '#eb92cc';
    ctx.lineWidth = Math.max(2, size * .06);
    for (const road of grid.constraints?.roads ?? []) {
      const [dx, dz] = offsets[road.side];
      ctx.beginPath();
      ctx.moveTo((road.x + .5) * w, (road.z + .5) * h);
      ctx.lineTo((road.x + .5 + 2 * dx) * w, (road.z + .5 + 2 * dz) * h);
      ctx.stroke();
    }
    for (const target of grid.constraints?.targets ?? []) {
      const x = (target.x + .5) * w, y = (target.z + .5) * h, r = Math.max(4, size * .17);
      ctx.beginPath();
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y);
      ctx.lineTo(x, y + r);
      ctx.lineTo(x - r, y);
      ctx.closePath();
      ctx.fill();
    }
    for (const port of grid.ports) {
      const [dx, dz] = offsets[port.side];
      ctx.fillStyle = '#58f2df';
      ctx.beginPath();
      ctx.arc((port.x + .5 + dx) * w, (port.z + .5 + dz) * h, Math.max(4, size * .1), 0, 2 * Math.PI);
      ctx.fill();
    }
    const area = this.selection;
    ctx.fillStyle = '#b9dc6424';
    ctx.fillRect(area.x * w, area.z * h, area.width * w, area.height * h);
    ctx.strokeStyle = '#c6ee74';
    ctx.lineWidth = 3;
    ctx.strokeRect(area.x * w + 1.5, area.z * h + 1.5, area.width * w - 3, area.height * h - 3);
    if (this.conflict) {
      ctx.strokeStyle = '#ff776d';
      ctx.strokeRect(this.conflict.x * w + 2, this.conflict.z * h + 2, w - 4, h - 4);
    }
  }
}
