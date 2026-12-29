import {describe,it,expect,vi} from 'vitest';
import {DYNAMIC_INSTANCE_FLOATS,RendererCore,RIGID_INSTANCE_FLOATS,type CoreDynamicBatch} from '../src/renderer-core';

// GPU API 替身只隔离硬件；调用原 drawDynamicBatches、状态发布和释放 owner。
function host() {
  const core=Object.create(RendererCore.prototype) as RendererCore;
  const gpu=core as unknown as Record<string,any>;
  const resources=new Map<string,any>();
  gpu.dynamicMeshes=resources;gpu.dynamicErrors=new Map();gpu.dynamicBatchResults=new Map();gpu.dynamicFailureCount=0;
  gpu.staticDynamicPreloads=new Map();gpu.dynamicOwnedInstSlots=new Map();gpu.dynamicMaterials=new Map();
  gpu.device={queue:{writeBuffer:vi.fn()}};
  const slot={buf:{label:'instances'},rigidBuf:{label:'rigid'},poseBuf:{},bg:{}};
  gpu.dynamicInstSlot=vi.fn(()=>slot);
  gpu.materialFor=vi.fn(()=>({}));
  gpu.dynamicMesh=vi.fn((b:CoreDynamicBatch)=>{
    if(!resources.has(b.meshId))resources.set(b.meshId,{vbuf:{destroy:vi.fn()},ibuf:{destroy:vi.fn()},indexFormat:'uint32',skinVb:{destroy:vi.fn()},indexCount:3});
    return resources.get(b.meshId);
  });
  const pass={setBindGroup:vi.fn(),setVertexBuffer:vi.fn(),setIndexBuffer:vi.fn(),setPipeline:vi.fn(),drawIndexed:vi.fn(),
    drawIndexedIndirect:vi.fn(),executeBundles:vi.fn()};
  return {core,gpu,slot,resources,pass,draw:(bs:CoreDynamicBatch[], submissions?: CoreDynamicBatch[])=>gpu.drawDynamicBatches(pass,bs,false,submissions)};
}
const batch=(meshId:string):CoreDynamicBatch=>({meshId,vertices:new Float32Array(45),indices:new Uint32Array([0,1,2]),skin:null,instances:new Float32Array(20),rigid:new Float32Array(12),count:1,outline:true});

function instAllocationHost(limits?: { maxBufferSize: number; maxStorageBufferBindingSize: number }) {
  const h = host();
  const { gpu } = h;
  delete gpu.dynamicInstSlot;
  gpu.dynamicInstSlots = [];
  gpu.device.createBuffer = vi.fn((spec: GPUBufferDescriptor) => ({ ...spec, destroy: vi.fn() }));
  gpu.device.createBindGroup = vi.fn(() => ({}));
  const limitsRead = vi.fn(() => limits);
  Object.defineProperty(gpu.device, 'limits', { get: limitsRead });
  return { ...h, limitsRead };
}

describe('动态GPU实际上传回执与姿态网格退役',()=>{
  it('writes only new palette offsets on append and rewrites shifted offsets on canonical insertion',()=>{
    const {core,gpu}=host();gpu.dynamicInstSlots=[];gpu.paletteUploadCount=0;
    gpu.device.limits={maxStorageBufferBindingSize:8*1024*1024};
    gpu.device.createBuffer=vi.fn((spec:GPUBufferDescriptor)=>({...spec,destroy:vi.fn()}));
    const a=new Float32Array(16), b=new Float32Array(32), c=new Float32Array(16);
    vi.stubGlobal('GPUBufferUsage',{STORAGE:1,COPY_DST:2});
    try {
      core.setDynamicPaletteParts([a]);core.setDynamicPaletteParts([a,b]);
      core.setDynamicPaletteParts([a,b]);core.setDynamicPaletteParts([c,a,b]);
      expect(gpu.device.createBuffer).toHaveBeenCalledTimes(1);
      expect(gpu.device.queue.writeBuffer.mock.calls.map((args:unknown[])=>args.slice(1))).toEqual([
        [0,a],[64,b],[0,c],[64,a],[128,b],
      ]);
    } finally { vi.unstubAllGlobals(); }
  });
  it('uploads one changed pose among 1,000 and resynchronizes after a missed revision or slot replacement',()=>{
    const {gpu,draw,slot}=host(), stride=28*16;
    const pose={data:new Float32Array(1000*stride),revision:1,changedRanges:[stride,2*stride]};
    const b={...batch('actor:poses'),poseTransitions:pose};
    const writes=()=>gpu.device.queue.writeBuffer.mock.calls.filter(([buf]:[unknown])=>buf===slot.poseBuf);
    draw([b]);pose.revision++;draw([b]);draw([b]);
    const spans=()=>writes().map((args:unknown[])=>[args[1],args[3]??0,args[4]??(args[2] as Float32Array).length]);
    expect(spans()).toEqual([[0,0,1000*stride],[1792,stride,stride]]);
    pose.revision+=2;draw([b]);expect(spans().at(-1)).toEqual([0,0,1000*stride]);
    pose.data=pose.data.slice();pose.revision++;draw([b]);expect(writes().at(-1)[2]).toBe(pose.data);
    expect(spans().at(-1)).toEqual([0,0,1000*stride]);
  });
  it('reuses all three GPU buffers during small crowd growth and uploads only the changed pose row', () => {
    const { gpu, draw, pass, limitsRead } = instAllocationHost();
    const { rigid: _rigid, ...base } = batch('actor:pose-capacity');
    const b = { ...base, count: 65, instances: new Float32Array(192 * DYNAMIC_INSTANCE_FLOATS), instanceRevision: 1,
      poseTransitions: { data: new Float32Array(128 * 16), revision: 1, changedRanges: [0, 16] } };
    const { createBuffer, createBindGroup, queue: { writeBuffer } } = gpu.device;
    vi.stubGlobal('GPUBufferUsage', { STORAGE: 1, COPY_DST: 2 });
    try {
      expect(draw([b])).toBe(1);
      const slot = gpu.dynamicInstSlots[0];
      expect(slot.cap).toBe(128 * DYNAMIC_INSTANCE_FLOATS * 4);
      expect(slot.rigidCap).toBe(128 * RIGID_INSTANCE_FLOATS * 4);
      expect(slot.poseBuf.size).toBe(b.poseTransitions.data.byteLength);
      expect(writeBuffer.mock.calls).toEqual([
        [slot.buf, 0, b.instances, 0, 65 * DYNAMIC_INSTANCE_FLOATS], [slot.poseBuf, 0, b.poseTransitions.data],
      ]);
      writeBuffer.mockClear();

      b.count = 66;
      b.instanceRevision++;
      b.poseTransitions.revision++;
      b.poseTransitions.changedRanges = [65 * 16, 66 * 16];
      expect(draw([b])).toBe(1);
      expect(draw([b])).toBe(1);
      expect(gpu.dynamicInstSlots[0]).toBe(slot);
      expect(createBuffer).toHaveBeenCalledTimes(3);
      expect(createBindGroup).toHaveBeenCalledOnce();
      expect(limitsRead).toHaveBeenCalledOnce();
      expect(writeBuffer.mock.calls).toEqual([
        [slot.buf, 0, b.instances, 0, 66 * DYNAMIC_INSTANCE_FLOATS],
        [slot.poseBuf, 65 * 16 * 4, b.poseTransitions.data, 65 * 16, 16],
      ]);

      writeBuffer.mockClear();
      b.count = 129;
      b.instanceRevision++;
      b.poseTransitions = { data: new Float32Array(192 * 16), revision: 1, changedRanges: [0, 16] };
      expect(draw([b])).toBe(1);
      const grown = gpu.dynamicInstSlots[0];
      expect(grown.cap).toBe(192 * DYNAMIC_INSTANCE_FLOATS * 4);
      expect(grown.rigidCap).toBe(192 * RIGID_INSTANCE_FLOATS * 4);
      expect(createBuffer).toHaveBeenCalledTimes(6);
      expect(createBindGroup).toHaveBeenCalledTimes(2);
      for (const old of [slot.buf, slot.poseBuf, slot.rigidBuf]) expect(old.destroy).toHaveBeenCalledOnce();
      expect(writeBuffer.mock.calls).toEqual([
        [grown.buf, 0, b.instances, 0, 129 * DYNAMIC_INSTANCE_FLOATS], [grown.poseBuf, 0, b.poseTransitions.data],
      ]);
      expect(pass.drawIndexed.mock.calls).toEqual([[3, 65, 0], [3, 66, 0], [3, 66, 0], [3, 129, 0]]);
    } finally { vi.unstubAllGlobals(); }
  });
  it.each(['small', 'no pose', 'owner', 'static', 'buffer limit', 'storage limit'])('keeps exact capacity for %s', kind => {
    const count = kind === 'small' ? 63 : 65;
    const instanceBytes = count * DYNAMIC_INSTANCE_FLOATS * 4;
    const { gpu } = instAllocationHost({
      maxBufferSize: kind === 'buffer limit' ? instanceBytes : 16384,
      maxStorageBufferBindingSize: kind === 'storage limit' ? instanceBytes : 16384,
    });
    const poseBytes = kind === 'no pose' ? undefined : count * 16 * 4;
    const owner = kind === 'owner' ? 'preview' : undefined;
    vi.stubGlobal('GPUBufferUsage', { STORAGE: 1, COPY_DST: 2 });
    try {
      const slot = gpu.dynamicInstSlot(0, count, poseBytes, owner, kind === 'static');
      expect(slot.cap).toBe(instanceBytes);
      expect(slot.rigidCap).toBe(count * RIGID_INSTANCE_FLOATS * 4);
      expect(slot.poseBuf.size).toBe(poseBytes ?? 64);
    } finally { vi.unstubAllGlobals(); }
  });
  it('uploads aligned triangle-list indices losslessly and binds that width for main, ink and frozen draws',()=>{
    const {gpu,pass,slot}=host();
    delete gpu.dynamicMesh; // Exercise the production mesh cache and upload.
    vi.stubGlobal('GPUBufferUsage',{VERTEX:1,INDEX:2,COPY_DST:4});
    gpu.device.createBuffer=vi.fn((d:{size:number;label:string})=>({...d,destroy:vi.fn()}));
    try {
      for(const high of [65535,65536]) {
        const key='actor:width'+high, b=batch(key);
        b.vertices=new Float32Array((high+1)*15);b.indices=Uint32Array.of(0,high,2);
        // Only vertices 1 and 2 share their ink inputs; every other vertex is distinct.
        for(let i=0;i<=high;i++)b.vertices[15*i]=i===2?1:i;
        b.skin={joints:new Uint16Array((high+1)*4),weights:new Float32Array((high+1)*4)};
        b.opaqueSkin=true;
        const mesh=gpu.dynamicMesh(b), format=high===65535?'uint16':'uint32';
        expect(mesh.inkIbuf).toBeDefined();
        const writes=gpu.device.queue.writeBuffer.mock.calls;
        for (const [buf,last] of [[mesh.ibuf,2],[mesh.inkIbuf,1]] as const) {
          const data=writes.find(([target]:[unknown])=>target===buf)?.[2];
          expect(data).toBeInstanceOf(high===65535?Uint16Array:Uint32Array);
          expect(Array.from(data)).toEqual(high===65535?[0,high,last,0]:[0,high,last]);
          expect(data.byteLength).toBe(buf.size);expect(data.byteLength%4).toBe(0);
        }
        const indirect={label:'frozen indices'};
        for(const args of [undefined,indirect]) {
          pass.setIndexBuffer.mockClear();pass.drawIndexed.mockClear();pass.drawIndexedIndirect.mockClear();
          expect(gpu.encodeDynamic(pass,b,mesh,slot,{},1,true,args)).toBe(2);
          expect(pass.setIndexBuffer.mock.calls).toEqual([[mesh.ibuf,format],[mesh.inkIbuf,format]]);
          if(args)expect(pass.drawIndexedIndirect.mock.calls).toEqual([[args,0],[args,0]]);
          else expect(pass.drawIndexed.mock.calls).toEqual([[3,1,0],[3,1,0]]);
        }
      }
    } finally {vi.unstubAllGlobals();}
  });
  it('reuses only the exact uploaded instance rows in the current slot',()=>{
    const {gpu,draw}=host(), {writeBuffer}=gpu.device.queue;
    const {rigid: _rigid,...base}=batch('actor:a');
    const a={...base,instanceRevision:1};
    const b={...a,instances:new Float32Array(20)};
    const {instanceRevision:_,...unversioned}=b;
    draw([a]);draw([a]);
    expect(writeBuffer).toHaveBeenCalledTimes(1);
    draw([b]);draw([a]);
    expect(writeBuffer).toHaveBeenCalledTimes(3);
    draw([unversioned]);draw([a]);
    expect(writeBuffer).toHaveBeenCalledTimes(5);
    a.instances[14]=8;a.instanceRevision++;
    draw([a]);draw([a]);
    expect(writeBuffer).toHaveBeenCalledTimes(6);
    const late=vi.fn(()=>{a.instances[14]=12;});
    draw([{...a,syncPartFlags:late}]);draw([a]);
    expect(late).toHaveBeenCalledOnce();expect(writeBuffer).toHaveBeenCalledTimes(8);
  });
  it('binds the uploaded row as instance attributes only for direct opaque actor draws',()=>{
    const {gpu,pass,slot}=host();
    vi.stubGlobal('GPUBufferUsage',{VERTEX:4});
    Object.assign(slot.buf,{usage:4});
    try {
    const b={...batch('actor:test'),rigid:undefined,opaqueSkin:true as const,
      skin:{joints:new Uint16Array(12),weights:new Float32Array(12)},
      count:2,instances:new Float32Array(40),syncPartFlags:vi.fn()};
    const baseMain=gpu.opaqueSkinPipeline={label:'storage main'},baseInk=gpu.opaqueSkinOutlinePipeline={label:'storage ink'};
    const attrs=gpu.actorAttributePipelines=Object.fromEntries(['full','quiet','ink','whole','wholeQuiet','wholeInk'].map(label=>[label,{label}]));
    const mesh=gpu.dynamicMesh(b);
    const args={label:'indirect'};
    b.syncPartFlags.mockImplementation(()=>{b.instances[34]=8;b.instances[38]=.25;});
    expect(gpu.drawDynamicBatches(pass,[b],true)).toBe(2);
    expect(gpu.device.queue.writeBuffer.mock.calls[0][0]).toBe(slot.buf);
    expect(gpu.device.queue.writeBuffer.mock.calls[0][2]).toBe(b.instances);
    expect(pass.setVertexBuffer.mock.calls[2]).toEqual([2,slot.buf]);
    expect(pass.setPipeline.mock.calls).toEqual([[attrs.full],[attrs.ink]]);
    expect(pass.drawIndexed.mock.calls).toEqual([[3,2,0],[3,2,0]]);
    pass.setVertexBuffer.mockClear();pass.setPipeline.mockClear();
    expect(gpu.encodeDynamic(pass,b,mesh,slot,{},b.count,true,args)).toBe(2);
    expect(pass.setVertexBuffer.mock.calls.map(([index])=>index)).toEqual([0,1]);
    expect(pass.setPipeline.mock.calls).toEqual([[baseMain],[baseInk]]);
    const dyn=gpu.dynamicPipeline={label:'rigid main'},dynInk=gpu.dynamicOutlinePipeline={label:'rigid ink'};
    pass.setVertexBuffer.mockClear();pass.setPipeline.mockClear();
    expect(gpu.encodeDynamic(pass,{...b,rigid:new Float32Array(24)},mesh,slot,{},b.count,true)).toBe(2);
    expect(pass.setVertexBuffer.mock.calls.map(([index])=>index)).toEqual([0,1]);
    expect(pass.setPipeline.mock.calls).toEqual([[dyn],[dynInk]]);
    } finally { vi.unstubAllGlobals(); }
  });
  it('keeps direct actor draws on storage when any optional pipeline fails to compile',async()=>{
    const {gpu,pass,slot}=host();
    const pipeline=(label:string)=>({label});
    const full=gpu.actorWholeQuietPipeline=pipeline('storage whole quiet');
    const ink=gpu.actorWholeOutlinePipeline=pipeline('storage whole ink');
    const keys=['full','quiet','ink','whole','wholeQuiet','wholeInk'];
    const descriptors=Object.fromEntries(keys.map(key=>[key,{label:key}]));
    gpu.device.createRenderPipelineAsync=vi.fn(async ({label}:{label:string})=>{
      if(label==='ink')throw Error('test pipeline failed');
      return pipeline(label);
    });
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
    try{
      await gpu.prepareActorAttributePipelines(descriptors);
      expect(warn).toHaveBeenCalledOnce();
      const b={...batch('actor:fallback'),rigid:undefined,opaqueSkin:true as const,
        skin:{joints:new Uint16Array(12),weights:new Float32Array(12)}};
      expect(gpu.encodeDynamic(pass,b,gpu.dynamicMesh(b),slot,{},1,true)).toBe(2);
      expect(pass.setVertexBuffer.mock.calls.map(([index])=>index)).toEqual([0,1]);
      expect(pass.setPipeline.mock.calls).toEqual([[full],[ink]]);
      expect(pass.drawIndexed.mock.calls).toEqual([[3,1,0],[3,1,0]]);
    }finally{warn.mockRestore();}
  });
  it('keeps one hit or burning instance in the full surface draw without splitting the batch',()=>{
    const {gpu,pass}=host();
    const b={...batch('actor:test'),rigid:undefined,opaqueSkin:true as const,
      skin:{joints:new Uint16Array(12),weights:new Float32Array(12)},count:2,instances:new Float32Array(40)};
    const full=gpu.opaqueSkinPipeline={label:'masked full'},quiet=gpu.opaqueSkinQuietPipeline={label:'masked quiet'},ink=gpu.opaqueSkinOutlinePipeline={label:'masked ink'};
    const whole=gpu.actorWholePipeline={label:'whole full'},wholeQuiet=gpu.actorWholeQuietPipeline={label:'whole quiet'},wholeInk=gpu.actorWholeOutlinePipeline={label:'whole ink'};
    const draw=()=>{pass.setPipeline.mockClear();pass.drawIndexed.mockClear();
      expect(gpu.drawDynamicBatches(pass,[b],true)).toBe(2);
      expect(pass.drawIndexed.mock.calls).toEqual([[3,2,0],[3,2,0]]);
      return pass.setPipeline.mock.calls;};
    expect(draw()).toEqual([[wholeQuiet],[wholeInk]]);
    b.instances[38]=0.25;
    expect(draw()).toEqual([[whole],[wholeInk]]);
    b.instances[38]=0;b.instances[39]=2.5;
    expect(draw()).toEqual([[whole],[wholeInk]]);
    b.instances[34]=8;
    expect(draw()).toEqual([[full],[ink]]);
    b.instances[39]=0;
    expect(draw()).toEqual([[quiet],[ink]]);
    b.instances[34]=0;
    pass.setPipeline.mockClear();pass.drawIndexed.mockClear();
    const args={label:'snapshot indirect args'};
    const mesh=gpu.dynamicMesh(b),slot=gpu.dynamicInstSlot();
    expect(gpu.encodeDynamic(pass,b,mesh,slot,{},b.count,true,args)).toBe(2);
    expect(pass.drawIndexed).not.toHaveBeenCalled();
    expect(pass.drawIndexedIndirect.mock.calls).toEqual([[args,0],[args,0]]);
    expect(pass.setPipeline.mock.calls).toEqual([[full],[ink]]);
  });
  it('uses the optional unit-scale path only when all original rows and joints are eligible', async()=>{
    const {gpu,pass,slot}=host();
    vi.stubGlobal('GPUBufferUsage',{VERTEX:4});
    Object.assign(slot.buf,{usage:4});
    const {rigid: _rigid,...base}=batch('actor:unit');
    const b={...base,count:2,instances:new Float32Array(40),opaqueSkin:true as const,
      skin:{joints:new Uint16Array(12),weights:new Float32Array(12)}};
    for (let o=0; o<40; o+=20) { b.instances.fill(1,o+4,o+7);b.instances[o+15]=28; }
    const mesh=gpu.dynamicMesh(b);
    mesh.jointReadLimit=28;
    const original=gpu.actorAttributePipelines=Object.fromEntries(['full','quiet','ink','whole','wholeQuiet','wholeInk'].map(label=>[label,{label}]));
    const unit={whole:{label:'unit hit/burn'},wholeQuiet:{label:'unit quiet'},wholeInk:{label:'unit outline'}};
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
    const draw=()=>{
      pass.setPipeline.mockClear();pass.drawIndexed.mockClear();
      expect(gpu.encodeDynamic(pass,b,mesh,slot,{},b.count,true)).toBe(2);
      expect(pass.drawIndexed.mock.calls).toEqual([[3,2,0],[3,2,0]]);
      return pass.setPipeline.mock.calls;
    };
    try{
      gpu.device.pushErrorScope=vi.fn();
      gpu.device.popErrorScope=vi.fn().mockResolvedValueOnce({message:'invalid shader module'}).mockResolvedValue(null);
      gpu.device.createShaderModule=vi.fn(()=>({}));
      gpu.device.createRenderPipelineAsync=vi.fn(async (p:{label:string})=>{
        if (p===unit.wholeInk) throw Error('outline failed');
        return p;
      });
      await gpu.prepareUnitActorPipelines(()=>unit);
      expect(gpu.device.pushErrorScope).toHaveBeenCalledWith('validation');
      expect(gpu.device.popErrorScope).toHaveBeenCalledOnce();
      expect(gpu.device.createRenderPipelineAsync).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      expect(draw()).toEqual([[original.wholeQuiet],[original.wholeInk]]);
      await gpu.prepareUnitActorPipelines(()=>unit);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(draw()).toEqual([[original.wholeQuiet],[original.wholeInk]]);
      gpu.device.createRenderPipelineAsync=vi.fn(async (p:unknown)=>p);
      await gpu.prepareUnitActorPipelines(()=>unit);
      expect(draw()).toEqual([[unit.wholeQuiet],[unit.wholeInk]]);
      b.instances[39]=2.5;
      expect(draw()).toEqual([[unit.whole],[unit.wholeInk]]);
      b.instances[25]=1.1;
      expect(draw()).toEqual([[original.whole],[original.wholeInk]]);
      b.instances[25]=1;b.instances[35]=27;
      expect(draw()).toEqual([[original.whole],[original.wholeInk]]);
      b.instances[35]=28;b.instances[34]=8;
      expect(draw()).toEqual([[original.full],[original.ink]]);
    }finally{warn.mockRestore();vi.unstubAllGlobals();}
  });
  it('validates isolated snapshot draws, holds their slots over palette replacement, and releases the shared texture once',async()=>{
    const {core,gpu,pass,draw}=host();
    const proto = RendererCore.prototype as unknown as Record<string, (...args: any[]) => any>;
    gpu.dynamicInstSlots = [];
    gpu.contactPass = { clear: vi.fn() };
    gpu.dummyPaletteBuf = {};
    gpu.materialFor = proto.materialFor!.bind(core);
    gpu.dynamicInstSlot = proto.dynamicInstSlot!.bind(core);
    gpu.device.pushErrorScope = vi.fn();
    gpu.device.popErrorScope = vi.fn().mockResolvedValue(null);
    gpu.device.createBuffer = vi.fn(({size,label}: GPUBufferDescriptor) => ({size,label,destroy:vi.fn()}));
    gpu.device.createBindGroup = vi.fn();
    gpu.device.createBindGroup.mockImplementation(() => ({}));
    gpu.device.queue.copyExternalImageToTexture = vi.fn();
    pass.executeBundles = vi.fn();
    gpu.device.createRenderBundleEncoder = vi.fn(() => ({ ...pass, finish: vi.fn(() => ({})) }));
    const texture = { createView: vi.fn(), destroy: vi.fn() };
    gpu.device.createTexture = vi.fn(() => texture);
    const albedo = { width: 1, height: 1 } as ImageBitmap;
    const body = {...batch('actor:E-04'),albedo};
    const loose:CoreDynamicBatch = {...batch('part:loose'),albedo,textureKey:'mesh:'+body.meshId,
      owner:'part',instanceSlot:0,poseTransitions:{data:new Float32Array(16),revision:0}};
    vi.stubGlobal('GPUBufferUsage',{ STORAGE:1,COPY_DST:2,INDIRECT:4 });
    vi.stubGlobal('GPUTextureUsage',{ TEXTURE_BINDING:1,COPY_DST:2,RENDER_ATTACHMENT:4 });
    try {
      expect(draw([body])).toBe(1);
      await expect(core.preloadDynamicGeometry(loose)).resolves.toBe(true);
      expect(gpu.device.queue.copyExternalImageToTexture).toHaveBeenCalledOnce();
      const front = (await core.preloadSnapshotDraw(loose, 1))!;
      const frontSlot = gpu.dynamicOwnedInstSlots.get('part')[0];
      core.setDynamicPalette(new Float32Array(16));
      expect(front.valid()).toBe(true);
      expect(frontSlot.buf.destroy).not.toHaveBeenCalled();
      let finish!: (value: { message: string }) => void;
      const validation = new Promise(r => { finish = r; });
      gpu.device.popErrorScope.mockReturnValueOnce(validation);
      const back = { ...loose, instanceSlot: 1 };
      const pending = core.preloadSnapshotDraw(back, 1);
      const backSlot = gpu.dynamicOwnedInstSlots.get('part')[1];
      finish({ message:'snapshot upload rejected' });
      await expect(pending).resolves.toBeNull();
      expect(backSlot.buf.destroy).toHaveBeenCalledOnce();
      expect(front.valid()).toBe(true);
      const recovered = (await core.preloadSnapshotDraw(back, 1))!;
      expect(recovered.valid()).toBe(true);
      expect(draw([body])).toBe(1);
      const buffers = gpu.device.createBuffer.mock.calls.length, bundles = gpu.device.createRenderBundleEncoder.mock.calls.length;
      const uploaded = recovered.upload(back);
      expect(draw([{ ...back, prepared: recovered }, body])).toBe(2);
      expect(pass.executeBundles).toHaveBeenCalledOnce();
      await expect(uploaded).resolves.toBe(true);
      expect(gpu.device.createBuffer).toHaveBeenCalledTimes(buffers);
      expect(gpu.device.createRenderBundleEncoder).toHaveBeenCalledTimes(bundles);
      const indirect = gpu.dynamicOwnedInstSlots.get('part')[1].snapshotArgs;
      gpu.device.popErrorScope.mockReturnValueOnce(new Promise(r => { finish = r; }));
      const obsolete = recovered.upload(back);
      await expect(recovered.upload(back)).resolves.toBe(true);
      finish({ message: 'prior write rejected' });
      await expect(obsolete).resolves.toBe(false);
      expect(recovered.valid()).toBe(true);
      gpu.device.popErrorScope.mockResolvedValueOnce({ message: 'late device rejection' });
      await expect(recovered.upload(back)).resolves.toBe(false);
      expect(recovered.valid()).toBe(false);
      expect(front.valid()).toBe(true);
      gpu.device.popErrorScope.mockReturnValueOnce(new Promise(r => { finish = r; }));
      const retired = front.upload(loose);
      core.releaseDynamicOwner('part');
      await expect(core.preloadDynamicGeometry(loose)).resolves.toBe(true);
      const next = (await core.preloadSnapshotDraw(loose, 1))!;
      finish({ message: 'retired owner write rejected' });
      await expect(retired).resolves.toBe(false);
      expect(next.valid()).toBe(true);
      expect(recovered.valid()).toBe(false);
      expect(front.valid()).toBe(false);
      expect(indirect.destroy).toHaveBeenCalledOnce();
      expect(texture.destroy).not.toHaveBeenCalled();
      expect(gpu.dynamicMaterials.size).toBe(1);
      core.releaseDynamicResources();
      expect(texture.destroy).toHaveBeenCalledOnce();
      expect(gpu.dynamicMaterials.size).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });
  it('never stages the body mask when executing the first prepared part throws',()=>{
    const {core,draw,gpu}=host();
    const body=batch('actor'),part=batch('loose');
    let detached = false;
    const presented = vi.fn();
    const syncPartFlags = () => { body.instances[14] = detached ? 4 : 0; };
    expect(draw([{...part,prepared:{valid:()=>true,draw:()=>{throw new Error('bundle execution failure');}},
      onPreparedEncoded:()=>{detached=true;},onPreparedSubmitted:presented}, {...body,syncPartFlags}], [])).toBe(1);
    expect(presented).not.toHaveBeenCalled();
    expect(gpu.device.queue.writeBuffer.mock.calls[0][2][14]).toBe(0);
    expect(core.dynamicBatchState([part])).toBe('failed');
  });
  it('encodes the source mask in the same pass, seals after submit, and keeps the front on replay failure',()=>{
    const {core,draw,gpu}=host();
    const body=batch('actor'), part=batch('loose');
    let presenting=false, detached=false;
    const syncPartFlags=()=>{body.instances[14]=presenting||detached?4:0;};
    const front={...part,prepared:{valid:()=>true,draw:()=>1}};
    const first={...front,onPreparedEncoded:()=>{presenting=true;},
      onPreparedSubmitted:()=>{presenting=false; detached=true;}};
    const callbacks: CoreDynamicBatch[]=[];
    expect(draw([first,{...body,syncPartFlags}],callbacks)).toBe(2);
    expect(gpu.device.queue.writeBuffer.mock.calls[0][2][14]).toBe(4);
    expect(detached).toBe(false);
    gpu.encodeFrame=vi.fn((_input, submissions: CoreDynamicBatch[])=>submissions.push(...callbacks));
    core.drawFrame({} as Parameters<typeof core.drawFrame>[0]);
    expect(detached).toBe(true);
    const replay={...part,prepared:{valid:()=>true,draw:()=>{throw new Error('replay');}},onPreparedFailure:()=>front};
    const batches=[replay,{...body,syncPartFlags}];
    expect(draw(batches)).toBe(2);
    expect(batches[0]).toBe(front);
    expect(body.instances[14]).toBe(4);
  });
  it('静态首绘前等待异步 OOM 回执，失败只释放本批资源',async()=>{
    const {core,gpu,resources,draw}=host();
    const b={...batch('fracture:mobile'),preloadedStatic:true as const};
    const other=gpu.dynamicMesh(batch('actor:unrelated'));
    let complete!: (error:{message:string})=>void;
    const oom=new Promise(r=>{complete=r;});
    gpu.device.pushErrorScope=vi.fn();
    gpu.device.popErrorScope=vi.fn().mockResolvedValueOnce(null).mockReturnValueOnce(oom);
    const slot={buf:{destroy:vi.fn()},poseBuf:{destroy:vi.fn()},rigidBuf:{destroy:vi.fn()},cap:4096,rigidCap:768};
    const texture={destroy:vi.fn()};
    gpu.dynamicInstSlot.mockImplementation((_:number,_n:number,_bytes:number,key:string)=>{gpu.dynamicOwnedInstSlots.set(key,[slot]);return slot;});
    gpu.solidDynamicMaterial=(key:string)=>{gpu.dynamicMaterials.set(key+':solid',{texture,material:{}});return {};};
    const preload=core.preloadStaticDynamicBatch(b,16),mesh=resources.get(b.meshId);
    expect(gpu.device.pushErrorScope.mock.calls).toEqual([['out-of-memory'],['validation']]);
    expect(gpu.device.popErrorScope).toHaveBeenCalledTimes(2);
    expect(draw([b])).toBe(0);
    complete({message:'asynchronous instance allocation failure'});
    await expect(preload).resolves.toBe(false);
    expect(core.dynamicError).toContain('asynchronous instance allocation failure');
    for(const value of [slot.buf,slot.poseBuf,slot.rigidBuf,texture,mesh.vbuf,mesh.ibuf,mesh.skinVb])expect(value.destroy).toHaveBeenCalledOnce();
    expect(other.vbuf.destroy).not.toHaveBeenCalled();
    expect(resources.has(b.meshId)).toBe(false);
  });
  it('Preview原实例分配中途失败回收半成品；关闭只清自己的诊断，不污染下一代',()=>{
    const {core,gpu}=host();gpu.dynamicInstSlots=[];gpu.dynamicOwnedInstSlots=new Map();gpu.dynamicMaterials=new Map();
    gpu.dynamicErrors.set('actor:E-04','unrelated actor diagnostic');const created:{size:number;destroy:ReturnType<typeof vi.fn>}[]=[];
    gpu.device.createBuffer=vi.fn(({size}:{size:number})=>{if(created.length===1)throw new Error('allocation boundary');const b={size,destroy:vi.fn()};created.push(b);return b;});
    vi.stubGlobal('GPUBufferUsage',{STORAGE:1,COPY_DST:2});
    try{
      const slot=(RendererCore.prototype as unknown as Record<string,any>).dynamicInstSlot.call(gpu,0,1,64,'preview-allocation');
      expect(slot).toBeNull();expect(created[0]!.destroy).toHaveBeenCalledOnce();expect([...gpu.dynamicErrors.values()].some(d=>String(d).includes('allocation boundary'))).toBe(true);
      core.releaseDynamicOwner('preview-allocation');expect(gpu.dynamicErrors.has('actor:E-04')).toBe(true);expect([...gpu.dynamicErrors.values()]).toEqual(['unrelated actor diagnostic']);
    }finally{vi.unstubAllGlobals();}
  });
  it('独立Preview owner销毁自己的真实资源引用，保留Play/其他Preview和共享palette',()=>{
    const {core,gpu,draw,resources}=host();
    draw([batch('preview-a:source'),batch('preview-a:chunk'),batch('preview-b:source'),batch('actor:E-04')]);
    const own=resources.get('preview-a:source'),other=resources.get('preview-b:source'),actor=resources.get('actor:E-04');
    const slots=()=>({buf:{destroy:vi.fn()},poseBuf:{destroy:vi.fn()},rigidBuf:{destroy:vi.fn()}});
    const owned=slots(),unrelated=slots(),play=slots(),palette={destroy:vi.fn()};
    gpu.dynamicOwnedInstSlots=new Map([['preview-a',[owned]],['preview-b',[unrelated]]]);gpu.dynamicInstSlots=[play];gpu.dynamicPaletteBuf=palette;
    const texture={destroy:vi.fn()},shared={destroy:vi.fn()};gpu.dynamicMaterials=new Map([['preview-a:texture',{texture}],['shared',{texture:shared}]]);
    core.releaseDynamicOwner('preview-a');core.releaseDynamicOwner('preview-a');
    for(const b of [own.vbuf,own.ibuf,own.skinVb,owned.buf,owned.poseBuf,owned.rigidBuf,texture])expect(b.destroy).toHaveBeenCalledOnce();
    for(const b of [other.vbuf,actor.vbuf,unrelated.buf,play.buf,palette,shared])expect(b.destroy).not.toHaveBeenCalled();
    expect(resources.has('preview-b:source')).toBe(true);expect(gpu.dynamicOwnedInstSlots.has('preview-a')).toBe(false);expect(gpu.dynamicOwnedInstSlots.has('preview-b')).toBe(true);
  });
  it('分配前没有ready；真实原上传+draw编码成功后才发布ready',()=>{
    const {core,draw,gpu,pass}=host(),b=batch('fracture:pose:1');
    expect(core.dynamicBatchState([b])).toBe('pending');
    expect(draw([b])).toBe(1);expect(gpu.device.queue.writeBuffer).toHaveBeenCalledTimes(2);
    expect(pass.drawIndexed).toHaveBeenCalledOnce();expect(core.dynamicBatchState([b])).toBe('ready');
  });
  it.each(['instances','rigid','draw'])('%s失败不能发布成功；下一真实帧成功可恢复',stage=>{
    const {core,draw,gpu,pass}=host(),b=batch('fracture:pose:failure');
    if(stage==='draw')pass.drawIndexed.mockImplementationOnce(()=>{throw new Error('upload oracle');});
    else gpu.device.queue.writeBuffer.mockImplementation((buf:{label:string})=>{if(buf.label===stage)throw new Error('upload oracle');});
    expect(draw([b])).toBe(0);expect(core.dynamicBatchState([b])).toBe('failed');expect(core.dynamicError).toContain('upload oracle');
    gpu.device.queue.writeBuffer.mockReset();expect(draw([b])).toBe(1);expect(core.dynamicBatchState([b])).toBe('ready');expect(core.dynamicError).toBeNull();
  });
  it('同几何多材质中任一上传失败，本帧整体不能就绪',()=>{
    const {core,draw,gpu}=host(),b=batch('fracture:pose:parts');let calls=0;
    gpu.device.queue.writeBuffer.mockImplementation(()=>{if(++calls===2)throw new Error('first part failed');});
    draw([b,{...b,indexStart:0,indexCount:3}]);expect(core.dynamicBatchState([b])).toBe('failed');
  });
  it('释放退役的3个真实资源引用，保留仍活跃/其他owner；重复激活不累积',()=>{
    const {core,draw,resources}=host(),old=batch('fracture:old'),live=batch('fracture:live'),actor=batch('actor:E-04');
    draw([old,live,actor]);const retained=resources.get(old.meshId),kept=resources.get(live.meshId),other=resources.get(actor.meshId);
    core.releaseDynamicMeshesWithPrefix('fracture:',new Set([live.meshId]));
    for(const b of Object.values(retained) as any[])if(b?.destroy)expect(b.destroy).toHaveBeenCalledOnce();
    expect(kept.vbuf.destroy).not.toHaveBeenCalled();expect(other.vbuf.destroy).not.toHaveBeenCalled();expect(core.dynamicBatchState([old])).toBe('pending');
    for(let i=0;i<5;i++){const b=batch('fracture:next:'+i);draw([b]);const r=resources.get(b.meshId);core.releaseDynamicMeshesWithPrefix('fracture:',new Set([live.meshId]));expect(r.vbuf.destroy).toHaveBeenCalledOnce();}
    expect(resources.size).toBe(2);core.releaseDynamicMeshesWithPrefix('fracture:');expect(kept.vbuf.destroy).toHaveBeenCalledOnce();expect(resources.has(actor.meshId)).toBe(true);
  });
});
