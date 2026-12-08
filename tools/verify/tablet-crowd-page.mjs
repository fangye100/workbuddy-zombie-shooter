export async function prepareTabletCrowd(count, detailed, samplePoses = false, omitCrowdDraw = '', allMeshes = false, openArena = false) {
  const e = window.__editor, k = e.playCtl, perf = window.__crowdPerf, device = e.renderer.device;
  const { vendor, architecture, isFallbackAdapter } = device.adapterInfo;
  if (!isSecureContext || !/Android/.test(navigator.userAgent) || vendor !== 'qualcomm' || isFallbackAdapter !== false || document.fullscreenElement?.id !== 'center') throw Error('expected full-screen Android hardware');
  if (detailed && !device.features.has('timestamp-query')) throw Error('actual GPU device does not expose timestamp-query');
  document.getElementById('btn-play').click();
  if (!k.isPlaying) throw Error(k.error || 'Play failed');
  const clearView = document.createElement('style');
  clearView.id = 'tablet-crowd-clear-view';
  // 压测固定开局画面，略过暂停条与强化遮罩；仅本次 Play 探针生效。
  clearView.textContent = `
    #center .game-hud[data-overlay="pause"] .hud-dialog,
    #center .game-hud[data-overlay="choice"]::before,
    #center .run-hud.choosing,
    #center .run-hud .weapon-select,
    #center .run-hud .weapon-info,
    #center .run-hud .weapon-upgrade { display: none !important; }
  `;
  k.session.registerResource('tablet-crowd-clear-view', () => clearView.remove());
  document.head.append(clearView);
  k.pause();
  const r = k.session.runtime, nav = r.navigation, solver = nav.solver;
  if (nav.constructor.name !== 'ZombieCrowdNavigation' || !solver) throw Error('expected floor 2 planar crowd owner');
  const ids = ['E-01','E-02','E-03','E-04'], end = performance.now() + 70000;
  while (!ids.every(id => e.actorLib.get(id)) || k.preparingMobileDebris || k.preparingFractureVfx) {
    if (performance.now() > end) throw Error('asset prewarm timed out: ' + e.actorLib.diagnostics);
    await new Promise(ok => setTimeout(ok, 70));
  }
  const actorMeshes = ids.map(id => {
    const actor = e.actorLib.get(id);
    return { id, path: actor.binding?.path, triangles: actor.indices.length/3, joints: actor.palette.jointCount };
  });
  if(openArena&&e.renderer.getDocument()?.playNpcMeshes!=='original')throw Error('Open arena must pin the original models in ordinary Play');
  if(allMeshes&&!openArena){
    const bridge=e.bridge, refresh=bridge.refreshLod, enabled=bridge.lodEnabled;
    k.session.registerResource('tablet-crowd-full-mesh',()=>{bridge.refreshLod=refresh;bridge.lodEnabled=enabled;});
    // Keep the simulation inputs and tier updates intact. The probe renders
    // every active actor with its original mesh even when the game would pick a capsule.
    bridge.refreshLod=function(...args){const changed=refresh.apply(this,args);this.lodEnabled=false;return changed;};
    bridge.lodEnabled=false;
  }
  // Build the first submitted batches with the same full-mesh policy as all
  // timed frames. Waiting for the first simulation tick would hide a proxy frame.
  const population = perf.configure(count);
  e.bridge.notifyActorsChanged();
  const restores = [], stepRows = [], meta = { count, detailed, omitCrowdDraw, allMeshes, vendor, architecture, isFallbackAdapter, population, actorMeshes, seed:k.session.seed,
    dpr:devicePixelRatio, screen:[screen.width,screen.height], viewport:[innerWidth,innerHeight], fixedStep:r.fixedStep, capacity:r.table.capacity,
    hiddenHud: ['pause-strip', 'choice-backdrop', 'talent-choices', 'weapon-select', 'weapon-info', 'weapon-upgrade'],
    rayAndCollisionOwnership: 'moveActor for player/charge; moveNpcs / planar flow / predictive solver; combatStep includes melee LOS; weapon combat includes hit rays' };
  let step = null, finished = false, tracking = false, playerBefore, counter = 0, captured;
  const long = [];
  let observer;
  if (PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
    observer = new PerformanceObserver(l => { for(const f of l.getEntries()) long.push([f.startTime,f.duration,f.blockingDuration]); });
    observer.observe({type:'long-animation-frame'});
  }
  const wrap = (obj, method, name) => {
    const old = obj[method];
    if (typeof old !== 'function') throw Error('owner missing ' + method);
    obj[method] = function(...args) {
      if (!step) return old.apply(this,args);
      const st = performance.now();
      try { return old.apply(this,args); }
      finally { step[name] += performance.now()-st; }
    };
    restores.push(() => { obj[method] = old; });
  };
  const originalStep = r.step;
  const stepKeys = ['moveNpcsMs','solverMs','contactsMs','flowMs','actorMoveMs','aiCombatMs','enemyAttackMs','weaponAdvanceMs','fireMs','combatProjectilesMs','scriptsMs'];
  if (detailed) {
    for (const [obj,method,name] of [[r,'moveNpcs','moveNpcsMs'],[solver,'solve','solverMs'],[solver,'resolveContacts','contactsMs'],[nav.integrator,'step','flowMs'],[nav,'moveActor','actorMoveMs'],[r,'combatStep','aiCombatMs'],[r.enemyAttacks,'step','enemyAttackMs'],[r.weapons,'advance','weaponAdvanceMs'],[r,'fireStep','fireMs'],[r.weaponCombat,'step','combatProjectilesMs'],[r,'runScripts','scriptsMs']]) wrap(obj,method,name);
    r.step = function(...args) {
      if (!tracking) return originalStep.apply(this,args);
      const row = { tick:r.tick, frameId:perf.current?.frameId }; for (const key of stepKeys) row[key]=0; step=row;
      const start=performance.now();
      try { return originalStep.apply(this,args); } finally {
        row.totalMs=performance.now()-start;row.projectAndAvoidMs=Math.max(0,row.solverMs-row.contactsMs);
        row.navigationOutsideSolverMs=Math.max(0,row.moveNpcsMs-row.solverMs);
        if (counter++ % 15 === 0) row.crowd=solver.snapshot();
        stepRows.push(row);
        if (perf.current) for(const key of [...stepKeys,'totalMs','projectAndAvoidMs','navigationOutsideSolverMs']) {
          perf.current[key]=(perf.current[key]??0)+row[key];
        }
        step=null;
      }
    };
    const refresh=e.bridge.refresh;
    e.bridge.refresh=function(...args){
      if(!tracking) return refresh.apply(this,args);
      const start=performance.now();try{return refresh.apply(this,args);}finally{perf.current.bridgeRefreshMs=(perf.current.bridgeRefreshMs??0)+performance.now()-start;}
    };
    restores.push(()=>{e.bridge.refresh=refresh;});
  }
  const deploymentStart=perf.restores.length;
  perf.drive(count);
  const driveRestore=perf.restores.splice(deploymentStart);
  const core=e.renderer.core,draw=core.drawDynamicBatches,encode=core.encodeDynamic;
  const coverage=[], previousActors=new Map();
  const entries=new Map();
  // Project actor centers with the actual Play view. This measures distribution,
  // not pixel visibility behind other NPCs, and is intentionally sampled sparsely.
  const sampleCoverage=()=>{
    const m=core.viewProj, cells=new Array(15).fill(0);
    let onScreen=0,minX=1,minY=1,maxX=0,maxY=0,matched=0,moved=0,total=0,targeting=0;
    const player=r.player();
    for(const v of r.view()){
      if(v.kind!=='npc')continue;
      total++;
      if(v.targetId===player?.id&&v.behavior!==0)targeting++;
      const {id,generation,x,z}=v, previous=previousActors.get(id);
      if(previous?.generation===generation){matched++;if(Math.hypot(x-previous.x,z-previous.z)>=.1)moved++;}
      previousActors.set(id,{generation,x,z});
      const y=(v.y??0)+.85, w=m[3]*x+m[7]*y+m[11]*z+m[15];
      if(w<=0)continue;
      const u=.5+.5*(m[0]*x+m[4]*y+m[8]*z+m[12])/w;
      const t=.5-.5*(m[1]*x+m[5]*y+m[9]*z+m[13])/w;
      const key=id+':'+generation, entry=v.sourceNodeId?.startsWith('nd_co_entry_');
      if(entry){
        const record=entries.get(key)??{source:v.sourceNodeId,firstTick:r.tick,seenOffscreen:false,entered:false};
        if(u<0||u>=1||t<0||t>=1)record.seenOffscreen=true;
        else if(record.seenOffscreen)record.entered=true;
        entries.set(key,record);
      }
      if(u<0||u>=1||t<0||t>=1)continue;
      cells[Math.floor(t*3)*5+Math.floor(u*5)]++;onScreen++;
      minX=Math.min(minX,u);maxX=Math.max(maxX,u);minY=Math.min(minY,t);maxY=Math.max(maxY,t);
    }
    coverage.push({tick:r.tick,total,targeting,onScreen,cells,bounds:[minX,minY,maxX,maxY],matched,moved});
  };
  if(openArena){
    // Wait until the paused starting composition has been drawn at least once.
    await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)));
    sampleCoverage();
  }
  let receipt;
  let baselinePipelines;
  // Reading each submitted row is necessary on the first draw of a packed
  // revision. A second draw of unchanged rows has the same live/tail census.
  const censusBySlot = new WeakMap();
  const poseSamples=[];
  core.drawDynamicBatches=function(...args) {
    if(!tracking || !perf.current) return draw.apply(this,args);
    const slots=new Map([...e.bridge.slots.values()].map(slot=>[slot.meshId,slot]));
    receipt={slots,actor:0,proxy:0,liveActor:0,liveProxy:0,dead:0,triangles:0,outlinedTriangles:0,liveTriangles:0,drawMismatch:false,omittedTriangles:0};
    try {return draw.apply(this,args);}
    finally {
      const {slots:_,...counts}=receipt;receipt=undefined;
      Object.assign(perf.current,{...counts,runtimeNpc:r.table.aliveCount-1,full:document.fullscreenElement?.id==='center'});
      if(openArena&&r.tick-coverage.at(-1).tick>=30)sampleCoverage();
    }
  };
  core.encodeDynamic=function(pass,b,...rest) {
    const slot=receipt?.slots.get(b.meshId);
    if(!slot) return encode.call(this,pass,b,...rest);
    const indexed=pass.drawIndexed,commands=[];
    pass.drawIndexed=function(indexCount,instanceCount,...offsets) {
      const omit = slot.actor && (omitCrowdDraw==='both' || omitCrowdDraw===(commands.length===0?'main':'ink'));
      if(omit) receipt.omittedTriangles+=indexCount*instanceCount/3;
      const value=omit ? undefined : indexed.call(this,indexCount,instanceCount,...offsets);
      commands.push([indexCount,instanceCount,offsets[0]??0,omit]);
      return value;
    };
    let draws;
    try {draws=encode.call(this,pass,b,...rest);}
    finally {delete pass.drawIndexed;}
    const [main,ink]=commands;
    if(draws!==2 || commands.length!==2 || !main || !ink || ink.slice(0,3).some((n,i)=>n!==main[i])
      || main[1]!==slot.count || main[0]!==b.indices.length || main[2]!==0) receipt.drawMismatch=true;
    if(main) {
      const [,count]=main,liveKey=slot.actor?'liveActor':'liveProxy';
      if(samplePoses && slot.actor && perf.current.frameId % 7 === 0) {
        const stride=e.bridge.instanceStride, freq=new Map();
        let blended=0;
        for(let i=0;i<count;i++) {
          const o=i*stride, pose=b.instances[o+11];
          if(b.instances[o+16]!==1){blended++;continue;}
          freq.set(pose,(freq.get(pose)??0)+1);
        }
        poseSamples.push({frameId:perf.current.frameId,meshId:b.meshId,count,blended,poses:[...freq].sort((a,b)=>b[1]-a[1])});
      }
      receipt[slot.actor?'actor':'proxy']+=count;
      let census=censusBySlot.get(slot);
      if(!census||census.revision!==slot.instanceRevision||census.count!==count){
        census={revision:slot.instanceRevision,count,live:0,dead:0};
        for(let i=0;i<count;i++) {
          const entity=slot.entities[i];
          if(entity?.kind==='npc') {if(entity.alive)census.live++;else census.dead++;}
        }
        censusBySlot.set(slot,census);
      }
      receipt[liveKey]+=census.live;
      receipt.dead+=census.dead;
      if(!main[3])receipt.liveTriangles+=census.live*main[0]/3;
      if(!main[3]) receipt.triangles+=main[0]*count/3;
    }
    if(ink && !ink[3]) receipt.outlinedTriangles+=ink[0]*ink[1]/3;
    return draws;
  };
  k.session.registerResource('tablet-crowd-probe',()=>{
    if(baselinePipelines) baselinePipelines.restore();
    observer?.disconnect(); core.drawDynamicBatches=draw;core.encodeDynamic=encode;
    for(const fn of driveRestore.reverse()) fn();
    r.step=originalStep; for(const fn of restores.reverse()) fn(); delete perf.gameplay; delete window.__tabletCrowd;
  });
  window.__tabletCrowd = {
    start(){ k.resume(); },
    begin(){ playerBefore = r.player(); perf.begin(); tracking=true; },
    async finish(){
      if(finished) return captured;
      tracking=false; perf.end(); k.pause(); const end=performance.now();
      await device.queue.onSubmittedWorkDone();
      captured={meta,sample:perf.snapshot(),steps:stepRows,...(samplePoses?{poseSamples}:{}),...(openArena?{
        coverage, entries:[...entries.values()], waves:r.sessionEvents.filter(event=>event.type==='wave-start'),
      }:{}),long:long.filter(f=>f[0]>=perf.start&&f[0]<end),playerBefore,playerAfter:r.player(),
        navigation:nav.snapshot(), diagnostics:k.runtimeDiagnostics, fracture:k.fractureVfxError, fullscreen:document.fullscreenElement?.id};
      finished=true; return captured;
    },
    async referenceSkin(useReference, reference = 'skin', capturePixels = false, negative = false, testActive = false){
      if(!finished || !k.isPaused) throw Error('Freeze the sample before comparing pixels');
      if(!baselinePipelines){
        const keys=['opaqueSkinPipeline','opaqueSkinOutlinePipeline'];
        const current=keys.map(key=>core[key]);
        const surface=core.actorSurfacePipeline;
        const parts=core.canDrawWholeActor;
        const attributes=core.actorAttributePipelines;
        if(reference==='attributes'&&!attributes)throw Error('No formal instance attributes pipelines');
        const replacements=[];
        const create=device.createRenderPipeline;
        // The diagnostic installs this descriptor recorder before page boot.
        for(const label of ['dynamic-opaque-skin','dynamic-outline-opaque-skin']){
          const d=perf.skinDescriptors?.get(label);
          if(!d) throw Error('No original skin pipeline descriptor: '+label);
          const flat=reference==='flat'?device.createShaderModule({label:'probe-flat-fragment',code:
            'struct Out { @location(0) color : vec4f, @location(1) aux : vec4f }; @fragment fn main()->Out {return Out(vec4f(0.35,0.42,0.29,1),vec4f(0,0,0,1));}' }):null;
          replacements.push(create.call(device,{...d,label:label+'-reference',
            vertex:reference==='skin'?{...d.vertex,constants:{...d.vertex.constants,directBakedSkin:0}}:d.vertex,
            fragment:flat?{...d.fragment,module:flat,entryPoint:'main'}
              :reference==='impact'&&d.fragment.entryPoint==='fs_main'?{...d.fragment,constants:{...d.fragment.constants,skipInactiveImpact:0}}:d.fragment}));
        }
        const set=values=>keys.forEach((key,i)=>{core[key]=values[i];});
        baselinePipelines={set,current,replacements,reference,surface,parts,attributes,restore:()=>{set(current);core.actorSurfacePipeline=surface;core.canDrawWholeActor=parts;core.actorAttributePipelines=attributes;}};
      }
      if(baselinePipelines.reference!==reference)throw Error('Mixed shader comparisons in one Play session');
      const expected=useReference&&reference!=='attributes'?baselinePipelines.replacements:baselinePipelines.current;
      baselinePipelines.set(expected);
      baselinePipelines.selected=expected;
      const attributes=reference==='attributes'&&!useReference?baselinePipelines.attributes:undefined;
      baselinePipelines.selectedAttributes=attributes;
      core.actorAttributePipelines=attributes;
      const surface=baselinePipelines.surface;
      const quiet=core.opaqueSkinQuietPipeline;
      const whole=reference==='attributes'||reference==='whole'&&!useReference;
      const useQuiet=reference==='attributes'||reference==='whole'||reference==='quiet'&&!useReference;
      core.canDrawWholeActor=whole?baselinePipelines.parts:()=>false;
      core.actorSurfacePipeline=useQuiet?surface:function(){return this.opaqueSkinPipeline;};
      const observed=[0,0];let completePoses=0,submittedFrames=0,activeImpact=0,inactiveImpact=0,copiedDraws,quietDraws=0,fullSurfaceDraws=0,copiedQuiet,wholeDraws=0,copiedWhole,attributeDraws=0,copiedAttributes;
      const frame=core.drawFrame, encode=core.encodeDynamic;
      const upload=core.uploadDynamicInstances;
      if(testActive)core.uploadDynamicInstances=function(b,slot,n){
        if(!b.opaqueSkin||!b.skin||b.rigid||!n)return upload.call(this,b,slot,n);
        const rows=b.instances.slice();rows[18]=0.8;rows[19]=2.5;
        return upload.call(this,{...b,instances:rows},slot,n);
      };
      if(testActive&&useQuiet)core.actorSurfacePipeline=function(instances,n,whole,attributes){
        const rows=instances.slice();rows[18]=0.8;rows[19]=2.5;
        return surface.call(this,rows,n,whole,attributes);
      };
      core.encodeDynamic=function(pass,b,...rest){
        if(!b.opaqueSkin || b.rigid || !b.skin) return encode.call(this,pass,b,...rest);
        const set=pass.setPipeline, draw=pass.drawIndexed;
        let pipeline, indexed=false;
        pass.setPipeline=function(p){pipeline=p;return set.call(this,p);};
        pass.drawIndexed=function(...args){
          const wholeSurface=whole&&(pipeline===core.actorWholePipeline||pipeline===core.actorWholeQuietPipeline);
          if(wholeSurface)wholeDraws++;
          const attributeMain=attributes&&[attributes.full,attributes.quiet,attributes.whole,attributes.wholeQuiet].includes(pipeline);
          const attributeInk=attributes&&[attributes.ink,attributes.wholeInk].includes(pipeline);
          if(attributeMain||attributeInk)attributeDraws++;
          const at=attributeMain||(pipeline===quiet&&useQuiet)||wholeSurface?0
            :attributeInk||whole&&pipeline===core.actorWholeOutlinePipeline?1:expected.indexOf(pipeline);
          if(at>=0){observed[at]++;indexed=true;if(at===0){if(pipeline===quiet)quietDraws++;else fullSurfaceDraws++;}}
          return draw.apply(this,args);
        };
        try {return encode.call(this,pass,b,...rest);}
        finally {
          delete pass.setPipeline;delete pass.drawIndexed;
          if(indexed)for(let i=0;i<b.count;i++) {
            const o=i*e.bridge.instanceStride;
            if(b.instances[o+16]===1)completePoses++;
            if(b.instances[o+18]===0)inactiveImpact++;else activeImpact++;
          }
        }
      };
      core.drawFrame=function(...args){
        const before=observed.slice(), oldQuiet=quietDraws,oldWhole=wholeDraws,oldAttributes=attributeDraws,out=frame.apply(this,args);
        if(observed[0]>before[0])submittedFrames++;
        if(copyFrame && perf.current?.frameId===copyFrame){copiedDraws=observed.map((n,i)=>n-before[i]);copiedQuiet=quietDraws-oldQuiet;copiedWhole=wholeDraws-oldWhole;copiedAttributes=attributeDraws-oldAttributes;}
        return out;
      };
      const width=core.width,height=core.height,bytesPerRow=Math.ceil(width*4/256)*256;
      let error,target,read,hash;
      const ctx=core.ctx, get=ctx.getCurrentTexture, create=device.createCommandEncoder;
      let copied=false,copyFrame;
      device.pushErrorScope('validation');
      try {
        if(capturePixels){
          // Redirect exactly one ordinary frame to an equivalent texture and
          // copy its finished pixels in the very same submission. The UI and
          // the compositor are not part of this comparison.
          const format=ctx.getConfiguration()?.format;
          if(!['bgra8unorm','rgba8unorm'].includes(format))throw Error('Unexpected canvas format for pixel parity: '+format);
          target=device.createTexture({label:'crowd-parity-target',size:[width,height],format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});
          read=device.createBuffer({label:'crowd-parity-read',size:bytesPerRow*height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
          ctx.getCurrentTexture=function(){return !copied?target:get.call(this);};
          device.createCommandEncoder=function(desc){
            const enc=create.call(this,desc);
            if(desc?.label!=='frame'||copied)return enc;
            const finish=enc.finish.bind(enc);
            enc.finish=descriptor=>{
              if(negative)enc.beginRenderPass({colorAttachments:[{view:target.createView(),loadOp:'clear',storeOp:'store',clearValue:[1,0,1,1]}]}).end();
              enc.copyTextureToBuffer({texture:target},{buffer:read,bytesPerRow},{width,height});
              copied=true;copyFrame=perf.current?.frameId;
              return finish(descriptor);
            };
            return enc;
          };
        }
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        await device.queue.onSubmittedWorkDone();
        if(capturePixels){
          if(!copied||!copyFrame||!copiedDraws?.every(n=>n>=4))throw Error('Compared GPU frame missing actor draws');
          await read.mapAsync(GPUMapMode.READ);
          const bytes=new Uint8Array(read.getMappedRange());
          const tight=new Uint8Array(width*height*4);
          for(let y=0;y<height;y++)tight.set(bytes.subarray(y*bytesPerRow,y*bytesPerRow+width*4),y*width*4);
          hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',tight)),v=>v.toString(16).padStart(2,'0')).join('');
          read.unmap();
        }
      } finally {
        core.drawFrame=frame;core.encodeDynamic=encode;core.uploadDynamicInstances=upload;
        if(testActive)core.actorSurfacePipeline=useQuiet?surface:function(){return this.opaqueSkinPipeline;};
        if(capturePixels){delete ctx.getCurrentTexture;delete device.createCommandEncoder;read?.destroy();target?.destroy();}
        error=await device.popErrorScope();
      }
      if(error || submittedFrames===0 || observed.some(n=>n===0) || completePoses===0) throw Error(error?.message??'No reference skin draw reached the frame queue');
      return {state:{tick:k.tick,viewProj:Array.from(core.viewProj),raster:[core.width,core.height]},receipt:{useReference,submittedFrames,observed,completePoses,activeImpact,inactiveImpact,copyFrame,copiedDraws,quietDraws,fullSurfaceDraws,copiedQuiet,wholeDraws,copiedWhole,copiedAttributes},hash};
    },
    async frozenGpu(ms) {
      if(!finished || !k.isPaused || !baselinePipelines)throw Error('Freeze and select a comparison pipeline first');
      const expected=baselinePipelines.selected, attributes=baselinePipelines.selectedAttributes;
      const attributeMode=baselinePipelines.reference==='attributes';
      const allowed=baselinePipelines.attributes;
      const attrMain=[allowed?.full,allowed?.quiet,allowed?.whole,allowed?.wholeQuiet].filter(Boolean);
      const attrInk=[allowed?.ink,allowed?.wholeInk].filter(Boolean);
      const oldMain=[core.opaqueSkinPipeline,core.opaqueSkinQuietPipeline,core.actorWholePipeline,core.actorWholeQuietPipeline];
      const oldInk=[core.opaqueSkinOutlinePipeline,core.actorWholeOutlinePipeline];
      let activeMain=0,activeInk=0,storageMain=0,storageInk=0,unknown=0;
      const encode=core.encodeDynamic;
      if(attributeMode)core.encodeDynamic=function(pass,b,...rest){
        if(!perf.active||!perf.current||!b.opaqueSkin||!b.skin||b.rigid||!b.meshId.startsWith('actor:'))return encode.call(this,pass,b,...rest);
        const set=pass.setPipeline, indexed=pass.drawIndexed;
        let pipeline,draw=0;
        pass.setPipeline=function(p){pipeline=p;return set.call(this,p);};
        pass.drawIndexed=function(...args){
          if(draw++===0){if(attrMain.includes(pipeline))activeMain++;else if(oldMain.includes(pipeline))storageMain++;else unknown++;}
          else {if(attrInk.includes(pipeline))activeInk++;else if(oldInk.includes(pipeline))storageInk++;else unknown++;}
          return indexed.apply(this,args);
        };
        try{return encode.call(this,pass,b,...rest);}
        finally{pass.setPipeline=set;pass.drawIndexed=indexed;}
      };
      const frame=core.drawFrame;
      core.drawFrame=function(...args){
        if(!perf.active||!perf.current)return frame.apply(this,args);
        const before=[activeMain,activeInk,storageMain,storageInk,unknown];
        const out=frame.apply(this,args);
        perf.current.comparePipelines=core.opaqueSkinPipeline===expected[0]&&core.opaqueSkinOutlinePipeline===expected[1]&&(!attributeMode||
          unknown===before[4]&&(attributes ? activeMain>before[0]&&activeInk>before[1]&&storageMain===before[2]&&storageInk===before[3]
            : activeMain===before[0]&&activeInk===before[1]&&storageMain>before[2]&&storageInk>before[3]));
        return out;
      };
      perf.begin();
      try {await new Promise(resolve=>setTimeout(resolve,ms));}
      finally {perf.end();core.drawFrame=frame;core.encodeDynamic=encode;}
      await device.queue.onSubmittedWorkDone();
      const {gpu,frames,errors,droppedGpu}=perf.snapshot();
      const ids=new Set(frames.map(f=>f.frameId));
      if(gpu.length<30 || errors.length || droppedGpu>0 || new Set(gpu.map(g=>g.frameId)).size!==gpu.length
        || frames.some(f=>f.tick!==k.tick || !f.visible || !f.focused || !f.comparePipelines) || gpu.length+1<frames.length
        || gpu.some(g=>!ids.has(g.frameId)||!['scene','vfx','post'].every(p=>Number.isFinite(g.passes[p]))))throw Error('Incomplete frozen GPU sample');
      return {gpu,errors,droppedGpu,frameCount:frames.length,tick:k.tick,...(attributeMode&&{attributeReceipts:{activeMain,activeInk,storageMain,storageInk,unknown}})};
    },
  };
  return meta;
}
