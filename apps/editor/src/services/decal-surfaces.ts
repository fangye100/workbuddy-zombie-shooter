import {invert,composeQuat,multiply,type Mat4} from '@aether/core';
import {rayVisibleMesh} from '@aether/runtime';
import type {CombatDecalProjector,CombatDecalSurface} from '@aether/zombie-game/presentation/combat-decals';
import type {LabRenderer} from '../renderer';
type DecalFact = Parameters<CombatDecalProjector>[0];
type DecalConfig = Parameters<CombatDecalProjector>[2];
type ProjectedSurface = Omit<CombatDecalSurface,'size'> & {scaleX:number;scaleZ:number};
interface Receiver {
  id:string;
  object:LabRenderer['state']['objects'][number];
  ray?:Parameters<typeof rayVisibleMesh>[0];
}

function receiversForBatch(renderer:LabRenderer):Receiver[] {
    const doc=renderer.getDocument();if(!doc)return [];
    const nodes=new Map(doc.nodes.map(node=>[node.id,node]));
    const receivers:Receiver[]=[];
    for(const object of renderer.state.objects){
      if(!object.nodeId||object.removed||!object.visible)continue;
      const node=nodes.get(object.nodeId),mesh=node?.components.find(c=>c.kind==='MeshRenderer'&&c.enabled);
      if(!node?.visible||mesh?.kind!=='MeshRenderer'||mesh.editorOnly||mesh.playBinding||mesh.sharedMotion||mesh.bodyIk||node.id===doc.playerStart)continue;
      receivers.push({id:node.id,object});
    }
    return receivers;
}

function projectSurface(receivers:readonly Receiver[],fact:DecalFact,config:DecalConfig):ProjectedSurface|null {
    const wall=fact.event==='weapon-solid-impact';
    const from: [number,number,number]=wall?fact.point.map((v,i)=>v-fact.direction[i]!*config.surfaceSnapM) as [number,number,number]:[fact.point[0],fact.point[1]+.1,fact.point[2]];
    const direction:[number,number,number]=wall?[...fact.direction]:[0,-1,0];const range=wall?config.surfaceSnapM*2:config.groundProbeM+.1;
    let best:{receiver:string;matrix:Mat4;point:[number,number,number];normal:[number,number,number];distance:number}|null=null;
    for(const receiver of receivers){
      const {id,object}=receiver;
      if((!wall&&object.background)||(wall&&id!==fact.receiver))continue;
      if(!receiver.ray){
        const matrix=new Float32Array(16);composeQuat(matrix,...object.pos,object.quat,object.scale);
        receiver.ray={vertices:object.mesh.vertices,indices:object.mesh.indices,matrix,min:object.localMin,max:object.localMax,ranges:object.subMeshes};
      }
      const hit=rayVisibleMesh(receiver.ray,from,direction,range);
      if(!hit||(!wall&&hit.normal[1]<.4)||(best&&best.distance<=hit.distance))continue;
      best={...hit,receiver:id,matrix:receiver.ray.matrix};
    }
    if(!best)return null;
    const m=best.matrix,inv=invert(new Float32Array(16),m),p=best.point,n=best.normal;
    const position:[number,number,number]=[inv[0]!*p[0]+inv[4]!*p[1]+inv[8]!*p[2]+inv[12]!,inv[1]!*p[0]+inv[5]!*p[1]+inv[9]!*p[2]+inv[13]!,inv[2]!*p[0]+inv[6]!*p[1]+inv[10]!*p[2]+inv[14]!];
    const local=[m[0]!*n[0]+m[1]!*n[1]+m[2]!*n[2],m[4]!*n[0]+m[5]!*n[1]+m[6]!*n[2],m[8]!*n[0]+m[9]!*n[1]+m[10]!*n[2]],length=Math.hypot(...local);if(length<1e-8)return null;
    const [nx,ny,nz]=local.map(v=>v/length),q=ny!<-.999999?[1,0,0,0]:[nz!,0,-nx!,1+ny!],ql=Math.hypot(...q),rotation=q.map(v=>v/ql) as [number,number,number,number];
    const localMatrix=new Float32Array(16),world=new Float32Array(16);composeQuat(localMatrix,0,0,0,rotation,1);multiply(world,m,localMatrix);
    if ('yaw' in fact) {
      // Orient the mark in the receiver's tangent frame. The local +X axis follows the swing.
      const dx=Math.cos(fact.yaw),dz=Math.sin(fact.yaw);
      const u=(world[0]!*dx+world[2]!*dz)/Math.hypot(world[0]!,world[1]!,world[2]!);
      const v=(world[8]!*dx+world[10]!*dz)/Math.hypot(world[8]!,world[9]!,world[10]!);
      const half=-Math.atan2(v,u)/2,[x,y,z,w]=rotation,s=Math.sin(half),c=Math.cos(half);
      rotation[0]=x*c-z*s;rotation[1]=y*c+w*s;rotation[2]=z*c+x*s;rotation[3]=w*c-y*s;
      composeQuat(localMatrix,0,0,0,rotation,1);multiply(world,m,localMatrix);
    }
    return {receiver:best.receiver,position,rotation,scaleX:Math.hypot(world[0]!,world[1]!,world[2]!),scaleZ:Math.hypot(world[8]!,world[9]!,world[10]!)};
}

/** 一次同步批次内复用静态接收几何。同一事实的各条规则分别判定尺寸。 */
export function combatDecalProjector(renderer:LabRenderer):CombatDecalProjector {
  let receivers:Receiver[]|undefined;
  let previousFact:DecalFact|undefined,previousConfig:DecalConfig|undefined;
  let surface:ProjectedSurface|null=null;
  return (fact,rule,config)=>{
    if(fact!==previousFact||config!==previousConfig){
      surface=projectSurface(receivers??=receiversForBatch(renderer),fact,config);
      previousFact=fact;previousConfig=config;
    }
    if(!surface)return null;
    const size=fact.event==='acid-land'?[fact.radius*2,fact.radius*2]:rule.size;
    const scaled:[number,number]=[size[0]!/surface.scaleX,size[1]!/surface.scaleZ];
    if(!scaled.every(v=>v>=.01&&v<=100))return null;
    return {receiver:surface.receiver,position:surface.position,rotation:surface.rotation,size:scaled};
  };
}
