import { beforeEach, expect, it, vi } from 'vitest';
import { VFX_VERSION, type VfxAsset } from '@aether/scene';
import { graphFixture } from '../../../packages/scene/test/vfx-graph-fixture';
import { readProjectFile } from '../src/asset-util';
import { readVfxAsset, readVfxTexture } from '../src/services/vfx-assets';
import { VfxPanel } from '../src/services/vfx-panel';
import { VfxGraphPanel } from '../src/services/vfx-graph-panel';
import { VfxDocument } from '../src/services/vfx-document';
import { VfxGraphDocument } from '../src/services/vfx-graph-document';

vi.mock('../src/asset-util', () => ({ readProjectFile: vi.fn() }));
vi.mock('../src/services/vfx-assets', () => ({ readVfxAsset: vi.fn(), readVfxTexture: vi.fn() }));
vi.mock('@aether/render', () => ({ VfxPass: class {
  addTexture = vi.fn();
  destroy = vi.fn();
} }));

beforeEach(() => vi.resetAllMocks());

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return {promise, resolve, reject};
}

const resource: VfxAsset = {version:VFX_VERSION,id:'as_async',name:'初始',status:'accepted',effects:{
  puff:{kind:'sprite',texture:{path:'assets/vfx/puff.svg',guid:'as_puff'},frames:1,duration:.5,size:[1,1],color:'#ffffff',blend:'alpha'},
}};
const read = (json: unknown) => ({ok:true,status:200,error:null,json});

it('资源请求完成时保留打开期间新应用的修改及撤销历史', async () => {
  const model = new VfxDocument('assets/vfx/current.vfx.json', resource);
  const panel = Object.assign(Object.create(VfxPanel.prototype), {
    document:model, openGeneration:0, formDirty:false, port:{locked:()=>false}, stop:vi.fn(),
  });
  const source = deferred<VfxAsset>();
  vi.mocked(readProjectFile).mockResolvedValue(read({guid:'as_new',kind:'vfx'}));
  vi.mocked(readVfxAsset).mockReturnValue(source.promise);
  const opening = panel.open('assets/vfx/new.vfx.json');
  const edited = {...model.value,name:'等待磁盘读取时应用的修改'};
  model.apply(edited);
  source.resolve({...resource,id:'as_new'});
  await expect(opening).rejects.toThrow('草稿已保留');
  expect(panel.document).toBe(model);
  expect(panel.stop).not.toHaveBeenCalled();
  expect(model.dirty).toBe(true);
  model.undo(); expect(model.value.name).toBe(resource.name);
  model.redo(); expect(model.value.name).toBe(edited.name);
});

it('节点图请求完成时保留尚未应用的参数输入和当前图', async () => {
  const graph = graphFixture(), path = 'assets/vfx/new.vfx.json';
  const model = new VfxGraphDocument('assets/vfx/current.vfx.json', graph);
  const panel = Object.assign(Object.create(VfxGraphPanel.prototype), {
    model, generation:0, parameterDraft:false, port:{locked:()=>false}, render:vi.fn(),
  });
  const source = deferred<ReturnType<typeof read>>();
  vi.mocked(readProjectFile).mockImplementation(p => p === path ? source.promise : Promise.resolve(read({guid:graph.id,kind:'vfx'})));
  const opening = panel.open(path);
  panel.parameterDraft = true;
  source.resolve(read(graph));
  await expect(opening).rejects.toThrow('草稿已保留');
  expect(panel.model).toBe(model);
  expect(panel.parameterDraft).toBe(true);
  expect(panel.render).not.toHaveBeenCalled();
});

it.each(['参数表','节点图'])('%s 编辑后撤销到干净版本仍保留重做历史', async kind => {
  const path='assets/vfx/new.vfx.json', graph=graphFixture();
  const model=kind==='参数表' ? new VfxDocument('assets/vfx/old.vfx.json',resource) : new VfxGraphDocument('assets/vfx/old.vfx.json',graph);
  const panel=Object.assign(Object.create(kind==='参数表'?VfxPanel.prototype:VfxGraphPanel.prototype),{
    document:model,model,openGeneration:0,generation:0,formDirty:false,parameterDraft:false,port:{locked:()=>false},
    preview:{stop:vi.fn()},stop:vi.fn(),
  });
  const disk=deferred<ReturnType<typeof read>>(), asset=deferred<VfxAsset>();
  vi.mocked(readProjectFile).mockImplementation(p => p===path?disk.promise:Promise.resolve(read({guid:graph.id,kind:'vfx'})));
  vi.mocked(readVfxAsset).mockReturnValue(asset.promise);
  const opening=panel.open(path);
  if(model instanceof VfxDocument)model.apply({...model.value,name:'新增编辑'});
  else model.edit(next=>{next.name='新增编辑';});
  model.undo();
  expect(model.dirty).toBe(false);
  disk.resolve(read(graph));asset.resolve({...resource,id:'as_other'});
  await expect(opening).rejects.toThrow('草稿已保留');
  expect(kind==='参数表'?panel.document:panel.model).toBe(model);
  model.redo();expect(model.value.name).toBe('新增编辑');
});

function previewPanel() {
  return Object.assign(Object.create(VfxPanel.prototype), {
    document:new VfxDocument('assets/vfx/current.vfx.json',resource), formDirty:false, generation:0,
    core:{device:{},vfx:null}, startPaused:{checked:false}, status:{textContent:''},
    ...Object.fromEntries(['pool','emitters','ribbonHistory','ribbonCycles','ribbonFinished','decals','decalStarted'].map(k=>[k,{clear:vi.fn()}])),
  });
}

it('旧贴图请求失败时继续绘制更新的预览', async () => {
  const panel=previewPanel();
  const old = deferred<ImageBitmap>(), fresh = deferred<ImageBitmap>();
  vi.mocked(readVfxTexture).mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  const first = panel.preview();
  const second = panel.preview();
  const bitmap = {close:vi.fn()} as unknown as ImageBitmap;
  fresh.resolve(bitmap);
  await second;
  const pass = panel.core.vfx, status = panel.status.textContent;
  old.reject(new Error('旧贴图返回 HTTP 503'));
  await first;
  expect(bitmap.close).toHaveBeenCalledOnce();
  expect(panel.core.vfx).toBe(pass);
  expect(panel.previewReady).toBe(true);
  expect(panel.status.textContent).toBe(status);
  expect(pass.destroy).not.toHaveBeenCalled();
  panel.stop();
  expect(pass.destroy).toHaveBeenCalledOnce();
});

it('普通预览尊重碎裂预览占用的绘制槽', async () => {
  const panel=previewPanel(), fracturePass={destroy:vi.fn()};
  panel.core.vfx=fracturePass;
  await expect(panel.preview()).rejects.toThrow('占用 VFX Pass');
  expect(panel.core.vfx).toBe(fracturePass);
  expect(fracturePass.destroy).not.toHaveBeenCalled();
  expect(readVfxTexture).not.toHaveBeenCalled();
});
