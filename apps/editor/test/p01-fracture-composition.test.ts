import { afterEach, expect, it, vi } from 'vitest';
import { parseGlb, VERTEX_FLOATS, type SceneDocument } from '@aether/scene';
import { type FractureAssetIO, type WeaponWorld } from '@aether/runtime';
import scene from '../../../assets/scenes/sandbox/fracture-wu06.scene.json';
import profile from '../../../assets/fracture/p01-barrel/p01-barrel.fracture.json';
import profileMeta from '../../../assets/fracture/p01-barrel/p01-barrel.fracture.json.meta.json';
import burst from '../../../assets/vfx/p01-barrel-burst.vfx.json';
import burstMeta from '../../../assets/vfx/p01-barrel-burst.vfx.json.meta.json';
import { PlayController } from '../src/services/play-controller';
import { playFractureNotice } from '../src/services/play-fracture-notice';
import { readVfxTexture } from '../src/services/vfx-assets';
import type { LabRenderer } from '../src/renderer';
import type { RuntimeBridge } from '../src/services/runtime-bridge';

vi.mock('../src/services/vfx-assets',async original=>({...await original<typeof import('../src/services/vfx-assets')>(),readVfxTexture:vi.fn()}));
vi.mock('@aether/render',async original=>({...await original<typeof import('@aether/render')>(),VfxPass:class {
  instances=[];stats={draws:0,buffers:2,textures:0};gpu=null;
  textures=new Set<string>();
  addTexture(guid:string){this.textures.add(guid);this.stats.textures=this.textures.size;}
  addTextureBatch(entries:readonly {key:string}[]){for(const {key} of entries)this.addTexture(key);}
  drawable(p:{effect:{texture:{guid:string}}}){return this.textures.has(p.effect.texture.guid);}
  destroy(){this.textures.clear();this.stats.buffers=this.stats.textures=0;}
}}));

const source=profile.source.model.path, ref=profile.playback.companionVfx.resource;
const assetGlobs=import.meta.glob('/assets/**/*.meta.json',{eager:true,import:'default'}) as Record<string,unknown>;
const doc=scene as unknown as SceneDocument;
const ids=['nd_fr_barrel','nd_w6_barrel_b'] as const;
const bin=import.meta.glob<Uint8Array>('/assets/environment/models/P-01/tex2/P-01_baked.glb',{eager:true,query:'?bytes',import:'default'});
const mesh=parseGlb(new Uint8Array(bin['/'+source]!).buffer,null,'auto').mesh;
const min:[number,number,number]=[Infinity,Infinity,Infinity],max:[number,number,number]=[-Infinity,-Infinity,-Infinity];
for(let k=0;k<mesh.vertices.length;k+=VERTEX_FLOATS)for(let axis=0;axis<3;axis++){
  min[axis]=Math.min(min[axis]!,mesh.vertices[k+axis]!);max[axis]=Math.max(max[axis]!,mesh.vertices[k+axis]!);
}
afterEach(()=>{vi.useRealTimers();vi.resetAllMocks();vi.unstubAllGlobals();});

function setup(mobile:boolean, holdProfile=false) {
  const io:FractureAssetIO={
    readText:async path=>{
      if(path===profileMeta.userData.file || path.endsWith('/p01-barrel.fracture.json')){
        if(holdProfile)return new Promise(()=>{});
        return JSON.stringify(profile);
      }
      if(path.endsWith('/p01-barrel.fracture.json.meta.json'))return JSON.stringify(profileMeta);
      if(assetGlobs['/'+path])return JSON.stringify(assetGlobs['/'+path]);
      throw Error('test: missing '+path);
    },
    readBinary:vi.fn(async path=>{
      if(path===source)return new Uint8Array(bin['/'+source]!).buffer;
      throw Error('test: reject fragment binary '+path);
    }),
  };
  const close=vi.fn();
  vi.mocked(readVfxTexture).mockResolvedValue({width:384,close} as unknown as ImageBitmap);
  // Only the project file transport and GPU are doubled. Asset admission, game session and weapon/Play consumers are real.
  vi.stubGlobal('fetch',vi.fn(async (url:string)=>{
    const path=new URL(url,'https://editor.test').searchParams.get('path');
    if(path===ref.path || path===ref.path+'.meta.json')return new Response(JSON.stringify(path===ref.path?burst:burstMeta));
    return new Response(null,{status:404});
  }));
  const objects=doc.nodes.map(n=>({visible:true,pos:n.transform.position,quat:n.transform.rotation,scale:n.transform.scale[0],bob:0,skinState:null,
    ...(ids.some(id=>id===n.id)?{loadedAssetPath:source,localMin:min,localMax:max}:{})}));
  const core={vfx:null,releaseDynamicResources:vi.fn(),resetDynamicDiagnostics:vi.fn(),releaseDynamicMeshesWithPrefix:vi.fn(),releaseDynamicOwner:vi.fn(),dynamicBatchState:()=> 'ready'};
  const renderer={getDocument:()=>doc,state:{objects},core,snapshotAuthorState:()=>({count:objects.length}),restoreAuthorState:()=>{
    for(const o of objects)o.visible=true;return {mismatched:false};},
    findObjectIndexByNodeId:(id:string)=>{const i=doc.nodes.findIndex(n=>n.id===id);return i<0?null:i;},
    setObjectVisible:(index:number,visible:boolean)=>{objects[index]!.visible=visible;}};
  const ctl=new PlayController(renderer as unknown as LabRenderer,{attach(){},refresh(){}} as unknown as RuntimeBridge,{mobileDebris:mobile,fractureIO:io});
  return {ctl,objects,io,close};
}

/** Original pistol trace/damage, deterministic aim point; browser Audit separately presses the native input. */
function fire(ctl:PlayController,id:string){
  const runtime=ctl.session.runtime!, b=runtime.desc.destructibles.find(d=>d.nodeId===id)!.bounds;
  const world=(runtime as unknown as {weaponWorld():WeaponWorld}).weaponWorld();
  const pistol=runtime.weapons.definitions.find(w=>w.id==='pistol')!;
  const start:[number,number,number]=[b.x,(b.minY+b.maxY)/2,b.z+b.halfZ+.08];
  const tick=runtime.tick;
  for(let i=0;i<12 && !runtime.destructibleSnapshot().find(d=>d.nodeId===id)?.broken;i++)
    runtime.weaponCombat.fire(pistol,start,[0,0,-1],pistol.damage,tick,world);
  expect(runtime.destructibleSnapshot().find(d=>d.nodeId===id)?.broken).toBe(true);
  // Runtime increments its published tick at end of the weapon step; consume after that boundary.
  ctl.update(runtime.fixedStep);
  return tick;
}

it.each([false,true])('正式 WU-06 pistol → 首拍与粒子档位，拒绝碎片 GLB 后仍进 Pass（mobile=%s）',async mobile=>{
  const {ctl,objects,io}=setup(mobile);
  try{
    expect(ctl.start()).toBe(true);expect(ctl.preparingFractureVfx).toBe(true);
    expect(ctl.update(.2)).toBe(0);expect(ctl.tick).toBe(0);
    await vi.waitFor(()=>{expect(ctl.preparingFractureVfx || ctl.preparingMobileDebris).toBe(false);expect(ctl.vfx.snapshot().fractureComposition.profiles[0]?.status).toBe('ready');});
    if(!mobile)await ctl.fracture?.ready;
    const first=fire(ctl,ids[0]);
    const snap=()=>ctl.vfx.snapshot().fractureComposition;
    expect(snap().events).toHaveLength(1);
    const event=snap().events[0]!;
    expect(event).toMatchObject({tick:first,centerSource:'intact-mesh',node:ids[0]});
    const node=doc.nodes.find(n=>n.id===ids[0])!;
    expect(event.center[1]).toBeCloseTo(node.transform.position[1]+(min[1]+max[1])*node.transform.scale[0]/2,7);
    expect(event.center).not.toEqual(event.contact);
    expect(snap().instances.map(p=>[p.texture,p.age,p.drawable])).toEqual([['as_vfx_p01_flash',0,true],['as_vfx_comic_blast',0,true]]);
    expect(snap().firstFrames).toEqual([{key:event.key,eventTick:first,submittedTick:first,particles:[
      {texture:'as_vfx_p01_flash',age:0,drawable:true},{texture:'as_vfx_comic_blast',age:0,drawable:true},
    ]}]);
    expect(objects[doc.nodes.indexOf(node)]!.visible).toBe(false);
    expect(ctl.session.runtime!.collisionSnapshot().solids).not.toContain(ids[0]);
    expect(ctl.session.runtime!.collisionSnapshot().dynamicObstacles).not.toContain(ids[0]);
    ctl.update(0);expect(snap().events).toHaveLength(1);
    for(let i=0;i<14;i++)ctl.update(1/30);
    const sparks=snap().instances.filter(p=>p.texture==='as_vfx_comic_spark'), smoke=snap().instances.filter(p=>p.texture==='as_vfx_comic_smoke');
    expect(sparks).toHaveLength(mobile?5:16);expect(smoke).toHaveLength(mobile?2:8);
    expect(new Set(sparks.map(p=>p.velocity?.[0])).size).toBe(sparks.length);
    await vi.waitFor(()=>expect(ctl.destructibleError).toContain('reject fragment binary'));
    expect(vi.mocked(io.readBinary).mock.calls.some(([path])=>path!==source)).toBe(true);
    expect(ctl.fractureBatches).toHaveLength(0);
    const second=fire(ctl,ids[1]);expect(snap().events.map(e=>[e.node,e.tick])).toEqual([[ids[0],first],[ids[1],second]]);
    await vi.waitFor(()=>expect(ctl.destructibleError).toContain(ids[1]));
    ctl.reset();expect(snap().events).toHaveLength(0);expect(snap().instances).toHaveLength(0);
    expect(ctl.session.runtime!.collisionSnapshot().solids).toContain(ids[0]);
    expect(ctl.session.runtime!.collisionSnapshot().dynamicObstacles).toContain(ids[0]);
    await vi.waitFor(()=>expect(ctl.preparingFractureVfx).toBe(false));
    if(!mobile)await ctl.fracture?.ready;
    fire(ctl,ids[0]);expect(snap().events).toHaveLength(1);
    await vi.waitFor(()=>expect(ctl.destructibleError).toContain('reject fragment binary'));
  }finally{ctl.stop();}
  expect(ctl.vfx.snapshot()).toMatchObject({gpu:null,lastReleased:{textures:0,buffers:0},fractureComposition:{events:[],instances:[]}});
});

it('准备超时后玩家仍可推进；Stop 结束旧代门控',async()=>{
  vi.useFakeTimers();const {ctl}=setup(false,true);
  try{
    expect(ctl.start()).toBe(true);expect(ctl.update(.1)).toBe(0);
    await vi.advanceTimersByTimeAsync(4001);
    expect(ctl.preparingFractureVfx).toBe(false);
    expect(ctl.vfx.snapshot().diagnostics.join()).toContain('预载超时');
    expect(playFractureNotice(ctl.destructibleError,ctl.fractureVfxError)).toContain('破坏特效不可用');
    expect(ctl.update(1/30)).toBe(1);
    ctl.reset();expect(ctl.preparingFractureVfx).toBe(true);ctl.stop();
    expect(ctl.preparingFractureVfx).toBe(false);
    await vi.advanceTimersByTimeAsync(4001);expect(ctl.vfx.snapshot().fractureComposition.profiles).toEqual([]);
  }finally{ctl.stop();}
});

it('组合贴图失败不回滚武器破坏；资源恢复也不补播，Reset 后新事实能播',async()=>{
  const {ctl}=setup(true);
  const good={width:384,close:vi.fn()} as unknown as ImageBitmap;
  vi.mocked(readVfxTexture).mockImplementation(async texture=>{
    if(texture.guid==='as_vfx_p01_flash')throw Error('only VFX flash rejected');
    return good;
  });
  try{
    expect(ctl.start()).toBe(true);
    await vi.waitFor(()=>expect(ctl.preparingFractureVfx || ctl.preparingMobileDebris).toBe(false));
    expect(ctl.vfx.snapshot().diagnostics.join()).toContain('only VFX flash rejected');
    fire(ctl,ids[0]);expect(ctl.vfx.snapshot().fractureComposition.instances).toEqual([]);
    expect(playFractureNotice(ctl.destructibleError,ctl.fractureVfxError)).toMatch(/^破坏表现失败：.*；破坏特效不可用：.*only VFX flash rejected/);
    vi.mocked(readVfxTexture).mockResolvedValue(good);
    ctl.update(.1);expect(ctl.vfx.snapshot().fractureComposition.firstFrames).toEqual([]);
    ctl.reset();await vi.waitFor(()=>expect(ctl.preparingFractureVfx).toBe(false));
    expect(ctl.fractureVfxError).toBeNull();
    const tick=fire(ctl,ids[0]);expect(ctl.vfx.snapshot().fractureComposition.firstFrames[0]).toMatchObject({eventTick:tick,submittedTick:tick});
  }finally{ctl.stop();}
});
