export async function prepareTabletCrowd(count, detailed) {
  const e = window.__editor, k = e.playCtl, perf = window.__crowdPerf, device = e.renderer.device;
  const { vendor, architecture, isFallbackAdapter } = device.adapterInfo;
  if (!isSecureContext || !/Android/.test(navigator.userAgent) || vendor !== 'qualcomm' || isFallbackAdapter !== false || document.fullscreenElement?.id !== 'center') throw Error('expected full-screen Android hardware');
  if (detailed && !device.features.has('timestamp-query')) throw Error('actual GPU device does not expose timestamp-query');
  document.getElementById('btn-play').click();
  if (!k.isPlaying) throw Error(k.error || 'Play failed');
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
  const population = perf.configure(count);
  e.bridge.notifyActorsChanged();
  const restores = [], stepRows = [], meta = { count, detailed, vendor, architecture, isFallbackAdapter, population, actorMeshes, seed:k.session.seed,
    dpr:devicePixelRatio, screen:[screen.width,screen.height], viewport:[innerWidth,innerHeight], fixedStep:r.fixedStep, capacity:r.table.capacity,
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
  let receipt;
  core.drawDynamicBatches=function(...args) {
    if(!tracking || !perf.current) return draw.apply(this,args);
    const slots=new Map([...e.bridge.slots.values()].map(slot=>[slot.meshId,slot]));
    receipt={slots,actor:0,proxy:0,liveActor:0,liveProxy:0,dead:0,triangles:0,outlinedTriangles:0,drawMismatch:false};
    try {return draw.apply(this,args);}
    finally {
      const {slots:_,...counts}=receipt;receipt=undefined;
      Object.assign(perf.current,{...counts,full:document.fullscreenElement?.id==='center'});
    }
  };
  core.encodeDynamic=function(pass,b,...rest) {
    const slot=receipt?.slots.get(b.meshId);
    if(!slot) return encode.call(this,pass,b,...rest);
    const indexed=pass.drawIndexed,commands=[];
    pass.drawIndexed=function(indexCount,instanceCount,...offsets) {
      const value=indexed.call(this,indexCount,instanceCount,...offsets);
      commands.push([indexCount,instanceCount,offsets[0]??0]);
      return value;
    };
    let draws;
    try {draws=encode.call(this,pass,b,...rest);}
    finally {delete pass.drawIndexed;}
    const [main,ink]=commands;
    if(draws!==2 || commands.length!==2 || !main || !ink || ink.some((n,i)=>n!==main[i])
      || main[1]!==slot.count || main[0]!==b.indices.length || main[2]!==0) receipt.drawMismatch=true;
    if(main) {
      const [,count]=main,liveKey=slot.actor?'liveActor':'liveProxy';
      receipt[slot.actor?'actor':'proxy']+=count;
      for(let i=0;i<count;i++) {
        const entity=slot.entities[i];
        if(entity?.kind==='npc') {if(entity.alive) receipt[liveKey]++;else receipt.dead++;}
      }
      receipt.triangles+=main[0]*count/3;
    }
    if(ink) receipt.outlinedTriangles+=ink[0]*ink[1]/3;
    return draws;
  };
  k.session.registerResource('tablet-crowd-probe',()=>{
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
      captured={meta,sample:perf.snapshot(),steps:stepRows,long:long.filter(f=>f[0]>=perf.start&&f[0]<end),playerBefore,playerAfter:r.player(),
        navigation:nav.snapshot(), diagnostics:k.runtimeDiagnostics, fracture:k.fractureVfxError, fullscreen:document.fullscreenElement?.id};
      finished=true; return captured;
    },
  };
  return meta;
}
