import {it,expect,vi} from 'vitest';
import {RibbonHistory,type RibbonSample,type RibbonTrail,type VfxInstance} from '@aether/runtime';
import {VfxPass} from '../src/vfx-pass';
import {buildRibbonMesh} from '../src/vfx-ribbon-mesh';
import {sampleVfxVisual} from '../src/vfx-visual';
import * as visualSampling from '../src/vfx-visual';
import {migrateVfxAsset,type VfxEffectDefinition} from '@aether/scene';
import enemyEffects from '../../../assets/vfx/comic-enemies.vfx.json';

function vfxDevice() {
 vi.stubGlobal('GPUBufferUsage',{UNIFORM:1,COPY_DST:2,STORAGE:4});
 vi.stubGlobal('GPUTextureUsage',{TEXTURE_BINDING:1,COPY_DST:2,RENDER_ATTACHMENT:4});
 vi.stubGlobal('GPUShaderStage',{VERTEX:1,FRAGMENT:2});
 vi.stubGlobal('GPUColorWrite',{ALL:15,ALPHA:8});
 const create=()=>({}), upload=vi.fn(), copy=vi.fn(), bind=vi.fn(create);
 const destroyed=vi.fn();
 const createBuffer=vi.fn((d:GPUBufferDescriptor)=>({...d,destroy:vi.fn()}));
 const createPipeline=vi.fn((d:GPURenderPipelineDescriptor)=>({label:d.label,getBindGroupLayout:create}));
 const device={
  createBuffer,createSampler:create,createBindGroupLayout:create,createPipelineLayout:create,
  createShaderModule:create,createRenderPipeline:createPipeline,createTexture:vi.fn(()=>({createView:create,destroy:destroyed})),createBindGroup:bind,
  queue:{writeBuffer:upload,copyExternalImageToTexture:copy},
 } as unknown as GPUDevice;
 return {device,upload,copy,bind,destroyed,createBuffer,createPipeline};
}

it('相机、面贴、trail、流动和 Ribbon 保持改动前的 GPU 上传字节', async () => {
 const {device,upload}=vfxDevice();
 const pass=new VfxPass(device,8),draw=vi.fn(),setPipeline=vi.fn();
 const encoder={beginRenderPass:()=>({setPipeline,setBindGroup:vi.fn(),draw,end:vi.fn()})} as unknown as GPUCommandEncoder;
 const alpha:VfxEffectDefinition={kind:'sprite',frames:4,texture:{guid:'common',path:'assets/vfx/a.svg'},duration:2,size:[.73,2.1],
  color:'#91caec',blend:'alpha',alphaCurve:[{t:0,value:1},{t:1,value:.2}],colorCurve:[{t:0,color:'#ccff55'},{t:1,color:'#4452ff'}]};
 const sprite=(key:string,state:Partial<VfxInstance>,effect:Partial<VfxEffectDefinition>={}):VfxInstance=>({
  key,position:[1,2,-1],age:.271,seed:7212,priority:1,...state,effect:{...alpha,...effect},
 });
 const eye=[3,5,10],view=new Float32Array([1,0,.1,0,0,1,.2,0,0,0,.8,0,0,0,-2,1]);
 const surface={} as GPUTextureView;
 const digest=async(data:Float32Array<ArrayBuffer>|Uint32Array<ArrayBuffer>)=>{
  const raw=new Uint8Array(data.buffer,data.byteOffset,data.byteLength);
  return Array.from(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',raw)),byte=>byte.toString(16).padStart(2,'0')).join('');
 };
 try {
  pass.addTexture('common',{width:32,height:16} as ImageBitmap);
  pass.instances=[
   sprite('camera',{velocity:[.1,-.4,.3]}),
   sprite('trail',{position:[0,1,0],end:[2,0,.2]},{kind:'trail',blend:'additive'}),
   sprite('surface axis',{normal:[1,0,0],direction:[1,0,0]},{orientation:'surface'}),
   sprite('surface slope',{normal:[.7,.6,.3],direction:[1,-1,.3]},{orientation:'surface',blend:'additive'}),
   sprite('surface no direction',{normal:[0,1,0]},{orientation:'surface'}),
   sprite('flow',{velocity:[2,0,-.7]},{flow:{strength:.23,speed:.8}}),
   sprite('flow fallback',{velocity:[0,0,0]},{flow:{strength:.5,speed:1}}),
  ];
  pass.draw(encoder,surface,surface,surface,view,eye,view,view);
  const [,,data,offset,size]=upload.mock.calls.find(([buffer])=>buffer.label==='vfx-instances')!;
  // Reference outputs captured from the production draw path at 429d1bb.
  expect(await digest((data as Float32Array<ArrayBuffer>).subarray(offset,offset+size)))
   .toBe('aa97e90afbec33bfcb9ac695552cd5a9117698a61b5d9966c2b019f5693707cb');

  const effect:VfxEffectDefinition={...alpha,kind:'ribbon',ribbon:{uvMetersPerTile:.5,maxPoints:128,minDistance:.01,breakDistance:3}};
  const point=(distance:number,position:RibbonSample['position'],breakBefore=false):RibbonSample=>({distance,position,breakBefore,age:.193,tick:0});
  const trail=(key:string,points:RibbonSample[]):RibbonTrail=>({key,points,effect,epoch:1,playing:true,lastTick:0,distance:0,gap:false});
  const mesh=buildRibbonMesh([
   trail('ribbon A',[point(0,[0,0,0]),point(1,[1,0,0]),point(2,[1,0,1]),point(2,[1,0,1]),point(3,[8,0,8],true),point(4,[8,0,9])]),
   trail('ribbon B',[point(0,[1,2,1]),point(1,[1,3,1])]),
  ],[1,2,1],view,8);
  expect(await digest(mesh.vertices)).toBe('8c08a1870b8d7b1605522cb2b8c24f2319cafebe3c64b06447aebb48df438577');
  expect(await digest(mesh.indices)).toBe('db01f10bc556da1aef2124c677f8db62c48d3b58ea5f5d0166295444b306778b');
  expect([mesh.dropped,mesh.degenerate,mesh.segments.map(segment=>segment.key)]).toEqual([0,1,['ribbon A','ribbon A','ribbon A','ribbon B']]);
 }finally{pass.destroy();vi.unstubAllGlobals();}
});

it('按绘制余量采样 arena，每帧各精灵只采样一次并保留等深透明顺序',()=>{
 const {device,upload}=vfxDevice();
 const sampler=vi.spyOn(visualSampling,'sampleVfxVisual');
 const draw=vi.fn(),setPipeline=vi.fn();
 const encoder={beginRenderPass:()=>({setPipeline,setBindGroup:vi.fn(),draw,end:vi.fn()})} as unknown as GPUCommandEncoder;
 try {
  const pass=new VfxPass(device);
  const alpha={kind:'sprite',texture:{path:'assets/vfx/a.svg',guid:'a'},frames:4,duration:1,size:[1,1],color:'#ffffff',blend:'alpha'} as const;
  const arena:VfxInstance={key:'1:arena:2:wave',position:[1,0,0],velocity:[3,0,0],age:.249,seed:0,priority:1,
   effect:{...alpha,size:[1,1],blend:'additive'}};
  const regular:VfxInstance={...arena,key:'1:weapon:1',position:[4,0,0],effect:{...alpha,size:[1,1]}};
  pass.addTexture('a',{width:16,height:16} as ImageBitmap);
  pass.instances=[arena,regular];
  const matrix=new Float32Array(16),view={} as GPUTextureView;
  const render=(offset:number)=>{
   sampler.mockClear();upload.mockClear();setPipeline.mockClear();draw.mockClear();
   pass.setPresentationAgeOffset('1:arena:',offset);
   expect(pass.draw(encoder,view,view,view,matrix,[3,5,10],matrix,matrix)).toBe(2);
   expect(sampler).toHaveBeenCalledTimes(2);
   expect(setPipeline.mock.calls.map(([p])=>p.label)).toEqual(['vfx-additive','vfx-alpha']);
   expect(draw.mock.calls).toEqual([[6,1,0,0],[6,1,0,1]]);
   const [,,data,dataOffset=0,size=data.length-dataOffset]=upload.mock.calls.find(([buffer])=>buffer.label==='vfx-instances')!;
   return (data as Float32Array).slice(dataOffset,dataOffset+size);
  };
  const first=render(0), next=render(.01);
  expect(next[0]).toBeGreaterThan(first[0]!);
  expect(next[15]).toBeLessThan(first[15]!);
  expect(next[16]).toBeGreaterThan(first[16]!);
  expect(next.slice(24)).toEqual(first.slice(24));
  expect(arena.age).toBe(.249);
  expect(render(.01)).toEqual(next);
  pass.destroy();
 }finally{sampler.mockRestore();vi.unstubAllGlobals();}
});

it('复用精灵上传数组，只写当前帧容量内的有效前缀',()=>{
 const {device,upload}=vfxDevice();
 const pass=new VfxPass(device,2),draw=vi.fn();
 const encoder={beginRenderPass:()=>({setPipeline:vi.fn(),setBindGroup:vi.fn(),draw,end:vi.fn()})} as unknown as GPUCommandEncoder;
 const spriteWrites:{source:Float32Array;uploaded:Float32Array}[]=[];
 upload.mockImplementation((buffer:GPUBuffer,_offset:number,data:Float32Array,dataOffset=0,size=data.length-dataOffset)=>{
  if(buffer.label==='vfx-instances')spriteWrites.push({source:data,uploaded:data.slice(dataOffset,dataOffset+size)});
 });
 const instance:VfxInstance={key:'sprite',position:[1,0,0],age:0,seed:0,priority:1,effect:{
  kind:'sprite',texture:{path:'assets/vfx/a.svg',guid:'a'},frames:1,duration:1,size:[1,1],color:'#ffffff',blend:'alpha',
 }};
 const matrix=new Float32Array(16),view={} as GPUTextureView;
 const render=()=>pass.draw(encoder,view,view,view,matrix,[0,3,5],matrix,matrix);
 try {
  pass.addTexture('a',{width:16,height:16} as ImageBitmap);
  expect(render()).toBe(0);
  expect(upload).not.toHaveBeenCalled();
  pass.instances=[instance,{...instance,key:'second',position:[2,0,0]},{...instance,key:'overflow',position:[3,0,0]}];
  expect(render()).toBe(1);
  expect(pass.stats).toMatchObject({active:2,uploadedBytes:64+2*96});
  expect(spriteWrites[0]!.uploaded).toHaveLength(48);
  expect(spriteWrites[0]!.uploaded[0]).toBe(1);
  expect(spriteWrites[0]!.uploaded[24]).toBe(2);

  pass.instances=[{...instance,position:[4,0,0]}];
  expect(render()).toBe(1);
  expect(pass.stats).toMatchObject({active:1,uploadedBytes:64+96});
  expect(spriteWrites[1]!.source).toBe(spriteWrites[0]!.source);
  expect(spriteWrites[1]!.uploaded).toHaveLength(24);
  expect(spriteWrites[1]!.uploaded[0]).toBe(4);

  pass.instances=[];
  expect(render()).toBe(0);
  expect(pass.stats).toMatchObject({active:0,uploadedBytes:0});
  expect(spriteWrites).toHaveLength(2);
  expect(draw.mock.calls).toEqual([[6,2,0,0],[6,1,0,0]]);
 }finally{pass.destroy();vi.unstubAllGlobals();}
});

it('预备后的首次软粒子直接绘制原管线，Stop释放预备深度缓冲',()=>{
 const {device,createPipeline,createBuffer}=vfxDevice();
 const instance:VfxInstance={key:'soft',position:[0,0,0],age:0,seed:0,priority:1,effect:{
  kind:'sprite',texture:{path:'assets/vfx/a.svg',guid:'a'},frames:1,duration:1,size:[1,1],color:'#ffffff',blend:'additive',
  softParticle:{fadeDistance:.19,bias:.005},
 }};
 try {
  const pass=new VfxPass(device);
  pass.addTexture('a',{width:16,height:16} as ImageBitmap);
  pass.prepareSoftParticles();
  pass.prepareSoftParticles();
  expect(createPipeline.mock.calls.map(([desc])=>desc.label)).toEqual(['vfx-alpha','vfx-additive','vfx-soft-alpha','vfx-soft-additive']);
  expect(pass.stats.buffers).toBe(3);
  const draw=vi.fn(),setPipeline=vi.fn();
  const encoder={beginRenderPass:()=>({setPipeline,setBindGroup:vi.fn(),draw,end:vi.fn()})} as unknown as GPUCommandEncoder;
  const matrix=new Float32Array(16),view={} as GPUTextureView;
  pass.instances=[instance];
  expect(pass.draw(encoder,view,view,view,matrix,[3,5,10],matrix,matrix)).toBe(1);
  expect(draw).toHaveBeenCalledWith(6,1,0,0);
  expect(setPipeline).toHaveBeenCalledWith(expect.objectContaining({label:'vfx-soft-additive'}));
  expect(createPipeline).toHaveBeenCalledTimes(4);
  const depthBuffer=createBuffer.mock.results.find(({value})=>value.label==='vfx-soft-depth-projection')!.value;
  pass.destroy();
  pass.prepareSoftParticles();
  expect(depthBuffer.destroy).toHaveBeenCalledOnce();
  expect(pass.stats.buffers).toBe(0);
  expect(createPipeline).toHaveBeenCalledTimes(4);
 }finally{vi.unstubAllGlobals();}
});

it('软管线准备失败释放半成品，允许后续重试',()=>{
 const {device,createPipeline,createBuffer}=vfxDevice();
 try {
  const pass=new VfxPass(device);
  createPipeline.mockImplementationOnce(d=>({label:d.label,getBindGroupLayout:()=>({})}))
   .mockImplementationOnce(()=>{throw new Error('soft pipeline unavailable');});
  expect(()=>pass.prepareSoftParticles()).toThrow('soft pipeline unavailable');
  expect(createBuffer.mock.results[2]!.value.destroy).toHaveBeenCalledOnce();
  expect(pass.stats.buffers).toBe(2);
  pass.prepareSoftParticles();
  expect(pass.stats.buffers).toBe(3);
  pass.destroy();
  expect(createBuffer.mock.results[2]!.value.destroy).toHaveBeenCalledOnce();
  expect(createBuffer.mock.results[3]!.value.destroy).toHaveBeenCalledOnce();
 }finally{vi.unstubAllGlobals();}
});

it('预备冲锋 Ribbon 后只在有轨迹和首次清空时准备几何，首次绘制复用管线',()=>{
 const {device,createPipeline,createBuffer,upload}=vfxDevice();
 const pass=new VfxPass(device);
 try {
  pass.prepareRibbon();
  pass.prepareRibbon();
  expect(createPipeline.mock.calls.map(([desc])=>desc.label)).toEqual(['vfx-alpha','vfx-additive','vfx-ribbon-alpha','vfx-ribbon-additive']);
  const prepare=vi.spyOn(pass.ribbon!,'prepare');
  const drawIndexed=vi.fn(),setPipeline=vi.fn();
  const encoder={beginRenderPass:()=>({setPipeline,setBindGroup:vi.fn(),setVertexBuffer:vi.fn(),setIndexBuffer:vi.fn(),drawIndexed,end:vi.fn()})} as unknown as GPUCommandEncoder;
  const matrix=new Float32Array(16),view={} as GPUTextureView;
  const draw=()=>pass.draw(encoder,view,view,view,matrix,[3,5,10],matrix,matrix);
  expect(draw()).toBe(0);
  expect(draw()).toBe(0);
  expect(prepare).not.toHaveBeenCalled();
  const effect:VfxEffectDefinition={kind:'ribbon',texture:{path:'assets/vfx/a.svg',guid:'a'},frames:1,duration:1,size:[1,1],color:'#ffffff',blend:'alpha',
   ribbon:{maxPoints:8,minDistance:.01,breakDistance:2,uvMetersPerTile:1}};
  const history=new RibbonHistory();
  history.push('charge',effect,[0,0,0],0,.1);
  history.push('charge',effect,[1,0,0],1,.1);
  pass.addTexture('a',{width:16,height:16} as ImageBitmap);
  pass.ribbons=history.active;
  expect(draw()).toBe(1);
  expect(drawIndexed).toHaveBeenCalledWith(6,1,0);
  expect(upload.mock.calls.map(([buffer])=>buffer.label)).not.toContain('vfx-instances');
  expect(setPipeline).toHaveBeenCalledWith(expect.objectContaining({label:'vfx-ribbon-alpha'}));
  expect(createPipeline).toHaveBeenCalledTimes(4);
  expect(createBuffer).toHaveBeenCalledTimes(4);
  pass.ribbons=[];
  expect(draw()).toBe(0);
  expect(draw()).toBe(0);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(pass.ribbon!.stats).toMatchObject({points:0,segments:0,draws:0,uploadedBytes:0});
 }finally{pass.destroy();vi.unstubAllGlobals();}
});

it('Ribbon 准备失败时释放两个缓冲，重试成功后随 Pass 销毁',()=>{
 const {device,createPipeline,createBuffer}=vfxDevice();
 const pass=new VfxPass(device);
 try {
  createPipeline.mockImplementationOnce(d=>({label:d.label,getBindGroupLayout:()=>({})}))
   .mockImplementationOnce(()=>{throw new Error('Ribbon pipeline unavailable');});
  expect(()=>pass.prepareRibbon()).toThrow('Ribbon pipeline unavailable');
  const failed=createBuffer.mock.results.slice(2).map(result=>result.value);
  expect(failed.map(buffer=>buffer.label)).toEqual(['vfx-ribbon-vertices','vfx-ribbon-indices']);
  for(const buffer of failed)expect(buffer.destroy).toHaveBeenCalledOnce();
  expect(pass.ribbon).toBeNull();
  expect(pass.stats.buffers).toBe(2);

  pass.prepareRibbon();
  const ready=createBuffer.mock.results.slice(4).map(result=>result.value);
  expect(ready.map(buffer=>buffer.label)).toEqual(['vfx-ribbon-vertices','vfx-ribbon-indices']);
  expect(pass.stats.buffers).toBe(4);
  for(const buffer of ready)expect(buffer.destroy).not.toHaveBeenCalled();
  pass.destroy();
  expect(pass.stats.buffers).toBe(0);
  for(const buffer of [...failed,...ready])expect(buffer.destroy).toHaveBeenCalledOnce();
 }finally{pass.destroy();vi.unstubAllGlobals();}
});

it('rotating a default surface emitter keeps the uploaded quad tangent and nonzero',()=>{
 const {device,upload}=vfxDevice();
 const encoder={beginRenderPass:()=>({setPipeline:vi.fn(),setBindGroup:vi.fn(),draw:vi.fn(),end:vi.fn()})} as unknown as GPUCommandEncoder;
 try {
  const pass=new VfxPass(device);
  const instance:VfxInstance={key:'wall',position:[0,0,0],normal:[1,0,0],direction:[1,0,0],seed:7,priority:1,age:0,effect:{
   kind:'sprite',orientation:'surface',texture:{path:'assets/vfx/a.svg',guid:'a'},frames:1,duration:1,size:[2,2],color:'#ffffff',blend:'alpha',
  }};
  pass.addTexture('a',{width:16,height:16} as ImageBitmap);
  pass.instances=[instance];
  const matrix=new Float32Array(16), view={} as GPUTextureView;
  expect(pass.draw(encoder,view,view,view,matrix,[3,5,10],matrix,matrix)).toBe(1);
  const data=upload.mock.calls.find(([buffer])=>buffer.label==='vfx-instances')![2] as Float32Array;
  const right=data.slice(4,7),up=data.slice(8,11);
  expect(right[0]).toBeCloseTo(0);expect(up[0]).toBeCloseTo(0);
  expect(Math.abs(right[1]!*up[2]!-right[2]!*up[1]!)).toBeCloseTo(4);
 } finally { vi.unstubAllGlobals(); }
});
it('atomically rejects two missing textures in a 15/16 Pass; a legacy single effect still acquires the last slot',()=>{
 const {device,copy,destroyed}=vfxDevice(), bitmap={width:16,height:16} as ImageBitmap;
 try{
  const pass=new VfxPass(device);
  for(let i=0;i<15;i++)pass.addTexture('legacy-'+i,bitmap);
  expect(()=>pass.addTextureBatch([{key:'flash',bitmap},{key:'fireball',bitmap}])).toThrow('纹理预算超限');
  expect(device.createTexture).toHaveBeenCalledTimes(15);
  expect(copy).toHaveBeenCalledTimes(15);expect(destroyed).not.toHaveBeenCalled();expect(pass.stats.textures).toBe(15);
  pass.addTexture('legacy-last',bitmap);expect(pass.stats.textures).toBe(16);
  pass.addTextureBatch([{key:'legacy-0',bitmap},{key:'legacy-last',bitmap},{key:'legacy-last',bitmap}]);
  expect(copy).toHaveBeenCalledTimes(16);pass.destroy();expect(destroyed).toHaveBeenCalledTimes(16);
  expect(()=>pass.addTextureBatch([{key:'late',bitmap}])).toThrow('会话已停止');
  expect(device.createTexture).toHaveBeenCalledTimes(16);
 }finally{vi.unstubAllGlobals();}
});

it('the formal pounce and pressure effects share one upload and sample only their respective endpoint frames',()=>{
 const {device,upload,copy}=vfxDevice();
 const encoder={beginRenderPass:()=>({setPipeline:vi.fn(),setBindGroup:vi.fn(),draw:vi.fn(),end:vi.fn()})} as unknown as GPUCommandEncoder;
 try {
  const pass=new VfxPass(device),asset=migrateVfxAsset(enemyEffects);
  const pounce=asset.effects['pounce-impact']!,wave=asset.effects['arena-overload-shock']!;
  expect(pounce.texture).toEqual(wave.texture);
  for(let slot=0;slot<15;slot++)pass.addTexture('other-'+slot,{width:16,height:16} as ImageBitmap);
  copy.mockClear();
  pass.addTexture(pounce.texture.guid,{width:768,height:128} as ImageBitmap);
  pass.addTexture(wave.texture.guid,{width:768,height:128} as ImageBitmap);
  expect(copy).toHaveBeenCalledTimes(1);
  expect(pass.stats.textures).toBe(16);
  const matrix=new Float32Array(16),view={} as GPUTextureView;
  const sample=(effect:typeof pounce,age:number)=>{
   upload.mockClear();pass.instances=[{key:'wave',position:[0,0,0],normal:[0,1,0],seed:0,priority:1,age,effect}];
   pass.draw(encoder,view,view,view,matrix,[0,3,5],matrix,matrix);
   return (upload.mock.calls.find(([buffer])=>buffer.label==='vfx-instances')![2] as Float32Array).slice(16,18);
  };
  for(const [effect,first] of [[pounce,0],[wave,3]] as const){
   for(const [age,frame] of [[0,first],[effect.duration*.999,first+2]] as const){
    const [lo,hi]=sample(effect,age);
    expect(lo!*768).toBeCloseTo(frame*128+.5,3);
    expect(hi!*768).toBeCloseTo((frame+1)*128-.5,3);
   }
  }
  pass.destroy();
 }finally{vi.unstubAllGlobals();}
});

it.each(['copy','bind'] as const)('rolls back only the new batch when its second %s fails',operation=>{
 const ports=vfxDevice(),bitmap={width:16,height:16} as ImageBitmap;
 try{
  const pass=new VfxPass(ports.device);
  pass.addTexture('legacy',bitmap);
  ports[operation].mockImplementationOnce(()=>({})).mockImplementationOnce(()=>{throw new Error('second upload failed');});
  const entries=[{key:'legacy',bitmap},{key:'flash',bitmap},{key:'fireball',bitmap},{key:'flash',bitmap}];
  expect(()=>pass.addTextureBatch(entries)).toThrow('second upload failed');
  expect(pass.stats.textures).toBe(1);expect(pass.stats.destroyedTextures).toBe(2);
  const legacy:VfxInstance={key:'legacy',position:[0,0,0],age:0,seed:0,priority:1,effect:{kind:'sprite',texture:{path:'assets/vfx/a.svg',guid:'legacy'},frames:1,duration:1,size:[1,1],color:'#ffffff',blend:'alpha'}};
  expect(pass.drawable(legacy)).toBe(true);
  pass.addTextureBatch(entries);expect(pass.stats.textures).toBe(3);
  pass.destroy();expect(ports.destroyed).toHaveBeenCalledTimes(5);
 }finally{vi.unstubAllGlobals();}
});

it.each(['copy','bind'] as const)('cleans a texture when %s fails before ownership transfer, then accepts a retry',operation=>{
 const ports=vfxDevice();
 try {
  const pass=new VfxPass(ports.device), bitmap={width:16,height:16} as ImageBitmap;
  ports[operation].mockImplementationOnce(()=>{throw new Error('GPU texture setup failed');});
  expect(()=>pass.addTexture('a',bitmap)).toThrow('GPU texture setup failed');
  expect(ports.destroyed).toHaveBeenCalledOnce();
  expect(pass.stats.textures).toBe(0);
  pass.addTexture('a',bitmap);
  expect(pass.stats.textures).toBe(1);
  pass.destroy();
  expect(ports.destroyed).toHaveBeenCalledTimes(2);
 } finally { vi.unstubAllGlobals(); }
});
it('flow curls continuously in simulation age, freezes without ticks and leaves original anchors/velocity intact',()=>{
 const p={key:'flow',seed:7,priority:1,position:[0,1,0] as const,velocity:[9,0,0] as const,age:.2,effect:{kind:'sprite' as const,texture:{path:'assets/a.svg',guid:'a'},frames:3,duration:.5,size:[.65,1.9] as [number,number],color:'#ffffff',blend:'alpha' as const,flow:{strength:.35,speed:2.3}}};
 const a=sampleVfxVisual(p);expect(sampleVfxVisual(p)).toEqual(a);expect(a.position[0]).toBeCloseTo(1.8);expect(a.position[2]).not.toBe(0);
 const b=sampleVfxVisual({...p,age:.2+1/30});expect(b.position).not.toEqual(a.position);expect(Math.abs(b.position[2]!-a.position[2]!)).toBeLessThan(.2);expect(p.position).toEqual([0,1,0]);expect(p.velocity).toEqual([9,0,0]);
});
it('size/color/alpha curves interpolate normalized lifetime and velocity without altering source facts',()=>{
 const p={key:'a',seed:0,priority:1,position:[1,2,3] as const,velocity:[2,0,0] as const,age:.5,effect:{kind:'sprite' as const,texture:{path:'assets/vfx/a.svg',guid:'a'},frames:1,duration:1,size:[1,1] as [number,number],color:'#ffffff',blend:'alpha' as const,sizeCurve:[{t:0,value:0},{t:1,value:2}],colorCurve:[{t:0,color:'#000000'},{t:1,color:'#ffffff'}],alphaCurve:[{t:0,value:1},{t:1,value:0}]}};
 const v=sampleVfxVisual(p);expect(v.position).toEqual([2,2,3]);expect(v.size).toBe(1);expect(v.color).toEqual([.5,.5,.5]);expect(v.alpha).toBe(.5);expect(p.position).toEqual([1,2,3]);expect(sampleVfxVisual({...p,effect:{...p.effect,color:'#000000'}}).color).toEqual([0,0,0]);
});
it('CPU compatibility retains acceleration with fixed-step semi-implicit displacement',()=>{const p={key:'a',seed:0,priority:1,position:[0,2,0] as const,velocity:[1,0,0] as const,age:.5,simulationStep:1/30,effect:{kind:'sprite' as const,texture:{path:'assets/a.svg',guid:'a'},frames:1,duration:1,size:[1,1] as [number,number],color:'#ffffff',blend:'alpha' as const,emission:{rate:30,maxParticles:32,speed:1,spreadDeg:0,acceleration:[0,-3,0] as [number,number,number]}}};expect(sampleVfxVisual(p).position).toEqual([.5,1.6,0]);});
