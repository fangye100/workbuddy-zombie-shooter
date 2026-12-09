import { Cdp, waitForEditorReady } from './editor-smoke-lib.mjs';
import { crowdPerformanceBootstrap, installCrowdPerformance, prepareCrowdCapacity, configureCrowdPopulation, driveCrowdGameplay } from './crowd-performance-page.mjs';
import { prepareTabletCrowd } from './tablet-crowd-page.mjs';
import { evaluateFloor2Traversal, installFloor2CrowdTraversal } from './floor2-crowd-traversal.mjs';
import { crowdCanvasCadence } from './crowd-canvas-cadence.mjs';
import { recordAndroidPresentation, readAndroidPresentation } from './android-present-capture.mjs';
import { recordCrowdIdInputs, measureCrowdSceneVisibility } from './crowd-scene-visibility.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
const [port, tabId, origin, directory, mode, counts, length='22'] = process.argv.slice(2);
const detailed=mode==='detail', duration=Number(length)*1000, requested=(counts??'').split(',').map(Number);
const visibility=mode==='visibility';
const trace=process.env.AETHER_CROWD_CHROME_TRACE==='1';
const omitCrowdDraw=process.env.AETHER_CROWD_DIAG_OMIT??'';
const compareSkin=process.env.AETHER_CROWD_SKIN_PARITY==='1';
const compareImpact=process.env.AETHER_CROWD_IMPACT_COMPARE==='1';
const flatDiagnostic=process.env.AETHER_CROWD_FLAT_DIAG==='1';
const compareQuiet=process.env.AETHER_CROWD_QUIET_COMPARE==='1';
const compareWhole=process.env.AETHER_CROWD_WHOLE_COMPARE==='1';
const compareAttributes=process.env.AETHER_CROWD_INSTANCE_COMPARE==='1';
const comparison=flatDiagnostic?'flat':compareAttributes?'attributes':compareWhole?'whole':compareQuiet?'quiet':compareImpact?'impact':compareSkin?'skin':'';
const fpsGate=process.env.AETHER_CROWD_MIN_FPS;
const openArena=process.env.AETHER_CROWD_TRAVERSAL==='open';
const traversal=process.env.AETHER_CROWD_TRAVERSAL==='1'||openArena;
const measurePresent=openArena && Number(fpsGate)>=90;
const adb=process.env.AETHER_CROWD_ADB, transport=process.env.AETHER_CROWD_TRANSPORT;
if (!/^[0-9]+$/.test(port) || !tabId || !directory || !['light','detail','visibility'].includes(mode)
  || !Number.isFinite(duration) || duration<5000 || duration>300000
  || requested.some(n=>!Number.isInteger(n)||n<1||n>1000) || !adb || !/^[0-9]+$/.test(transport)) {
  throw Error('Set AETHER_CROWD_ADB and AETHER_CROWD_TRANSPORT; run tablet-crowd.mjs <port> <tabId> <HTTPS origin> <out> <light|detail|visibility> <count[,count]> [seconds]');
}
if(visibility&&(!openArena||fpsGate||trace||comparison||omitCrowdDraw||process.env.AETHER_CROWD_EVIDENCE_SCREENSHOT))throw Error('实例像素读取须独立运行正式 V4 场景，不得计入帧率');
if(measurePresent&&(duration<90000||process.env.AETHER_CROWD_EVIDENCE_SCREENSHOT))throw Error('千人 90 FPS 验收至少需要连续 90 秒，截图须独立采集');
if(trace && (!detailed || duration>15000 || requested.length!==1)) throw Error('Chrome tracing requires one detail run, up to 15 seconds');
if(omitCrowdDraw && (!['main','ink','both'].includes(omitCrowdDraw) || !detailed || fpsGate || trace || process.env.AETHER_CROWD_EVIDENCE_SCREENSHOT)) throw Error('Omitting draws is a detailed GPU diagnostic only');
if(comparison && (omitCrowdDraw || trace || fpsGate || [compareSkin,compareImpact,compareQuiet,compareWhole,compareAttributes,flatDiagnostic].filter(Boolean).length!==1 || (!compareSkin&&!detailed))) throw Error('Shader comparison must run separately from performance gates');
if(flatDiagnostic&&process.env.AETHER_CROWD_EVIDENCE_SCREENSHOT)throw Error('Changed-shading diagnostic does not write acceptance screenshots');
if(traversal&&(requested.length!==1||requested[0]!==1000||comparison||omitCrowdDraw||process.env.AETHER_CROWD_LEGACY_CAPACITY))
  throw Error('Traversal requires the full original 1000 NPC render path');
if(fpsGate && (detailed || duration<30000 || !Number.isFinite(Number(fpsGate)) || Number(fpsGate)<60
    || requested.some(n=>n!==1000) || process.env.AETHER_CROWD_LEGACY_CAPACITY || process.env.AETHER_CROWD_POSES)) {
  throw Error('FPS gate requires original scene capacity, 1000 NPCs, at least 60 FPS and 30 seconds of light sampling');
}
const base=new URL(origin), scene=openArena?'assets/scenes/sandbox/crowd-open-1000.scene.json':'assets/scenes/act1/floor-2.scene.json', route=new URL(base);
if(base.protocol!=='https:'||base.pathname!=='/'||base.search||base.hash||base.username||base.password)throw Error('HTTPS origin required');
route.searchParams.set('scene',scene);
if(process.env.AETHER_CROWD_ACTOR_STREAMS==='split')route.searchParams.set('actorStreams','split');
const android=(...args)=>execFileSync(adb,['-t',transport,'shell',...args],{encoding:'utf8',timeout:5000});
if (android('getprop','ro.product.model').trim()!=='TB321FU') throw Error('unexpected Android device');
const display=()=>android('dumpsys','display').split(String.fromCharCode(10)).map(s=>s.trim()).find(s=>s.startsWith(measurePresent?'mActiveSfDisplayMode=':'mActiveModeId='));
const ep=(await(await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(t=>t.type==='page'&&t.id===tabId&&new URL(t.url).origin===base.origin);
if(!ep)throw Error('verified test tab unavailable');
const ws=new WebSocket(ep.webSocketDebuggerUrl);await new Promise((ok,fail)=>{ws.onopen=ok;ws.onerror=fail;});
const c=new Cdp(ws,undefined,{timeoutMs:100000,testAppUrl:base.href});
const code=(fn,...args)=>c.eval('('+fn.toString()+')('+args.map(a=>JSON.stringify(a)).join(',')+')');
const save=(name,d)=>writeFile(directory+'/'+name+'.json',JSON.stringify(d),{flag:'wx'});
async function stopTrace() {
  let timer, listener;
  try {
    const complete = new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 15000);
      listener = event => {
        const m = JSON.parse(event.data);
        if (m.method === 'Tracing.tracingComplete') resolve(m.params);
      };
      ws.addEventListener('message', listener);
    });
    await c.send('Tracing.end');
    const result = await complete;
    if (!result?.stream || result.dataLossOccurred) throw Error('Chrome trace unavailable or incomplete');
    const pieces = [];
    try {
      for (;;) {
        const { data, base64Encoded, eof } = await c.send('IO.read', { handle: result.stream, size: 262144 });
        pieces.push(Buffer.from(data, base64Encoded ? 'base64' : 'utf8'));
        if (eof) return Buffer.concat(pieces);
      }
    } finally { await c.send('IO.close', { handle: result.stream }); }
  } finally { clearTimeout(timer); ws.removeEventListener('message', listener); }
}
const thermal=()=>android('dumpsys','thermalservice').split(String.fromCharCode(10)).map(s=>s.trim()).filter(s=>s.startsWith('Thermal Status')||s.startsWith('Temperature{')&&(s.includes('mName=battery')||s.includes('mName=skin')));
const stats=values=>{const s=values.filter(Number.isFinite).sort((a,b)=>a-b),n=s.length;const q=p=>s[Math.ceil(p*n)-1];if(!n)return null;return {n,mean:s.reduce((a,b)=>a+b,0)/n,p50:q(.5),p95:q(.95),p99:q(.99),max:s.at(-1),gt25:s.filter(x=>x>25).length,ge50:s.filter(x=>x>=49.95).length};};
await mkdir(directory,{recursive:true});let token, runError;
try {
  await c.send('Page.enable');await c.send('Runtime.enable');await c.send('Page.bringToFront');
  // Separate capacity run without any GPU readbacks or deep CPU instrumentation.
  const paritySetup=comparison?`;(()=>{const perf=window.__crowdPerf, proto=GPUDevice.prototype, create=proto.createRenderPipeline;perf.skinDescriptors=new Map();proto.createRenderPipeline=function(d){if(d.label==='dynamic-opaque-skin'||d.label==='dynamic-outline-opaque-skin')perf.skinDescriptors.set(d.label,d);return create.call(this,d);};perf.restores.push(()=>{proto.createRenderPipeline=create;});})()`:'';
  const visibilitySetup=visibility?';('+recordCrowdIdInputs.toString()+')();':'';
  token=(await c.send('Page.addScriptToEvaluateOnNewDocument',{source:'('+crowdPerformanceBootstrap.toString()+')('+detailed+','+trace+','+Boolean(fpsGate)+')'+paritySetup+visibilitySetup})).identifier;
  const previous=await c.eval('performance.timeOrigin'), v=await c.send('Page.navigate',{url:route.href});if(v.errorText)throw Error(v.errorText);
  await waitForEditorReady(c,{timeout:85000,expectedScene:scene,afterTimeOrigin:previous});
  await code(installCrowdPerformance);
  await c.eval('Object.assign(window.__crowdPerf,{configure:('+configureCrowdPopulation.toString()+'),drive:('+driveCrowdGameplay.toString()+')});true');
  if(traversal)await code(installFloor2CrowdTraversal,openArena);
  const full=await c.send('Runtime.evaluate',{expression:'document.getElementById("center").requestFullscreen({navigationUI:"hide"})',userGesture:true,awaitPromise:true});
  if(full.exceptionDetails)throw Error(JSON.stringify(full.exceptionDetails));
  for(const [i,count] of requested.entries()) {
    const id=String(i+1).padStart(2,'0')+'-'+count, errorsAt=[c.exceptions.length,c.consoleErrors.length];
    let gate, captureError;
    try {
      const t0=thermal(), displayStart=display();
      if(process.env.AETHER_CROWD_LEGACY_CAPACITY)await code(prepareCrowdCapacity,count);
      const meta=await code(prepareTabletCrowd,count,detailed,process.env.AETHER_CROWD_POSES==='1',omitCrowdDraw,Boolean(fpsGate)||compareAttributes||traversal,openArena);console.log('starting',id,JSON.stringify(meta));
      if(visibility){
        const result=await code(measureCrowdSceneVisibility,[0,303,600,1323,2341,2700]);
        const cdp={exceptions:c.exceptions.slice(errorsAt[0]),consoleErrors:c.consoleErrors.slice(errorsAt[1])};
        await save(id+'-visibility',{meta,...result,cdp});
        if(cdp.exceptions.length||cdp.consoleErrors.length||result.rows.some(row=>row.visible<1000))throw Error('千人主面像素门禁未通过');
        continue;
      }
      if(!traversal){await c.eval('window.__tabletCrowd.start();true');await delay(5200);}
      if(trace) await c.send('Tracing.start',{transferMode:'ReturnAsStream',traceConfig:{includedCategories:['devtools.timeline','blink.user_timing','cc','gpu','viz','disabled-by-default-v8.cpu_profiler']}});
      let d, chromeTrace, androidTrace, present=null;
      const deviceTimeOrigin=measurePresent?await c.eval('performance.timeOrigin'):null;
      const finishPresent=measurePresent?recordAndroidPresentation(adb,transport,directory,id,duration):null;
      try {
        if(finishPresent)await delay(1200);
        await c.eval(traversal?'window.__tabletCrowd.begin();window.__tabletCrowd.start();true':'window.__tabletCrowd.begin();true');await delay(duration+(finishPresent?200:0));
        d=await c.eval('window.__tabletCrowd.finish()');
      } finally {
        if(finishPresent)androidTrace=await finishPresent();
        if(trace)chromeTrace=await stopTrace();
      }
      if(measurePresent)d.deviceTimeOrigin=deviceTimeOrigin;
      d.thermal={start:t0,end:thermal()};d.display={start:displayStart,end:display()};d.cdp={exceptions:c.exceptions.slice(errorsAt[0]),consoleErrors:c.consoleErrors.slice(errorsAt[1])};
      await save(id+'-raw',d);
      if(measurePresent){
        const f=d.sample.frames, startUnixMs=deviceTimeOrigin+f[0]?.canvasSubmittedAt, endUnixMs=deviceTimeOrigin+f.at(-1)?.canvasSubmittedAt;
        if(!Number.isFinite(startUnixMs)||!Number.isFinite(endUnixMs)||endUnixMs<=startUnixMs)throw Error('画布缺少实际首尾提交时刻');
        present=readAndroidPresentation(androidTrace,{startUnixMs,endUnixMs},process.env.AETHER_PERFETTO_PYTHON);
        await save(id+'-android.present',present);
      }
      if(chromeTrace) await writeFile(directory+'/'+id+'-chrome-trace.json',chromeTrace,{flag:'wx'});
      const f=d.sample.frames, interval=stats(f.map(x=>x.intervalMs)), sim={}, gpu={all:stats(d.sample.gpu.map(p=>p.totalMs))}, steps={};
      const frameIds=new Set(f.map(x=>x.frameId));
      const unmatchedGpu=d.sample.gpu.filter(x=>!frameIds.has(x.frameId)).length;
      for(const name of ['cpuMs','simulationAndPresentationMs','totalMs','gameplayStepMs','bridgeRefreshMs','renderCpuMs','moveNpcsMs','solverMs','contactsMs','actorMoveMs','aiCombatMs','enemyAttackMs','fireMs','combatProjectilesMs'])sim[name]=stats(f.map(x=>x[name]??0));
      for(const name of new Set(d.steps.flatMap(s=>Object.keys(s)).filter(k=>k.endsWith('Ms'))))steps[name]=stats(d.steps.map(x=>x[name]));
      for(const name of new Set(d.sample.gpu.flatMap(g=>Object.keys(g.passes))))gpu[name]=stats(d.sample.gpu.map(g=>g.passes[name]));
      const movingWindows=[];for(let start=f[0].now;start+5000<=f.at(-1).now;start+=5000){const x=f.filter(q=>q.now>=start&&q.now<start+5000);movingWindows.push(x.length/5);}
      const lastFrame=f.at(-1).now, sampledSpanMs=lastFrame-f[0].now;
      const finalWindowFps=f.filter(q=>q.now>lastFrame-5000&&q.now<=lastFrame).length/5;
      // The slowest sliding window can straddle the reporting buckets. Its
      // minimum occurs immediately after a frame exits (left-open window).
      let worstWindow=null;
      if(openArena&&sampledSpanMs>=5000){
        worstWindow={fps:finalWindowFps,startMs:sampledSpanMs-5000};
        let end=1;
        for(let start=0;start<f.length&&f[start].now+5000<=lastFrame;start++){
          while(end<f.length&&f[end].now<=f[start].now+5000)end++;
          const fps=(end-start-1)/5;
          if(fps<worstWindow.fps)worstWindow={fps,startMs:f[start].now-f[0].now};
        }
      }
      const movement=traversal?evaluateFloor2Traversal(d.sample.gameplay,f[0].now,lastFrame):null;
      const enough=n=>openArena?n>=count&&n<d.meta.capacity:n===count;
      const openingFaces=openArena?d.meta.actorMeshes.reduce((sum,m,i)=>sum+m.triangles*d.meta.population.counts[i],0):0;
      const fullGeometry=f.every(q=>enough(q.liveActor) && q.liveActor===q.runtimeNpc && q.proxy===0 && q.omittedTriangles===0
        && q.drawMismatch===false && q.outlinedTriangles===q.triangles && q.liveTriangles>=openingFaces);
      const gameplay=traversal?(({samples,...rest})=>rest)(d.sample.gameplay):d.sample.gameplay;
      const reported={count,mode,omitCrowdDraw,fps:1000/interval.mean,interval,movingWindows,finalWindowFps,sampledSpanMs,sim,steps,gpu,gameplay,full:d.fullscreen,raster:d.sample.raster,npc:d.sample.npc,
        actors:stats(f.map(q=>q.actor)),proxy:stats(f.map(q=>q.proxy)),liveActors:stats(f.map(q=>q.liveActor)),liveProxy:stats(f.map(q=>q.liveProxy)),deathTails:stats(f.map(q=>q.dead)),triangles:stats(f.map(q=>q.triangles)),outlinedTriangles:stats(f.map(q=>q.outlinedTriangles)),gpuDropped:d.sample.droppedGpu,
        omittedTriangles:stats(f.map(q=>q.omittedTriangles)),unmatchedGpu, chromeTrace:trace, activeTickRate:(d.sample.tick-d.sample.startTick)/(d.sample.elapsedMs/1000),long:d.long.length,thermal:d.thermal,display:d.display,cdp:d.cdp, nav:d.navigation.crowd};
      const coverage=d.coverage??null;
      await save(id+'-summary',{...reported,fullGeometry,movement,coverage,worstWindow,entries:d.entries??null,waves:d.waves??null,
        liveTriangles:stats(f.map(q=>q.liveTriangles))});
      if(comparison){
        const select=(reference,pixels=false,negative=false,active=false)=>c.eval('window.__tabletCrowd.referenceSkin('+[reference,JSON.stringify(comparison),pixels,negative,active].join(',')+')');
        const states=[], shots=[];
        for(const reference of [false,true,false]){
          states.push(await select(reference,true));
          if(!flatDiagnostic)shots.push((await c.send('Page.captureScreenshot',{format:'png',fromSurface:true})).data);
        }
        const names=['optimized','reference','repeat'];
        for(let i=0;i<shots.length;i++)await writeFile(directory+'/'+id+'-'+names[i]+'.png',Buffer.from(shots[i],'base64'),{flag:'wx'});
        const negative=await select(false,true,true);
        const same=states.every(s=>s.hash && s.hash===states[0].hash), frozen=[...states,negative].every(s=>JSON.stringify(s.state)===JSON.stringify(states[0].state));
        const negativeDetected=Boolean(negative.hash && negative.hash!==states[0].hash);
        const currentErrors={exceptions:c.exceptions.slice(errorsAt[0]),consoleErrors:c.consoleErrors.slice(errorsAt[1])};
        const baselineRepeat=Boolean(states[0].hash&&states[0].hash===states[2].hash);
        await save(id+(flatDiagnostic?'-changed-shading':'-parity'),{same,frozen,negativeDetected,baselineRepeat,states,negative,compositorPngEqual:shots.length?shots.every(s=>s===shots[0]):null,currentErrors});
        if(same===flatDiagnostic||!baselineRepeat||!frozen||!negativeDetected||Object.values(currentErrors).some(a=>a.length))throw Error('Unexpected frozen render result; inspect texture hashes, draw receipts and GPU errors');
        if(compareWhole&&(!states[0].receipt.copiedWhole||states[1].receipt.copiedWhole!==0||!states[2].receipt.copiedWhole))throw Error('Whole-actor specialization missing from compared frames');
        if(compareQuiet){
          if(!states[0].receipt.copiedQuiet||!states[2].receipt.copiedQuiet)throw Error('Quiet surface draw missing in compared frame');
          const active=[await select(false,true,false,true),await select(true,true,false,true)];
          await save(id+'-surface-active-parity',active);
          if(!active[0].hash||active[0].hash!==active[1].hash||active[0].hash===states[0].hash||active.some(s=>s.receipt.copiedQuiet!==0||JSON.stringify(s.state)!==JSON.stringify(states[0].state)))throw Error('Active effects did not use the full surface draw');
        }
        if(compareAttributes){
          if(!states[0].receipt.copiedAttributes||states[1].receipt.copiedAttributes!==0||!states[2].receipt.copiedAttributes)throw Error('Instance attribute specialization missing from compared frames');
          const effect=[await select(false,true,false,true),await select(true,true,false,true)];
          await save(id+'-attribute-active-parity',effect);
          if(!effect[0].hash||effect[0].hash!==effect[1].hash||effect[0].hash===states[0].hash||!effect[0].receipt.copiedAttributes||effect[1].receipt.copiedAttributes!==0)throw Error('Active effects differ or path not submitted');
        }
        if(compareImpact||compareQuiet||compareWhole||compareAttributes||flatDiagnostic){
          const paired=[];
          for(const reference of [true,false,false,true]){
            const state=await select(reference);
            const result=await c.eval('window.__tabletCrowd.frozenGpu(3200)');
            if(result.tick!==states[0].state.tick||JSON.stringify(state.state)!==JSON.stringify(states[0].state))throw Error('Frozen GPU comparison state changed');
            paired.push({reference,state,...result,total:stats(result.gpu.map(f=>f.totalMs)),scene:stats(result.gpu.map(f=>f.passes.scene))});
          }
          await save(id+'-'+comparison+'-abba',paired);
        }
      }
      if(process.env.AETHER_CROWD_EVIDENCE_SCREENSHOT){
        const {data}=await c.send('Page.captureScreenshot',{format:'png',fromSurface:true});
        await writeFile(directory+'/'+id+'-fullscreen.png',Buffer.from(data,'base64'),{flag:'wx'});
      }
      console.log(id,JSON.stringify({fps:reported.fps,frame:interval,actor:reported.actors?.p50,proxy:reported.proxy?.max,gpu:gpu.all?.p95,sim:sim.simulationAndPresentationMs.p95,solver:steps.solverMs?.p95,contacts:steps.contactsMs?.p95,combat:steps.aiCombatMs?.p95,gameplay,dropped:reported.gpuDropped,details:d.cdp}));
      const native = !process.env.AETHER_CROWD_LEGACY_CAPACITY;
      const originalAssets = [
        ['E01_Shambler_900_animation_ready.glb',3000], ['E02_Lunger_1100_animation_ready.glb',3300],
        ['E03_Spitter_1200_animation_ready.glb',3600], ['E04_Bulwark_1600_animation_ready.glb',4800],
      ];
      const wrongAssets = native && (d.meta.capacity!==1024 || d.meta.actorMeshes.some((m,i)=>
        !m.path?.endsWith('/'+originalAssets[i][0]) || m.triangles!==originalAssets[i][1] || m.joints!==28));
      const invalid = unmatchedGpu || frameIds.size!==f.length || d.display.start!==d.display.end || d.fullscreen!=='center' || d.sample.raster.join()!=='1280,800'
        || f.some(q=>!q.focused||!q.visible||q.full!==true||q.drawMismatch!==false||!enough(q.liveActor+q.liveProxy)||q.proxy>1||(!omitCrowdDraw&&q.outlinedTriangles!==q.triangles))
        || d.sample.startNpc!==count||!enough(d.sample.npc)||d.sample.outcome!=='running'||!d.sample.gameplay?.shots
        || !enough(d.sample.gameplay.minNpc)||!enough(d.sample.gameplay.maxNpc)||d.sample.errors.length||d.cdp.exceptions.length||d.cdp.consoleErrors.length||(detailed&&!gpu.all);
      if(wrongAssets||invalid)throw Error(id+' failed capture checks');
      if(traversal&&!fullGeometry)throw Error(id+' traversal did not submit the full original meshes');
      if(openArena&&(!coverage||coverage.length<2||coverage[0].tick!==0||coverage[0].onScreen!==count
        ||coverage[0].cells.some(n=>n===0)||coverage.some(c=>c.targeting!==c.total)
        ||coverage.slice(1).some(c=>c.moved===0)||d.waves.length<2||new Set(d.entries.filter(e=>e.entered).map(e=>e.source.split('_')[3])).size<2))
        throw Error(id+' open arena did not demonstrate full opening coverage, global pursuit and offscreen entry');
      if(omitCrowdDraw && !f.every(q=>q.omittedTriangles>0))throw Error(id+' requested isolation had no effect');
      // This dense, spawn-around-player fixture measures sustained load; it is
      // not evidence of traversal while fighting through the warehouse.
      if(fpsGate) {
        const threshold=Number(fpsGate);
        const canvas=crowdCanvasCadence(f);
        const canvasPassed=!canvas.invalid&&!canvas.missing&&!canvas.duplicate&&canvas.spanMs>=duration-100&&canvas.fps!==null&&
          canvas.fps>=threshold&&canvas.slowestWindowFps!==null&&canvas.slowestWindowFps>=threshold;
        const physicalHz=measurePresent?Number(/vsyncRate=([0-9.]+)/.exec(d.display.start??'')?.[1]):null;
        const presentationPassed=!measurePresent||(physicalHz>=threshold-.01&&present.durationMs>=duration&&present.fps>=threshold&&present.slowestWindowFps>=threshold);
        const passed=presentationPassed && d.fracture===null && (!traversal||movement.passed) && movingWindows.length>0 && d.sample.elapsedMs>=duration && sampledSpanMs>=duration-100
          && fullGeometry && canvasPassed
          && reported.fps>=threshold && finalWindowFps>=threshold && movingWindows.every(fps=>fps>=threshold)
          && (!openArena||worstWindow!==null&&worstWindow.fps>=threshold);
        const fracturePreloadError=d.fracture===null||typeof d.fracture==='string'&&d.fracture.trim()?d.fracture:'碎裂组合预载诊断缺失或格式非法';
        gate={passed,threshold,elapsedMs:d.sample.elapsedMs,sampledSpanMs,finalWindowFps,movingWindows,worstWindow,fracturePreloadError,fullGeometry,movement,canvas,canvasPassed,...(measurePresent&&{physicalHz,present,presentationPassed})};
      }
    } catch(error) { captureError=error; throw error; }
    finally {
      try {
        const done=await c.eval('(async()=>{const e=window.__editor,k=e.playCtl;if(k.isPlaying)document.getElementById("btn-stop").click();await e.renderer.device.queue.onSubmittedWorkDone();return {state:k.state,ledger:k.ledger,hook:!!window.__tabletCrowd,clearView:!!document.getElementById("tablet-crowd-clear-view")};})()');
        await save(id+'-cleanup',done);if(done.state!=='stopped'||done.ledger.pending||done.ledger.disposed!==done.ledger.registered||done.hook||done.clearView)throw Error('cleanup not complete');
      } catch(error) {
        if(captureError)throw new AggregateError([captureError,error],id+' capture and Stop failed');
        throw error;
      }
    }
    if(gate){await save(id+'-gate',gate);if(!gate.passed)throw Error(id+' FPS/full-mesh gate failed');}
    await delay(1700);
  }
}catch(error){runError=error;throw error;}
finally{
  const errors=[];
  try { if(token)await c.send('Page.removeScriptToEvaluateOnNewDocument',{identifier:token}); }catch(error){errors.push(error);}
  try { await c.eval('window.__crowdPerf?.dispose?.()'); }catch(error){errors.push(error);}
  try { await c.eval('document.fullscreenElement?.id==="center" ? document.exitFullscreen() : undefined'); }catch(error){errors.push(error);}
  finally{ws.close()}
  if(errors.length){
    if(runError)errors.unshift(runError);
    throw errors.length===1?errors[0]:new AggregateError(errors,'Tablet crowd verification or cleanup failed');
  }
}
