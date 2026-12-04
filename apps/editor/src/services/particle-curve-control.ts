import { hexToLinear, rgbToHex } from '@aether/core';
import type { VfxEffectDefinition } from '@aether/scene';
import { parseParticleNumber } from './particle-asset';

export type ParticleFieldEdit = (input: HTMLInputElement | HTMLSelectElement | HTMLButtonElement,
  apply: (effect: VfxEffectDefinition) => void) => boolean;

type Key<T> = {t: number; value: T};
type Curve<T> = {
  label: string;
  read(effect: VfxEffectDefinition): Key<T>[] | undefined;
  write(effect: VfxEffectDefinition, keys: Key<T>[] | undefined): void;
  neutral: T;
  interpolate(a: T, b: T, fraction: number): T;
  input(host: HTMLInputElement): (raw: string) => T;
  paint(plot: SVGSVGElement, keys: readonly Key<T>[], selected: number): void;
};

const MIN_KEYS = 2;
const MAX_KEYS = 8;

/** Subdivide the widest interval without moving existing keys. */
function insertParticleKey<T>(keys: Key<T>[], mix: Curve<T>['interpolate']): number {
  if (keys.length >= MAX_KEYS) throw new Error('曲线最多支持 8 个关键点');
  let i = 1;
  for (let j = 2; j < keys.length; j++) {
    if (keys[j]!.t - keys[j - 1]!.t > keys[i]!.t - keys[i - 1]!.t) i = j;
  }
  const a = keys[i - 1]!, b = keys[i]!;
  const t = (a.t + b.t) / 2;
  keys.splice(i, 0, {t, value: mix(a.value, b.value, (t - a.t) / (b.t - a.t))});
  return i;
}

function moveParticleKey<T>(keys: Key<T>[], index: number, t: number): void {
  if (index <= 0 || index >= keys.length - 1) throw new Error('端点时间固定为 0 和 1');
  const left = keys[index - 1]!.t, right = keys[index + 1]!.t;
  if (!(t > left && t < right)) throw new Error('时间 t 必须严格介于相邻点 ' + left + ' 和 ' + right + ' 之间');
  keys[index]!.t = t;
}

function removeParticleKey<T>(keys: Key<T>[], index: number): void {
  if (index <= 0 || index >= keys.length - 1) throw new Error('不能删除曲线端点');
  keys.splice(index, 1);
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  return element;
}

const x = (t: number) => 2 + 96 * t;

function paintNumber(plot: SVGSVGElement, keys: readonly Key<number>[], selected: number, max: number): void {
  const y = (value: number) => 36 - 32 * value / max;
  plot.replaceChildren(svg('path', {d: 'M2 4H98 M2 20H98 M2 36H98', class: 'pw-curve-grid'}),
    svg('polyline', {points: keys.map(p => x(p.t) + ',' + y(p.value)).join(' '), class: 'pw-curve-line'}),
    ...keys.map((p, i) => svg('circle', {cx: x(p.t), cy: y(p.value), r: 1.35, class: i === selected ? 'is-selected' : ''})));
}

function interpolateParticleColor(a: string, b: string, fraction: number): string {
  const from = hexToLinear(a), to = hexToLinear(b);
  const srgb = (v: number, i: number) => {
    const n = v + (to[i]! - v) * fraction;
    return n <= .0031308 ? 12.92 * n : 1.055 * n ** (1 / 2.4) - .055;
  };
  return rgbToHex(srgb(from[0], 0), srgb(from[1], 1), srgb(from[2], 2));
}

function paintColor(plot: SVGSVGElement, keys: readonly Key<string>[], selected: number): void {
  const gradient = svg('linearGradient', {id: 'pw-particle-gradient', 'color-interpolation': 'linearRGB'});
  gradient.append(...keys.map(p => svg('stop', {offset: p.t, 'stop-color': p.value})));
  const defs = svg('defs', {}); defs.append(gradient);
  plot.replaceChildren(defs, svg('rect', {x: 2, y: 5, width: 96, height: 23, fill: 'url(#pw-particle-gradient)'}),
    ...keys.map((p, i) => svg('circle', {cx: x(p.t), cy: 34, r: 1.35, class: i === selected ? 'is-selected' : ''})));
}

function numericCurve(key: 'sizeCurve' | 'alphaCurve', label: string, max: number): Curve<number> {
  return {label, neutral: 1, read: e => e[key], write: (e, keys) => { if (keys) e[key] = keys; else delete e[key]; },
    interpolate: (a, b, fraction) => a + (b - a) * fraction,
    input: input => {
      input.type = 'number'; input.step = 'any'; input.min = '0'; input.max = String(max); input.required = true;
      return raw => {
        const n = parseParticleNumber(label, raw);
        if (n < 0 || n > max) throw new Error(label + '数值必须在 0–' + max + ' 内');
        return n;
      };
    }, paint: (plot, keys, selected) => paintNumber(plot, keys, selected, max)};
}

const colorCurve: Curve<string> = {
  label: '颜色渐变', neutral: '#ffffff',
  read: e => e.colorCurve?.map(p => ({t: p.t, value: p.color})),
  write: (e, keys) => { if (keys) e.colorCurve = keys.map(p => ({t: p.t, color: p.value})); else delete e.colorCurve; },
  interpolate: interpolateParticleColor,
  input: input => { input.type = 'color'; return raw => raw; },
  paint: paintColor,
};

function curveControl<T>(spec: Curve<T>, read: () => VfxEffectDefinition, edit: ParticleFieldEdit): HTMLElement {
  const {label, neutral} = spec;
  let selected = 0;
  const group = document.createElement('fieldset'); group.className = 'pw-curve';
  const legend = document.createElement('legend'); legend.textContent = label; group.append(legend);
  const plot = svg('svg', {viewBox: '0 0 100 40', preserveAspectRatio: 'none', role: 'img', 'aria-label': label + '预览'});
  const axis = document.createElement('div'); axis.className = 'pw-curve-axis';
  for (const title of ['出生 · 0', '归一化寿命', '结束 · 1']) {
    const text = document.createElement('span'); text.textContent = title; axis.append(text);
  }
  const actions = document.createElement('div'); actions.className = 'pw-actions';
  const button = (text: string) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = text;
    b.setAttribute('aria-label', label + '：' + text); actions.append(b); return b;
  };
  const toggle = button('启用');
  const add = button('添加关键点');
  const remove = button('删除所选点');
  const fields = document.createElement('div'); fields.className = 'pw-curve-fields';
  const field = (text: string, control: HTMLInputElement | HTMLSelectElement) => {
    const name = document.createElement('label'); name.append(text, control);
    control.setAttribute('aria-label', label + '：' + text); fields.append(name);
  };
  const choice = document.createElement('select'); field('关键点', choice);
  const time = document.createElement('input'); time.type = 'number'; time.step = 'any'; time.min = '0'; time.max = '1'; time.required = true;
  field('时间 t', time);
  const value = document.createElement('input'); const parseValue = spec.input(value); field('值', value);
  const hex = value.type === 'color' ? document.createElement('input') : null;
  if (hex) {
    hex.type = 'text'; hex.placeholder = '#RRGGBB'; hex.maxLength = 7; hex.spellcheck = false;
    hex.autocomplete = 'off'; hex.setAttribute('autocapitalize','none'); field('十六进制 #RRGGBB',hex);
  }
  const hint = document.createElement('p'); hint.className = 'pw-curve-hint';
  group.append(plot, axis, actions, fields, hint);

  const defaults = (): Key<T>[] => [{t: 0, value: neutral}, {t: 1, value: neutral}];
  const invalid = () => time.hasAttribute('aria-invalid') || value.hasAttribute('aria-invalid') || !!hex?.hasAttribute('aria-invalid');
  const commit = (control: Parameters<ParticleFieldEdit>[0], change: (keys: Key<T>[]) => Key<T>[] | undefined) =>
    edit(control, e => spec.write(e, change(spec.read(e) ?? defaults())));

  function sync(loadInputs: boolean): void {
    const authored = spec.read(read()), keys = authored ?? defaults();
    const endpoint = selected === 0 || selected === keys.length - 1;
    const toggleText = authored ? '恢复默认' : '启用';
    toggle.textContent = toggleText; toggle.setAttribute('aria-label', label + '：' + toggleText);
    toggle.disabled = invalid();
    add.disabled = !authored || invalid() || keys.length >= MAX_KEYS;
    remove.disabled = !authored || invalid() || endpoint || keys.length <= MIN_KEYS;
    choice.disabled = invalid(); time.readOnly = endpoint;
    fields.hidden = !authored;
    const options = keys.map((p, i) => (i === 0 ? '起点' : i === keys.length - 1 ? '终点' : '点 ' + (i + 1)) + ' · t = ' + p.t);
    if (choice.length !== options.length) choice.replaceChildren(...options.map((text, i) => new Option(text, String(i))));
    else options.forEach((text, i) => { choice.options[i]!.text = text; });
    choice.value = String(selected);
    if (loadInputs) {
      time.value = String(keys[selected]!.t); value.value = String(keys[selected]!.value).toLowerCase();
      if(hex)hex.value=value.value;
    }
    plot.classList.toggle('is-editable', !!authored && !invalid());
    spec.paint(plot, keys, authored ? selected : -1);
    hint.textContent = authored ? keys.length + ' / ' + MAX_KEYS + ' 点 · 端点时间固定，可编辑值'
      : '未启用 · ' + (label === '颜色渐变' ? '只用粒子基础颜色' : '全程系数为 1');
  }
  toggle.onclick = () => { if (commit(toggle, keys => spec.read(read()) ? undefined : keys)) { selected = 0; sync(true); } };
  add.onclick = () => {
    let next = selected;
    if (commit(add, keys => { next = insertParticleKey(keys, spec.interpolate); return keys; })) {
      selected = next; sync(true); choice.focus();
    }
  };
  remove.onclick = () => {
    if (commit(remove, keys => { removeParticleKey(keys, selected); return keys; })) {
      selected--; sync(true); choice.focus();
    }
  };
  const select = (i: number) => { selected = i; sync(true); };
  choice.onchange = () => select(Number(choice.value));
  plot.onclick = event => {
    const keys = spec.read(read()); if (!keys || invalid()) return;
    const rect = plot.getBoundingClientRect();
    const pos = (event.clientX - rect.left) / rect.width * 100;
    let nearest = 0;
    for (let i = 1; i < keys.length; i++) {
      if (Math.abs(x(keys[i]!.t) - pos) < Math.abs(x(keys[nearest]!.t) - pos)) nearest = i;
    }
    select(nearest); choice.focus();
  };
  time.oninput = () => {
    commit(time, keys => { moveParticleKey(keys, selected, parseParticleNumber('时间 t', time.value)); return keys; });
    sync(false);
  };
  value.oninput = () => {
    // If a partial hex entry is visible, the picker replaces that same draft and clears its error.
    const control = hex?.hasAttribute('aria-invalid') ? hex : value;
    if(commit(control, keys => { keys[selected]!.value = parseValue(value.value); return keys; }) && hex)hex.value=value.value;
    sync(false);
  };
  if(hex)hex.oninput=()=>{
    if(commit(hex,keys=>{
      if(!/^#[0-9a-f]{6}$/i.test(hex.value))throw new Error('颜色渐变需要 #RRGGBB，例如 #ff9020');
      keys[selected]!.value=parseValue(hex.value.toLowerCase());return keys;
    }))value.value=hex.value.toLowerCase();
    sync(false);
  };
  sync(true);
  return group;
}

export function particleCurveControls(read: () => VfxEffectDefinition, edit: ParticleFieldEdit): HTMLElement[] {
  return [curveControl(numericCurve('sizeCurve', '尺寸曲线', 8), read, edit),
    curveControl(numericCurve('alphaCurve', '透明度曲线', 1), read, edit), curveControl(colorCurve, read, edit)];
}
