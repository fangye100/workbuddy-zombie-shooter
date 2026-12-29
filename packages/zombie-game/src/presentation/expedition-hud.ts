import { composeTransform, identityTransform, rotateWorldMapUnit, type Vec3 } from '@aether/scene';
import { distanceTo, type ExpeditionMode, type ExpeditionSave, type RuntimeSession } from '@aether/zombie-game';

/** 同一来源的另一个标签页写过检查点时停止覆盖，保留磁盘版本供重新载入。 */
export class ExpeditionSlot {
  private readonly key: string;
  private raw: string | null;
  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, scene: string) {
    this.key = 'aether.expedition.v1.' + scene;
    this.raw = storage.getItem(this.key);
  }
  get exists(): boolean { return this.raw !== null; }
  read(): unknown { return this.raw === null ? null : JSON.parse(this.raw); }
  write(save: ExpeditionSave | null): void {
    if (this.storage.getItem(this.key) !== this.raw) throw new Error('其他页面已更新检查点，请重新进入行动');
    const next = save ? JSON.stringify(save) : null;
    if (next === this.raw) return;
    if (next === null) this.storage.removeItem(this.key);
    else this.storage.setItem(this.key, next);
    this.raw = next;
  }
}

export function expeditionHint(runtime: RuntimeSession): string {
  const run = runtime.expedition!;
  if (!run.mode) return '选择行动路线';
  const position = runtime.expeditionPosition, cleared = runtime.clearedRooms();
  if (runtime.interactionTarget()) return '按 E 领取物资并完成目标';
  const action = run.action(position, cleared);
  if (action) return action.blocked ?? (action.destination && run.notice ? `${run.notice} · 按 E 重试` : `按 E ${action.label}`);
  const next = run.nextStory(cleared);
  const mission = run.mode === 'story' ? next ? `剧情 · ${next.name}` : '剧情目标完成，前往撤离'
    : `自由扫荡 · 已完成 ${run.completed(cleared)} 处`;
  const goal = run.destinations(position, cleared)[0];
  if (!goal) return mission;
  const dx = goal.position[0] - position[0], dz = goal.position[2] - position[2];
  const direction = ['东', '东南', '南', '西南', '西', '西北', '北', '东北'][(Math.round(Math.atan2(dz, dx) * 4 / Math.PI) + 8) % 8];
  const label = next?.id === goal.id && run.mode === 'story' ? mission : `${mission} · ${goal.name}`;
  return `${label} 向${direction} ${Math.round(distanceTo(position, goal.position))} 米`;
}

function streets(runtime: RuntimeSession): [Vec3, Vec3][] {
  const lines: [Vec3, Vec3][] = [];
  const edge = { N: [0, -.5], E: [.5, 0], S: [0, .5], W: [-.5, 0] } as const;
  for (const d of runtime.expedition!.plan.districts) {
    const { grid, cellSize } = d.map;
    const point = (x: number, z: number): Vec3 => {
      const local = identityTransform();
      local.position = [x * cellSize, 0, z * cellSize];
      return composeTransform(d.world, local, identityTransform()).position;
    };
    for (const p of grid.placements) {
      const shape = rotateWorldMapUnit(grid.units.find(u => u.id === p.unitId)!, p.rotation);
      const center = point(p.x + (shape.width - 1) / 2, p.z + (shape.height - 1) / 2);
      for (const port of shape.ports) {
        const [dx, dz] = edge[port.side];
        lines.push([center, point(p.x + port.x + dx, p.z + port.z + dz)]);
      }
    }
  }
  return lines;
}

function button(label: string, action: () => void): HTMLButtonElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = label;
  el.onclick = action;
  return el;
}

export class ExpeditionHud {
  readonly root = document.createElement('section');
  private readonly controls = document.createElement('div');
  private readonly status = document.createElement('small');
  private readonly map = document.createElement('canvas');
  private readonly legend = document.createElement('p');
  private readonly toggle = button('城区地图', () => {
    this.setExpanded(!this.expanded);
    this.onReadMap?.(this.expanded);
  });
  private runtime: RuntimeSession | null = null;
  private generation = -1;
  private slot: ExpeditionSlot | null = null;
  private checkpointTick = -1;
  private drawnTick = -1;
  private completed = false;
  private expanded = false;
  private roads: [Vec3, Vec3][] = [];
  private error = '';

  get mapOpen(): boolean { return this.expanded; }

  constructor(private readonly onReadMap?: (open: boolean) => void) {
    this.root.className = 'expedition-hud';
    this.root.hidden = true;
    this.map.width = 720;
    this.map.height = 440;
    this.map.setAttribute('aria-label', '城区地图，北向上');
    this.status.setAttribute('role', 'status');
    this.root.append(this.controls, this.map, this.legend, this.status);
    this.setExpanded(false);
  }

  private setup(runtime: RuntimeSession): void {
    this.runtime = runtime;
    this.roads = streets(runtime);
    this.generation = runtime.runId;
    this.checkpointTick = -1;
    this.completed = false;
    this.dismissMap();
    this.error = '';
    this.slot = null;
    try { this.slot = new ExpeditionSlot(localStorage, runtime.desc.sceneId); }
    catch (error) { this.error = `存档不可用 · ${String(error)}`; }
    const start = (mode: ExpeditionMode): void => {
      if (this.slot?.exists && !window.confirm('开始新行动会替换此场景的检查点，继续吗？')) return;
      runtime.startExpedition(mode, crypto.randomUUID());
      this.activeControls();
      this.save();
    };
    this.controls.replaceChildren();
    const title = document.createElement('strong');
    title.textContent = '选择城区行动';
    const summary = document.createElement('p');
    const run = runtime.expedition!;
    const requirement = Math.min(...run.plan.exits.map(e => e.required));
    summary.textContent = `自由扫荡可任选目标，最少完成 ${requirement} 处即可撤离。剧情按顺序推进并解锁跨区通道。`;
    this.controls.append(title, summary, button('自由扫荡', () => start('free')), button('剧情行动', () => start('story')));
    if (this.slot?.exists) this.controls.append(button('继续检查点', () => {
      try {
        runtime.resumeExpedition(this.slot!.read());
        this.error = '';
        this.activeControls();
      } catch (error) { this.error = `读取失败 · ${String(error)}`; }
    }));
    if (run.mode) this.activeControls();
  }

  private activeControls(): void {
    this.controls.replaceChildren(this.toggle, button('保存检查点', () => this.save()));
  }

  private setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    this.drawnTick = -1;
    this.root.classList.toggle('expanded', expanded);
    this.map.hidden = this.legend.hidden = !expanded;
    this.toggle.textContent = expanded ? '收起地图' : '城区地图';
    this.toggle.setAttribute('aria-expanded', String(expanded));
  }

  dismissMap(): boolean {
    if (!this.expanded) return false;
    this.setExpanded(false);
    return true;
  }

  private save(): void {
    const runtime = this.runtime;
    if (!runtime || !this.slot) return;
    try {
      const save = runtime.expeditionCheckpoint();
      this.checkpointTick = runtime.tick;
      if (!save) { this.error = '请先完成当前遭遇及强化选择，再在城区内保存'; return; }
      this.slot.write(save);
      this.error = '';
    } catch (error) { this.error = `保存失败 · ${String(error)}`; }
  }

  flush(runtime: RuntimeSession | null, credited: boolean): void {
    if (!runtime?.expedition?.mode) return;
    this.update(runtime, credited);
    if (runtime.outcome === 'running') this.save();
  }

  update(runtime: RuntimeSession | null, credited: boolean, blocked = false): void {
    const run = runtime?.expedition;
    if (!runtime || !run) {
      this.dismissMap();
      if (this.root.hidden !== true) this.root.hidden = true;
      this.runtime = null;
      return;
    }
    if (this.runtime !== runtime || this.generation !== runtime.runId) this.setup(runtime);
    const terminal = runtime.outcome !== 'running';
    // 弹层让位只影响展示。暂停期间仍维护检查点，终局入账或清理失败时保留提示。
    if (blocked || terminal) this.dismissMap();
    this.root.hidden = blocked && !terminal;
    this.root.classList.toggle('selecting', !run.mode);
    this.controls.hidden = terminal;
    if (runtime.outcome === 'floor-clear' && !credited) {
      this.status.textContent = this.slot?.exists
        ? '撤离结算待入账，已保留上次检查点。请重试结算。'
        : '撤离结算待入账，请在退出前重试结算。';
      return;
    }
    if (terminal && !this.completed) {
      try { this.slot?.write(null); this.completed = true; this.error = ''; }
      catch (error) { this.error = `清理检查点失败 · ${String(error)}`; }
    }
    if (run.mode && !terminal && (this.checkpointTick < 0 || runtime.tick - this.checkpointTick >= 30)) this.save();
    if (!this.map.hidden && this.drawnTick !== runtime.tick) {
      this.draw(runtime);
      this.drawnTick = runtime.tick;
    }
    this.status.textContent = this.error || (terminal ? '' : !run.mode ? '安全时自动记录位置、探索、清理和成长'
      : `已探索 ${run.visited.size} 格 · ${this.slot?.exists ? '已保存检查点' : '暂无检查点'}`);
    if (terminal && !this.error) this.root.hidden = true;
  }

  private draw(runtime: RuntimeSession): void {
    const run = runtime.expedition!, cleared = runtime.clearedRooms();
    const ctx = this.map.getContext('2d');
    if (!ctx) return;
    const cells: { position: Vec3; size: number; visited: boolean }[] = [];
    for (const d of run.plan.districts) {
      const { grid, cellSize } = d.map;
      for (let x = 0; x < grid.width; x++) for (let z = 0; z < grid.height; z++) {
        const local = identityTransform();
        local.position = [x * cellSize, 0, z * cellSize];
        cells.push({ position: composeTransform(d.world, local, identityTransform()).position,
          size: cellSize * Math.abs(d.world.scale[0]), visited: run.visited.has(JSON.stringify([d.id, x, z])) });
      }
    }
    const left = Math.min(...cells.map(c => c.position[0] - c.size / 2));
    const top = Math.min(...cells.map(c => c.position[2] - c.size / 2));
    const width = Math.max(...cells.map(c => c.position[0] + c.size / 2)) - left;
    const height = Math.max(...cells.map(c => c.position[2] + c.size / 2)) - top;
    const scale = Math.min(680 / width, 400 / height);
    const x = (p: Vec3) => 360 + (p[0] - left - width / 2) * scale;
    const y = (p: Vec3) => 220 + (p[2] - top - height / 2) * scale;
    ctx.fillStyle = '#121623';
    ctx.fillRect(0, 0, 720, 440);
    for (const cell of cells) {
      const side = Math.max(1, cell.size * scale - 2);
      ctx.fillStyle = cell.visited ? '#467778' : '#313747';
      ctx.fillRect(x(cell.position) - side / 2, y(cell.position) - side / 2, side, side);
    }
    ctx.strokeStyle = '#8494aa';
    ctx.lineWidth = 4;
    for (const [a, b] of this.roads) {
      ctx.beginPath(); ctx.moveTo(x(a), y(a)); ctx.lineTo(x(b), y(b)); ctx.stroke();
    }
    ctx.strokeStyle = '#60d5f5';
    ctx.lineWidth = 3;
    for (const c of run.plan.crossings) {
      ctx.beginPath(); ctx.moveTo(x(c.position), y(c.position)); ctx.lineTo(x(c.target.position), y(c.target.position)); ctx.stroke();
    }
    const pins: { x: number; y: number; text: string; color: string }[] = [];
    const mark = (p: Vec3, text: string, color: string): void => {
      pins.push({ x: Math.max(10, Math.min(710, x(p))), y: Math.max(10, Math.min(430, y(p))), text, color });
    };
    for (const o of run.plan.objectives) mark(o.position, (cleared.includes(o.id) ? '✓ ' : '') + o.name, cleared.includes(o.id) ? '#91c7b5' : '#ffd567');
    for (const e of run.plan.exits) mark(e.position, e.name, '#ff93bb');
    for (const c of run.plan.crossings) mark(c.position, '', '#60d5f5');
    mark(runtime.expeditionPosition, '你', '#ffffff');
    // 先保留所有点和通道，再依次放置名称。靠边或相邻时优先换侧，再上下错行。
    ctx.font = 'bold 17px system-ui';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const occupied = pins.map(p => ({ left: p.x - 10, right: p.x + 10, top: p.y - 10, bottom: p.y + 10 }));
    for (const c of run.plan.crossings) {
      const a = c.position, b = c.target.position;
      const steps = Math.ceil(Math.hypot(x(b) - x(a), y(b) - y(a)) / 12);
      for (let i = 1; i < steps; i++) {
        const px = x(a) + (x(b) - x(a)) * i / steps, py = y(a) + (y(b) - y(a)) * i / steps;
        occupied.push({ left: px - 5, right: px + 5, top: py - 5, bottom: py + 5 });
      }
    }
    const labels: { left: number; y: number; text: string; color: string }[] = [];
    const legend = ['北 ↑  ·  青色格已探索  ·  灰线为街道连接  ·  蓝线为跨区通道  ·  粉色为撤离点'];
    const place = (pin: typeof pins[number], text: string, rows: number): boolean => {
      const w = Math.ceil(ctx.measureText(text).width) + 10;
      if (w > 712) return false;
      for (let row = 0; row <= rows; row++) {
        for (const dy of row ? [-28 * row, 28 * row] : [0]) {
          const cy = pin.y + dy;
          if (cy < 17 || cy > 423) continue;
          for (const start of [pin.x + 11, pin.x - 11 - w, pin.x - w / 2]) {
            const left = Math.max(4, Math.min(716 - w, start)), right = left + w;
            const top = cy - 13, bottom = cy + 13;
            if (occupied.some(r => left < r.right && right > r.left && top < r.bottom && bottom > r.top)) continue;
            occupied.push({ left, right, top, bottom });
            labels.push({ left: left + 5, y: cy, color: pin.color, text });
            if (dy) {
              ctx.beginPath();
              ctx.moveTo(pin.x, pin.y);
              ctx.lineTo(Math.max(left + 5, Math.min(right - 5, pin.x)), cy);
              ctx.strokeStyle = pin.color;
              ctx.lineWidth = 1.5;
              ctx.stroke();
            }
            return true;
          }
        }
      }
      return false;
    };
    for (const pin of pins) {
      if (!pin.text || place(pin, pin.text, 3)) continue;
      const number = String(legend.length);
      const key = place(pin, number, 16) ? number : `距左 ${Math.round(pin.x / 7.2)}% 距顶 ${Math.round(pin.y / 4.4)}%`;
      legend.push(`${key} ${pin.text}`);
    }
    for (const pin of pins) {
      const shared = pin === pins[pins.length - 1] && pins.some(p => p !== pin && Math.hypot(p.x - pin.x, p.y - pin.y) < 10);
      ctx.fillStyle = pin.color;
      ctx.beginPath(); ctx.arc(pin.x, pin.y, shared ? 4 : 7, 0, 2 * Math.PI); ctx.fill();
    }
    ctx.strokeStyle = '#121623';
    ctx.lineWidth = 4;
    for (const label of labels) {
      ctx.fillStyle = label.color;
      ctx.strokeText(label.text, label.left, label.y);
      ctx.fillText(label.text, label.left, label.y);
    }
    this.legend.textContent = legend.join('  ·  ');
  }
}
