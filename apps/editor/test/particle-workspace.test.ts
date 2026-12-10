import { afterEach, expect, it, vi } from 'vitest';
import { gpuVfxReason, VFX_VERSION, type SceneDocument, type SceneNode, type VfxAsset, type VfxEffectDefinition } from '@aether/scene';
import { sceneFingerprint, vfxCompositionProgram } from '@aether/runtime';
import resource from '../../../assets/vfx/comic-gameplay-soft.vfx.json';
import compute from '../../../assets/vfx/comic-compute.vfx.json';
import motion from '../../../assets/vfx/comic-motion.vfx.json';
import barrelBurst from '../../../assets/vfx/p01-barrel-burst.vfx.json';
import decal from '../../../assets/vfx/comic-decal.vfx.json';
import { sampleVfxVisual } from '../../../packages/render/src/vfx-visual';
import { graphFixture } from '../../../packages/scene/test/vfx-graph-fixture';
import { editParticleEffect, openParticleDocument, parseParticleNumber, particleSourcePath } from '../src/services/particle-asset';
import { ParticlePreviewClock, type ParticlePreviewSource } from '../src/services/particle-preview-clock';
import { ParticleWorkspace } from '../src/services/particle-workspace';
import { VfxCatalog } from '../src/services/vfx-catalog';
import { VfxDecalPanel } from '../src/services/vfx-decal-panel';
import { VfxEmitterPanel } from '../src/services/vfx-emitter-panel';
import { VfxDocument } from '../src/services/vfx-document';
import { SPRITE_PREVIEW_STEP as STEP, type SpritePreviewPass } from '../src/services/vfx-sprite-preview';

const ASSET = resource as unknown as VfxAsset;
const PATH = '.smoke/editor-ui-pe01-test/probe.vfx.json';
const SIGNAL = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

function disk(source: unknown, meta: unknown) {
  return vi.fn(async (url: string) => {
    const path = new URL(url, 'https://editor.test').searchParams.get('path');
    return new Response(JSON.stringify(path === PATH ? source : path === PATH + '.meta.json' ? meta : null));
  });
}

it('opens an isolated working copy and preserves sibling fields, v10 and original CAS baseline', async () => {
  const source = structuredClone(ASSET);
  delete source.effects.smoke!.backend;
  delete source.effects.smoke!.orientation;
  delete source.effects.smoke!.loop;
  const meta = {guid: source.id, kind: 'vfx'};
  const fetch = disk(source, meta); vi.stubGlobal('fetch', fetch);
  const model = await openParticleDocument(PATH, SIGNAL);
  expect(model.dirty).toBe(false);
  expect(() => editParticleEffect(model, 'flame', e => { e.duration = parseParticleNumber('寿命', ''); })).toThrow();
  expect(() => editParticleEffect(model, 'flame', e => { e.emission!.spreadDeg = 181; })).toThrow();
  expect(model.undoDepth).toBe(0);
  editParticleEffect(model, 'flame', e => { e.color = '#22ff44'; e.emission!.speed = 2; });
  model.undo(); expect(model.value).toEqual(source); model.redo();

  const write = vi.fn(async () => ({ok:false, status:409, conflict:true, error:null}));
  await expect(model.save({write})).rejects.toThrow('磁盘已被外部修改');
  expect(model.dirty).toBe(true);
  expect(model.value.effects.flame!.color).toBe('#22ff44');
  expect(model.undoDepth).toBe(1);
  let saved = source;
  await model.save({write: async (path, body) => {
    expect(path).toBe(PATH);
    expect(body.baseHash).toBe(sceneFingerprint(source));
    saved = JSON.parse(body.content!) as VfxAsset;
    expect(saved.version).toBe(VFX_VERSION);
    expect(saved.effects.smoke).toEqual(source.effects.smoke);
    return {ok:true, status:200, error:null};
  }});
  vi.stubGlobal('fetch', disk(saved, meta));
  const reopened = await openParticleDocument(PATH, SIGNAL);
  expect(reopened.value).toEqual(model.value);
  expect(reopened.dirty).toBe(false);
});

it('rejects graph, invalid-schema, quarantined and mismatched sources without widening runtime refs', async () => {
  expect(particleSourcePath('assets/vfx/source.vfx.json')).toBe(true);
  for (const path of ['../source.vfx.json', '.smoke/other/probe.vfx.json', 'assets/vfx/../a.vfx.json', 'assets/vfx\\a.vfx.json']) {
    expect(particleSourcePath(path)).toBe(false);
  }
  const graph = graphFixture();
  const cases = [
    [graph, {guid:graph.id, kind:'vfx'}, 'VFX · 可视节点图'],
    [{...ASSET, version:8}, {guid:ASSET.id, kind:'vfx'}, '请先执行显式迁移'],
    [{...ASSET, version:99}, {guid:ASSET.id, kind:'vfx'}, '不支持 VFX 版本'],
    [ASSET, {guid:ASSET.id, kind:'vfx', userData:{status:'quarantined'}}, '资源被隔离'],
    [ASSET, {guid:'wrong', kind:'vfx'}, 'GUID 不匹配'],
  ] as const;
  for (const [source, meta, message] of cases) {
    const fetch = disk(source, meta); vi.stubGlobal('fetch', fetch);
    await expect(openParticleDocument(PATH, SIGNAL)).rejects.toThrow(message);
    expect(fetch.mock.calls.every(args => new URL(args[0], 'https://editor.test').pathname === '/__fs/file')).toBe(true);
  }
  const model = new VfxDocument(PATH, ASSET);
  expect(() => editParticleEffect(model, 'flame', e => { e.texture.path = PATH; })).toThrow('参数非法');
});

it.each([
  ['GPU', compute as unknown as VfxAsset, 'gpu-sparks'],
  ['CPU', motion as unknown as VfxAsset, 'flame'],
] as const)('opens and saves the migrated formal %s asset without changing optional values', async (_label, source, key) => {
  const meta = {guid:source.id, kind:'vfx'};
  vi.stubGlobal('fetch', disk(source, meta));
  const model = await openParticleDocument(PATH, SIGNAL);
  expect(model.sourceVersion).toBe(source.version);
  expect(model.value).toEqual(source);
  expect(() => model.apply({...model.value, version: VFX_VERSION+1})).toThrow('不支持 VFX 版本');
  editParticleEffect(model, key, e => { e.color = '#21cc62'; e.emission!.speed = 2; });
  const expected = structuredClone(source);
  expected.effects[key]!.color = '#21cc62'; expected.effects[key]!.emission!.speed = 2;
  await model.save({write: async (_path, body) => {
    expect(body.baseHash).toBe(sceneFingerprint(source));
    const saved: unknown = JSON.parse(body.content!);
    expect(saved).toEqual(expected);
    vi.stubGlobal('fetch', disk(saved, meta));
    return {ok:true, status:200, error:null};
  }});
  expect((await openParticleDocument(PATH, SIGNAL)).value).toEqual(expected);
});

function workspace(model: VfxDocument, activeKey: string, path: string) {
  // The production workspace methods drive these DOM sinks. Audit covers native focus, clicks and WebGPU.
  return Object.assign(Object.create(ParticleWorkspace.prototype), {
    model, activeKey, path:{value:path}, files:{value:path}, previewError:'',
    loading:null, view:null, badFields:new Map(), sourceControls:{}, effects:{}, fields:{}, transport:{},
    saveButton:{}, undoButton:{}, redoButton:{}, discardButton:{}, restorePathButton:{},
    sourceStatus:{textContent:''}, saveTarget:{textContent:''}, status:{textContent:''},
    playButton:{}, clock:{}, previewStatus:{}, port:{playing:() => false,catalog:{refresh:async()=>[]}},
  });
}

it('a rejected or merely typed path cannot disguise the target of the real workspace Save action', async () => {
  const model = new VfxDocument(PATH, ASSET);
  const missing = '.smoke/editor-ui-pe01-test/missing.vfx.json';
  const request = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response(JSON.stringify({ok:true}));
    return new Response(null, {status:404});
  });
  vi.stubGlobal('fetch', request);
  const ui = workspace(model, 'flame', missing);
  await ui.readSource(missing);
  expect([ui.path.value, ui.files.value]).toEqual([PATH, PATH]);
  expect(ui.saveTarget.textContent).toContain(PATH);
  expect(ui.sourceStatus.textContent).toContain('无法打开 ' + missing);
  const field = {removeAttribute() {}};
  ui.edit(field, (e: VfxEffectDefinition) => { e.color = '#10aa51'; });
  expect(ui.saveButton.disabled).toBe(false);
  expect(ui.sourceStatus.textContent).toContain('无法打开 ' + missing);
  ui.path.value = missing;
  ui.openPathChanged();
  expect(ui.saveTarget.textContent).toContain(PATH);
  expect(ui.saveTarget.textContent).toContain('保存暂停');
  expect(ui.saveButton.disabled).toBe(true);
  await ui.save(); // same guard used by Ctrl+S
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  ui.setOpenPath(PATH);
  ui.openPathChanged();
  await ui.save();
  const writes = request.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(writes).toHaveLength(1);
  const write = JSON.parse(String(writes[0]![1]!.body));
  expect(write.path).toBe(PATH);
  expect(JSON.parse(write.content).effects.flame.color).toBe('#10aa51');
});

function preview(effect: ParticlePreviewSource) {
  const pass: SpritePreviewPass = {instances: [], gpu: null, updateGpuEmitter: vi.fn((_key, e) => gpuVfxReason(e))};
  return {clock: new ParticlePreviewClock(pass, effect, 7), pass};
}

// Only the DOM sinks are replaced: production UI handlers, validation, document and fixed-tick preview run below.
class CurveDom {
  private attributes = new Map<string, string>();
  private inputValue: string;
  children: CurveDom[] = [];
  classList = {toggle() {}};
  style: Record<string,string> = {};
  textContent = '';
  get value() { return this.tag === 'select' ? this.children.find(c => c.selected)?.value ?? '' : this.inputValue; }
  set value(next: string) {
    if (this.tag === 'select') this.children.forEach(c => { c.selected = c.value === next; });
    else this.inputValue = next;
  }
  disabled = false;
  checked = false;
  selected = false;
  readOnly = false;
  oninput?: () => void;
  onchange?: () => void;
  onclick?: () => void;
  get options() { return this.children; }
  get length() { return this.children.length; }
  constructor(readonly tag: string, readonly text = '', value = '') { this.inputValue = value; }
  get tagName() { return this.tag.toUpperCase(); }
  append(...children: (CurveDom | string)[]) {
    const empty = !this.children.length;
    this.children.push(...children.filter(c => typeof c !== 'string'));
    if (this.tag === 'select' && empty && this.children[0]) this.children[0].selected = true;
  }
  replaceChildren(...children: CurveDom[]) { this.children = []; this.append(...children); }
  add(child: CurveDom) { this.append(child); }
  setAttribute(key: string, v: string) { this.attributes.set(key, v); }
  getAttribute(key: string) { return this.attributes.get(key); }
  hasAttribute(key: string) { return this.attributes.has(key); }
  removeAttribute(key: string) { this.attributes.delete(key); }
  focus() {}
  all(): CurveDom[] { return [this, ...this.children.flatMap(c => c.all())]; }
}

function connectDom() {
  vi.stubGlobal('document', {createElement: (tag: string) => new CurveDom(tag), createElementNS: (_ns: string, tag: string) => new CurveDom(tag)});
  vi.stubGlobal('Option', class extends CurveDom { constructor(text: string, value: string) { super('option', text, value); } });
}

function connectFields(ui: ReturnType<typeof workspace>) {
  ui.fields = new CurveDom('fieldset');
  connectDom();
  ui.renderFields();
  return (label: string) => (ui.fields as CurveDom).all().find(e => e.getAttribute('aria-label') === label);
}

it('shares startup catalog reads and reopens the particle workspace on the current disk listing, including after HTTP failure', async () => {
  connectDom();
  vi.stubGlobal('sessionStorage', {getItem: () => null});
  const entry = (name: string) => ({ name, path: 'assets/vfx/' + name, hasGraph: false });
  const before = entry('before.vfx.json'), renamed = entry('renamed.vfx.json'), added = entry('added.vfx.json');
  const listing = (entries: ReturnType<typeof entry>[]) => Response.json({entries});
  let previousRead!: (response: Response) => void;
  const request = vi.fn(async (_url: string, _init: RequestInit) => listing([renamed, added]))
    .mockResolvedValueOnce(listing([before]))
    .mockImplementationOnce(() => new Promise(resolve => { previousRead = resolve; }))
    .mockResolvedValueOnce(Response.json({error: '目录暂不可读'}, {status: 500}));
  vi.stubGlobal('fetch', request);
  const catalog = new VfxCatalog();
  const ui = Object.assign(workspace(new VfxDocument(PATH, ASSET), 'flame', ''), {
    model: null, choicesRequest: 0, choicesOpened: false, files: new CurveDom('select'), canvas: {getContext: () => null},
    combinations: new CurveDom('fieldset'), effects: new CurveDom('select'), fields: new CurveDom('fieldset'),
    dialog: {open: false, showModal() { this.open = true; }, close() { this.open = false; }},
    port: {catalog, playing: () => false, message: vi.fn()},
  });
  const paths = () => (ui.files as CurveDom).options.slice(1).map(option => option.value);
  const startupReads = Array.from({length: 5}, () => catalog.read());
  ui.open(); ui.open();
  await Promise.all(startupReads);
  expect(paths()).toEqual([before.path]);
  expect(request).toHaveBeenCalledTimes(1);
  ui.close(); ui.open(); // keep this outdated read pending through the next close
  ui.close(); ui.open();
  await vi.waitFor(() => expect(ui.status.textContent).toContain('目录暂不可读'));
  ui.close(); ui.open();
  await vi.waitFor(() => expect(paths()).toEqual([renamed.path, added.path]));
  previousRead(listing([before]));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(paths()).toEqual([renamed.path, added.path]);
  expect(ui.status.textContent).toBe('');
  expect(request.mock.calls).toEqual(Array.from({length: 4}, () => ['/__fs/vfx-catalog', {cache: 'no-store'}]));
});

it('updates VFX scene dropdowns without reselecting nodes, fetching details or replacing drafts', async () => {
  connectDom();
  const motionPath = 'assets/vfx/comic-motion.vfx.json', decalPath = 'assets/vfx/comic-decal.vfx.json';
  const entry = (path: string) => ({name: path.split('/').at(-1), path, hasGraph: false});
  const other = 'assets/vfx/new.vfx.json';
  let initialCatalog!: (response: Response) => void;
  const request = vi.fn(async (url: string) => {
    if (url === '/__fs/vfx-catalog') return Response.json({entries: [entry(other), entry(decalPath)]});
    const path = new URL(url, 'https://editor.test').searchParams.get('path');
    const source = path?.startsWith(motionPath) ? motion : path?.startsWith(decalPath) ? decal : null;
    if (!source) return new Response(null, {status: 404});
    return Response.json(path?.endsWith('.meta.json') ? {guid: source.id, kind: 'vfx'} : source);
  }).mockImplementationOnce(() => new Promise(resolve => { initialCatalog = resolve; }));
  vi.stubGlobal('fetch', request);
  const details = () => request.mock.calls.filter(([url]) => url.startsWith('/__fs/file')).length;
  const node = (id: string, seed: number): SceneNode => ({
    id, name: id, parent: null, visible: true, pickable: true, prefab: null,
    transform: {position: [seed, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1]},
    components: [
      {kind: 'VfxEmitter', enabled: true, playing: true, resource: {path: motionPath, guid: motion.id}, effectKey: 'flame', seed, direction: [0,1,0]},
      {kind: 'VfxDecal', enabled: true, playing: true, resource: {path: decalPath, guid: decal.id}, effectKey: 'corner-mark', receivers: [], layerMask: 1, priority: seed},
    ],
  });
  let doc = {id: 'scene', nodes: [node('a', 7), node('b', 11)]} as SceneDocument;
  const catalog = new VfxCatalog(), host = new CurveDom('div');
  const port = {catalog, document: () => doc, locked: () => false, edit: vi.fn(), undo: vi.fn(), redo: vi.fn(), save: vi.fn()};
  const emitter = new VfxEmitterPanel(host as unknown as HTMLElement, port), projector = new VfxDecalPanel(host as unknown as HTMLElement, port);
  const field = (label: string) => host.all().find(n => n.getAttribute('aria-label') === label)!;
  const frame = () => { emitter.frame(); projector.frame(); };
  const picked = () => [field('发射节点').value, field('投影作者节点').value];
  const effects = () => [field('发射效果 key').value, field('投影效果 key').value];
  frame();
  await vi.waitFor(() => expect(effects()).toEqual(['flame', 'corner-mark']));
  expect(picked()).toEqual(['a', 'a']);
  expect(details()).toBe(6);
  initialCatalog(Response.json({entries: [entry(motionPath), entry(decalPath)]}));
  await catalog.read(); frame();
  expect(effects()).toEqual(['flame', 'corner-mark']);
  expect(details()).toBe(6);

  for (const label of ['发射节点', '投影作者节点']) { const control = field(label); control.value = 'b'; control.onchange!(); }
  await vi.waitFor(() => expect(effects()).toEqual(['flame', 'corner-mark']));
  const drafts = [['发射 seed', '123'], ['本地方向 x,y,z', '1,0,0'], ['贴花优先级', '42'], ['投影位置 xyz JSON', '[9,8,7]'], ['投影缩放 xyz JSON', '[2,3,4]']] as const;
  for (const [label, value] of drafts) field(label).value = value;
  await catalog.refresh(); frame();
  expect(picked()).toEqual(['b', 'b']);
  expect(drafts.map(([label]) => field(label).value)).toEqual(drafts.map(([,value]) => value));
  expect(effects()).toEqual(['flame', 'corner-mark']);
  expect(field('发射资源').value).toBe(motionPath); // the old binding is selected even after the directory removes its path
  expect(field('发射资源').options.map(option => option.value)).toEqual([other, decalPath, motionPath]);
  expect(details()).toBe(12);

  doc = { ...doc, nodes: [node('new-node', 21)] }; // a real scene replacement can keep the same authored id
  frame();
  expect(picked()).toEqual(['new-node', 'new-node']);
  expect(field('发射 seed').value).toBe('21');
  expect(field('贴花优先级').value).toBe('21');
  await vi.waitFor(() => expect(effects()).toEqual(['flame', 'corner-mark']));
  expect(details()).toBe(18);
});

it('formal flash solo preserves paused tick 20 and restores the complete frame with the same seed',()=>{
  const source=barrelBurst as unknown as VfxAsset, model=new VfxDocument(PATH,source), ui=workspace(model,'flash',PATH);
  const full=vfxCompositionProgram(source,'barrel-burst'), {clock,pass}=preview(full);
  for(let i=0;i<20;i++)clock.step();
  const before=structuredClone(pass.instances), endTick=clock.endTick;
  expect(before.length).toBeGreaterThan(0);
  connectFields(ui);ui.combinations=new CurveDom('fieldset'); ui.compositionKey='barrel-burst';ui.layerId='flash';
  ui.view={clock,replaceEffect:(value:ParticlePreviewSource,timeline:ParticlePreviewSource)=>{clock.replaceEffect(value,vi.fn(),timeline);return true;}};
  ui.renderComposition();
  const click=(label:string)=>(ui.combinations as CurveDom).all().find(n=>n.textContent===label)!.onclick!();
  click('独显所选层');expect(clock.snapshot()).toMatchObject({tick:20,endTick,seed:7,paused:true});expect(pass.instances).toEqual([]);
  click('取消独显');expect(clock.snapshot()).toMatchObject({tick:20,endTick,seed:7,paused:true});
  expect(pass.instances).toEqual(before);expect(model.revision).toBe(0);
});

it('a rejected discrete mode reverts visibly and keeps Save gated only by remaining invalid hand input',async()=>{
  const source=barrelBurst as unknown as VfxAsset,model=new VfxDocument(PATH,source),ui=workspace(model,'flash',PATH);
  ui.compositionKey='barrel-burst';ui.layerId='flash';
  const find=connectFields(ui);
  ui.combinations=new CurveDom('fieldset');ui.renderComposition();
  const width=find('宽度（m）')!;width.value='2.5';width.oninput!();
  expect(ui.saveButton.disabled).toBe(false);
  const mode=(ui.combinations as CurveDom).all().find(n=>n.getAttribute('aria-label')==='发射模式')!;
  const reject=()=>{mode.value='continuous';mode.onchange!();expect(mode.value).toBe('burst');expect(mode.hasAttribute('aria-invalid')).toBe(false);};
  reject();expect(ui.status.textContent).toContain('持续模式需要 Sprite 发射参数');expect(ui.saveButton.disabled).toBe(false);
  const height=find('高度（m）')!;height.value='';height.oninput!();reject();
  expect(height.hasAttribute('aria-invalid')).toBe(true);expect(ui.saveButton.disabled).toBe(true);
  height.value=String(source.effects.flash!.size[1]);height.oninput!();
  expect(model.revision).toBe(1);expect(ui.saveButton.disabled).toBe(false);
  const fetch=vi.fn(async (_url:string,init?:RequestInit)=>{
    expect(init?.method).toBe('POST');const payload=JSON.parse(String(init?.body));
    expect(payload.baseHash).toBe(sceneFingerprint(source));expect(JSON.parse(payload.content).effects.flash.size[0]).toBe(2.5);
    return new Response(JSON.stringify({ok:true}));
  });
  vi.stubGlobal('fetch',fetch);await ui.save();expect(fetch).toHaveBeenCalledOnce();expect(model.dirty).toBe(false);
});

it('creates, reorders and solos layers in the real workspace handlers, then saves the reusable composition by CAS', async()=>{
  const source=motion as unknown as VfxAsset, model=new VfxDocument(PATH,source), ui=workspace(model,'flame',PATH);
  connectFields(ui);
  ui.combinations=new CurveDom('fieldset'); ui.compositionKey=''; ui.layerId=''; ui.soloId=''; ui.seed={value:'7'};
  ui.renderComposition();
  const controls=()=>[...(ui.combinations as CurveDom).all(),...(ui.fields as CurveDom).all()];
  const field=(label:string)=>controls().find(n=>n.getAttribute('aria-label')===label)!;
  const click=(label:string)=>{const b=controls().find(n=>n.tag==='button'&&n.textContent===label)!;expect(b.disabled).toBe(false);b.onclick!();};
  field('新组合键（可留空）').value='review-burst';click('新建组合');
  expect(ui.compositionKey).toBe('review-burst');
  click('新增层');click('复制层');
  expect(model.value.compositions!['review-burst']!.layers.map(l=>l.id)).toEqual(['layer','layer-2','layer-2-copy']);
  click('上移层');click('删除层');
  expect(model.value.compositions!['review-burst']!.layers.map(l=>l.id)).toEqual(['layer','layer-2']);
  const delay=field('开始延迟（s）');delay.value='0.4';delay.oninput!();
  expect(controls().filter(n=>n.getAttribute('role')==='img').some(n=>n.getAttribute('aria-label')?.includes('0.4 s'))).toBe(true);
  const mode=field('发射模式');mode.value='continuous';mode.onchange!();
  const timeline=field('持续窗口（s）');timeline.value='';timeline.oninput!();expect(ui.saveButton.disabled).toBe(true);
  timeline.value='0.5';timeline.oninput!();
  const revision=model.revision;click('独显所选层');expect(ui.soloId).toBe('layer');expect(model.revision).toBe(revision);
  const enabled=field('启用所选层');enabled.checked=false;enabled.onchange!();expect(ui.soloId).toBe('');
  click('复制组合');expect(ui.compositionKey).toBe('review-burst-copy');
  ui.history(false);expect(model.value.compositions!['review-burst-copy']).toBeUndefined();
  ui.history(true);expect(model.value.compositions!['review-burst-copy']).toEqual(model.value.compositions!['review-burst']);
  await model.save({write:async (_path, body)=>{
    const saved=JSON.parse(body.content!);expect(body.baseHash).toBe(sceneFingerprint(source));
    expect(saved.effects).toEqual(source.effects);
    expect(saved.compositions['review-burst'].layers[0]).toMatchObject({startSec:.4,mode:'continuous',durationSec:.5,enabled:false});
    expect(body.content).not.toContain('solo');vi.stubGlobal('fetch',disk(saved,{guid:source.id,kind:'vfx'}));
    return {ok:true,status:200,error:null};
  }});
  expect((await openParticleDocument(PATH,SIGNAL)).value).toEqual(model.value);
});

it('edits lifetime keys through the controls and resamples the visible particle at the same paused tick', async () => {
  const source = structuredClone(compute) as unknown as VfxAsset, key = 'gpu-sparks';
  const e = source.effects[key]!;
  e.backend = 'cpu'; e.duration = 1; e.emission = {rate:30, maxParticles:32, speed:0, spreadDeg:0};
  delete e.sizeCurve; delete e.alphaCurve; delete e.colorCurve;
  vi.stubGlobal('fetch', disk(source, {guid:source.id, kind:'vfx'}));
  const model = await openParticleDocument(PATH, SIGNAL), ui = workspace(model, key, PATH);
  const {clock, pass} = preview(model.value.effects[key]!);
  for (let i = 0; i <= 15; i++) clock.step(); // first birth now has normalized age .5
  ui.view = {clock, replaceEffect: (next: VfxEffectDefinition) => clock.replaceEffect(next, vi.fn())};
  const field = connectFields(ui);
  const click = (label: string) => { const b = field(label)!; expect(b.disabled).toBe(false); b.onclick!(); };
  const input = (label: string, value: string) => { const f = field(label)!; f.value = value; f.oninput!(); };
  const visual = () => sampleVfxVisual(pass.instances[0]!);
  expect(visual()).toMatchObject({size:1, alpha:1, color:[1,1,1]});
  expect(model.value).toEqual(source);
  input('发射加速度 Y（m/s²）', '0'); expect(model.dirty).toBe(false);
  for (const label of ['尺寸曲线', '透明度曲线', '颜色渐变']) {
    click(label + '：启用');
    expect(field(label + '：时间 t')!.readOnly).toBe(true);
    expect(field(label + '：删除所选点')!.disabled).toBe(true);
    click(label + '：添加关键点');
    expect(field(label + '：时间 t')!.value).toBe('0.5');
  }
  input('尺寸曲线：时间 t', '1');
  expect(field('尺寸曲线：时间 t')!.getAttribute('aria-invalid')).toBe('true');
  expect(ui.saveButton.disabled).toBe(true);
  expect(model.value.effects[key]!.sizeCurve).toHaveLength(3);
  input('尺寸曲线：时间 t', '0.25'); input('尺寸曲线：值', '4');
  input('透明度曲线：值', '-1'); expect(visual().alpha).toBe(1);
  input('透明度曲线：值', '0.25');
  input('颜色渐变：十六进制 #RRGGBB', '#F20');
  expect(ui.saveButton.disabled).toBe(true);expect(visual().color).toEqual([1,1,1]);
  input('颜色渐变：值', '#ffbb22');
  expect(field('颜色渐变：十六进制 #RRGGBB')!.value).toBe('#ffbb22');expect(ui.saveButton.disabled).toBe(false);
  input('颜色渐变：十六进制 #RRGGBB', '#FF0000');
  expect(field('颜色渐变：值')!.value).toBe('#ff0000');
  input('发射加速度 Y（m/s²）', '-31'); expect(visual().position[1]).toBe(.55);
  input('发射加速度 Y（m/s²）', '6');
  expect(clock.snapshot()).toMatchObject({tick:16, seed:7, paused:true});
  expect(visual().size).toBeCloseTo(3); expect(visual().alpha).toBeCloseTo(.25);
  visual().color.forEach((channel, i) => expect(channel).toBeCloseTo(i === 0 ? 1 : 0, 12));
  expect(visual().position[1]).toBeCloseTo(1.35);
  expect(field('颜色渐变预览')!.all().filter(n => n.tag === 'stop').map(n => n.getAttribute('stop-color'))).toEqual(['#ffffff','#ff0000','#ffffff']);

  for (let i = 3; i < 8; i++) click('尺寸曲线：添加关键点');
  expect(field('尺寸曲线：添加关键点')!.disabled).toBe(true);
  click('尺寸曲线：删除所选点'); expect(model.value.effects[key]!.sizeCurve).toHaveLength(7);
  ui.history(false); expect(model.value.effects[key]!.sizeCurve).toHaveLength(8);
  ui.history(true); expect(model.value.effects[key]!.sizeCurve).toHaveLength(7);
  await expect(model.save({write:async () => ({ok:false, status:409, conflict:true, error:null})})).rejects.toThrow('保留本地草稿');
  const edited = structuredClone(model.value);
  await model.save({write:async (_path, body) => {
    const saved = JSON.parse(body.content!);
    expect(body.baseHash).toBe(sceneFingerprint(source)); expect(saved).toEqual(edited); expect(saved.version).toBe(VFX_VERSION);
    vi.stubGlobal('fetch', disk(saved, {guid:source.id, kind:'vfx'}));
    return {ok:true, status:200, error:null};
  }});
  const reopened = await openParticleDocument(PATH, SIGNAL);
  expect(reopened.value).toEqual(edited); expect(reopened.dirty).toBe(false);
  click('颜色渐变：恢复默认'); expect(model.value.effects[key]!.colorCurve).toBeUndefined();
  expect(visual().color).toEqual([1,1,1]);
});

it('pauses, single-steps and replays the same visible population; edits rebuild the current frame', () => {
  const source = ASSET.effects.flame!;
  const {clock, pass} = preview(source);
  clock.update(STEP * 3);
  const first = clock.snapshot();
  expect(first.tick).toBe(3);
  expect(first.particles.length).toBeGreaterThan(0);
  clock.pause(); clock.update(.1);
  expect(clock.snapshot().particles).toEqual(first.particles);
  clock.step(); expect(clock.tick).toBe(4);
  const updated = {...source, color:'#11dd77', size:[.5, .5] as [number, number]};
  clock.replaceEffect(updated, () => { throw new Error('CPU should not flush compute'); });
  expect(clock.paused).toBe(true); expect(clock.tick).toBe(4);
  expect(pass.instances.every(p => p.effect.color === updated.color && p.effect.size[1] === .5)).toBe(true);
  clock.replay(7); clock.update(STEP * 3);
  expect(clock.snapshot().particles).toEqual(first.particles);
  clock.replay(8); clock.update(STEP * 3);
  expect(clock.snapshot().particles).not.toEqual(first.particles);
});

it('loops or finishes a one-shot sprite, and applies the real bounded CPU compatibility rules', () => {
  const {emission, ...burst} = ASSET.effects.flame!;
  const {clock} = preview({...burst, duration: .05});
  clock.step(); expect(clock.snapshot().pool.active).toBe(1);
  clock.step(); expect(clock.tick).toBe(2);
  clock.step(); expect(clock.snapshot().pool).toMatchObject({active:1, spawned:1});
  expect(clock.tick).toBe(1);
  clock.loop = false; clock.play(); clock.update(.1);
  expect(clock.tick).toBe(clock.endTick); expect(clock.paused).toBe(true);
  clock.step(); expect(clock.tick).toBe(clock.endTick);
  clock.play(); clock.update(STEP); expect(clock.tick).toBe(1);

  const source = {...ASSET.effects.flame!, backend:'gpu' as const, emission:{...emission!, rate:500, maxParticles:256}};
  const fallback = preview(source);
  fallback.clock.step();
  expect(fallback.pass.updateGpuEmitter).toHaveBeenCalledOnce();
  expect(fallback.clock.backend).toBe('cpu');
  expect(fallback.clock.diagnostic).toContain('flow');
  expect(fallback.pass.instances).toHaveLength(4);
  expect(fallback.pass.instances[0]?.effect.emission).toMatchObject({rate:120, maxParticles:128, acceleration:[0, 2.5, 0]});
  expect(source.emission.rate).toBe(500);
});
