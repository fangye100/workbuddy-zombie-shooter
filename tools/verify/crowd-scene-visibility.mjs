// 仅用于单独的真机像素诊断。两个函数经 CDP 序列化，不依赖模块闭包。
export function recordCrowdIdInputs(desktop = false) {
  const perf=window.__crowdPerf, device=GPUDevice.prototype;
  if (desktop) {
    const compile = device.createShaderModule, build = device.createRenderPipeline;
    perf.desktopIds = true;
    perf.idDescriptors = new Map();
    device.createShaderModule = function(d) {
      if (d.label === 'dynamic') perf.idUnitSource = d.code;
      return compile.call(this, d);
    };
    device.createRenderPipeline = function(d) {
      if (d.label?.startsWith('dynamic')) perf.idDescriptors.set(d.label, d);
      return build.call(this, d);
    };
    perf.restores.push(() => { device.createShaderModule = compile; device.createRenderPipeline = build; });
    return;
  }
  const compile=device.createShaderModule, build=device.createRenderPipelineAsync;
  perf.idDescriptors=new Map();
  device.createShaderModule=function(d){if(d.label==='dynamic-predicated-unit')perf.idUnitSource=d.code;return compile.call(this,d);};
  device.createRenderPipelineAsync=function(d){if(d.label?.endsWith('-unit'))perf.idDescriptors.set(d.label,d);return build.call(this,d);};
  perf.restores.push(()=>{device.createShaderModule=compile;device.createRenderPipelineAsync=build;});
}

export async function measureCrowdSceneVisibility(ticks) {
  const e=window.__editor, k=e.playCtl, r=k.session.runtime, core=e.renderer.core, device=core.device, perf=window.__crowdPerf;
  const ids=['actor:E-01','actor:E-02','actor:E-03','actor:E-04'], faces=[3000,3300,3600,4800], stride=2048;
  const raf=()=>new Promise(ok=>requestAnimationFrame(ok));
  const originalDraw=core.drawDynamicBatches, originalEncode=core.encodeDynamic;
  const desktop = perf.desktopIds === true;
  const src=perf.idUnitSource, desc=perf.idDescriptors, unit=desktop ? {
    whole:core.actorWholePipeline, wholeQuiet:core.actorWholeQuietPipeline, wholeInk:core.actorWholeOutlinePipeline,
    full:core.opaqueSkinPipeline, quiet:core.opaqueSkinQuietPipeline, ink:core.opaqueSkinOutlinePipeline,
    other:core.dynamicPipeline, otherInk:core.dynamicOutlinePipeline,
  } : core.unitActorPipelines;
  if(!src||!unit||!k.isPaused||e.renderer.getDocument()?.playNpcMeshes!=='original')throw Error('需要暂停并使用原始角色网格');
  if(!desktop&&(desc.size!==3||r.tick!==0||core.width!==1280||core.height!==800))throw Error('需要正式 V4 全屏原网格与 Adreno 单位缩放管线');
  const once=(s,at,to)=>{if(s.split(at).length!==2)throw Error('正式 shader 入口已变化: '+at);return s.replace(at,()=>to);};
  let tagged=once(src,'struct VSOut {','override ownerBase:u32=0u; override ownerPick:u32=0u;\nstruct VSOut {\n @location(8) @interpolate(flat) owner:u32,');
  tagged=once(tagged,'struct FragOut {','struct FragOut {\n @location(2) owner:u32,');
  tagged=once(tagged,'  out.worldPos = world.position;','  out.owner = ownerBase + ii;\n  out.worldPos = world.position;');
  // No extra depth test or replacement color. An opaque ink pixel overwrites any earlier actor ID with zero.
  tagged=once(tagged,'  out.hdr = vec4f(max(vec3f(0.0), color), in.alpha);','  out.owner = select(0u, in.owner, ownerPick==0u || in.owner==ownerPick);\n  out.hdr = vec4f(max(vec3f(0.0), color), in.alpha);');
  const shader=device.createShaderModule({label:'crowd-visible-owner',code:tagged});
  const errors=(await shader.getCompilationInfo()).messages.filter(m=>m.type==='error');
  if(errors.length)throw Error(errors.map(m=>m.message).join('; '));
  const originalPipelines=new Map(Object.entries(unit).map(([key,p])=>[p,key])), pipelines=new Map();
  function idPipeline(original, batch, pick){
    const key=originalPipelines.get(original),d=desc.get(original.label);
    const ink = key === 'wholeInk' || key === 'ink' || key === 'otherInk';
    if(!key||!d||d.vertex.entryPoint!==(ink?'vs_outline':'vs_main'))throw Error('未识别的角色管线 '+original.label);
    const cacheKey=ink?key:[key,batch,pick].join(':');
    let p=pipelines.get(cacheKey);if(!p){
      p=device.createRenderPipeline({...d,label:'visible-id-'+cacheKey,
        vertex:{...d.vertex,module:shader,constants:{...d.vertex.constants,...(!ink&&{ownerBase:batch*stride+1})}},
        fragment:{...d.fragment,module:shader,constants:{...d.fragment.constants,...(!ink&&{ownerPick:pick})},targets:[...d.fragment.targets,{format:'r32uint'}]}});
      pipelines.set(cacheKey,p);
    }return p;
  }
  const width=core.width,height=core.height, pitch=Math.ceil(width*4/256)*256, dims={width,height};
  let idTexture,read;
  // 正常读回即释放；若在 CDP 等待读回时 Stop，PlaySession 同样能回收诊断资源。
  const release=()=>{read?.destroy();idTexture?.destroy();read=undefined;idTexture=undefined;};
  k.session.registerResource('crowd-scene-visibility',release);
  const create=device.createCommandEncoder, rows=[];
  function delegate(get,overrides={}) {return new Proxy(overrides,{get(target,key){if(key in target)return target[key];const o=get(),v=o[key];return typeof v==='function'?v.bind(o):v;}});}
  async function capture(control,selected=0){
    const owners=new Map(),draws=[];let recorder,encoded=false,native,facade,scene,phase='waiting',encodeError;
    device.pushErrorScope('validation');
    try {
      device.createCommandEncoder=function(d){
        const enc=create.call(this,d);if(d?.label!=='frame'||encoded||recorder)return enc;
        recorder=enc;const begin=enc.beginRenderPass.bind(enc),finish=enc.finish.bind(enc);
        enc.beginRenderPass=function(p){
          if(p.label!=='scene')return begin(p);
          if(native||p.colorAttachments.length!==2||p.depthStencilAttachment?.depthStoreOp!=='store'||p.colorAttachments.some(a=>a?.storeOp!=='store'))throw Error('需要可保留的原场景 MRT 和深度');
          native=begin(p);scene={begin,p};phase='static';facade=delegate(()=>native);return facade;
        };
        enc.finish=function(d){if(phase!=='after')throw Error('未经过完整场景绘制');enc.copyTextureToBuffer({texture:idTexture},{buffer:read,bytesPerRow:pitch},dims);encoded=true;return finish(d);};return enc;
      };
      core.drawDynamicBatches=function(pass,...args){
        if(pass!==facade||phase!=='static')return originalDraw.call(this,pass,...args);
        const {p,begin}=scene;
        const colors=p.colorAttachments.map(a=>({...a,loadOp:'load'})),depth={...p.depthStencilAttachment,depthLoadOp:'load'};
        native.end();native=begin({label:'crowd-visibility',colorAttachments:[...colors,{view:idTexture.createView(),loadOp:'clear',storeOp:'store',clearValue:[0,0,0,0]}],depthStencilAttachment:depth});phase='crowd';
        try{return originalDraw.call(this,facade,...args);}
        finally{native.end();native=begin({label:'scene-after-crowd',colorAttachments:colors,depthStencilAttachment:depth});phase='after';}
      };
      core.encodeDynamic=function(pass,b,mesh,slot,material,n,outline,indirect){
        if(pass!==facade||phase!=='crowd')return originalEncode.apply(this,arguments);
        const batch=ids.indexOf(b.meshId), bridge=[...e.bridge.slots.values()].find(s=>s.meshId===b.meshId);
        if (desktop && batch < 0) {
          // 玩家等其他动态物件沿用真实深度、遮挡及描边，像素归属写零。
          const occluder = delegate(() => native, { setPipeline(p) { native.setPipeline(idPipeline(p, 0, 0xffffffff)); } });
          return originalEncode.call(this,occluder,b,mesh,slot,material,n,outline,indirect);
        }
        if(batch<0||!b.opaqueSkin||b.rigid||indirect||!outline||!b.outline||!bridge?.actor||bridge.actor.indices!==b.indices||bridge.count!==n||n>=stride||b.indices.length!==3*faces[batch])throw Error('不接受代理、裁剪或未知角色批次');
        for(let i=0;i<n;i++){const a=bridge.entities[i],id=batch*stride+i+1;if(!a||a.kind!=='npc'||owners.has(id))throw Error('角色身份不完整');owners.set(id,{entity:a.id,generation:a.generation,alive:a.alive});}
        let ink,ordinal=0,index;
        const marked=delegate(()=>native,{
          setIndexBuffer(buffer,format,...range){index={buffer,format};return native.setIndexBuffer(buffer,format,...range);},
          setPipeline(p){ink=p===unit.wholeInk||p===unit.ink;native.setPipeline(idPipeline(p,batch,control==='omit-first'&&batch===0?0xffffffff:control==='known'?selected:0));},
          drawIndexed(count,instances,first=0,base=0,start=0){
            if(ink!==(ordinal++===1)||count!==b.indices.length||instances!==n||first||base||start||index?.format!==mesh.indexFormat||index.buffer!==(ink?(mesh.inkIbuf??mesh.ibuf):mesh.ibuf))throw Error('真实绘制参数与原网格不符');
            draws.push({batch,ink,count,instances});native.drawIndexed(count,instances,first,base,start);
          }});
        const result=originalEncode.call(this,marked,b,mesh,slot,material,n,outline,indirect);if(result!==2||ordinal!==2)throw Error('缺少主面或描边');return result;
      };
      for(let i=0;i<12&&!encoded;i++)await raf();
      if(!encoded||draws.length!==8||owners.size<1000||core.dynamicError)throw Error('未提交完整的千人 ID 帧: '+core.dynamicError);
      await read.mapAsync(GPUMapMode.READ);
      const data=new Uint32Array(read.getMappedRange()),counts=new Map(),cells=new Uint32Array(15);let pixels=0;
      for(let y=0;y<height;y++)for(let x=0;x<width;x++){const id=data[y*pitch/4+x];if(!id)continue;const a=owners.get(id);if(!a)throw Error('GPU 返回未知 ID '+id);if(!a.alive)continue;
        counts.set(id,(counts.get(id)??0)+1);pixels++;cells[Math.floor(y*3/height)*5+Math.floor(x*5/width)]++;}
      const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),b=>b.toString(16).padStart(2,'0')).join('');
      const live=[...owners].filter(([,a])=>a.alive), perActor=live.map(([id,a])=>({id,entity:a.entity,generation:a.generation,pixels:counts.get(id)??0}));
      if (desktop && perf.hudRects) {
        const exposed = new Map(counts);
        const mask = new Uint8Array(width * height);
        for (const [left, top, right, bottom] of perf.hudRects) {
          for (let y = top; y < bottom; y++) mask.fill(1, y * width + left, y * width + right);
        }
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const id = data[y * pitch / 4 + x];
          if (mask[y * width + x] && exposed.has(id)) exposed.set(id, exposed.get(id) - 1);
        }
        for (const actor of perActor) actor.outsideHud = exposed.get(actor.id) ?? 0;
      }
      if(live.length!==r.countNpc()||live.length<1000)throw Error('模拟与实际批次人数不一致');
      return {digest,live:live.length,visible:counts.size,pixels,cells:[...cells],perActor,draws};
    } finally {
      device.createCommandEncoder=create;core.drawDynamicBatches=originalDraw;core.encodeDynamic=originalEncode;
      if(read?.mapState==='mapped')read.unmap();encodeError=await device.popErrorScope();if(encodeError)throw Error(encodeError.message);
    }
  }
  try {
    idTexture=device.createTexture({label:'crowd-visible-ids',size:dims,format:'r32uint',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});
    read=device.createBuffer({label:'crowd-visible-read',size:pitch*height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    for(const tick of ticks){
      while(r.tick<tick){const stop=Math.min(tick,r.tick+8);while(r.tick<stop){const before=r.tick;k.step();if(r.tick!==before+1)throw Error('暂停步进失败');}await raf();}
      await raf();await raf();
      if(r.tick!==tick||!k.isPaused||r.outcome!=='running'||!document.hasFocus()||document.visibilityState!=='visible'||(!desktop&&document.fullscreenElement?.id!=='center')||k.fractureVfxError!==null)throw Error('诊断期间场景、前台或预载失效');
      const a=await capture('all'), repeat=await capture('all');if(a.digest!==repeat.digest||a.visible<1)throw Error('相同战斗步 ID 图不稳定');
      const first=a.perActor.find(o=>o.id<=stride&&o.pixels>0);if(!first)throw Error('没有可用的已知角色反例');
      const omit=await capture('omit-first'),known=await capture('known',first.id);
      const omitted=new Map(omit.perActor.map(o=>[o.id,o.pixels]));
      if(omit.digest===a.digest||a.perActor.some(o=>omitted.get(o.id)!==(o.id<=stride?0:o.pixels))||known.visible!==1||known.perActor.find(o=>o.id===first.id)?.pixels!==first.pixels)throw Error('实例 ID 对照失败');
      rows.push({tick,...a,repeatHash:repeat.digest,withoutFirstMesh:omit.digest,singleId:{id:first.id,pixels:first.pixels,hash:known.digest}});
    }
    return {raster:[width,height],scope:'opaque actor main pixels after static geometry and actor ink; transparent overlays, post and DOM excluded',rows};
  }finally{release();}
}
