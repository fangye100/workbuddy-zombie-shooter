import { composeQuat, mat4 } from '@aether/core';
import { fractureEventKey, readAcceptedFractureProfile, type FractureAssetIO, type FractureCompanion, type FractureEvent, type FractureProfileRef } from '@aether/runtime';
import type { VfxPass } from '@aether/render';
import type { VfxInstance } from '@aether/runtime';
import type { SceneObject } from '../renderer';
import type { AuthoredVfx } from './authored-vfx';

type Quality = 'desktop' | 'mobile';
type Point = [number,number,number];
type Intact = Pick<SceneObject,'loadedAssetPath'|'localMin'|'localMax'|'pos'|'quat'|'scale'|'bob'|'skinState'>;
type ProfileState = { sourcePath: string; companion: FractureCompanion | null; status:'ready'|'legacy'|'none'|'failed' };
const keyOf = (ref:FractureProfileRef) => JSON.stringify([ref.path,ref.guid]);
const MAX_PROFILES=8;
const DEADLINE_MS=4000;

function meshCenter(object: Intact | undefined, sourcePath: string): Point | null {
  if (object?.loadedAssetPath!==sourcePath || object.skinState!==null || object.bob!==0 || !object.localMin || !object.localMax || !object.quat) return null;
  const [x,y,z]=object.localMin.map((min,i)=>(min+object.localMax[i]!)/2) as Point;
  const m=mat4();composeQuat(m,...object.pos,object.quat,object.scale);
  const center:Point=[m[0]!*x+m[4]!*y+m[8]!*z+m[12]!,m[1]!*x+m[5]!*y+m[9]!*z+m[13]!,m[2]!*x+m[6]!*y+m[10]!*z+m[14]!];
  return center.every(Number.isFinite)?center:null;
}

/** Profile admission and break-fact routing only. AuthoredVfx owns programs, textures and playback. */
export class FractureCompositionVfx {
  private readonly profiles=new Map<string,ProfileState>();
  private readonly routed=new Set<string>();
  private readonly events:{key:string;node:string;tick:number;center:Point;contact:FractureEvent['contact'];centerSource:string;seed:number}[]=[];
  private readonly firstFrames:{key:string;eventTick:number;submittedTick:number;particles:{texture:string;age:number;drawable:boolean}[]}[]=[];
  private pendingFrames=new Map<string,number>();
  private load:AbortController|null=null;
  private quality:Quality='desktop';

  constructor(private readonly authored:AuthoredVfx,private readonly diagnostic:(message:string)=>void){}
  get preparing(){return this.load!==null;}
  owns(event:FractureEvent,companion:FractureCompanion):boolean {
    return event.target.kind==='scene-object' && this.authored.isPreparedComposition(companion.resource,companion.effectKey,this.quality);
  }

  prepare(refs:readonly FractureProfileRef[],io:FractureAssetIO,quality:Quality,getPass:()=>VfxPass):Promise<void> {
    this.clear();this.quality=quality;
    const unique=new Map<string,FractureProfileRef>();
    for(const ref of refs){const key=keyOf(ref);if(unique.has(key))continue;if(unique.size>=MAX_PROFILES){this.diagnostic('碎裂组合 profile 预载上限：'+MAX_PROFILES);break;}unique.set(key,ref);}
    if(!unique.size)return Promise.resolve();
    const load=this.load=new AbortController(), {signal}=load;
    let finish!:()=>void;
    const wait=new Promise<void>(resolve=>{finish=resolve;});
    const deadline=setTimeout(()=>load.abort(new Error('碎裂组合预载超时')),DEADLINE_MS);
    signal.addEventListener('abort',finish,{once:true});
    const read=async(path:string)=>{signal.throwIfAborted();const result=await io.readText(path,signal);signal.throwIfAborted();return result;};
    const guarded:FractureAssetIO={readText:read,readBinary:(path)=>io.readBinary(path,signal)};
    const jobs=[...unique].map(async ([key,ref])=>{
      try{
        const admitted=await readAcceptedFractureProfile(ref,guarded);signal.throwIfAborted();
        if(!admitted.ok)throw new Error(admitted.failure.detail);
        const profile=admitted.profile,companion=profile.playback.companionVfx;
        if(profile.kind!=='object')throw new Error('场景物体需要 object profile');
        const status=companion ? await this.authored.prepareComposition(companion.resource,companion.effectKey,quality,getPass,signal) : 'none';
        signal.throwIfAborted();this.profiles.set(key,{sourcePath:profile.source.model.path,companion,status});
      }catch(error){if(!signal.aborted){this.profiles.set(key,{sourcePath:'',companion:null,status:'failed'});this.diagnostic('碎裂组合预载 '+ref.path+'：'+String(error));}}
    });
    void Promise.all(jobs).then(finish);
    // If injected IO ignores cancellation, the gate still opens and late writes remain forbidden.
    return wait.then(()=>{
      clearTimeout(deadline);signal.removeEventListener('abort',finish);
      if(this.load!==load)return;
      for(const [key,ref] of unique)if(!this.profiles.has(key)){
        this.profiles.set(key,{sourcePath:'',companion:null,status:'failed'});
        this.diagnostic('碎裂组合预载 '+ref.path+'：'+String(signal.reason));
      }
      this.load=null;
    });
  }

  submit(event:FractureEvent,object:Intact|undefined,collisionCenter:Point|undefined):void {
    if(event.target.kind!=='scene-object')return;
    const profile=this.profiles.get(keyOf(event.profile));
    if(profile?.status!=='ready'||!profile.companion)return;
    const {nodeId}=event.target, key='fracture:'+fractureEventKey(event);
    if(this.routed.has(key))return;
    if(this.routed.size>=512){this.diagnostic('碎裂组合事件身份预算已满');return;}
    this.routed.add(key);
    const mesh=meshCenter(object,profile.sourcePath), center=mesh??collisionCenter;
    if(!center?.every(Number.isFinite)){this.diagnostic(nodeId+'：碎裂组合缺少完整物体中心');return;}
    const {resource,effectKey}=profile.companion;
    const queued=this.authored.queuePreparedComposition(resource,effectKey,this.quality,key,{position:center,direction:[0,1,0],...(event.normal?{normal:event.normal}:{})},event.tick,event.seed);
    if(!queued){this.diagnostic(nodeId+'：碎裂组合未进入同帧队列');return;}
    this.events.push({key,node:nodeId,tick:event.tick,center,contact:event.contact,centerSource:mesh?'intact-mesh':'collider-bounds',seed:event.seed});
    this.pendingFrames.set(key,event.tick);
    if(this.events.length>32)this.pendingFrames.delete(this.events.shift()!.key);
  }

  recordFirstFrame(tick:number,particles:readonly VfxInstance[],pass:VfxPass):void {
    for(const [key,eventTick] of this.pendingFrames){
      const prefix='combo:'+JSON.stringify([key]).slice(0,-1)+',';
      const frame=particles.filter(p=>p.key.startsWith(prefix)).map(p=>({texture:p.effect.texture.guid,age:p.age,drawable:pass.drawable(p)}));
      if(frame.length){this.pendingFrames.delete(key);this.firstFrames.push({key,eventTick,submittedTick:tick,particles:frame});}
    }
    if(this.firstFrames.length>32)this.firstFrames.splice(0,this.firstFrames.length-32);
  }

  snapshot(){return {preparing:this.preparing,quality:this.quality,profiles:[...this.profiles].map(([ref,p])=>({ref,status:p.status,key:p.companion?.effectKey??null})),events:structuredClone(this.events),firstFrames:structuredClone(this.firstFrames)};}
  clear(){const load=this.load;this.load=null;load?.abort();this.profiles.clear();this.routed.clear();this.pendingFrames.clear();this.events.length=0;this.firstFrames.length=0;}
}
