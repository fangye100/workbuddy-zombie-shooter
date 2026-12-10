import {
  canonicalJson, createEmptySceneDocument, validateSceneDocument, validateWorldMapGrid,
  type EnvironmentData, type SceneNode, type Vec3, type WorldMapComponent, type WorldMapGrid, type WorldMapRegion,
} from '@aether/scene';
import {
  removeNodeTree, sceneFingerprint, suggestDistrictOrigin, validateAuthorNodes, worldMapCandidates,
  type EditResult, type SpawnEditStore,
} from '@aether/runtime';
import type { AuthorSaveResult } from './author-scene-save';
import { readSceneChoices, readAuthorScene, type LoadedAuthorScene } from './scene-workspace';
import { applyDistrict, changedDistricts, projectWithRecovery } from './world-map-authoring';
import { loadWorldMapUnits } from './world-map-library';
import { solveInWorker } from './world-map-worker-client';
import type {RuntimeDecal,DecalBackend} from '@aether/render';

export interface EditorAgentPort {
  store(): SpawnEditStore | null;
  path(): string | null;
  busy(): boolean;
  draft(): boolean;
  playing(): boolean;
  pendingAssets(): number;
  open(path: string, scene: LoadedAuthorScene): Promise<unknown>;
  rebuild(requireComplete: boolean, districts: Set<string>): Promise<void>;
  environmentChanged(): void;
  history(redo: boolean): Promise<EditResult>;
  save(): Promise<AuthorSaveResult>;
  play(action: string, steps: number): void;
  gate?(nodeId:string,open:boolean,runId:number):void;
  decal?(action:'emit'|'clear',runId:number,input?:RuntimeDecal):void;
  decalBackend?(backend:DecalBackend):void;
  decalGpu?():Promise<unknown>;
  runtime(): unknown;
  capture(): Promise<string>;
}
class AgentError extends Error { constructor(readonly code: string, message: string) {super(message);} }
function fail(code:string,message:string):never {throw new AgentError(code,message);}
const record = (value:unknown): value is Record<string,unknown> => !!value && typeof value==='object'&&!Array.isArray(value);

/** Commands share the live editor's store. This class owns neither a scene copy nor another undo stack. */
export class EditorAgent {
  constructor(private readonly port: EditorAgentPort, private readonly solve = solveInWorker) {}
  state() {
    const store=this.port.store();
    return {path:this.port.path(),name:store?.document.name??null,revision:store?sceneFingerprint(store.document):null,
      dirty:store?.dirty??false,hasDraft:this.port.draft(),busy:this.port.busy(),pendingAssets:this.port.pendingAssets(),playing:this.port.playing()};
  }
  private async worldMap(store: SpawnEditStore, args: Record<string, unknown>, candidates: boolean) {
    const { nodeId, seed, maxBacktracks, apply, position, cellSize, worldId } = args;
    if (nodeId !== null && typeof nodeId !== 'string') fail('INVALID_ARGUMENTS', '提供城区节点 ID，新建时传 null');
    const owner = store.document.nodes.find(n => n.id === nodeId);
    const existing = owner?.components.find(c => c.kind === 'WorldMap');
    if (nodeId !== null && !existing) fail('NODE_NOT_FOUND', '未找到指定城区');
    const source = args.grid === undefined ? existing?.grid : args.grid;
    const errors = validateWorldMapGrid(source);
    if (errors.length) fail('INVALID_ARGUMENTS', errors.join('；'));
    const grid = structuredClone(source as WorldMapGrid);
    if (!existing && grid.constraints?.manualOnly === undefined) {
      const manualOnly = grid.units.filter(u => u.manualByDefault).map(u => u.id);
      if (manualOnly.length) grid.constraints = { ...grid.constraints, manualOnly };
    }
    const region = args.region as WorldMapRegion | undefined;
    if (region !== undefined) {
      if (!region || ![region.x, region.z, region.width, region.height].every(Number.isInteger)
        || region.x < 0 || region.z < 0 || region.width < 1 || region.height < 1
        || region.x + region.width > grid.width || region.z + region.height > grid.height) {
        fail('INVALID_ARGUMENTS', '重排范围须为地图内的非空整数矩形');
      }
      if (!candidates && existing && args.grid !== undefined && canonicalJson(existing.grid) !== canonicalJson(grid)) {
        fail('INVALID_ARGUMENTS', '局部重排以当前城区为准，通过 seed 换种。替换完整配方请单独执行全区生成');
      }
    }
    if (candidates) {
      const { x, z } = args;
      if (typeof x !== 'number' || typeof z !== 'number' || !Number.isInteger(x) || !Number.isInteger(z)
        || x < 0 || z < 0 || x >= grid.width || z >= grid.height) fail('INVALID_ARGUMENTS', '锚点须为城区内整数坐标');
      return { ok: true, candidates: worldMapCandidates(grid, x, z, region), state: this.state() };
    }
    if (seed !== undefined) {
      if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) fail('INVALID_ARGUMENTS', '种子须为 uint32');
      grid.seed = seed;
    }
    if (maxBacktracks !== undefined && (typeof maxBacktracks !== 'number' || !Number.isSafeInteger(maxBacktracks) || maxBacktracks < 0)) {
      fail('INVALID_ARGUMENTS', '回溯上限须为非负整数');
    }
    if (apply !== undefined && typeof apply !== 'boolean') fail('INVALID_ARGUMENTS', 'apply 须为布尔值');
    const name = args.name === undefined ? owner?.name : args.name;
    if (typeof name !== 'string' || !name.trim()) fail('INVALID_ARGUMENTS', '请提供城区名称');
    if (existing && (worldId !== undefined || cellSize !== undefined)) fail('INVALID_ARGUMENTS', 'worldId 和 cellSize 仅在新建时指定');
    if (worldId !== undefined && (typeof worldId !== 'string' || !worldId.trim())) fail('INVALID_ARGUMENTS', '世界 ID 不能为空');
    if (cellSize !== undefined && (typeof cellSize !== 'number' || !Number.isFinite(cellSize) || cellSize <= 0)) fail('INVALID_ARGUMENTS', '格宽必须为正数');
    if (position !== undefined && (!Array.isArray(position) || position.length !== 3 || !position.every(Number.isFinite))) {
      fail('INVALID_ARGUMENTS', '首格坐标须为三个有限数值');
    }
    const result = await this.solve(grid, {
      ...(region && { region }),
      ...(maxBacktracks !== undefined && { maxBacktracks }),
    });
    // Worker 运行时编辑器仍可交互。提交前重新确认同一份文档和人工作业状态。
    if (this.port.store() !== store || sceneFingerprint(store.document) !== args.expectedRevision) fail('REVISION_CONFLICT', '求解期间场景已改变，请重新读取');
    if (this.port.draft()) fail('UI_DRAFT', '请先处理编辑草稿');
    if (this.port.playing()) fail('PLAY_LOCKED', '请先停止 Play');
    if (this.port.busy() || this.port.pendingAssets()) fail('NOT_READY', '请等待场景投影完成');
    if (!result.ok) return { ...result, applied: false, state: this.state() };
    grid.placements = result.placements;
    const map: WorldMapComponent = existing ? { ...existing, grid } : {
      kind: 'WorldMap', enabled: true, worldId: worldId ?? 'world', cellSize: cellSize ?? grid.units[0]!.cellSize,
      grid, generated: [], links: [],
    };
    const origin = (position as Vec3 | undefined) ?? owner?.transform.position ?? suggestDistrictOrigin(store.document, map);
    const unchanged = existing && name === owner?.name && canonicalJson(origin) === canonicalJson(owner.transform.position)
      && canonicalJson(existing.grid) === canonicalJson(grid);
    let id = nodeId;
    if (apply && !unchanged) {
      id = await applyDistrict(store, { nodeId, name, map, position: origin }, (strict, ids) => this.port.rebuild(strict, ids));
    }
    return { ...result, nodeId: id, seed: grid.seed, position: origin, applied: !!apply, changed: !!apply && !unchanged, state: this.state() };
  }
  async call(name:string,args:Record<string,unknown>):Promise<Record<string,unknown>> {
    try {
      if(name==='scene_list')return {ok:true,scenes:await readSceneChoices(),state:this.state()};
      const store=this.port.store(); if(!store)fail('NOT_READY','No author scene is loaded.');
      if(name==='scene_get')return {ok:true,document:structuredClone(store.document),state:this.state()};
      if(name==='world_map_units')return {ok:true,units:await loadWorldMapUnits(),state:this.state()};
      if(name==='editor_decal_gpu'){if(!this.port.decalGpu)fail('UNSUPPORTED','宿主未提供GPU计数读回');return {ok:true,gpu:await this.port.decalGpu(),state:this.state()};}
      if(name==='editor_runtime')return {ok:true,runtime:this.port.runtime(),state:this.state()};
      if(name==='scene_validate') {
        const diagnostics=validateSceneDocument(store.document), author=validateAuthorNodes(store.document);
        return {ok:true,valid:!author&&!diagnostics.some(d=>d.severity==='error'),diagnostics,authorError:author,state:this.state()};
      }
      if(this.port.busy()||this.port.pendingAssets()>0)fail('NOT_READY','Wait for projection and pending assets to finish.');
      if(name==='editor_capture')return {ok:true,image:{data:await this.port.capture()},scope:'GPU viewport only; DOM HUD excluded',state:this.state()};
      if(typeof args.expectedRevision!=='string'||args.expectedRevision!==sceneFingerprint(store.document))fail('REVISION_CONFLICT','Read scene_get and rebase the intended edit.');
      if(this.port.draft() && !(name==='scene_open'&&args.discardUnsaved===true))fail('UI_DRAFT','Apply or discard the active human form draft before changing its scene.');
      if(name==='editor_play') {
        if(typeof args.action!=='string'||!['start','resume','pause','step','stop'].includes(args.action))fail('INVALID_ARGUMENTS','Unknown play action');
        const steps=args.steps??1;
        if(!Number.isInteger(steps)||Number(steps)<1||Number(steps)>600)fail('INVALID_ARGUMENTS','steps must be an integer from 1 to 600');
        this.port.play(args.action,Number(steps)); return {ok:true,runtime:this.port.runtime(),state:this.state()};
      }
      if(name==='editor_gate'){
        if(!this.port.playing())fail('PLAY_REQUIRED','门操作需要 Play');
        if(typeof args.nodeId!=='string'||typeof args.open!=='boolean'||!Number.isInteger(args.runId))fail('INVALID_ARGUMENTS','需要稳定 nodeId、布尔 open 和当前 runId');
        if(!this.port.gate)fail('UNSUPPORTED','宿主未提供门控制');
        this.port.gate(args.nodeId,args.open,Number(args.runId));return {ok:true,runtime:this.port.runtime(),state:this.state()};
      }
      if(name==='editor_decal'){
        if(!this.port.playing())fail('PLAY_REQUIRED','运行贴花需要 Play');
        if((args.action!=='emit'&&args.action!=='clear')||!Number.isInteger(args.runId)||Number(args.runId)<1
          ||(args.action==='emit'&&!record(args.decal)))fail('INVALID_ARGUMENTS','需要 emit/clear、当前 runId 及 emit 的 decal');
        if(!this.port.decal)fail('UNSUPPORTED','宿主未提供贴花控制');
        this.port.decal(args.action,Number(args.runId),args.decal as unknown as RuntimeDecal|undefined);return {ok:true,runtime:this.port.runtime(),state:this.state()};
      }
      if(name==='editor_decal_backend'){
        if(args.backend!=='direct'&&args.backend!=='indirect')fail('INVALID_ARGUMENTS','backend 必须 direct 或 indirect');
        if(!this.port.decalBackend)fail('UNSUPPORTED','宿主未提供贴花绘制方案');
        this.port.decalBackend(args.backend);return {ok:true,runtime:this.port.runtime(),state:this.state()};
      }
      if(this.port.playing())fail('PLAY_LOCKED','Stop Play before changing author content.');
      if(name==='world_map_generate'||name==='world_map_candidates')return await this.worldMap(store,args,name==='world_map_candidates');
      if(name==='scene_open') {
        const hadDraft = this.port.draft();
        if(typeof args.path!=='string')fail('INVALID_ARGUMENTS','path is required');
        if(store.dirty&&!args.discardUnsaved)fail('UNSAVED_CHANGES','Save first or explicitly set discardUnsaved=true.');
        const choices=await readSceneChoices(); if(!choices.some(c=>c.path===args.path))fail('UNREGISTERED_SCENE','Scene must be registered in aether.project.json.');
        const scene=await readAuthorScene(args.path);
        // Recheck after I/O: a human may have edited while preflight was running.
        if (!hadDraft && this.port.draft()) fail('UI_DRAFT', '预检期间新增了编辑草稿，请先处理');
        if (this.port.busy() || this.port.pendingAssets()) fail('NOT_READY', '场景仍在更新，请稍后重试');
        if(this.port.store()!==store||sceneFingerprint(store.document)!==args.expectedRevision||this.port.playing())fail('REVISION_CONFLICT','Editor changed during scene preflight.');
        const loaded=await this.port.open(args.path,scene);return {ok:true,loaded,state:this.state()};
      }
      if(name==='scene_create') {
        if(typeof args.path!=='string'||typeof args.name!=='string'||!args.name.trim())fail('INVALID_ARGUMENTS','path and non-empty name are required');
        const doc=args.copyCurrent?structuredClone(store.document):createEmptySceneDocument(args.name);
        doc.name=args.name;doc.id=`sc_${crypto.randomUUID().replaceAll('-','')}`;
        const resp=await fetch('/__fs/create-scene',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:args.path,document:doc})});
        const result=await resp.json() as {ok?:boolean;error?:string};
        if(!resp.ok||!result.ok)fail('CREATE_FAILED',result.error??`HTTP ${resp.status}`);
        return {ok:true,path:args.path,sceneId:doc.id,state:this.state()};
      }
      if(name==='scene_edit_nodes') {
        const operations=args.operations;
        if(!Array.isArray(operations)||!operations.length||operations.length>128)fail('INVALID_ARGUMENTS','operations must contain 1 to 128 node commands');
        const restore = store.checkpointNodes();
        const result=store.editNodes(typeof args.label==='string'?args.label:'Agent scene edit',nodes=>{
          for(const op of operations) {
            if(!record(op)||typeof op.nodeId!=='string')fail('INVALID_ARGUMENTS','Each operation needs a stable nodeId');
            const index=nodes.findIndex(n=>n.id===op.nodeId);
            if(op.op==='remove') {
              if(index<0)fail('NODE_NOT_FOUND',op.nodeId);
              if(op.cascade)removeNodeTree(nodes,op.nodeId);else nodes.splice(index,1);
            } else if(op.op==='add'||op.op==='replace') {
              if(!record(op.node)||op.node.id!==op.nodeId)fail('INVALID_ARGUMENTS','node.id must equal nodeId');
              if(op.op==='add'&&index>=0)fail('DUPLICATE_NODE',op.nodeId);
              if(op.op==='replace'&&index<0)fail('NODE_NOT_FOUND',op.nodeId);
              const node=structuredClone(op.node) as unknown as SceneNode;
              if(op.op==='add')nodes.push(node);else nodes[index]=node;
            } else fail('INVALID_ARGUMENTS','Unknown node operation');
          }
        });
        if(!result.ok)fail('VALIDATION_FAILED',result.error??'Node edit rejected');
        const districts = result.edit?.kind === 'nodes' ? changedDistricts(result.edit.from, result.edit.to) : new Set<string>();
        if (districts.size) {
          await projectWithRecovery(strict => this.port.rebuild(strict, districts), restore);
        } else await this.port.rebuild(false, districts);
        return {ok:true,edit:result.edit,state:this.state()};
      }
      if(name==='scene_set_environment') {
        if(!record(args.environment))fail('INVALID_ARGUMENTS','environment must be an object');
        const result=store.setEnvironment(args.environment as unknown as EnvironmentData);
        if(!result.ok)fail('VALIDATION_FAILED',result.error??'Environment rejected');
        this.port.environmentChanged();return {ok:true,edit:result.edit,state:this.state()};
      }
      if(name==='scene_history') {
        if(args.action!=='undo'&&args.action!=='redo')fail('INVALID_ARGUMENTS','Expected undo or redo');
        const result=await this.port.history(args.action==='redo');
        if(!result.ok)fail('HISTORY_REJECTED',result.error??'History operation rejected');
        return {ok:true,edit:result.edit,state:this.state()};
      }
      if(name==='scene_save') {
        const result=await this.port.save();return {...result,code:result.ok?'SAVED':result.status.toUpperCase(),state:this.state()};
      }
      fail('UNKNOWN_TOOL',name);
    } catch(error) {return {ok:false,code:error instanceof AgentError?error.code:'COMMAND_FAILED',message:String(error instanceof Error?error.message:error),state:this.state()};}
  }
}

/** Instance-addressed Vite channel; requests are serial, not concurrent state mutations. */
export function connectEditorAgent(agent:EditorAgent): {afterFrame(canvas:HTMLCanvasElement):void; capture():Promise<string>} {
  const hot=import.meta.hot;
  const instanceId=crypto.randomUUID();
  document.documentElement.dataset.editorInstanceId=instanceId;
  let queue=Promise.resolve();
  let capture: {resolve(value:string):void;reject(error:Error):void;timer:ReturnType<typeof setTimeout>}|null=null;
  const hello=()=>hot?.send('aether:hello',{instanceId,url:location.href,...agent.state()});
  const receive=(request:{requestId:string;name:string;args:Record<string,unknown>})=>{
    if(request.args.instanceId!==instanceId)return;
    queue=queue.then(async()=>{const result=await agent.call(request.name,request.args);hot?.send('aether:reply',{requestId:request.requestId,result});hello();});
  };
  hot?.on('aether:request',receive);hot?.on('vite:ws:connect',hello);hello();
  const timer=setInterval(hello,5000);
  hot?.dispose(()=>{clearInterval(timer);hot.off('aether:request',receive);hot.off('vite:ws:connect',hello);if(capture){clearTimeout(capture.timer);capture.reject(new Error('Editor reloaded'));capture=null;}});
  return {
    capture:()=>new Promise((resolve,reject)=>{if(capture){reject(new Error('Capture already pending'));return;}
      capture={resolve,reject,timer:setTimeout(()=>{capture=null;reject(new Error('No GPU frame within 15 seconds; bring this editor instance into view.'));},15000)};
    }),
    afterFrame(canvas){if(!capture)return;const pending=capture;capture=null;clearTimeout(pending.timer);
      try {pending.resolve(canvas.toDataURL('image/png').split(',')[1]!);}catch(error){pending.reject(new Error(String(error)));}},
  };
}
