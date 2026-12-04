import {vfxAuthorAnchor} from './vfx-author-anchor';
import {SceneGraph,cpuVfxCompatibility,resolveVfxComposition,type SceneDocument,type VfxMotion,type VfxEffectDefinition,type VfxEmitterComponent} from '@aether/scene';
import {VfxCompositionScheduler,vfxCompositionProgram,vfxCompositionEndTick,VfxEmitters,RibbonHistory,sampleVfxMotionWorld,type VfxPool,type VfxAnchor,type VfxCompositionProgram} from '@aether/runtime';
import {readVfxAsset,readVfxTexture} from './vfx-assets';
import type {VfxPass} from '@aether/render';
/** Host adapter for authored component transforms; generic runtime owns all particle clocks. */
export class AuthoredVfx {
 readonly emitters:VfxEmitters;readonly diagnostics:string[]=[];
 private jobs:{key:string;effect:VfxEffectDefinition;position:[number,number,number];direction:[number,number,number];normal:[number,number,number];seed:number;motion?:VfxMotion;matrix:Float32Array;originTick:number|null;lastTick:number;cycle:number;finished:boolean}[]=[];
 private generation=0;private run=-1;
 private loading=new AbortController();
 private compositionJobs:{key:string;program:VfxCompositionProgram;anchor:VfxAnchor;seed:number}[]=[];
 private pendingCompositions: {key:string;program:VfxCompositionProgram;anchor:VfxAnchor;tick:number;seed:number}[]=[];
 private compositions:VfxCompositionScheduler|null=null;
 private compositionTime:{tick:number;step:number}|null=null;
 private pass:VfxPass|null=null;
 constructor(private readonly pool:VfxPool,readonly ribbons=new RibbonHistory()){this.emitters=new VfxEmitters(pool);}
 start(doc:SceneDocument,pass:VfxPass):void{this.clear();this.pass=pass;const generation=this.generation,graph=SceneGraph.fromDocument(doc);
  for(const node of doc.nodes)for(const c of node.components)if(c.kind==='VfxEmitter' && c.enabled && c.playing && graph.isEffectivelyVisible(node.id))void(async()=>{try{
   const signal=this.loading.signal;
   const asset=await readVfxAsset(c.resource,{signal,onDiagnostic:message=>{if(generation===this.generation)this.diagnostics.push(node.id+': '+message);}});
   if(resolveVfxComposition(asset,c.effectKey)){
    if(c.motion)throw new Error(node.id+': 组合发射使用固定锚点；不支持作者 motion 路径');
    const program=vfxCompositionProgram(asset,c.effectKey);
    const loaded=await this.loadCompositionTextures(program,()=>pass,signal,()=>!this.compositionTime
      || this.compositionTime.tick<vfxCompositionEndTick(program,this.compositionTime.step));
    if(loaded && generation===this.generation)this.compositionJobs.push({key:node.id,program,anchor:vfxAuthorAnchor(graph,node.id,c),seed:c.seed});
    return;
   }
   const effect=asset.effects[c.effectKey];if(effect?.kind==='decal')throw new Error(node.id+': 投影贴花需要VfxDecal组件，不能作为sprite发射');if(!effect)throw new Error('VFX发射器 '+node.id+' 缺少 '+c.effectKey);
   const bitmap=await readVfxTexture(effect.texture,signal);try{if(generation!==this.generation)return;pass.addTexture(effect.texture.guid,bitmap);}finally{bitmap.close();}
   if(generation!==this.generation)return;const anchor=vfxAuthorAnchor(graph,node.id,c);
   this.jobs.push({key:node.id,effect,...anchor,seed:c.seed,...(c.motion?{motion:structuredClone(c.motion)}:{}),originTick:null,lastTick:-1,cycle:0,finished:false});
  }catch(e){if(generation===this.generation)this.diagnostics.push(String(e));}})();
 }
 update(tick:number,step:number,runId:number){if(this.run!==runId){if(this.run!==-1)for(const j of this.jobs)this.pass?.gpu?.release(`author:${this.run}:${j.key}`);this.emitters.clear();for(const j of this.jobs){j.originTick=null;j.lastTick=-1;j.cycle=0;j.finished=false;}this.run=runId;this.compositions=null;}
  this.compositionTime={tick,step};
  if(this.compositionJobs.length || this.pendingCompositions.length || this.compositions){
   this.compositions??=new VfxCompositionScheduler(this.pool,step);
   for(const j of this.compositionJobs.splice(0))this.startComposition('author:'+runId+':'+j.key,j.program,j.anchor,0,j.seed);
   for(const j of this.pendingCompositions.splice(0))this.startComposition(j.key,j.program,j.anchor,j.tick,j.seed);
   this.compositions.update(tick);
  }
  for(const j of this.jobs){const key=`author:${runId}:${j.key}`,anchor={position:j.position,direction:j.direction,normal:j.normal};let effect=j.effect;
  if(effect.kind==='ribbon'){
   if(!j.motion){const message=j.key+': Ribbon作者需要场景motion路径';if(!this.diagnostics.includes(message))this.diagnostics.push(message);continue;}if(j.finished || tick===j.lastTick)continue;j.originTick??=tick;const start=Math.max(j.originTick,j.lastTick+1,tick-239);if(start>j.lastTick+1 && j.lastTick>=0){this.ribbons.disconnect(key);const message=j.key+': Ribbon作者追帧超过240，断开恢复';if(!this.diagnostics.includes(message))this.diagnostics.push(message);}
   for(let at=start;at<=tick;at++){const sample=sampleVfxMotionWorld(j.motion,(at-j.originTick)*step,j.matrix);if(sample.cycle!==j.cycle){this.ribbons.disconnect(key);j.cycle=sample.cycle;}if(!this.ribbons.push(key,effect,sample.position,at,step,tick)){const message=j.key+': Ribbon点/句柄预算已满';if(!this.diagnostics.includes(message))this.diagnostics.push(message);}if(sample.finished){this.ribbons.stop(key);j.finished=true;break;}}j.lastTick=tick;continue;
  }
  if(effect.backend==='gpu'){const reason=this.pass?.updateGpuEmitter(key,effect,anchor,tick,step,j.seed)??null;if(!reason){this.emitters.stop(key);continue;}const message=`${j.key}: ${reason}（CPU限120/s、128粒子，保留加速度）`;if(!this.diagnostics.includes(message))this.diagnostics.push(message);effect=cpuVfxCompatibility(effect);}
  this.emitters.update(key,effect,anchor,tick,step,j.seed);
 }}
 private startComposition(key:string,program:VfxCompositionProgram,anchor:VfxAnchor,tick:number,seed:number):void {
  try{if(!this.compositions!.start(key,program,anchor,tick,seed))this.diagnostics.push(key+': 组合重复触发或预算已满');}
  catch(error){this.diagnostics.push(key+': '+String(error));}
 }
 private requests=new Set<string>();
 private inFlight=0;
 /** Generic Play port. Identity is reserved before any await; Stop aborts late admissions. */
 async triggerComposition(ref:VfxEmitterComponent['resource'],composition:string,key:string,anchor:VfxAnchor,tick:number,seed:number, now:()=>number, getPass:()=>VfxPass,step=1/30):Promise<void>{
  if(this.requests.has(key))return;
  if(this.requests.size>=512 || this.inFlight+this.pendingCompositions.length>=16){this.diagnostics.push('组合触发身份或加载预算已满');return;}
  this.requests.add(key);this.inFlight++;const signal=this.loading.signal;
  const position=structuredClone(anchor);
  try{
   const asset=await readVfxAsset(ref,{signal}),program=vfxCompositionProgram(asset,composition);
   const endTick=tick+vfxCompositionEndTick(program,step);
   if(!await this.loadCompositionTextures(program,getPass,signal,()=>now()<endTick))return;
   signal.throwIfAborted();this.pendingCompositions.push({key,program,anchor:position,tick,seed});
  }catch(error){if(!signal.aborted)this.diagnostics.push(key+': '+String(error));}finally{this.inFlight--;}
 }
 private async loadCompositionTextures(program:VfxCompositionProgram,pass:()=>VfxPass,signal:AbortSignal,stillVisible=()=>true):Promise<boolean>{
  const bitmaps=new Map<string,{guid:string;bitmap:ImageBitmap}>();
  try{
   for(const {effect} of program.layers){
    if(!stillVisible())return false;
    const {guid,path}=effect.texture,key=JSON.stringify([guid,path]);
    let item=bitmaps.get(key);
    if(!item){item={guid,bitmap:await readVfxTexture(effect.texture,signal)};bitmaps.set(key,item);}
    signal.throwIfAborted();if(item.bitmap.width%effect.frames)throw new Error('组合图集宽度与帧数不匹配：'+path);
   }
   if(!bitmaps.size || !stillVisible())return false;
   const target=pass();for(const {guid,bitmap} of bitmaps.values())target.addTexture(guid,bitmap);
   return true;
  }finally{for(const {bitmap} of bitmaps.values())bitmap.close();}
 }
 snapshot(){return {ready:this.jobs.map(j=>j.key),handles:this.emitters.activeHandles,stats:{...this.emitters.stats},gpu:this.pass?.gpu?.snapshot()??null,ribbons:this.ribbons.snapshot(),composition:this.compositions?.snapshot()??null,diagnostics:[...this.diagnostics]};}
 clear(){this.generation++;this.loading.abort();this.loading=new AbortController();this.requests.clear();this.pendingCompositions=[];this.compositionJobs=[];this.compositions=null;this.compositionTime=null;this.jobs=[];this.emitters.clear();this.diagnostics.length=0;this.run=-1;this.pass=null;}
}
