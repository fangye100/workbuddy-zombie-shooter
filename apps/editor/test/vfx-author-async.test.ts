import { beforeEach, expect, it, vi } from 'vitest';
import type { VfxAsset } from '@aether/scene';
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

const resource: VfxAsset = {version:9,id:'as_async',name:'初始',status:'accepted',effects:{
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

it('旧贴图请求失败时继续绘制更新的预览', async () => {
  const panel = Object.assign(Object.create(VfxPanel.prototype), {
    document:new VfxDocument('assets/vfx/current.vfx.json',resource), formDirty:false, generation:0,
    core:{device:{},vfx:null}, startPaused:{checked:false}, status:{textContent:''},
    ...Object.fromEntries(['pool','emitters','ribbonHistory','ribbonCycles','ribbonFinished','decals','decalStarted'].map(k=>[k,{clear:vi.fn()}])),
  });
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
