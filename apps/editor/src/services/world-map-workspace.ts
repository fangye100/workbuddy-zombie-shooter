import { WORLD_MAP_SIDES, worldMapNeighbor, type NodeId, type SceneNode, type WorldMapComponent, type WorldMapGrid, type WorldMapPort, type WorldMapRegion } from '@aether/scene';
import { sceneFingerprint, suggestDistrictOrigin, worldMapCandidates, type SpawnEditStore } from '@aether/runtime';
import { solveInWorker } from './world-map-worker-client';
import { openWorldMapOverview } from './world-map-overview';
import { t } from '../i18n';
import { loadWorldMapUnits } from './world-map-library';
import { districtPortLinks, type District } from './world-map-authoring';
import { displacedPorts, fitsGrid, pinPlacement, selectedPlacements, WorldMapGridView, type Cell } from './world-map-grid';
import './world-map-workspace.css';

interface WorkspacePort {
  store(): SpawnEditStore | null;
  locked(): boolean;
  apply(store: SpawnEditStore, district: District): Promise<NodeId>;
  history(redo: boolean): Promise<void>;
  save(): Promise<string>;
  focus(nodeId: NodeId, map: WorldMapComponent): void;
  changed(): void;
}

function districts(nodes: SceneNode[]): District[] {
  return nodes.flatMap(node => {
    const map = node.components.find(c => c.kind === 'WorldMap');
    return map ? [{ nodeId: node.id, name: node.name, map, position: node.transform.position }] : [];
  });
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag);
  item.className = className;
  item.textContent = t(text);
  return item;
}

function label(parent: HTMLElement, title: string, input: HTMLElement): void {
  const row = element('label');
  row.append(element('span', '', title), input);
  parent.append(row);
}

function button(parent: HTMLElement, title: string, run: () => void, className = ''): HTMLButtonElement {
  const item = element('button', className, title);
  item.type = 'button';
  item.onclick = run;
  parent.append(item);
  return item;
}

function numberField(value: number, min: number, step: string, update: (value: number) => void, max?: number): HTMLInputElement {
  const input = element('input');
  input.type = 'number';
  input.value = String(value);
  if (Number.isFinite(min)) input.min = String(min);
  input.step = step;
  if (max !== undefined) input.max = String(max);
  input.oninput = () => update(input.valueAsNumber);
  return input;
}

const firstCell = (): WorldMapRegion => ({ x: 0, z: 0, width: 1, height: 1 });

/** 选择、尚未应用的参数和候选属于工作区。正式布局、历史和保存均走场景作者状态。 */
export class WorldMapWorkspace {
  private readonly dialog = element('dialog', 'wm-workspace');
  private readonly resume = element('button', 'wm-resume', '返回地图布局');
  private readonly controls = element('fieldset', 'wm-controls');
  private readonly district = element('select');
  private readonly settings = element('section', 'wm-settings');
  private readonly stage = element('section', 'wm-stage');
  private readonly inspector = element('section', 'wm-inspector');
  private readonly dimensions = element('span');
  private readonly status = element('output', 'wm-status');
  private readonly gridView = new WorldMapGridView(region => {
    if (this.pending) return;
    this.selection = region;
    this.renderSelection();
  });
  private readonly applyButton: HTMLButtonElement;
  private readonly discardButton: HTMLButtonElement;
  private readonly saveButton: HTMLButtonElement;
  private readonly undoButton: HTMLButtonElement;
  private readonly redoButton: HTMLButtonElement;
  private readonly viewButton: HTMLButtonElement;
  private readonly newButton: HTMLButtonElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly generateButton: HTMLButtonElement;
  private readonly regionButton: HTMLButtonElement;
  private readonly overviewButton: HTMLButtonElement;
  private readonly cancelButton: HTMLButtonElement;
  private solving: AbortController | undefined;
  private readonly empty = element('div', 'wm-empty', '此场景还没有城区。新建城区并选择生成参数。');
  private current: District | null = null;
  private baseline = '';
  private selection = firstCell();
  private conflict: Cell | null = null;
  private dirty = false;
  private pending = false;
  private needsSolve = false;
  private invalidSize = false;
  private autoPosition = false;

  get hasDraft(): boolean { return this.dirty; }
  get busy(): boolean { return this.pending; }

  constructor(private readonly port: WorkspacePort) {
    this.dialog.setAttribute('aria-label', t('地图编辑器'));
    this.resume.type = 'button';
    this.resume.hidden = true;
    this.resume.onclick = () => this.open();
    const header = element('header');
    header.append(element('h2', '', '地图编辑器'));
    this.district.setAttribute('aria-label', t('当前城区'));
    this.district.onchange = () => this.load(this.district.value);
    header.append(this.district);
    this.overviewButton = button(header, '世界总览', () => {
      const store = this.port.store();
      if (store && this.current?.nodeId) openWorldMapOverview(store.document, this.current.nodeId, id => this.load(id));
    });
    this.newButton = button(header, '新建城区', () => void this.create());
    this.undoButton = button(header, '撤销', () => this.history(false), 'wm-push');
    this.redoButton = button(header, '重做', () => this.history(true));
    this.viewButton = button(header, '查看三维', () => this.showScene());
    this.saveButton = button(header, '保存场景', () => this.save());
    this.closeButton = button(header, '关闭', () => this.close());
    const toolbar = element('div', 'wm-toolbar');
    toolbar.append(this.dimensions);
    this.generateButton = button(toolbar, '生成全区', () => void this.run(() => this.generate(false)), 'wm-push wm-primary');
    this.regionButton = button(toolbar, '重排选区', () => void this.run(() => this.generate(true)));
    const surface = element('div', 'wm-surface');
    surface.append(this.gridView.canvas);
    const legend = element('div', 'wm-legend');
    legend.append(element('span', '', '北 ↑  ·  东 →'), element('span', 'wm-locked', '■ 已锁定'),
      element('span', 'wm-port', '● 外部接口'), element('span', 'wm-route', '━ 必经接口  ◆ 多路目标'),
      element('span', '', '拖动框选，或用 Shift + 方向键'));
    this.stage.append(toolbar, surface, legend);
    this.controls.append(this.settings, this.stage, this.inspector);
    const footer = element('footer');
    this.status.setAttribute('role', 'status');
    footer.append(this.status);
    this.cancelButton = button(footer, '取消生成', () => this.solving?.abort());
    this.cancelButton.hidden = true;
    this.discardButton = button(footer, '放弃草稿', () => this.load(this.current?.nodeId ?? null));
    this.applyButton = button(footer, '应用到场景', () => void this.apply(), 'wm-primary');
    this.dialog.append(header, this.controls, this.empty, footer);
    this.dialog.oncancel = e => { e.preventDefault(); this.close(); };
    this.dialog.onkeydown = e => {
      e.stopPropagation();
      if (!e.ctrlKey && !e.metaKey) return;
      const key = e.key.toLowerCase();
      if (key === 's') { e.preventDefault(); this.save(); }
      if (e.target instanceof HTMLInputElement) return;
      if (key === 'z' || key === 'y') { e.preventDefault(); this.history(key === 'y' || e.shiftKey); }
    };
    document.body.append(this.dialog);
    document.getElementById('editor-tools')!.prepend(this.resume);
  }

  open(): void {
    this.resume.hidden = true;
    if (!this.dialog.open) this.dialog.showModal();
    if (!this.dirty) this.load(this.current?.nodeId ?? null);
    else this.refresh();
  }

  private close(): void {
    if (this.pending) return;
    if (this.dirty) { this.message('请先应用或放弃地图草稿'); return; }
    this.dialog.close();
  }

  destroy(): void {
    this.solving?.abort();
    this.gridView.destroy();
    this.dialog.remove();
    this.resume.remove();
  }

  reset(): void {
    this.solving?.abort();
    this.current = null;
    this.dirty = false;
    this.resume.hidden = true;
    if (this.dialog.open) this.dialog.close();
  }

  private message(text: string, error = false): void {
    this.status.textContent = t(text);
    this.status.classList.toggle('wm-error', error);
  }

  private load(id: NodeId | null): void {
    const store = this.port.store();
    const all = districts(store?.document.nodes ?? []);
    this.current = structuredClone(all.find(d => d.nodeId === id) ?? all[0] ?? null);
    this.baseline = store ? sceneFingerprint(store.document) : '';
    this.dirty = this.needsSolve = this.invalidSize = false;
    this.autoPosition = false;
    this.selection = firstCell();
    this.conflict = null;
    this.render();
    this.message(!store ? '请先打开场景' : this.port.locked() ? '请停止 Play 并等待场景就绪' :
      store.dirty ? '场景有未保存修改' : '已载入场景布局');
    this.port.changed();
  }

  private async run(action: () => Promise<void>): Promise<void> {
    if (this.pending || this.port.locked()) return;
    this.pending = true;
    this.refresh();
    try { await action(); }
    catch (error) { this.message(error instanceof Error ? error.message : String(error), true); }
    finally { this.pending = false; this.refresh(); }
  }

  private async create(): Promise<void> {
    if (this.dirty) return;
    await this.run(async () => {
      const store = this.port.store();
      if (!store) throw new Error('请先打开场景');
      const baseline = sceneFingerprint(store.document);
      const units = await loadWorldMapUnits();
      if (!units.length) throw new Error('项目中没有地图单元，请先为模型添加 mapUnit 规格');
      if (this.port.store() !== store || sceneFingerprint(store.document) !== baseline) throw new Error('场景已改变，请重试');
      const map: WorldMapComponent = {
        kind: 'WorldMap', enabled: true, worldId: this.current?.map.worldId ?? 'world', cellSize: units[0]?.cellSize ?? 20,
        grid: { width: 5, height: 5, seed: 1, units, placements: [], ports: [],
          constraints: { manualOnly: units.filter(u => u.manualByDefault).map(u => u.id) } }, links: [], generated: [],
      };
      this.current = {
        nodeId: null, name: `城区 ${districts(store.document.nodes).length + 1}`, map,
        position: suggestDistrictOrigin(store.document, map),
      };
      this.autoPosition = true;
      this.baseline = baseline;
      this.selection = firstCell();
      this.invalidSize = false;
      this.change(true);
      this.render();
      await this.generate(false);
    });
  }

  private change(needsSolve: boolean): void {
    this.dirty = true;
    this.needsSolve ||= needsSolve;
    this.conflict = null;
    this.message(this.needsSolve ? '参数已更改，请生成布局' : '草稿待应用');
    this.refresh();
    this.port.changed();
  }

  refresh(): void {
    if (!this.dialog.open) return;
    const store = this.port.store();
    if (!this.pending && !this.dirty && store && this.baseline !== sceneFingerprint(store.document)) {
      this.load(this.current?.nodeId ?? null);
      return;
    }
    const locked = this.pending || this.port.locked() || !store;
    this.controls.disabled = locked;
    this.district.disabled = locked || this.dirty || !this.current;
    this.newButton.disabled = locked || this.dirty;
    this.closeButton.disabled = this.pending;
    this.undoButton.disabled = locked || this.dirty || !store?.undoDepth;
    this.redoButton.disabled = locked || this.dirty || !store?.redoDepth;
    this.viewButton.disabled = locked || this.dirty || !this.current?.nodeId;
    this.overviewButton.disabled = this.viewButton.disabled;
    this.saveButton.disabled = locked || this.dirty || !store?.dirty;
    this.discardButton.disabled = this.pending || !this.dirty;
    this.applyButton.disabled = locked || !this.dirty || this.needsSolve || this.invalidSize;
    this.generateButton.disabled = this.regionButton.disabled = this.invalidSize;
  }

  private render(): void {
    const all = districts(this.port.store()?.document.nodes ?? []);
    this.district.replaceChildren(...all.map(d => new Option(d.name, d.nodeId!)));
    if (this.current && !this.current.nodeId) this.district.add(new Option('新城区草稿', ''));
    this.district.value = this.current?.nodeId ?? '';
    this.empty.hidden = !!this.current;
    this.controls.hidden = !this.current;
    this.settings.replaceChildren();
    if (this.current) {
      this.renderSettings(this.current);
      this.renderSelection();
    }
    this.refresh();
  }

  private renderSettings(district: District): void {
    const { map } = district, { grid } = map;
    const panel = this.settings;
    panel.append(element('h3', '', '城区设置'));
    const name = element('input');
    name.value = district.name;
    name.oninput = () => { district.name = name.value; this.change(false); };
    label(panel, '城区名称', name);
    const world = element('input');
    world.value = map.worldId;
    world.oninput = () => { map.worldId = world.value; this.change(false); this.renderSelection(); };
    label(panel, '世界 ID', world);
    const positions = ['X', 'Y', 'Z'].map((axis, index) => {
      const input = numberField(district.position[index]!, -Infinity, 'any', value => {
        this.autoPosition = false;
        district.position[index] = value;
        this.change(false);
      });
      label(panel, `首格局部 ${axis}（米）`, input);
      return input;
    });
    const align = (): void => {
      const store = this.port.store();
      if (!this.autoPosition || !store || !(map.cellSize > 0)) return;
      district.position = suggestDistrictOrigin(store.document, map);
      positions.forEach((input, i) => { input.value = String(district.position[i]); });
    };
    const width = numberField(grid.width, 1, '1', () => resize(), 64);
    const height = numberField(grid.height, 1, '1', () => resize(), 64);
    const resize = (): void => {
      const w = width.valueAsNumber, h = height.valueAsNumber;
      this.invalidSize = !Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > 64 || h > 64 || w * h > 1024;
      this.change(true);
      if (this.invalidSize) { this.message('宽高须为 1–64 的整数，总格数最多 1024', true); return; }
      grid.width = w;
      grid.height = h;
      align();
      this.selection = firstCell();
      this.renderSelection();
    };
    label(panel, '宽度（格）', width);
    label(panel, '高度（格）', height);
    label(panel, '每格（米）', numberField(map.cellSize, .001, 'any', value => {
      map.cellSize = value; align(); this.change(false); this.renderSelection();
    }));
    const seed = numberField(grid.seed, 0, '1', value => { grid.seed = value; this.change(true); }, 4294967295);
    label(panel, '生成种子', seed);
    button(panel, '换一个种子', () => {
      grid.seed = crypto.getRandomValues(new Uint32Array(1))[0]!;
      seed.value = String(grid.seed);
      this.change(true);
    }, 'wm-wide');
    panel.append(element('h3', '', '通行单元占地比例'));
    for (const key of ['minRoadRatio', 'maxRoadRatio'] as const) {
      const lower = key === 'minRoadRatio';
      const ratio = grid.constraints?.[key] ?? (lower ? 0 : 1);
      label(panel, lower ? '最低（%）' : '最高（%）', numberField(Number((ratio * 100).toPrecision(12)), 0, 'any', value => {
        (grid.constraints ??= {})[key] = value / 100;
        this.change(true);
      }, 100));
    }
    panel.append(element('h3', '', '单元权重'), element('p', '', '勾选“手放”的单元只通过手工放置或锁定保留。'));
    const library = element('div', 'wm-library');
    button(panel, '选择项目单元…', () => void this.chooseUnits(grid, library), 'wm-wide');
    panel.append(library);
    for (const unit of grid.units) {
      const input = numberField(unit.weight, 0, 'any', value => { unit.weight = value; this.change(true); });
      input.title = unit.id;
      input.setAttribute('aria-label', unit.name + ' 权重');
      const row = element('div', 'wm-unit');
      const manual = element('input');
      manual.type = 'checkbox';
      manual.checked = !!grid.constraints?.manualOnly?.includes(unit.id);
      manual.setAttribute('aria-label', unit.name + ' 仅手放');
      manual.onchange = () => {
        const ids = new Set(grid.constraints?.manualOnly);
        if (manual.checked) ids.add(unit.id);
        else ids.delete(unit.id);
        (grid.constraints ??= {}).manualOnly = [...ids];
        this.change(true);
        this.renderSelection();
      };
      row.append(element('span', '', unit.name), input);
      label(row, '手放', manual);
      panel.append(row);
    }
  }

  private async chooseUnits(grid: WorldMapGrid, panel: HTMLElement): Promise<void> {
    await this.run(async () => {
      const library = await loadWorldMapUnits();
      const checked = new Set(grid.units.map(unit => unit.id));
      panel.replaceChildren(element('p', '', '采用最新规格，按单元 ID 保留权重。取消勾选会移除对应的自由落位。'));
      const search = element('input');
      search.type = 'search';
      search.className = 'wm-wide';
      search.placeholder = '筛选名称、ID 或目录';
      search.setAttribute('aria-label', search.placeholder);
      panel.append(search);
      const rows = new Map<string, { box: HTMLInputElement; text: string }>();
      search.oninput = () => {
        const query = search.value.trim().toLowerCase();
        for (const { box, text } of rows.values()) box.parentElement!.hidden = !text.includes(query);
      };
      button(panel, '仅勾选匹配项', () => {
        checked.clear();
        for (const [id, { box }] of rows) {
          box.checked = !box.parentElement!.hidden;
          if (box.checked) checked.add(id);
        }
      }, 'wm-wide');
      for (const unit of library) {
        const box = element('input');
        box.type = 'checkbox';
        box.checked = checked.has(unit.id);
        box.title = unit.model.path;
        rows.set(unit.id, { box, text: [unit.name, unit.id, unit.model.path].join(' ').toLowerCase() });
        box.onchange = () => { if (box.checked) checked.add(unit.id); else checked.delete(unit.id); };
        label(panel, unit.name, box);
      }
      button(panel, '采用所选单元', () => {
        // 选库期间仍可编辑权重，采用时读取最新值。
        const weights = new Map(grid.units.map(unit => [unit.id, unit.weight]));
        const units = library.filter(unit => checked.has(unit.id))
          .map(unit => ({ ...unit, weight: weights.get(unit.id) ?? unit.weight }));
        if (!units.length) { this.message('请至少选取一个单元', true); return; }
        const retained = grid.placements.filter(p => units.some(u => u.id === p.unitId && u.rotations.includes(p.rotation)));
        if (grid.placements.some(p => p.locked && !retained.includes(p))) {
          this.message('所选库缺少已锁定的单元或旋转，请先解锁', true);
          return;
        }
        if (this.invalidSize) { this.message('请先修正网格尺寸', true); return; }
        const manual = new Set(grid.constraints?.manualOnly);
        (grid.constraints ??= {}).manualOnly = units.filter(u =>
          weights.has(u.id) ? manual.has(u.id) : u.manualByDefault).map(u => u.id);
        const dressing = this.current?.map.dressing;
        if (dressing) for (const unit of grid.units) if (!checked.has(unit.id)) delete dressing.slots[unit.id];
        grid.units = units;
        grid.placements = retained;
        this.change(true);
        this.render();
      }, 'wm-wide');
      button(panel, '取消', () => panel.replaceChildren(), 'wm-wide');
    });
  }

  private renderSelection(): void {
    if (!this.current) return;
    const { grid, cellSize } = this.current.map;
    const area = this.selection;
    this.dimensions.textContent = `${grid.width} × ${grid.height} 格 · ${grid.width * cellSize} × ${grid.height * cellSize} m`;
    this.gridView.update(grid, area, this.conflict);
    const panel = this.inspector;
    panel.replaceChildren(element('h3', '', `选区 (${area.x}, ${area.z}) · ${area.width} × ${area.height}`));
    this.renderResizeIssues(grid);
    const selected = selectedPlacements(grid, area);
    const locked = selected.filter(p => p.locked).length;
    panel.append(element('p', '', `${selected.length} 个单元，${locked} 个已锁定`));
    const actions = element('div', 'wm-actions');
    panel.append(actions);
    const lock = (value: boolean): void => {
      for (const p of selected) p.locked = value;
      this.change(false);
      this.renderSelection();
    };
    button(actions, '锁定选区', () => lock(true)).disabled = selected.length === locked;
    button(actions, '解锁选区', () => lock(false)).disabled = locked === 0;
    if (area.width !== 1 || area.height !== 1) {
      panel.append(element('p', '', '重排保留框外、跨界和已锁定的单元。单击一格可编辑落位和边界。'));
      return;
    }
    const placed = selected[0];
    if (placed) {
      const unit = grid.units.find(u => u.id === placed.unitId)!;
      panel.append(element('p', '', `${unit.name} · ${placed.rotation * 90}° · ${unit.width} × ${unit.height} 格`));
    }
    this.renderBoundary(grid);
    this.renderRoutes(grid);
    panel.append(element('h3', '', '可放置单元'));
    if (placed?.locked) { panel.append(element('p', '', '先解锁此单元即可更换或旋转。')); return; }
    try {
      const candidates = worldMapCandidates(this.resizedGrid(grid), area.x, area.z);
      if (!candidates.length) { panel.append(element('p', '', '没有匹配的单元，请检查边界与锁定条件。')); return; }
      const choices = element('select');
      choices.setAttribute('aria-label', '候选单元与旋转');
      for (const [index, p] of candidates.entries()) {
        const unit = grid.units.find(u => u.id === p.unitId)!;
        choices.add(new Option(`${unit.name} · ${p.rotation * 90}°`, String(index)));
        if (p.unitId === placed?.unitId && p.rotation === placed.rotation) choices.value = String(index);
      }
      panel.append(choices);
      button(panel, '放置并锁定', () => {
        const chosen = candidates[Number(choices.value)]!;
        this.current!.map.grid.placements = pinPlacement(grid, chosen).placements;
        this.change(true);
        this.renderSelection();
      }, 'wm-wide');
      panel.append(element('p', '', '候选按边界和锁定单元筛选。放置后生成全区以衔接周围街道。'));
    } catch (error) { panel.append(element('p', 'wm-error', String(error))); }
  }

  private renderResizeIssues(grid: WorldMapGrid): void {
    const ports = displacedPorts(grid);
    const locks = grid.placements.filter(p => p.locked && !fitsGrid(grid, p));
    const outside = (p: Cell) => p.x >= grid.width || p.z >= grid.height;
    const targets = grid.constraints?.targets?.filter(outside) ?? [];
    const roads = grid.constraints?.roads?.filter(p => outside(p) ||
      worldMapNeighbor(p.z * grid.width + p.x, WORLD_MAP_SIDES.indexOf(p.side), grid.width, grid.height) < 0) ?? [];
    if (!ports.length && !locks.length && !targets.length && !roads.length) return;
    const panel = element('section', 'wm-issues');
    this.inspector.append(panel);
    panel.append(element('h3', 'wm-error', '尺寸冲突'),
      element('p', '', '可调回原尺寸保留约束，或逐项处理后重新生成。'));
    const change = (): void => {
      this.change(true);
      this.renderSelection();
    };
    for (const target of targets) {
      button(panel, `移除越界目标 (${target.x}, ${target.z})`, () => {
        grid.constraints!.targets = grid.constraints!.targets!.filter(p => p !== target);
        change();
      });
    }
    for (const road of roads) {
      button(panel, `移除越界骨架 (${road.x}, ${road.z}) ${road.side}`, () => {
        grid.constraints!.roads = grid.constraints!.roads!.filter(p => p !== road);
        change();
      });
    }
    for (const { port, target } of ports) {
      panel.append(element('p', '', `出口 (${port.x}, ${port.z}) ${port.side} · ${port.socket} 已离开外缘`));
      if (this.renderConnection(panel, port, false)) continue;
      const actions = element('div', 'wm-actions');
      panel.append(actions);
      if (target) {
        button(actions, `移至 (${target.x}, ${target.z})`, () => {
          Object.assign(port, target);
          this.selection = { x: target.x, z: target.z, width: 1, height: 1 };
          change();
        });
      } else actions.append(element('span', '', '最近的同侧出口已占用'));
      button(actions, '移除此出口', () => {
        grid.ports = grid.ports.filter(p => p !== port);
        change();
      });
    }
    for (const placement of locks) {
      panel.append(element('p', '', `锁定单元 (${placement.x}, ${placement.z}) · ${placement.unitId} 超出范围`));
      button(panel, '解锁此单元', () => { placement.locked = false; change(); });
    }
    this.message('请先处理右侧的尺寸冲突', true);
  }

  private renderRoutes(grid: WorldMapGrid): void {
    const { x, z } = this.selection;
    const panel = this.inspector;
    panel.append(element('h3', '', '道路骨架'));
    const target = element('input');
    target.type = 'checkbox';
    const otherTargets = (grid.constraints?.targets ?? []).filter(p => p.x !== x || p.z !== z);
    target.checked = otherTargets.length < (grid.constraints?.targets?.length ?? 0);
    target.onchange = () => {
      (grid.constraints ??= {}).targets = target.checked ? [...otherTargets, { x, z }] : otherTargets;
      this.change(true);
      this.renderSelection();
    };
    label(panel, '多路目标', target);
    panel.append(element('p', '', '标记两处以上目标，要求目标间有两条可绕行路线。指定边上的接口可固定道路走向。'));
    const roads = grid.constraints?.roads ?? [];
    for (const [index, side] of WORLD_MAP_SIDES.entries()) {
      const next = worldMapNeighbor(z * grid.width + x, index, grid.width, grid.height);
      if (next < 0) continue;
      const opposite = WORLD_MAP_SIDES[(index + 2) % 4];
      const road = roads.find(p => (p.x === x && p.z === z && p.side === side)
        || (p.x === next % grid.width && p.z === Math.floor(next / grid.width) && p.side === opposite));
      const select = element('select');
      select.add(new Option(t('自由匹配'), ''));
      const sockets = new Set(grid.units.flatMap(u => u.ports.map(p => p.socket)));
      if (road) sockets.add(road.socket);
      for (const socket of sockets) select.add(new Option(socket, socket));
      select.value = road?.socket ?? '';
      select.onchange = () => {
        const updated = roads.filter(p => p !== road);
        if (select.value) updated.push({ x, z, side, socket: select.value });
        (grid.constraints ??= {}).roads = updated;
        this.change(true);
        this.renderSelection();
      };
      label(panel, ['向北', '向东', '向南', '向西'][index]!, select);
    }
  }

  private renderBoundary(grid: WorldMapGrid): void {
    const { x, z } = this.selection;
    const sides: [WorldMapPort['side'], string, boolean][] = [
      ['N', '北侧', z === 0], ['E', '东侧', x === grid.width - 1],
      ['S', '南侧', z === grid.height - 1], ['W', '西侧', x === 0],
    ];
    const edges = sides.filter(([, , outside]) => outside);
    if (!edges.length) return;
    this.inspector.append(element('h3', '', '外部接口'));
    const sockets = new Set(grid.units.flatMap(u => u.ports.map(p => p.socket)));
    for (const [side, title] of edges) {
      const select = element('select');
      const match = (p: WorldMapPort): boolean => p.x === x && p.z === z && p.side === side;
      const port = grid.ports.find(match);
      const current = port?.socket ?? '';
      if (current) sockets.add(current);
      select.add(new Option('封闭', ''));
      for (const socket of sockets) select.add(new Option(socket, socket));
      select.value = current;
      select.onchange = () => {
        grid.ports = grid.ports.filter(p => !match(p));
        if (select.value) grid.ports.push({ x, z, side, socket: select.value });
        this.change(true);
        this.renderSelection();
      };
      label(this.inspector, title, select);
      if (port) select.disabled = this.renderConnection(this.inspector, port, true);
    }
  }

  /** 已连接的接口需先由声明方解除，避免改边界或缩图留下断链。 */
  private renderConnection(panel: HTMLElement, port: WorldMapPort, allowNew: boolean): boolean {
    const current = this.current!;
    if (!current.nodeId) {
      if (allowNew) panel.append(element('p', '', '应用新城区后可连接其他城区。'));
      return false;
    }
    const all = districts(this.port.store()?.document.nodes ?? []);
    const { connection, candidates } = districtPortLinks(current, all, port);
    const endpoint = (name: string, p: WorldMapPort): string => `${name} (${p.x}, ${p.z}) ${p.side}`;
    if (connection) {
      const other = endpoint(connection.name, connection.port);
      panel.append(element('p', '', `双向连接 ↔ ${other}`));
      if (connection.owned) {
        button(panel, '解除跨区连接', () => {
          current.map.links = current.map.links.filter(link => link !== connection.link);
          this.change(false);
          this.renderSelection();
        });
      } else panel.append(element('p', '', `请到 ${other} 解除连接。`));
      return true;
    }
    if (!allowNew) return false;
    if (!candidates.length) {
      panel.append(element('p', '', '同一世界暂无方向相反、类型匹配的空闲出口。'));
      return false;
    }
    const select = element('select');
    select.setAttribute('aria-label', `${port.side} 跨区连接`);
    select.add(new Option('连接其他城区…', ''));
    candidates.forEach(({ name, to }, index) => select.add(new Option(endpoint(name, to), String(index))));
    select.onchange = () => {
      if (select.value === '') return;
      const { target, to } = candidates[Number(select.value)]!;
      current.map.links.push({ from: { ...port }, target, to: { ...to } });
      this.change(false);
      this.renderSelection();
    };
    panel.append(select);
    return false;
  }

  /** 缩小画布时，只允许重算越界的自由单元。固定落位和外部接口必须由作者显式调整。 */
  private resizedGrid(grid: WorldMapGrid): WorldMapGrid {
    return { ...grid, placements: grid.placements.filter(p => p.locked || fitsGrid(grid, p)) };
  }

  private async generate(local: boolean): Promise<void> {
    const district = this.current;
    if (!district || this.invalidSize) return;
    this.solving = new AbortController();
    this.cancelButton.hidden = false;
    this.message('正在生成布局…');
    try {
      const grid = district.map.grid;
      const result = await solveInWorker(this.resizedGrid(grid), local ? { region: this.selection } : {}, this.solving.signal);
      if (this.current !== district || this.solving.signal.aborted) return;
      if (!result.ok) {
        this.conflict = result.x !== undefined && result.z !== undefined ? { x: result.x, z: result.z } : null;
        this.renderSelection();
        this.message(`${result.code} · ${result.message}（回溯 ${result.backtracks} 次）`, true);
        return;
      }
      if (JSON.stringify(grid.placements) === JSON.stringify(result.placements) && !this.needsSolve) {
        this.message('当前约束与种子得到相同布局。可更换种子或扩大选区。');
        return;
      }
      grid.placements = result.placements;
      this.needsSolve = false;
      this.change(false);
      this.renderSelection();
      this.message(`已生成 ${grid.placements.length} 个单元，回溯 ${result.backtracks} 次。应用后可在三维场景中查看。`);
    } finally {
      this.solving = undefined;
      this.cancelButton.hidden = true;
    }
  }

  private async apply(): Promise<void> {
    if (!this.current || !this.dirty || this.needsSolve || this.invalidSize) return;
    const draft = this.current;
    await this.run(async () => {
      const store = this.port.store();
      if (!store) throw new Error('请先打开场景');
      this.message('正在校验单元资产…');
      if (this.port.locked() || sceneFingerprint(store.document) !== this.baseline) {
        throw new Error('作者场景已改变，请放弃草稿并基于最新场景重试');
      }
      const id = await this.port.apply(store, draft);
      this.load(id);
      this.message('布局已应用，可撤销或保存场景。');
    });
  }

  private history(redo: boolean): void {
    if (this.dirty) { this.message('请先应用或放弃地图草稿'); return; }
    void this.run(async () => {
      const id = this.current?.nodeId ?? null;
      await this.port.history(redo);
      this.load(id);
      this.message(redo ? '已重做' : '已撤销');
    });
  }

  private save(): void {
    if (this.dirty) { this.message('请先应用或放弃地图草稿'); return; }
    void this.run(async () => {
      const message = await this.port.save();
      this.load(this.current?.nodeId ?? null);
      this.message(message, !!this.port.store()?.dirty);
    });
  }

  private showScene(): void {
    if (this.dirty || !this.current?.nodeId || this.port.locked()) return;
    this.port.focus(this.current.nodeId, this.current.map);
    this.dialog.close();
    this.resume.hidden = false;
  }
}
