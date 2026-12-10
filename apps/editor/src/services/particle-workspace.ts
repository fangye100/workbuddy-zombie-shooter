import type { GpuContext } from '@aether/gfx';
import { resolveVfxComposition, type VfxAsset, type VfxEffectDefinition } from '@aether/scene';
import { vfxCompositionProgram } from '@aether/runtime';
import type { VfxCatalog } from './vfx-catalog';
import { editParticleAsset, openParticleDocument, parseParticleNumber } from './particle-asset';
import { particleCurveControls, type ParticleFieldEdit } from './particle-curve-control';
import { particleCompositionControls, spriteKeys } from './particle-composition-control';
import type { ParticlePreviewSource } from './particle-preview-clock';
import { ParticlePreviewView } from './particle-preview-view';
import { SPRITE_PREVIEW_STEP } from './vfx-sprite-preview';
import type { VfxDocument } from './vfx-document';
import './particle-workspace.css';

const LAST_SOURCE = 'aether.particle-workspace.source';
const INITIAL_SEED = 7;

export class ParticleWorkspace {
  private readonly dialog = document.createElement('dialog');
  private readonly canvas = document.createElement('canvas');
  private readonly sourceControls = document.createElement('fieldset');
  private readonly path = document.createElement('input');
  private readonly files = document.createElement('select');
  private readonly effects = document.createElement('select');
  private readonly saveTarget = document.createElement('p');
  private readonly sourceStatus = document.createElement('p');
  private readonly restorePathButton: HTMLButtonElement;
  private readonly fields = document.createElement('fieldset');
  private readonly combinations = document.createElement('fieldset');
  private readonly saveButton: HTMLButtonElement;
  private readonly undoButton: HTMLButtonElement;
  private readonly redoButton: HTMLButtonElement;
  private readonly discardButton: HTMLButtonElement;
  private readonly transport = document.createElement('fieldset');
  private readonly playButton: HTMLButtonElement;
  private readonly seed = document.createElement('input');
  private readonly loop = document.createElement('input');
  private readonly clock = document.createElement('output');
  private readonly status = document.createElement('p');
  private readonly previewStatus = document.createElement('p');
  private readonly badFields = new Map<HTMLElement, string>();
  private model: VfxDocument | null = null;
  private view: ParticlePreviewView | null = null;
  private loading: AbortController | null = null;
  private choicesRequest = 0;
  private choicesOpened = false;
  private previewError = '';
  private activeKey = '';
  private compositionKey = '';
  private layerId = '';
  private soloId = '';
  private timeline: ((seconds: number, asset: VfxAsset) => void) | undefined;
  private previewSeed = INITIAL_SEED;
  private lastReleased: ReturnType<ParticlePreviewView['snapshot']>['lastReleased'] = null;
  private lastViewportReleased = false;

  constructor(private readonly gpu: GpuContext, private readonly port: {catalog: VfxCatalog; playing(): boolean; message(text: string): void}) {
    this.dialog.id = 'particle-workspace';
    this.dialog.className = 'particle-workspace';
    this.dialog.setAttribute('aria-labelledby', 'particle-workspace-title');
    const header = document.createElement('header');
    const title = document.createElement('h2'); title.id = 'particle-workspace-title'; title.textContent = '粒子编辑器';
    const subtitle = document.createElement('p'); subtitle.textContent = '独立 VFX 资产 · Sprite 与多层组合';
    const heading = document.createElement('div'); heading.append(title, subtitle);
    header.append(heading);
    this.button(header, '关闭粒子编辑器', () => this.close());

    const body = document.createElement('div'); body.className = 'pw-body';
    const viewport = document.createElement('section'); viewport.className = 'pw-viewport';
    const viewBar = document.createElement('div'); viewBar.className = 'pw-view-bar';
    const viewName = document.createElement('strong'); viewName.textContent = '3D View';
    const hint = document.createElement('span'); hint.textContent = '拖动环绕 · 滚轮缩放';
    viewBar.append(viewName, hint);
    this.button(viewBar, '重置预览机位', () => { const source = this.previewSource; if (source) this.view?.frameEffect(source); });
    this.canvas.setAttribute('aria-label', '粒子 WebGPU 3D 预览');
    const playback = document.createElement('div'); playback.className = 'pw-actions';
    this.playButton = this.button(playback, '播放', () => {
      const clock = this.view?.clock; if (!clock) return;
      if (clock.paused) clock.play(); else clock.pause();
    });
    this.button(playback, '单步', () => { this.view?.clock?.step(); this.view?.draw(); });
    this.button(playback, '固定种子重播', () => {
      const seed = parseParticleNumber('预览种子', this.seed.value);
      if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('预览种子必须为 0–4294967295 的整数');
      this.previewSeed = seed; this.view?.clock?.replay(seed); this.view?.draw(); this.remember();
    });
    this.seed.type = 'number'; this.seed.min = '0'; this.seed.max = String(0xffffffff); this.seed.step = '1'; this.seed.value = String(INITIAL_SEED);
    this.loop.type = 'checkbox'; this.loop.checked = true;
    this.loop.onchange = () => { if (this.view?.clock) this.view.clock.loop = this.loop.checked; this.remember(); };
    this.label(playback, '预览种子（重播时生效）', this.seed);
    this.label(playback, '循环预览', this.loop);
    this.clock.setAttribute('aria-label', '粒子预览时间');
    this.transport.append(playback, this.clock);
    viewport.append(viewBar, this.canvas, this.transport, this.previewStatus);

    const sidebar = document.createElement('section'); sidebar.className = 'pw-sidebar';
    const sourceLegend = document.createElement('legend'); sourceLegend.textContent = '打开资源'; this.sourceControls.append(sourceLegend);
    this.path.placeholder = 'assets/vfx/示例.vfx.json';
    this.label(this.sourceControls, '项目 VFX 资源', this.files);
    this.files.onchange = () => { if (this.files.value) this.path.value = this.files.value; this.openPathChanged(); };
    this.label(this.sourceControls, '粒子资源路径', this.path);
    this.path.oninput = () => { this.files.value = this.path.value.trim(); this.openPathChanged(); };
    const sources = document.createElement('div'); sources.className = 'pw-actions';
    this.button(sources, '打开粒子资源', () => this.readSource(this.path.value));
    this.button(sources, '放弃草稿并重读', () => { if (this.model) return this.readSource(this.model.path, this.activeKey, true, this.compositionKey); });
    this.restorePathButton = this.button(sources, '改回当前资产路径', () => {
      if (this.model) this.setOpenPath(this.model.path);
      this.openPathChanged();
    });
    this.sourceStatus.id = 'particle-open-status'; this.sourceStatus.setAttribute('role', 'status');
    this.sourceControls.append(sources, this.sourceStatus);
    this.label(this.sourceControls, 'Sprite 效果条目', this.effects);
    this.effects.onchange = () => {
      if (this.badFields.size) { this.effects.value = this.activeKey; this.showValidation(); return; }
      this.activeKey = this.effects.value; this.remember(); this.renderFields(); void this.selectPreview();
    };
    const editing = document.createElement('div'); editing.className = 'pw-actions';
    this.saveButton = this.button(editing, '保存粒子资产', () => this.save());
    this.saveTarget.id = 'particle-save-target'; this.saveTarget.className = 'pw-save-target';
    this.saveButton.setAttribute('aria-describedby', this.saveTarget.id);
    this.undoButton = this.button(editing, '撤销粒子参数', () => this.history(false));
    this.redoButton = this.button(editing, '重做粒子参数', () => this.history(true));
    this.discardButton = this.button(editing, '放弃草稿并关闭', () => this.close(true));
    this.status.setAttribute('role', 'status');
    sidebar.append(this.sourceControls, this.saveTarget, this.combinations, this.fields, editing, this.status);
    body.append(viewport, sidebar); this.dialog.append(header, body); document.body.append(this.dialog);

    this.dialog.addEventListener('cancel', e => { e.preventDefault(); this.close(); });
    this.dialog.addEventListener('close', () => { if (!this.dialog.open) this.releaseSession(); });
    this.dialog.addEventListener('keydown', e => {
      e.stopPropagation();
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === 's') { e.preventDefault(); void this.run(() => this.save()); }
    });
    this.sync();
  }

  get hasDraft(): boolean { return this.badFields.size > 0 || !!this.model?.dirty || !!this.model?.busy; }
  get saving(): boolean { return !!this.model?.busy; }
  private get combination() { return this.model && resolveVfxComposition(this.model.value, this.compositionKey); }
  private get layer() { return this.combination?.layers.find(l => l.id === this.layerId) ?? this.combination?.layers[0]; }
  private get effectKey() { return this.layer?.effectKey ?? this.activeKey; }
  private get effect() { return this.model?.value.effects[this.effectKey]; }
  private get previewSource(): ParticlePreviewSource | undefined {
    return this.model && this.combination ? vfxCompositionProgram(this.model.value, this.compositionKey, this.soloId || undefined) : this.effect;
  }
  private get unfilteredPreviewSource(): ParticlePreviewSource | undefined {
    return this.model && this.combination && this.soloId ? vfxCompositionProgram(this.model.value,this.compositionKey) : this.previewSource;
  }
  private get hasPendingPath(): boolean { return !!this.model && this.path.value.trim() !== this.model.path; }

  private setOpenPath(path: string): void { this.path.value = path; this.files.value = path; }
  private openPathChanged(): void { this.sourceStatus.textContent = ''; this.sync(); }

  open(): void {
    if (this.port.playing()) { this.port.message('请先停止 Play，再打开粒子编辑器'); return; }
    if (this.dialog.open) return;
    this.dialog.showModal();
    this.lastViewportReleased = false;
    this.previewError = '';
    try { this.view = new ParticlePreviewView(this.gpu, this.canvas); }
    catch (error) { this.previewError = String(error); }
    this.loadChoices();
    if (this.model) void this.selectPreview(); // interrupted by Play; keep the author draft
    else {
      try {
        const last = JSON.parse(sessionStorage.getItem(LAST_SOURCE) ?? 'null') as {path: string; key: string; composition?: string; seed?: number; loop?: boolean} | null;
        if (last && typeof last.path === 'string' && typeof last.key === 'string') {
          if (typeof last.seed === 'number' && Number.isInteger(last.seed) && last.seed >= 0 && last.seed <= 0xffffffff) this.previewSeed = last.seed;
          this.seed.value = String(this.previewSeed); this.loop.checked = last.loop !== false;
          this.path.value = last.path; void this.run(() => this.readSource(last.path, last.key, false, typeof last.composition === 'string' ? last.composition : ''));
        }
      } catch { /* optional per-tab convenience */ }
    }
    this.sync();
  }

  private loadChoices(): void {
    const request = ++this.choicesRequest;
    // The first open can join startup. Reopening can follow an external edit, so issue a new read.
    const pending = this.choicesOpened ? this.port.catalog.refresh() : this.port.catalog.readFresh();
    this.choicesOpened = true;
    void this.run(async () => {
      try {
        const entries = await pending;
        if (this.choicesRequest !== request) return;
        this.files.replaceChildren(new Option('选择资源或输入路径', ''), ...entries.map(f => new Option(f.name, f.path)));
        this.files.value = this.path.value;
      } catch (error) {
        if (this.choicesRequest === request) throw error;
      }
    });
  }

  private async readSource(path: string, preferred = '', discard = false, composition = ''): Promise<void> {
    if (this.model?.busy || (!discard && this.hasDraft)) {
      this.sourceStatus.textContent = '请先保存或明确放弃当前草稿'; return;
    }
    this.loading?.abort();
    const pending = this.loading = new AbortController();
    this.sourceStatus.textContent = '正在读取粒子资源…'; this.sync();
    try {
      const model = await openParticleDocument(path.trim(), pending.signal);
      if (this.loading !== pending) return;
      const keys = spriteKeys(model.value);
      this.model = model; this.setOpenPath(model.path);
      this.compositionKey = resolveVfxComposition(model.value, composition) ? composition : '';
      this.layerId = ''; this.soloId = '';
      this.activeKey = keys.includes(preferred) ? preferred : keys[0]!;
      this.effects.replaceChildren(...keys.map(key => new Option(key, key))); this.effects.value = this.activeKey;
      this.remember(); this.renderComposition(); this.renderFields(); this.message('');
      this.sourceStatus.textContent = `已打开 ${model.value.name}`;
      void this.selectPreview();
    } catch (error) {
      if (this.loading !== pending || pending.signal.aborted) return;
      if (this.model) this.setOpenPath(this.model.path);
      this.sourceStatus.textContent = `无法打开 ${path.trim()}：${error instanceof Error ? error.message : String(error)}${this.model ? '；仍在编辑当前资产' : ''}`;
    } finally {
      if (this.loading === pending) { this.loading = null; this.sync(); }
    }
  }

  private async selectPreview(preserve = false): Promise<void> {
    const {view, previewSource} = this;
    if (!view || !previewSource) return;
    this.previewError = '';
    try { await view.select(previewSource, this.previewSeed, this.loop.checked, preserve, this.unfilteredPreviewSource); }
    catch (error) { if (view === this.view) this.previewError = String(error); }
    this.sync();
  }

  private remember(): void {
    if (!this.model) return;
    try { sessionStorage.setItem(LAST_SOURCE, JSON.stringify({path: this.model.path, key: this.activeKey,
      composition: this.compositionKey, seed: this.previewSeed, loop: this.loop.checked})); } catch { /* optional */ }
  }

  private renderComposition(): void {
    if (!this.model || !this.combinations) return;
    if (this.compositionKey && !this.combination) this.compositionKey = '';
    if (this.soloId && !this.combination?.layers.some(l => l.id === this.soloId && l.enabled)) this.soloId = '';
    this.timeline = particleCompositionControls(this.combinations, this.model.value, this.compositionKey, this.layer?.id ?? '', this.soloId,
      (this.view?.clock?.tick ?? 0) * SPRITE_PREVIEW_STEP, {
        edit: (input, change, restore) => this.editAsset(input, change, restore), invalid: () => this.badFields.size > 0,
        selectLayer: id => {this.layerId = id; this.renderComposition(); this.renderFields(); this.refreshEffect();},
        selectComposition: key => {
          this.compositionKey = key; this.layerId = ''; this.soloId = '';
          this.remember(); this.renderComposition(); this.renderFields(); void this.selectPreview(); this.sync();
        },
        soloLayer: id => {this.soloId = id; this.renderComposition(); this.refreshEffect();},
      });
  }

  private renderFields(): void {
    this.badFields.clear(); this.fields.replaceChildren();
    const model = this.model, effect = this.effect; if (!model || !effect) return;
    const number = (label: string, value: number, min: number, max: number, set: (e: VfxEffectDefinition, value: number) => void) => {
      const input = document.createElement('input'); input.type = 'number'; input.step = 'any'; input.required = true;
      input.min = String(min); input.max = String(max); input.value = String(value);
      input.oninput = () => this.edit(input, e => set(e, parseParticleNumber(label, input.value)));
      this.label(this.fields, label, input);
    };
    const color = document.createElement('input'); color.type = 'color'; color.value = effect.color;
    color.oninput = () => this.edit(color, e => { e.color = color.value; }); this.label(this.fields, '粒子颜色', color);
    number('宽度（m）', effect.size[0], .001, 20, (e, n) => { e.size[0] = n; });
    number('高度（m）', effect.size[1], .001, 20, (e, n) => { e.size[1] = n; });
    number('寿命（s）', effect.duration, .01, 5, (e, n) => { e.duration = n; });
    const blend = document.createElement('select'); blend.add(new Option('Alpha', 'alpha')); blend.add(new Option('Additive', 'additive'));
    blend.value = effect.blend;
    blend.onchange = () => this.edit(blend, e => { e.blend = blend.value as VfxEffectDefinition['blend']; });
    this.label(this.fields, '混合方式', blend);
    const backend = document.createElement('select'); backend.add(new Option('CPU 模拟', 'cpu')); backend.add(new Option('GPU 模拟', 'gpu'));
    backend.value = effect.backend ?? 'cpu';
    backend.onchange = () => this.edit(backend, e => {
      const next = backend.value === 'gpu' ? 'gpu' : 'cpu';
      if (next === 'cpu' && e.emission && (e.emission.rate > 120 || e.emission.maxParticles > 128)) {
        throw new Error('切换 CPU 前，请将速率降至 120 个/s、粒子容量降至 128 以内，再选后端');
      }
      e.backend = next;
    });
    this.label(this.fields, '模拟后端', backend);
    if (effect.emission) {
      number('发射速率（个/s）', effect.emission.rate, .1, 2400, (e, n) => {
        const max = e.backend === 'gpu' ? 2400 : 120;
        if (n < .1 || n > max) throw new Error(`当前后端的发射速率范围为 0.1–${max} 个/s`);
        e.emission!.rate = n;
      });
      number('粒子容量', effect.emission.maxParticles, 1, 1024, (e, n) => { e.emission!.maxParticles = n; });
      number('发射速度（m/s）', effect.emission.speed, 0, 30, (e, n) => { e.emission!.speed = n; });
      number('扩散角（°）', effect.emission.spreadDeg, 0, 180, (e, n) => { e.emission!.spreadDeg = n; });
      for (const [i, axis] of ['X', 'Y', 'Z'].entries()) {
        number('发射加速度 ' + axis + '（m/s²）', effect.emission.acceleration?.[i] ?? 0, -30, 30, (e, n) => {
          if (Math.abs(n) > 30) throw new Error('发射加速度 ' + axis + ' 必须在 −30–30 m/s² 内');
          const emission = e.emission!;
          // A displayed zero on an unset axis does not materialize the optional vector.
          if (emission.acceleration || n !== 0) (emission.acceleration ??= [0, 0, 0])[i] = n;
        });
      }
    } else {
      const hint = document.createElement('p'); hint.textContent = '此条目没有持续发射参数；每轮预览播放一个 Sprite。'; this.fields.append(hint);
    }
    this.fields.append(...particleCurveControls(() => this.effect!, (input, apply) => this.edit(input, apply)));
  }

  private edit(input: Parameters<ParticleFieldEdit>[0], edit: (e: VfxEffectDefinition) => void): boolean {
    const key = this.effectKey;
    return this.editAsset(input, asset => {
      const effect = asset.effects[key];
      if (effect?.kind !== 'sprite') throw new Error('请选择 sprite 条目');
      edit(effect);
    });
  }

  private editAsset(input: Parameters<ParticleFieldEdit>[0], edit: (asset: VfxAsset) => void, restore?: () => void): boolean {
    if (!this.model || this.model.busy || this.loading || this.port.playing()) { restore?.(); return false; }
    try {
      const changed = editParticleAsset(this.model, edit);
      input.removeAttribute('aria-invalid'); this.badFields.delete(input);
      if (changed) this.refreshEffect();
      if (this.badFields.size) this.showValidation();
      else this.message(this.model.dirty ? '有效参数已用于预览 · 未保存' : '已与磁盘一致');
      this.sync(); return true;
    } catch (error) {
      if (restore) {
        restore(); input.removeAttribute('aria-invalid'); this.badFields.delete(input);
        const remaining = this.badFields.size ? '；另有未修正输入：' + [...new Set(this.badFields.values())].join('；') : '';
        this.message('未应用，已恢复原值：' + String(error) + remaining); this.sync(); return false;
      }
      if (input.tagName?.toLowerCase() === 'button') { this.message(String(error)); this.sync(); return false; }
      input.setAttribute('aria-invalid', 'true'); this.badFields.set(input, String(error));
      this.showValidation(); this.sync(); return false;
    }
  }

  private history(redo: boolean): void {
    if (!this.model || this.model.busy || this.loading || this.badFields.size) return;
    if (redo) this.model.redo(); else this.model.undo();
    this.renderComposition(); this.renderFields(); this.refreshEffect(); this.remember();
    this.message(this.model.dirty ? '历史参数已用于预览 · 未保存' : '已与磁盘一致'); this.sync();
  }

  private refreshEffect(): void {
    const {view, previewSource} = this;
    if (!view || !previewSource) return;
    try { if (view.replaceEffect(previewSource,this.unfilteredPreviewSource) === false) void this.selectPreview(true); }
    catch (error) { this.previewError = String(error); this.releaseView(); }
  }

  private async save(): Promise<void> {
    if (this.hasPendingPath) { this.message('打开路径尚未加载；请打开该资源或改回当前资产路径后再保存'); return; }
    if (this.badFields.size) { this.showValidation(); return; }
    if (!this.model?.dirty || this.model.busy || this.loading || this.port.playing()) return;
    const save = this.model.save(); this.sync();
    try { this.message(await save); void this.port.catalog.refresh(); } finally { this.sync(); }
  }

  frame(dt: number): void {
    if (!this.dialog.open) return;
    if (this.port.playing()) { this.suspend(); return; }
    try { this.view?.frame(dt); } catch (error) { this.previewError = String(error); this.releaseView(); }
    this.sync();
  }

  /** Already admitted author drafts can survive Play; no preview resources do. */
  suspend(): void {
    if (!this.dialog.open) return;
    this.releaseSession(); this.dialog.close();
  }

  private releaseSession(): void {
    this.choicesRequest++; this.loading?.abort(); this.loading = null; this.releaseView();
  }

  private close(discard = false): void {
    if (this.model?.busy || (!discard && this.hasDraft)) { this.message('请先保存或明确放弃当前草稿，再关闭'); return; }
    this.suspend(); this.model = null; this.activeKey = ''; this.compositionKey = ''; this.layerId = ''; this.soloId = ''; this.badFields.clear();
    this.combinations.replaceChildren(); this.timeline = undefined;
    this.fields.replaceChildren(); this.effects.replaceChildren(); this.previewError = '';
    this.sourceStatus.textContent = ''; this.message(''); this.sync();
  }

  private releaseView(): void {
    if (!this.view) return;
    this.view.destroy(); this.lastReleased = this.view.lastReleased ?? this.lastReleased;
    this.lastViewportReleased = true; this.view = null;
  }

  destroy(): void { this.suspend(); this.dialog.remove(); }

  snapshot() {
    return {open: this.dialog.open, path: this.model?.path ?? null, key: this.activeKey, dirty: this.hasDraft,
      invalid: [...this.badFields.values()], busy: !!this.model?.busy, effect: this.effect ? structuredClone(this.effect) : null,
      composition: this.combination ? {key:this.compositionKey, selected:this.layer?.id, solo:this.soloId || null, ...structuredClone(this.combination)} : null,
      preview: this.view?.snapshot() ?? null, previewError: this.previewError, lastReleased: this.lastReleased,
      viewportReleased: this.lastViewportReleased};
  }

  private sync(): void {
    const clock = this.view?.clock;
    const blocked = !!this.loading || !!this.model?.busy;
    const pending = this.hasPendingPath;
    const target = this.model ? `当前编辑与保存：${this.model.path} · v${this.model.sourceVersion}${pending ? '（打开路径已改，保存暂停）' : ''}` : '当前编辑与保存：未打开资产';
    if (this.saveTarget.textContent !== target) this.saveTarget.textContent = target;
    this.restorePathButton.hidden = !pending;
    this.sourceControls.disabled = blocked; this.effects.disabled = !this.model || !!this.compositionKey;
    if (this.combinations) {this.combinations.disabled = blocked; this.combinations.hidden = !this.model;}
    this.fields.disabled = !this.model || blocked;
    this.transport.disabled = !clock || !!this.loading;
    this.saveButton.disabled = !this.model?.dirty || !!this.badFields.size || blocked || pending;
    this.undoButton.disabled = !this.model?.undoDepth || !!this.badFields.size || blocked;
    this.redoButton.disabled = !this.model?.redoDepth || !!this.badFields.size || blocked;
    this.discardButton.hidden = !this.hasDraft || !!this.model?.busy;
    const button = clock?.paused ? (clock.tick === 0 || clock.tick >= clock.endTick ? '播放' : '继续') : clock ? '暂停' : '播放';
    if (this.playButton.textContent !== button) this.playButton.textContent = button;
    const time = clock ? `${(clock.tick * SPRITE_PREVIEW_STEP).toFixed(2)} / ${(clock.endTick * SPRITE_PREVIEW_STEP).toFixed(2)} s · tick ${clock.tick} · seed ${clock.seed}` : '—';
    if (this.clock.textContent !== time) this.clock.textContent = time;
    if (this.model) this.timeline?.((clock?.tick ?? 0) * SPRITE_PREVIEW_STEP, this.model.value);
    const diagnostic = this.previewError || (clock?.diagnostic ? (this.compositionKey ? clock.diagnostic + ' / WebGPU 绘制' : `${clock.diagnostic}（实际 CPU 模拟 / WebGPU 绘制）`)
      : clock?.backend ? `${clock.backend.toUpperCase()} 模拟 / WebGPU 绘制` : this.effect && this.view ? '等待粒子贴图或首帧…' : '打开资源并选择 Sprite 条目');
    if (this.previewStatus.textContent !== diagnostic) this.previewStatus.textContent = diagnostic;
  }

  private showValidation(): void { this.message([...new Set(this.badFields.values())].join('；') + '；保留输入与上一份有效预览，无法保存'); }
  private message(text: string): void { this.status.textContent = text; }
  private async run(action: () => unknown): Promise<void> {
    try { await action(); } catch (error) { if (this.dialog.open) this.message(String(error)); }
  }
  private button(host: HTMLElement, text: string, action: () => unknown): HTMLButtonElement {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = text;
    button.onclick = () => void this.run(action); host.append(button); return button;
  }
  private label(host: HTMLElement, text: string, control: HTMLElement): void {
    const label = document.createElement('label'); label.append(text, control); control.setAttribute('aria-label', text); host.append(label);
  }
}
