import { afterEach, expect, it, vi } from 'vitest';
import { VfxPass, type RendererCore } from '@aether/render';
import type { SceneDocument } from '@aether/scene';
import { RuntimeSession, loadLevelRuntime, type PlaySession } from '@aether/zombie-game';
import scene from '../../../assets/scenes/sandbox/vfx-m3-author.scene.json';
import motion from '../../../assets/vfx/comic-motion.vfx.json';
import motionMeta from '../../../assets/vfx/comic-motion.vfx.json.meta.json';
import pistol from '../../../assets/vfx/comic-pistol.vfx.json';
import pistolMeta from '../../../assets/vfx/comic-pistol.vfx.json.meta.json';
import ribbon from '../../../assets/vfx/comic-ribbon.vfx.json';
import ribbonMeta from '../../../assets/vfx/comic-ribbon.vfx.json.meta.json';
import stormgateVfx from '../../../assets/vfx/stormgate-combat.vfx.json';
import stormgateVfxMeta from '../../../assets/vfx/stormgate-combat.vfx.json.meta.json';
import { PlayVfx } from '../src/services/play-vfx';
import { readVfxTexture } from '../src/services/vfx-assets';

vi.mock('../src/services/vfx-assets',async original=>({...await original<typeof import('../src/services/vfx-assets')>(),readVfxTexture:vi.fn()}));
afterEach(()=>{vi.resetAllMocks();vi.unstubAllGlobals();});

function textureDevice(){
  vi.stubGlobal('GPUBufferUsage',{UNIFORM:1,COPY_DST:2,STORAGE:4});
  vi.stubGlobal('GPUTextureUsage',{TEXTURE_BINDING:1,COPY_DST:2,RENDER_ATTACHMENT:4});
  vi.stubGlobal('GPUShaderStage',{VERTEX:1,FRAGMENT:2});vi.stubGlobal('GPUColorWrite',{ALPHA:8});
  const create=()=>({});
  return {createBuffer:()=>({destroy:vi.fn()}),createTexture:vi.fn(()=>({destroy:vi.fn(),createView:create})),
    createSampler:create,createBindGroupLayout:create,createPipelineLayout:create,createShaderModule:create,createBindGroup:create,
    createRenderPipeline:vi.fn((_d:GPURenderPipelineDescriptor)=>({getBindGroupLayout:create})),queue:{copyExternalImageToTexture:vi.fn()}};
}

function formalPlay(withScene=true,withSoftBindings=false,withChargeRibbon=false) {
  const doc=(withSoftBindings||withChargeRibbon?structuredClone(scene):scene) as unknown as SceneDocument;
  const pistolRef={path:'assets/vfx/comic-pistol.vfx.json',guid:pistol.id};
  const ref={path:'assets/vfx/comic-motion.vfx.json',guid:motion.id};
  const sources:Record<string,unknown>={[ref.path]:motion,[ref.path+'.meta.json']:motionMeta,[pistolRef.path]:pistol,[pistolRef.path+'.meta.json']:pistolMeta};
  if(withSoftBindings){
    const resource={path:'assets/vfx/stormgate-combat.vfx.json',guid:stormgateVfx.id};
    const bindings=doc.nodes.flatMap(n=>n.components).find(c=>c.kind==='VfxBindings')!;
    bindings.bindings['arena.pillar']={resource,effectKey:'lightning'};
    bindings.bindings['arena.dust']={resource,effectKey:'rolling-dust'};
    sources[resource.path]=stormgateVfx;
    sources[resource.path+'.meta.json']=stormgateVfxMeta;
  }
  if(withChargeRibbon){
    const resource={path:'assets/vfx/comic-ribbon.vfx.json',guid:ribbon.id};
    const bindings=doc.nodes.flatMap(n=>n.components).find(c=>c.kind==='VfxBindings')!;
    bindings.bindings['enemy.charge.ribbon']={resource,effectKey:'motion-ribbon'};
    sources[resource.path]=ribbon;
    sources[resource.path+'.meta.json']=ribbonMeta;
  }
  const fetch=vi.fn(async (input:string)=>{
    const path=new URL(input,'https://editor.test').searchParams.get('path')!, source=sources[path];
    return source?new Response(JSON.stringify(source)):new Response(null,{status:404});
  });
  vi.stubGlobal('fetch',fetch);
  const device=textureDevice();const core={vfx:null,device} as unknown as RendererCore;
  const runtime=new RuntimeSession({desc:loadLevelRuntime(doc).desc!,seed:7});
  const advance=(target:number)=>{while(runtime.tick<target)runtime.step();};
  const play=new PlayVfx(core), session={runtime} as unknown as PlaySession;
  const close=vi.fn();vi.mocked(readVfxTexture).mockImplementation(async()=>({width:96,close} as unknown as ImageBitmap));
  play.start(session,withScene ? doc : undefined);
  advance(1);
  return {play,session,advance,ref,core,device};
}

it('潮闸软粒子图集加载后发布可绘绑定，同一会话只准备一次管线',async()=>{
  const {play,device}=formalPlay(true,true);
  try{
    await vi.waitFor(()=>expect(play.snapshot().arena.ready).toEqual(expect.arrayContaining(['arena.pillar','arena.dust'])));
    expect(device.createRenderPipeline.mock.calls.map(([desc])=>desc.label)).toEqual(['vfx-alpha','vfx-additive','vfx-soft-alpha','vfx-soft-additive']);
    expect(readVfxTexture).toHaveBeenCalledWith(stormgateVfx.effects.lightning.texture);
  }finally{play.stop();}
});

it('Play 在发布冲锋 Ribbon 绑定前准备管线，尚无轨迹时也随 Stop 释放',async()=>{
  const {play,device}=formalPlay(true,false,true);
  try{
    await vi.waitFor(()=>expect(play.snapshot().ribbon.ready).toContain('enemy.charge.ribbon'));
    expect(play.snapshot().ribbon).toMatchObject({points:0,gpu:{buffers:2,draws:0}});
    expect(device.createRenderPipeline.mock.calls.map(([desc])=>desc.label).filter(label=>label?.startsWith('vfx-ribbon')))
      .toEqual(['vfx-ribbon-alpha','vfx-ribbon-additive']);
  }finally{play.stop();}
  expect(play.snapshot()).toMatchObject({gpu:null,lastReleased:{buffers:0,destroyedBuffers:4}});
});

it('formal sandbox VfxEmitter consumes the migrated asset through Play, beside old single-effect consumers',async()=>{
  const {play,advance,session}=formalPlay();
  await vi.waitFor(()=>{
    play.update(session);
    expect(play.snapshot().authored.composition?.born).toBe(3);
    expect(play.snapshot().authored.ready).toHaveLength(5);
    expect(play.planner.ready.has('pistol')).toBe(true);
  });
  const particles=()=>play.planner.pool.active.filter(p=>p.key.startsWith('combo:'));
  expect(particles()).toHaveLength(3);expect(particles()[0]!.position).toEqual([expect.closeTo(1.8),expect.closeTo(.8),expect.closeTo(1.8)]);
  advance(4);play.update(session);expect(particles()).toHaveLength(15);expect(particles()[0]!.age).toBeCloseTo(.1);
  play.update(session);expect(particles()).toHaveLength(15);
  advance(67);play.update(session);expect(particles()).toHaveLength(0);
  play.stop();expect(play.snapshot()).toMatchObject({authored:{composition:null},pool:{active:0},gpu:null,lastReleased:{buffers:0,textures:0}});
});

it('late decorative requests deduplicate, close expired or cancelled decodes, and do not restore Stop resources',async()=>{
  const {play,advance,session,ref}=formalPlay(false);
  await vi.waitFor(()=>expect(play.planner.ready.has('pistol')).toBe(true));
  const event={id:'x',tick:0,seed:7,anchor:{position:[0,1,0]} as const};
  let finish!:(bitmap:ImageBitmap)=>void;
  vi.mocked(readVfxTexture).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  const pending=play.playComposition(session,ref,'layered-sprite-demo',event);
  await vi.waitFor(()=>expect(finish).toBeDefined());
  await play.playComposition(session,ref,'layered-sprite-demo',event);
  const previous=play.snapshot().gpu?.textures;
  advance(100);
  const close=vi.fn();finish({width:96,close} as unknown as ImageBitmap);await pending;
  expect(close).toHaveBeenCalledOnce();expect(play.snapshot().gpu?.textures).toBe(previous);
  play.update(session);expect(play.snapshot().authored.composition).toBeNull();

  let finishStop!:(bitmap:ImageBitmap)=>void;
  vi.mocked(readVfxTexture).mockImplementationOnce(()=>new Promise(resolve=>{finishStop=resolve;}));
  const after=play.playComposition(session,ref,'layered-sprite-demo',{...event,id:'after',tick:99});
  await vi.waitFor(()=>expect(finishStop).toBeDefined());play.stop();
  const closeStop=vi.fn();finishStop({width:96,close:closeStop} as unknown as ImageBitmap);await after;
  expect(closeStop).toHaveBeenCalledOnce();expect(play.snapshot().gpu).toBeNull();
});

it('preloaded composition rechecks live Pass capacity after decoding and cannot consume a legacy slot on rejection',async()=>{
  const {play,core,device,ref}=formalPlay(false);
  await vi.waitFor(()=>expect(play.planner.ready.has('pistol')).toBe(true));
  const pass=core.vfx!;expect(pass).toBeInstanceOf(VfxPass);
  const bitmap={width:96,height:96,close:vi.fn()} as unknown as ImageBitmap;
  for(let i=pass.stats.textures;i<14;i++)pass.addTexture('resident-'+i,bitmap);
  let finish!:(bitmap:ImageBitmap)=>void;
  vi.mocked(readVfxTexture).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;})).mockResolvedValue(bitmap);
  const preparation=play.authored.prepareComposition(ref,'layered-sprite-demo','desktop',()=>pass,new AbortController().signal);
  const rejected=expect(preparation).rejects.toThrow('纹理预算超限');
  await vi.waitFor(()=>expect(finish).toBeDefined());
  pass.addTexture('legacy-concurrent',bitmap);
  finish(bitmap);await rejected;
  expect(bitmap.close).toHaveBeenCalledTimes(3);
  expect(pass.stats.textures).toBe(15);expect(device.createTexture).toHaveBeenCalledTimes(15);
  expect(play.authored.queuePreparedComposition(ref,'layered-sprite-demo','desktop','failure',{position:[0,0,0]},0,7)).toBe(false);
  pass.addTexture('legacy-recovery',bitmap);expect(pass.stats.textures).toBe(16);play.stop();
});

it('a failed atlas read closes late siblings and never publishes a partial composition',async()=>{
  const {play,core,ref}=formalPlay(false);
  await vi.waitFor(()=>expect(play.planner.ready.has('pistol')).toBe(true));
  const pass=core.vfx!, before=pass.stats.textures;
  const close=vi.fn(), bitmap={width:96,close} as unknown as ImageBitmap;
  let complete!:(value:ImageBitmap)=>void;
  vi.mocked(readVfxTexture).mockReset()
    .mockRejectedValueOnce(new Error('atlas unavailable'))
    .mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve;}))
    .mockResolvedValue(bitmap);
  try{
    const prep=play.authored.prepareComposition(ref,'layered-sprite-demo','desktop',()=>pass,new AbortController().signal);
    const rejected=expect(prep).rejects.toThrow('atlas unavailable');
    await vi.waitFor(()=>expect(complete).toBeDefined());
    expect(pass.stats.textures).toBe(before);
    complete(bitmap);await rejected;
    expect(close).toHaveBeenCalledTimes(2);
    expect(pass.stats.textures).toBe(before);
    expect(play.authored.queuePreparedComposition(ref,'layered-sprite-demo','desktop','failure',{position:[0,0,0]},0,7)).toBe(false);
  }finally{play.stop();}
});

it('late trigger stops at its first bad atlas without waiting for other layers',async()=>{
  const {play,session,ref}=formalPlay(false);
  await vi.waitFor(()=>expect(play.planner.ready.has('pistol')).toBe(true));
  vi.mocked(readVfxTexture).mockReset().mockRejectedValueOnce(new Error('first atlas missing'));
  const event={id:'late-failure',tick:0,seed:7,anchor:{position:[0,1,0]} as const};
  try{
    await play.playComposition(session,ref,'layered-sprite-demo',event);
    expect(readVfxTexture).toHaveBeenCalledTimes(1);
    expect(play.authored.snapshot().diagnostics).toEqual([expect.stringContaining('Error: first atlas missing')]);
    expect(play.snapshot().authored.composition).toBeNull();
  }finally{play.stop();}
});
