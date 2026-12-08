import { describe, it, expect, vi } from 'vitest';
import { createEmptySceneDocument } from '@aether/scene';
import { SpawnEditStore, newAuthorNode, sceneFingerprint } from '@aether/runtime';
import { EditorAgent, type EditorAgentPort } from '../src/services/editor-agent';

function setup() {
  const doc=createEmptySceneDocument('Agent test');doc.nodes=[];doc.entryCamera=null;
  const store=new SpawnEditStore(doc);
  const port:EditorAgentPort={store:()=>store,path:()=> 'assets/scenes/test.scene.json',busy:()=>false,draft:()=>false,playing:()=>false,pendingAssets:()=>0,
    open:vi.fn(),rebuild:vi.fn(async()=>{}),environmentChanged:vi.fn(),capture:async()=> 'png',
    history:async redo=>{const edit=redo?store.redo():store.undo();return {ok:!!edit,edit,error:edit?null:'empty'};},
    save:async()=>({ok:false,status:'conflict',message:'disk changed',diffCount:1}),play:vi.fn(),runtime:()=>({state:'stopped'})};
  const agent=new EditorAgent(port);
  const edit=(name:string,args:Record<string,unknown>={})=>agent.call(name,{expectedRevision:sceneFingerprint(store.document),...args});
  return {agent,port,store,edit};
}
describe('Game Editor agent commands',()=>{
  it('GPU采样只读，不需要revision、不推进Play；空读回和缺宿主明确报告',async()=>{
    const s=setup();expect((await s.agent.call('editor_decal_gpu',{})).code).toBe('UNSUPPORTED');
    s.port.decalGpu=vi.fn(async()=>null);s.port.draft=()=>true;s.port.playing=()=>true;
    expect((await s.agent.call('editor_decal_gpu',{})).gpu).toBeNull();expect(s.port.play).not.toHaveBeenCalled();expect(s.store.dirty).toBe(false);
  });
  it('绘制方案可在Edit/Play切换，但受revision/draft门禁且不改场景历史',async()=>{
    const s=setup();s.port.decalBackend=vi.fn();
    expect((await s.edit('editor_decal_backend',{backend:'bad'})).code).toBe('INVALID_ARGUMENTS');
    expect((await s.edit('editor_decal_backend',{backend:'indirect',expectedRevision:'old'})).code).toBe('REVISION_CONFLICT');
    s.port.draft=()=>true;expect((await s.edit('editor_decal_backend',{backend:'indirect'})).code).toBe('UI_DRAFT');
    s.port.draft=()=>false;expect((await s.edit('editor_decal_backend',{backend:'indirect'})).ok).toBe(true);
    s.port.playing=()=>true;expect((await s.edit('editor_decal_backend',{backend:'direct'})).ok).toBe(true);
    expect(s.port.decalBackend).toHaveBeenCalledTimes(2);expect(s.store.undoDepth).toBe(0);expect(s.store.dirty).toBe(false);
  });
  it('运行贴花遵守 Play/revision/runId 门禁且不改作者历史',async()=>{
    const s=setup();s.port.decal=vi.fn((action,id)=>{if(id!==7)throw Error('过期运行代次');});
    expect((await s.edit('editor_decal',{action:'clear',runId:7})).code).toBe('PLAY_REQUIRED');s.port.playing=()=>true;
    expect((await s.edit('editor_decal',{action:'emit',runId:7})).code).toBe('INVALID_ARGUMENTS');
    expect((await s.edit('editor_decal',{action:'clear',runId:7,expectedRevision:'old'})).code).toBe('REVISION_CONFLICT');
    expect((await s.edit('editor_decal',{action:'clear',runId:6})).ok).toBe(false);expect((await s.edit('editor_decal',{action:'clear',runId:7})).ok).toBe(true);expect(s.store.undoDepth).toBe(0);expect(s.store.dirty).toBe(false);
  });
  it('门操作需要 Play、当前作者 revision 与运行代次，且不会写作者历史',async()=>{
    const s=setup();s.port.gate=vi.fn((id,open,runId)=>{if(runId!==7)throw Error('运行代次已变更');});
    expect((await s.edit('editor_gate',{nodeId:'gate',open:true,runId:7})).code).toBe('PLAY_REQUIRED');
    s.port.playing=()=>true;
    expect((await s.edit('editor_gate',{nodeId:'gate',open:true,runId:7,expectedRevision:'stale'})).code).toBe('REVISION_CONFLICT');
    expect((await s.edit('editor_gate',{nodeId:'gate',open:true,runId:6})).ok).toBe(false);
    expect((await s.edit('editor_gate',{nodeId:'gate',open:true,runId:7})).ok).toBe(true);
    expect((await s.edit('editor_gate',{nodeId:'gate',open:'yes',runId:7})).code).toBe('INVALID_ARGUMENTS');
    expect(s.store.undoDepth).toBe(0);expect(s.store.dirty).toBe(false);
  });
  it('rejects stale revisions, human drafts and Play mutations without touching history',async()=>{
    const s=setup(),node=newAuthorNode('nd_agent','Agent');
    expect((await s.edit('scene_edit_nodes',{expectedRevision:'stale',operations:[{op:'add',nodeId:node.id,node}]})).code).toBe('REVISION_CONFLICT');
    s.port.draft=()=>true;
    expect((await s.edit('scene_edit_nodes',{operations:[{op:'add',nodeId:node.id,node}]})).code).toBe('UI_DRAFT');
    s.port.draft=()=>false;s.port.playing=()=>true;
    expect((await s.edit('scene_edit_nodes',{operations:[{op:'add',nodeId:node.id,node}]})).code).toBe('PLAY_LOCKED');
    expect(s.store.undoDepth).toBe(0);
  });
  it('batches by stable NodeId atomically and shares undo/redo',async()=>{
    const s=setup(),a=newAuthorNode('nd_a','A'),b={...newAuthorNode('nd_b','B'),parent:'nd_a'};
    expect((await s.edit('scene_edit_nodes',{operations:[{op:'add',nodeId:a.id,node:a},{op:'add',nodeId:b.id,node:b}]})).ok).toBe(true);
    expect(s.store.undoDepth).toBe(1);expect(s.store.document.nodes.map(n=>n.id)).toEqual(['nd_a','nd_b']);
    const before=structuredClone(s.store.document);
    expect((await s.edit('scene_edit_nodes',{operations:[{op:'remove',nodeId:'nd_a'}]})).ok).toBe(false);
    expect(s.store.document).toEqual(before);
    expect((await s.edit('scene_history',{action:'undo'})).ok).toBe(true);expect(s.store.document.nodes).toEqual([]);
    expect((await s.edit('scene_history',{action:'redo'})).ok).toBe(true);expect(s.store.document).toEqual(before);
    expect((await s.edit('scene_edit_nodes',{operations:[{op:'remove',nodeId:'nd_a',cascade:true}]})).ok).toBe(true);
    expect(s.store.document.nodes).toEqual([]);
  });
  it('does not partially apply a batch when a later operation is invalid',async()=>{
    const s=setup(),node=newAuthorNode('nd_a','A');
    const r=await s.edit('scene_edit_nodes',{operations:[{op:'add',nodeId:node.id,node},{op:'remove',nodeId:'missing'}]});
    expect(r.ok).toBe(false);expect(s.store.document.nodes).toEqual([]);expect(s.store.undoDepth).toBe(0);
  });
  it('validates environment and exposes disk-save conflicts as structured results',async()=>{
    const s=setup(),environment=structuredClone(s.store.document.environment);environment.exposure=0.8;
    expect((await s.edit('scene_set_environment',{environment})).ok).toBe(true);
    expect(s.port.environmentChanged).toHaveBeenCalledOnce();
    expect((await s.edit('scene_set_environment',{environment:{...environment,sky:{cloudCoverage:4}}})).ok).toBe(false);
    expect((await s.edit('scene_save')).code).toBe('CONFLICT');expect(s.store.dirty).toBe(true);
  });
  it('reports post-edit projection failure without pretending the document was rolled back',async()=>{
    const s=setup(),node=newAuthorNode('nd_a','A');s.port.rebuild=async()=>{throw new Error('asset unavailable');};
    const r=await s.edit('scene_edit_nodes',{operations:[{op:'add',nodeId:node.id,node}]});
    expect(r.ok).toBe(false);expect(r.message).toContain('asset unavailable');expect(s.store.dirty).toBe(true);
    expect((r.state as {revision:string}).revision).toBe(sceneFingerprint(s.store.document));
  });
  it('地图批编辑投影失败后恢复原文档、历史和视口', async () => {
    const s = setup();
    const [sample] = Object.values(import.meta.glob<import('@aether/scene').SceneDocument>(
      '../../../assets/scenes/sandbox/world-map.scene.json', { eager: true, import: 'default' }));
    s.store.reload(sample!);
    const owner = structuredClone(s.store.document.nodes.find(n => n.components.some(c => c.kind === 'WorldMap'))!);
    owner.name = '修改后的城区';
    const before = sceneFingerprint(s.store.document);
    const passes: boolean[] = [];
    s.port.rebuild = async (strict, districts) => {
      expect([...districts]).toEqual([owner.id]);
      passes.push(strict);
      if (strict) throw new Error('模型读取失败');
      expect(sceneFingerprint(s.store.document)).toBe(before);
    };
    const result = await s.edit('scene_edit_nodes', { operations: [{ op: 'replace', nodeId: owner.id, node: owner }] });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('模型读取失败');
    expect(passes).toEqual([true, false]);
    expect(s.store.dirty).toBe(false);
    expect(s.store.undoDepth).toBe(0);
  });
  it('keeps capture and diagnostics read-only and rejects unsupported commands',async()=>{
    const s=setup();s.port.runtime=()=>({state:'stopped',weapons:null,audio:{state:'closed',voices:0,buffers:0}});
    expect((await s.agent.call('editor_runtime',{})).runtime).toEqual({state:'stopped',weapons:null,audio:{state:'closed',voices:0,buffers:0}});
    expect(s.port.play).not.toHaveBeenCalled();
    expect((await s.agent.call('editor_capture',{})).image).toEqual({data:'png'});
    expect((await s.agent.call('scene_validate',{})).valid).toBe(true);
    expect((await s.edit('eval',{code:'anything'})).code).toBe('UNKNOWN_TOOL');
    expect((await s.edit('editor_play',{action:'step',steps:601})).code).toBe('INVALID_ARGUMENTS');
    expect(s.store.undoDepth).toBe(0);
  });
});
