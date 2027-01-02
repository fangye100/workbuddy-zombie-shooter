import {RibbonHistory,type FractureAssetIO,type FractureCompanion,type FractureEvent,type VfxAnchor,type VfxPoint} from '@aether/runtime';
import {RibbonVfxPlanner,RIBBON_VFX_SLOTS,type ArenaTrailArms} from '@aether/zombie-game/presentation/ribbon-vfx-planner';
import {AuthoredDecals} from './authored-decals';
import type {VfxDecalReceiver} from '@aether/render';
import {AuthoredVfx} from './authored-vfx';
import { VfxPass } from '@aether/render';
import type { RendererCore } from '@aether/render';
import type { PlaySession } from '@aether/zombie-game';
import { ArenaVfxPlanner, WeaponVfxPlanner } from '@aether/zombie-game/presentation/vfx-planner';
import {ContinuousVfxPlanner} from '@aether/zombie-game/presentation/continuous-vfx-planner';
import {EnemyVfxPlanner} from '@aether/zombie-game/presentation/enemy-vfx-planner';
import type {AssetRef,SceneDocument,VfxAsset,VfxBinding} from '@aether/scene';
import {resolveVfxBindings,cpuVfxCompatibility} from '@aether/scene';
import { CombatOverlay } from '@aether/zombie-game/presentation/combat-overlay';
import { readVfxAsset, readVfxTexture } from './vfx-assets';
import { FractureCompanionVfx } from './fracture-companion-vfx';
import { FractureCompositionVfx } from './fracture-composition-vfx';
import type { SceneObject } from '../renderer';
import type { ActorTransform } from './actor-transforms';

/** Play owns every real VFX buffer/texture; generation protects asynchronous image completion. */
export class PlayVfx {
  readonly planner=new WeaponVfxPlanner();
  readonly arena=new ArenaVfxPlanner(this.planner.pool);
  private readonly companion=new FractureCompanionVfx(this.planner.pool);
  readonly enemy=new EnemyVfxPlanner(this.planner.pool);
  readonly continuous=new ContinuousVfxPlanner(this.planner);
  readonly ribbonHistory=new RibbonHistory();readonly ribbon=new RibbonVfxPlanner(this.ribbonHistory);
  readonly authored=new AuthoredVfx(this.planner.pool,this.ribbonHistory);
  readonly diagnostics:string[]=[];readonly decals:AuthoredDecals;
  private readonly fractureCompositions=new FractureCompositionVfx(this.authored,message=>{
    this.diagnostics.push(message);this.fractureVfxError=message;
  });
  fractureVfxError:string|null=null;
  private generation=0;
  private pass:VfxPass|null=null;
  lastReleased:unknown=null;
  constructor(private readonly core:RendererCore,receivers:(doc:SceneDocument)=>readonly VfxDecalReceiver[]=()=>[]){this.decals=new AuthoredDecals(receivers);}
  start(session:PlaySession,doc?:SceneDocument):void {
    this.stop();const generation=++this.generation;
    const resolved=doc?resolveVfxBindings(doc):{bindings:{},diagnostics:[]};
    const bindings=resolved.bindings;this.diagnostics.push(...resolved.diagnostics);
    if(!session.runtime || !session.runtime.weapons.definitions.some(w=>w.presentation.vfx.resource) && !Object.keys(bindings).length && !doc?.nodes.some(n=>n.components.some(c=>(c.kind==='VfxEmitter' || c.kind==='VfxDecal') && c.enabled)))return;
    const pass=this.ensurePass();if(doc){this.authored.start(doc,pass);this.decals.start(doc,pass);}
    CombatOverlay.gpuWeaponReady=(id,effect)=>{
      const run=session.runtime?.runId,draw=(key:string)=>this.planner.pool.active.some(p=>p.key===key && pass.drawable(p));
      if(effect?.kind==='projectile')return draw(`${run}:projectile:${effect.id}`);
      if(effect?.kind==='explosion')return draw(`${run}:weapon-explosion:${effect.id}`);
      if(effect?.kind==='slash')return draw(`${run}:slash:${effect.id}`);
      if(effect?.kind==='flame')return this.continuous.renderedWeapons.has(id);
      return this.planner.ready.has(id) && !this.planner.fallbackWeapons.has(id) && this.planner.recentEvents.some(e=>e.weaponId===id && (!effect || e.tick===effect.tick) && ['muzzle','trail','impact'].some(kind=>draw(`${run}:${e.sequence}:${kind}`)));
    };
    CombatOverlay.gpuEnemyReady=id=>this.enemy.rendered.has(id) || this.continuous.renderedEnemies.has(id) || this.ribbon.renderedEnemies.has(id);
    CombatOverlay.gpuImpactReady=event=>this.planner.impactReady(event,p=>pass.drawable(p));
    const assets=new Map<string,Promise<VfxAsset>>(), textures=new Map<string,Promise<void>>();
    const key=(ref:AssetRef)=>JSON.stringify([ref.path,ref.guid]);
    const read=(ref:AssetRef)=>{const k=key(ref);let task=assets.get(k);if(!task){task=readVfxAsset(ref);assets.set(k,task);}return task;};
    const upload=(ref:AssetRef & {guid:string})=>{const k=key(ref);let task=textures.get(k);if(!task){
      task=readVfxTexture(ref).then(bitmap=>{try{if(generation===this.generation)pass.addTexture(ref.guid,bitmap);}finally{bitmap.close();}});
      textures.set(k,task);
    }return task;};
    for(const [tag,binding] of Object.entries(bindings))void this.loadEnemy(tag,binding,generation,pass,read,upload);
    for(const weapon of session.runtime.weapons.definitions){
      const ref=weapon.presentation.vfx.resource;if(!ref)continue;
      void (async()=>{
        try {
          const source=await read(ref), asset={...source,effects:{...source.effects}};
          for(const [key,e] of Object.entries(asset.effects))if(e.backend==='gpu'){asset.effects[key]=cpuVfxCompatibility(e);this.diagnostics.push(`${ref.path}/${key}: 游戏瞬态请求使用有界 CPU 兼容；compute 作者节点/预览可用`);}
          for(const kind of ['muzzle','trail','impact'] as const)if(asset.effects[weapon.presentation.vfx[kind]]?.kind!==kind)throw new Error(`VFX 缺少 ${weapon.id}/${kind}`);
          const unique=new Map(Object.values(asset.effects).map(e=>[e.texture.guid,e.texture]));
          if(generation!==this.generation)return;
          await Promise.all([...unique.values()].map(upload));
          if(generation===this.generation)this.planner.ready.set(weapon.id,asset);
        }catch(error){if(generation===this.generation)this.diagnostics.push(String(error));}
      })();
    }
  }
  private ensurePass():VfxPass {
    if(this.pass===null){this.pass=new VfxPass(this.core.device);this.core.vfx=this.pass;}
    return this.pass;
  }
  get preparingFractureVfx(){return this.fractureCompositions.preparing;}
  prepareFractureVfx(session:PlaySession,io:FractureAssetIO,mobile:boolean):Promise<void>{
    const refs=session.runtime?.desc.destructibles.map(d=>d.profile)??[];
    return this.fractureCompositions.prepare(refs,io,mobile?'mobile':'desktop',()=>this.ensurePass());
  }
  playFractureFact(session:PlaySession,event:FractureEvent,object:SceneObject|undefined):void {
    if(event.target.kind!=='scene-object')return;
    const nodeId=event.target.nodeId, b=session.runtime?.desc.destructibles.find(d=>d.nodeId===nodeId)?.bounds;
    this.fractureCompositions.submit(event,object,b?[b.x,(b.minY+b.maxY)/2,b.z]:undefined);
  }
  /** Generic decorative event; origin tick comes from the event, never from texture completion. */
  playComposition(session:PlaySession,ref:AssetRef & {guid:string},composition:string,event:{id:string;tick:number;seed:number;anchor:VfxAnchor}):Promise<void>|undefined {
    const runtime=session.runtime;if(!runtime)return;
    return this.authored.triggerComposition(ref,composition,'event:'+runtime.runId+':'+event.id,event.anchor,event.tick,event.seed,
      ()=>Math.max(0,runtime.tick-1),()=>this.ensurePass(),runtime.fixedStep);
  }
  playFractureCompanion(session:PlaySession,companion:FractureCompanion,event:FractureEvent):void {
    if(this.fractureCompositions.owns(event,companion))return;
    void this.companion.play(companion,event,()=>{
      if(this.pass)return this.pass;
      const pass=this.ensurePass();
      // 仅有碎裂伴随特效的场景也要先同步原粒子池的 run/时钟。
      this.update(session);
      return pass;
    },message=>{if(!this.diagnostics.includes(message))this.diagnostics.push(message);});
  }
  private async loadEnemy(tag:string,binding:VfxBinding,generation:number,pass:VfxPass,read:(ref:AssetRef)=>Promise<VfxAsset>,upload:(ref:AssetRef & {guid:string})=>Promise<void>){
    try {
      const asset=await read(binding.resource),source=asset.effects[binding.effectKey],effect=source?.backend==='gpu'?cpuVfxCompatibility(source):source;
      if(source?.backend==='gpu' && generation===this.generation)this.diagnostics.push(`${tag}: 游戏事实使用有界CPU兼容（120/s、128粒子），compute限作者节点/预览`);
      if(effect?.kind==='decal')throw new Error(tag+': 投影贴花仅支持VfxDecal作者，保留原游戏表现');
      if(!effect)throw new Error(`VFX tag ${tag} 缺少 ${binding.effectKey}`);
      if(generation!==this.generation)return;
      await upload(effect.texture);
      if(generation!==this.generation)return;
      // 与图集同一装载边界准备深度采样管线，绑定发布后本帧即可绘制。
      if(effect.softParticle)pass.prepareSoftParticles();
      if(RIBBON_VFX_SLOTS.some(([key])=>key===tag)){
        if(effect.kind==='ribbon'){
          pass.prepareRibbon();
          if(effect.ribbon?.glow!==undefined)pass.ribbon?.prepareLuminous();
          this.ribbon.bindings.set(tag,effect);
        }else this.diagnostics.push(tag+': 需要Ribbon效果');
        return;
      }
      if(effect.kind==='ribbon'){this.diagnostics.push(tag+': Ribbon不支持此游戏绑定标签，保留原表现');return;}
      if(tag.startsWith('arena.')){this.arena.bindings.set(tag,effect);return;}
      if(tag==='combat.damage')this.planner.damageEffect=effect;
      this.enemy.bindings.set(tag,effect);this.continuous.bindings.set(tag,effect);
    }catch(error){if(generation===this.generation)this.diagnostics.push(String(error));}
  }
  update(session:PlaySession):void {if(!session.runtime || !this.pass)return;this.planner.update(session.runtime,p=>this.pass!.drawable(p));this.arena.update(session.runtime);this.enemy.update(session.runtime,p=>this.pass!.drawable(p));this.continuous.update(session.runtime,this.enemy.frameEvents,p=>this.pass!.drawable(p));this.ribbon.update(session.runtime,this.enemy.frameEvents,t=>this.pass!.ribbonDrawable(t));this.pass.ribbons=this.ribbonHistory.active;this.pass.instances=this.planner.pool.active;this.authored.update(Math.max(0,session.runtime.tick-1),session.runtime.fixedStep,session.runtime.runId);this.pass.instances=this.planner.pool.active;this.fractureCompositions.recordFirstFrame(Math.max(0,session.runtime.tick-1),this.pass.instances,this.pass);this.pass.ribbons=this.ribbonHistory.active;this.decals.update(Math.max(0,session.runtime.tick-1),session.runtime.fixedStep,session.runtime.runId);}
  sampleArena(offset: number): void { this.pass?.setPresentationAgeOffset(this.arena.instancePrefix, offset); }
  sampleArenaTrail(arms: ArenaTrailArms): void {
    if (this.pass && this.ribbon.arena.sample(arms)) this.pass.ribbons = this.ribbonHistory.active;
  }
  sampleWeaponMuzzle(session: PlaySession, player: Readonly<ActorTransform> | null, model: VfxPoint | null): void {
    if (this.pass && session.runtime) this.planner.sampleMuzzle(session.runtime, player, model);
  }

  stop():void {
    this.generation++;this.fractureCompositions.clear();this.fractureVfxError=null;this.companion.clear();this.pass?.destroy();if(this.pass)this.lastReleased={...this.pass.stats};
    if(this.core.vfx===this.pass)this.core.vfx=null;this.pass=null;this.authored.clear();this.decals.clear();this.ribbon.clear();this.continuous.clear();this.enemy.clear();this.arena.clear();this.planner.clear();this.diagnostics.length=0;CombatOverlay.gpuWeaponReady=()=>false;CombatOverlay.gpuEnemyReady=()=>false;CombatOverlay.gpuImpactReady=()=>false;
  }
  snapshot(){return {arena:this.arena.snapshot(),fractureComposition:{...this.fractureCompositions.snapshot(),instances:this.planner.pool.active.filter(p=>p.key.startsWith('combo:') && p.key.includes('fracture:')).map(p=>({key:p.key,texture:p.effect.texture.guid,age:p.age,position:p.position,velocity:p.velocity,seed:p.seed,drawable:this.pass?.drawable(p)??false}))},decals:this.decals.snapshot(),authored:this.authored.snapshot(),ribbon:{...this.ribbon.snapshot(),gpu:this.pass?.ribbon?{...this.pass.ribbon.stats}:null},continuous:{ready:[...this.continuous.bindings.keys()],handles:this.continuous.emitters.activeHandles,stats:{...this.continuous.emitters.stats,...this.continuous.stats},events:[...this.continuous.recent],sourceFrames:[...this.continuous.recentFrames],instances:this.planner.pool.active.filter(p=>p.key.startsWith('emit:') || p.key.includes(':slash:') || p.key.includes(':enemy-melee:') || p.key.includes(':projectile:') || p.key.includes(':weapon-explosion:')).map(p=>({...p}))},ready:[...this.planner.ready.keys()],enemy:{ready:[...this.enemy.bindings.keys()],rendered:[...this.enemy.rendered],stats:{...this.enemy.stats},events:this.enemy.recentEvents.map(e=>({...e})),instances:this.planner.pool.active.filter(p=>p.key.startsWith('enemy:')).map(p=>({key:p.key,position:p.position,size:p.effect.size,age:p.age,lifetime:p.lifetime,normal:p.normal}))},damage:{...this.planner.damageStats},pool:{...this.planner.pool.stats,active:this.planner.pool.active.length,kinds:this.planner.pool.active.map(p=>p.effect.kind)},events:this.planner.recentEvents.map(e=>({...e})),gpu:this.pass?{...this.pass.stats}:null,lastReleased:this.lastReleased,diagnostics:[...this.diagnostics]};}
}
