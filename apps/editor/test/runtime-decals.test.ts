import {describe,it,expect,vi} from 'vitest';import raw from '../../../assets/scenes/sandbox/procedural-decal-whitebox.scene.json';
import {RuntimeDecals} from '../src/services/runtime-decals';import {loadLevelRuntime,RuntimeSession} from '@aether/zombie-game';import {parseGlb,type SceneDocument} from '@aether/scene';import type {LabRenderer} from '../src/renderer';
import combatRaw from '../../../assets/scenes/sandbox/combat-decal-whitebox.scene.json';import {composeQuat} from '@aether/core';
import stormgate from '../../../assets/scenes/act1/stormgate-horde.scene.json';
import * as runtimeGeometry from '@aether/runtime';
const decks=import.meta.glob('../../../assets/art/models/roadside/game_ready/stormgate-deck.glb',{query:'?bytes',import:'default'}) as Record<string,()=>Promise<Uint8Array<ArrayBuffer>>>;
describe('运行贴花宿主生命周期',()=>{
  it('同一道过载地面事实只投射一次，两条规则保留原尺寸和顺序，下批重新读取可见性',()=>{
    const doc=stormgate as SceneDocument,nd=doc.nodes.find(n=>n.id==='nd_co_ground')!;
    const vertices=new Float32Array(60);
    [[-50,0,-50],[50,0,-50],[50,0,50],[-50,0,50]].forEach((point,i)=>vertices.set(point,i*15));
    const ground={nodeId:nd.id,pos:[0,0,0],quat:[0,0,0,1],scale:1,visible:true,removed:false,background:false,
      localMin:[-50,0,-50],localMax:[50,0,50],mesh:{vertices,indices:new Uint32Array([0,1,2,0,2,3])},
      subMeshes:[{visible:true,indexStart:0,indexCount:6}]};
    const getDocument=vi.fn(()=>doc);
    const renderer={getDocument,state:{objects:[ground]},setRuntimeDecals:vi.fn(),core:{decalSnapshot:()=>({})}} as unknown as LabRenderer;
    const rt=new RuntimeSession({desc:loadLevelRuntime(doc).desc!,seed:7}),host=new RuntimeDecals(renderer);
    const ray=vi.spyOn(runtimeGeometry,'rayVisibleMesh');
    try {
      host.start(rt);
      expect(getDocument).not.toHaveBeenCalled();
      rt.decalEvents.append(rt.runId,{event:'arena-ultimate',tick:rt.tick,point:[1,0,2],yaw:.4});
      host.sync(rt);
      expect(ray).toHaveBeenCalledOnce();
      expect(getDocument).toHaveBeenCalledOnce();
      const marks=host.snapshot().marks.map(row=>row.mark);
      expect(marks.map(m=>m.pattern)).toEqual(['scorch','crack']);
      for(const [i,size] of [[8.3,5.8],[8.8,2.85]].entries())
        size.forEach((value,axis)=>expect(marks[i]!.size[axis]!).toBeCloseTo(value,5));
      expect(marks[0]!.rotation).toEqual(marks[1]!.rotation);
      expect(marks[0]!.position).toEqual(marks[1]!.position);
      ground.visible=false;
      rt.decalEvents.append(rt.runId,{event:'arena-ultimate',tick:rt.tick,point:[1,0,2],yaw:.4});
      host.sync(rt);
      expect(ray).toHaveBeenCalledOnce();
      expect(getDocument).toHaveBeenCalledTimes(2);
      expect(host.snapshot()).toMatchObject({count:2,combat:{emitted:2,noSurface:2}});
    }finally{ray.mockRestore();}
  });

  it('真实命中与伤害经过可见几何适配器，静态作者隔离，隐藏接收物拒绝，clear不重放',()=>{
    const doc=structuredClone(combatRaw) as unknown as SceneDocument,before=JSON.stringify(doc);
    const object=(nodeId:string,positions:number[][],min:[number,number,number],max:[number,number,number],pos:[number,number,number])=>{
      const vertices=new Float32Array(positions.length*15);positions.forEach((p,i)=>vertices.set(p,i*15));const matrix=new Float32Array(16);composeQuat(matrix,...pos,[0,0,0,1],1);
      return {nodeId,pos,quat:[0,0,0,1],scale:1,visible:true,removed:false,background:false,modelMatrix:matrix,localMin:min,localMax:max,mesh:{vertices,indices:new Uint32Array([0,1,2,0,2,3])},subMeshes:[{visible:true,indexStart:0,indexCount:6}]};
    };
    const objects=[object('nd_combat_wall',[[-6,-1.5,.25],[6,-1.5,.25],[6,1.5,.25],[-6,1.5,.25]],[-6,-1.5,-.25],[6,1.5,.25],[0,1.5,-6]),object('nd_nav3d_low',[[-12,0,-9],[12,0,-9],[12,0,9],[-12,0,9]],[-12,0,-9],[12,0,9],[0,0,0])];
    const r={getDocument:()=>doc,state:{objects},setRuntimeDecals:vi.fn(),core:{clearDecalResources:vi.fn(),decalSnapshot:()=>({})}} as unknown as LabRenderer;
    const rt=new RuntimeSession({desc:loadLevelRuntime(doc).desc!,seed:7}),host=new RuntimeDecals(r);host.start(rt);rt.setAim(0,-20);rt.setFire(true);rt.step();rt.setFire(false);host.sync(rt);
    const bullet=host.snapshot().marks[0]!;expect(bullet.receiver).toBe('nd_combat_wall');expect(bullet.mark.position[2]).toBeCloseTo(.25);expect(bullet.mark.rotation[0]).toBeCloseTo(Math.SQRT1_2);
    const npc=rt.view().find(e=>e.kind==='npc')!;rt.applyDamage(npc.id,5,rt.player()!.id);host.sync(rt);expect(host.snapshot().marks.some(e=>e.mark.pattern==='splatter')).toBe(true);
    host.command('clear',rt.runId);host.sync(rt);expect(host.snapshot().count).toBe(0);
    objects[0]!.visible=false;rt.run(12);rt.setFire(true);rt.step();rt.setFire(false);host.sync(rt);expect(host.snapshot().combat.noSurface).toBe(1);expect(host.snapshot().count).toBe(0);
    expect(()=>host.command('emit',rt.runId,{receiver:'nd_nav3d_low',ttlSec:1,fadeSec:0,mark:{...bullet.mark,id:'combat_reserved'}})).toThrow('保留');
    host.stop();expect(JSON.stringify(doc)).toBe(before);
  });
  it('使用权威 tick；暂停/读诊断不推进、淡出到期、reset 拒绝旧 runId、Stop释放且不改作者',()=>{
    const doc=structuredClone(raw) as unknown as SceneDocument,before=JSON.stringify(doc),clear=vi.fn(),publish=vi.fn();
    const r={getDocument:()=>doc,setRuntimeDecals:publish,core:{clearDecalResources:clear,decalSnapshot:()=>({instances:12,drawCalls:1,bufferBytes:4096})}} as unknown as LabRenderer;
    const rt=new RuntimeSession({desc:loadLevelRuntime(doc).desc!,seed:1}),host=new RuntimeDecals(r);host.start(rt);const id=rt.player()!.runId;
    const c=doc.nodes.find(n=>n.id==='nd_nav3d_low')!.components.find(c=>c.kind==='Decal')!;if(c.kind!=='Decal')throw Error('fixture');
    const input={receiver:'nd_nav3d_low',mark:{...c.marks[0]!,id:'rt'},ttlSec:2,fadeSec:1};host.command('emit',id,input);
    rt.run(45);host.sync(rt);expect(host.snapshot().marks[0]!.mark.opacity).toBeCloseTo(.45);const s=host.snapshot();host.sync(rt);expect(host.snapshot()).toEqual(s);
    expect(()=>host.command('emit',id,{...input,receiver:'missing'})).toThrow();expect(host.snapshot()).toEqual(s);
    rt.run(20);host.sync(rt);expect(host.snapshot().count).toBe(0);host.command('clear',id);expect(host.snapshot().time).toBeCloseTo(rt.tick*rt.fixedStep);
    rt.reset();host.start(rt);expect(()=>host.command('emit',id,input)).toThrow('代次');host.stop();expect(clear).toHaveBeenCalledTimes(1);expect(host.snapshot().count).toBe(0);expect(host.snapshot().runId).toBeNull();expect(JSON.stringify(doc)).toBe(before);
  });
  it('潮闸真实潮刃投到可见地坪，斩痕沿出招方向并停在原处',async()=>{
    const doc=stormgate as SceneDocument,node=doc.nodes.find(n=>n.id==='nd_co_ground')!;
    const source=node.components.find(c=>c.kind==='MeshRenderer')!.source;
    if(source.type!=='asset')throw new Error('预期潮闸地坪为正式贴图资产');
    const bytes=await decks['../../../'+source.ref.path]!(),{mesh,image}=parseGlb(bytes.slice().buffer,null,'y');
    expect(image).not.toBeNull();
    const ground={nodeId:node.id,pos:node.transform.position,quat:node.transform.rotation,scale:node.transform.scale[0],visible:true,removed:false,background:false,
      localMin:[-64,0,-64],localMax:[64,0,64],mesh,subMeshes:[{visible:true,indexStart:0,indexCount:mesh.indices.length}]};
    const r={getDocument:()=>doc,state:{objects:[ground]},setRuntimeDecals:vi.fn(),core:{decalSnapshot:()=>({})}} as unknown as LabRenderer;
    const rt=new RuntimeSession({desc:loadLevelRuntime(doc).desc!,seed:7}),host=new RuntimeDecals(r);host.start(rt);
    rt.arena!.takeControl();const p=rt.player()!;rt.setAim(p.x+5,p.z+5);rt.arena!.request('combo');rt.run(20);host.sync(rt);
    const cast=rt.arena!.casts[0]!,mark=host.snapshot().marks.find(m=>m.mark.id.startsWith('combat_arena_first_'))!;
    expect(mark.receiver).toBe(node.id);expect(mark.mark.pattern).toBe('crack');
    mark.mark.position.forEach((coordinate,i)=>expect(coordinate).toBeCloseTo(cast.ground!.point[i]!,5));
    expect(mark.mark.rotation[1]).toBeCloseTo(-Math.sin(cast.yaw/2));
    rt.setInput(0,1);rt.run(12);host.sync(rt);
    expect(host.snapshot().marks.find(m=>m.mark.id===mark.mark.id)?.mark.position).toEqual(mark.mark.position);
  });
});
