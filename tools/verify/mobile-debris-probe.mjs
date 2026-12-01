/** Headed 硬件 GPU：用移动 UA 走正式 Play 入口，核对物理烘焙动作与资源生命周期。 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createRecorder, makeArgParser, waitFor} from './editor-smoke-lib.mjs';
import {runGameProbe, playPaused, stopProbe, navigateProbeScene} from './game-probe-lib.mjs';

const {arg,has}=makeArgParser(process.argv);
const {results,check,summary}=createRecorder();
const outDir=path.resolve(arg('out','.workbuddy/tmp/mobile-debris'));
const scene='assets/scenes/sandbox/fracture-wu06.scene.json';
const assetPath='assets/fracture/p01-barrel/mobile-debris.glb';
const bounds=arg('display-bounds','').split(',').map(Number);
if(!has('headed')||bounds.length!==4||bounds.some(n=>!Number.isFinite(n))||!arg('window-position','')) {
  throw new Error('使用 --headed --window-position x,y --display-bounds x,y,width,height（实测 DISPLAY1）');
}

async function shot(cdp,name) {
  await cdp.eval('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
  const s=await cdp.send('Page.captureScreenshot',{format:'png'});
  fs.writeFileSync(path.join(outDir,name+'.png'),Buffer.from(s.data,'base64'));
}

// 在页面直接按正式 draw 的索引区间和传给 shader 的列主序变换复算。不能把共享数组中未绘制的其他碎片算进来。
function installMeshOracle() {
  const e=window.__editor,c=e.playCtl;
  function worldBounds(vertices,indices,ranges,m) {
    const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
    let count=0;
    for(const [start,length] of ranges) for(let i=start;i<start+length;i++) {
      const j=indices[i]*15, x=vertices[j],y=vertices[j+1],z=vertices[j+2];
      for(let a=0;a<3;a++) {
        const v=m[a]*x+m[a+4]*y+m[a+8]*z+m[a+12];
        min[a]=Math.min(min[a],v);max[a]=Math.max(max[a],v);
      }
      count++;
    }
    return {min,max,count};
  }
  window.__mobileDebrisOracle={
    object(id) {
      const o=e.renderer.state.objects[e.renderer.findObjectIndexByNodeId(id)];
      const m=[...o.modelMatrix],ranges=o.subMeshes.filter(s=>s.visible).map(s=>[s.indexStart,s.indexCount]);
      return {id,visible:o.visible,path:o.loadedAssetPath??null,m,...worldBounds(o.mesh.vertices,o.mesh.indices,ranges,m)};
    },
    chunks() {
      return c.fractureBatches.map(b=>{
        if(b.count!==1||!b.rigid)throw new Error('预期每块恰好一个刚体实例');
        const m=[...b.rigid.slice(0,12),...b.instances.slice(0,3),1];
        return {id:b.meshId,m,...worldBounds(b.vertices,b.indices,[[b.indexStart??0,b.indexCount??b.indices.length]],m)};
      });
    },
    camera(){return {target:[...e.camera.target],distance:e.camera.distance,yaw:e.camera.yaw,elevation:e.params.cameraElevation};},
  };
}

const result=await runGameProbe({name:'mobile-debris',outDir,scene,results,check,summary,
  port:5100,cdpPort:Number(arg('cdp',9493)),headed:true,windowSize:'1280,800',windowPosition:arg('window-position',null),
  chromePath:arg('chrome','C:/Program Files/Google/Chrome/Application/chrome.exe'),url:arg('url',null),
  async beforeNavigation(cdp) {
    const win=await cdp.send('Browser.getWindowForTarget');
    const {bounds:b}=await cdp.send('Browser.getWindowBounds',{windowId:win.windowId});
    const [x,y,w,h]=bounds;
    if(!(b.left>=x&&b.top>=y&&b.left+b.width<=x+w&&b.top+b.height<=y+h)) throw new Error('Chrome 不在 DISPLAY1：'+JSON.stringify(b));
    check('验证窗口完全位于 DISPLAY1',true,JSON.stringify(b));
    await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:'performance.setResourceTimingBufferSize(5000);'});
    await cdp.send('Emulation.setUserAgentOverride',{userAgent:'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',platform:'Android'});
  },
},async({cdp,details,url})=>{
  await cdp.eval('(()=>{const io=window.__editor.playCtl.fractureIO,read=io.readBinary.bind(io);window.__debrisRead=read;io.readBinary=async(p,s)=>{if(p.endsWith("/mobile-debris.glb"))await new Promise(r=>{window.__releaseDebris=r;});return read(p,s);};})()');
  await playPaused(cdp);
  const gated=await cdp.eval('(()=>{const c=window.__editor.playCtl,r=c.session.runtime;r.setAim(0,0);r.setFire(true);for(let i=0;i<60;i++)c.step();const stepDisabled=document.querySelector("#btn-step").disabled;c.resume();for(let i=0;i<60;i++)c.update(1/30);c.pause();r.setFire(false);return {tick:c.tick,stepDisabled,preparing:c.preparingMobileDebris,barrel:r.destructibleSnapshot().find(s=>s.nodeId==="nd_fr_barrel")};})()');
  check('冷启动资源挂起时，真实开火输入未推进或损伤油桶',gated.preparing&&gated.stepDisabled&&gated.tick===0&&gated.barrel?.hp===40,JSON.stringify(gated));
  const release=await waitFor(()=>cdp.eval('typeof window.__releaseDebris==="function"'),{timeout:3000,label:'挂起的预载请求'});
  if(!release)throw new Error('未观察到预载请求');
  await cdp.eval('(()=>{window.__releaseDebris();window.__editor.playCtl.fractureIO.readBinary=window.__debrisRead;})()');
  const ready=await waitFor(()=>cdp.eval("(()=>{const e=window.__editor,c=e.playCtl;return c.mobileDebrisStats?.ready===1&&{stats:c.mobileDebrisStats,backend:c.fracture,ids:[...e.renderer.core.dynamicMeshes.keys()],shown:c.fractureBatches.length};})()"),{label:'废片上传'});
  check('Android UA 预载三个碎片和尚不可见，无实时后端',!!ready&&ready.backend===null&&ready.shown===0&&ready.ids.filter(x=>x.includes('mobile-debris.glb')).length===3,JSON.stringify(ready));
  if(!ready)throw new Error('移动资产未就绪');
  await cdp.eval('('+installMeshOracle.toString()+')()');
  await cdp.eval('(()=>{document.querySelector("#btn-observation-camera").click();const e=window.__editor;e.camera.target=[0,1.05,0];e.camera.distance=5.6;e.camera.yaw=.55;e.params.cameraElevation=36;document.querySelector(".game-hud")?.style.setProperty("display","none","important");})()');
  // 每步都真正提交一帧。保留击破前最后一个可见 tick 的 PNG，再在击破 tick 等第一批 GPU 绘制回执后截图。
  const frameStep=async()=>cdp.eval('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  const id='nd_fr_barrel';
  let prior=null, before=null, state=null, shots=0;
  for(let i=0;i<120;i++) {
    await frameStep();
    prior=await cdp.eval('(()=>{const o=window.__mobileDebrisOracle;return {tick:window.__editor.playCtl.tick,barrel:o.object("nd_fr_barrel"),support:o.object("nd_fr_ground"),camera:o.camera()};})()');
    before=await cdp.send('Page.captureScreenshot',{format:'png'});
    state=await cdp.eval('(()=>{const e=window.__editor,c=e.playCtl,r=c.session.runtime,o=window.__mobileDebrisOracle;'+
      'r.setAim(0,0);r.setFire(true);c.step();const barrel=r.destructibleSnapshot().find(s=>s.nodeId==="nd_fr_barrel");if(barrel.broken)r.setFire(false);'+
      'return {tick:c.tick,shot:!!r.lastShot,barrel,chunks:o.chunks(),shown:o.object("nd_fr_barrel").visible,camera:o.camera(),'+
      'collision:r.collisionSnapshot(),error:c.destructibleError,stats:c.mobileDebrisStats,tri:c.fractureRenderStats.triangles, ' +
      'resources:barrel.broken?performance.getEntriesByType("resource").map(e=>decodeURIComponent(e.name)).filter(n=>n.includes("assets/fracture/")||n.includes("dimforge")||n.endsWith(".wasm")):[]};})()');
    if(state.shot)shots++;
    if(state.barrel.broken)break;
  }
  if(!state?.barrel.broken)throw new Error('真实开火未击破 '+id);
  fs.writeFileSync(path.join(outDir,'before.png'),Buffer.from(before.data,'base64'));
  details.firstBreak=state;
  check('正式武器击破当帧隐藏完整桶并播出三块动画网格',shots>0&&!state.shown&&state.chunks.length===3&&state.tri===180&&state.stats.active===1&&state.error===null,JSON.stringify({barrel:state.barrel,shown:state.shown,error:state.error}));
  check('破坏移除原碰撞和导航阻挡，保留邻墙',!state.collision.solids.includes('nd_fr_barrel')&&!state.collision.dynamicObstacles.includes('nd_fr_barrel')&&state.collision.solids.includes('nd_w6_wall_l'));
  const tolerance=.02;
  const verticalDeltas=state.chunks.map(b=>[b.min[1]-prior.barrel.min[1],b.max[1]-prior.barrel.max[1]]);
  details.transition={lastIntact:prior,firstDebris:{tick:state.tick,camera:state.camera,chunks:state.chunks},verticalDeltas,tolerance};
  check('相邻固定步、同机位：三块首帧各自上下界与完整桶对齐',prior.barrel.visible&&prior.barrel.path?.endsWith('/P-01_baked.glb')&&state.tick===prior.tick+1&&JSON.stringify(state.camera)===JSON.stringify(prior.camera)&&verticalDeltas.length===3&&verticalDeltas.every(pair=>pair.every(v=>Math.abs(v)<=tolerance)),JSON.stringify({before:[prior.barrel.min[1],prior.barrel.max[1]],after:state.chunks.map(b=>[b.min[1],b.max[1]]),verticalDeltas,tolerance}));
  check('手机只读烘焙 GLB，未加载 Rapier WASM 或桌面碎块',state.resources.some(n=>n.endsWith('/mobile-debris.glb'))&&!state.resources.some(n=>/chunk-.*glb|dimforge|[.]wasm/i.test(n)),JSON.stringify(state.resources));
  const drawn=await waitFor(()=>cdp.eval("(()=>{const c=window.__editor.playCtl;return window.__editor.renderer.core.dynamicBatchState(c.fractureBatches)==='ready';})()"),{label:'首帧原 GPU 绘制回执'});
  check('实际 GPU 绘制废片',drawn);
  await shot(cdp,'animation-start');
  await cdp.eval('(()=>{const e=window.__editor,c=e.playCtl,slots=e.renderer.core.dynamicOwnedInstSlots,key=c.fractureBatches[0].meshId;const old=slots.get(key);if(!old)throw new Error("无预建实例槽");slots.delete(key);window.__restoreDebrisSlot=()=>slots.set(key,old);})()');
  const diagnostic=await waitFor(()=>cdp.eval('document.querySelector(".scene-status").textContent.includes("移动废片绘制失败")'),{label:'顶栏显示废片绘制故障'});
  check('GPU 批次失败显示顶栏诊断',diagnostic);
  await cdp.eval('window.__restoreDebrisSlot()');
  const recovered=await waitFor(()=>cdp.eval('window.__editor.playCtl.destructibleError===null&&!document.querySelector(".scene-status").textContent.includes("移动废片绘制失败")'),{label:'正常 GPU 帧清除顶栏诊断'});
  check('原绘制恢复后清除顶栏失败诊断',recovered);
  const frames=[];
  for(const [name,steps] of [['airborne',6],['landing',13],['bounce',2],['settled',117]]) {
    const frame=await cdp.eval('(()=>{const c=window.__editor.playCtl;for(let i=0;i<'+steps+';i++)c.step();return {tick:c.tick,chunks:window.__mobileDebrisOracle.chunks()};})()');
    frames.push(frame);await shot(cdp,name);
  }
  details.animation=frames;
  const [air,land,bounce,last]=frames.map(p=>p.chunks[0]);
  const supportY=prior.support.max[1];
  const settledDeltas=frames[3].chunks.map(b=>b.min[1]-supportY);
  details.settled={supportY,settledDeltas,tolerance};
  const airCenter=(air.min[1]+air.max[1])/2,first=state.chunks[0];
  check('固定步采样：可见上抛、翻滚、接触后反弹',airCenter>(first.min[1]+first.max[1])/2+.15&&Math.abs(air.m[1])>.2&&Math.abs(land.min[1]-supportY)<=tolerance&&bounce.min[1]>land.min[1]+.04&&last.min[1]<bounce.min[1],JSON.stringify({airCenter,supportY,landing:land.min[1],bounce:bounce.min[1],final:last.min[1]}));
  check('停稳后每块实际网格贴在场景支撑面',prior.support.visible&&settledDeltas.length===3&&settledDeltas.every(v=>Math.abs(v)<=tolerance),JSON.stringify(details.settled));
  const unchanged=await cdp.eval('(()=>{const c=window.__editor.playCtl,b=c.fractureBatches[0];c.update(1);for(let i=0;i<8;i++)c.step();return c.fractureBatches[0]===b;})()');
  check('播完保持落点，后续固定步不再重新装配',unchanged);
  const paletteSafe=await cdp.eval('(()=>{const e=window.__editor,c=e.playCtl,core=e.renderer.core,key=c.fractureBatches[0].meshId,before=core.dynamicOwnedInstSlots.get(key)?.[0];const palette=e.actorLib.buildPalette();core.setDynamicPalette(palette);return !!before&&core.dynamicOwnedInstSlots.get(key)?.[0]===before&&core.dynamicMaterials.has(key+":solid");})()');
  check('角色调色板更新不会清除预建的静态废片资源',paletteSafe);
  const reset=await cdp.eval('(()=>{const e=window.__editor,c=e.playCtl;c.reset();return {stats:c.mobileDebrisStats,b:c.fractureBatches.length,visible:e.renderer.state.objects[e.renderer.findObjectIndexByNodeId("nd_fr_barrel")].visible};})()');
  check('Reset 恢复完整桶、清空废片并复用预载',reset.visible&&reset.b===0&&reset.stats.ready===1&&reset.stats.active===0,JSON.stringify(reset));
  await stopProbe(cdp,check);
  check('Stop 后预载 GPU 网格确实释放',await cdp.eval('window.__editor.renderer.core.dynamicMeshes.size===0'));

  await cdp.eval('(()=>{const core=window.__editor.renderer.core,preload=core.preloadStaticDynamicBatch;core.preloadStaticDynamicBatch=function(b,n){'+
    'const d=this.device,pop=d.popErrorScope;let calls=0;d.popErrorScope=function(){const result=pop.call(this);return ++calls===2?result.then(e=>e??new GPUOutOfMemoryError("probe asynchronous debris OOM")):result;};'+
    'try{return preload.call(this,b,n);}finally{d.popErrorScope=pop;core.preloadStaticDynamicBatch=preload;}};})()');
  await playPaused(cdp);
  const failed=await waitFor(()=>cdp.eval('(()=>{const e=window.__editor,c=e.playCtl;return !c.preparingMobileDebris&&e.renderer.core.dynamicError?.includes("probe asynchronous debris OOM");})()'),{label:'异步首绘分配失败'});
  if(!failed)throw new Error('未观察到预载错误域回执');
  const localError=await cdp.eval('(()=>{const e=window.__editor,c=e.playCtl,r=c.session.runtime;r.damageSceneObject("nd_fr_barrel",40,undefined,"direct");c.step();return {broken:r.destructibleSnapshot()[0].broken,batches:c.fractureBatches.length,error:c.destructibleError,ready:c.mobileDebrisStats.ready};})()');
  check('首次绘制前异步 OOM 走局部诊断，玩法继续，无无效废片批次',localError.broken&&localError.batches===0&&localError.ready===0&&localError.error.includes('probe asynchronous debris OOM'),JSON.stringify(localError));
  check('异步 OOM 收回废片网格、材质和实例，无残留分配',await cdp.eval('(()=>{const k=window.__editor.renderer.core,match=n=>n.includes("mobile-debris.glb");return ![...k.dynamicMeshes.keys(),...k.dynamicMaterials.keys(),...k.dynamicOwnedInstSlots.keys()].some(match);})()'));
  await stopProbe(cdp,check);

  await navigateProbeScene(cdp,url,'assets/scenes/sandbox/fracture-wu07.scene.json');
  await playPaused(cdp);
  const spawned=await cdp.eval('(()=>{const e=window.__editor,c=e.playCtl,r=c.session.runtime;let v;for(let i=0;i<150&&!v;i++){c.step();v=r.view().find(x=>x.characterId==="E-04");}return v?.id??null;})()');
  if(spawned===null)throw new Error('E-04 未生成');
  const actorReady=await waitFor(()=>cdp.eval('(()=>{const e=window.__editor;return (e.bridge.batches()??[]).some(b=>b.meshId.includes("E-04"));})()'),{label:'E-04 真角色就绪'});
  if(!actorReady)throw new Error('E-04 真角色未就绪');
  const npc=await cdp.eval('(()=>{const e=window.__editor,c=e.playCtl,r=c.session.runtime;const v=r.view().find(x=>x.characterId==="E-04");if(!v)return null;'+
    'r.applyDamage(v.id,99999,r.playerEntityId,{weaponId:"pistol"});c.step();const death=r.combatEvents.find(x=>x.type==="kill");'+
    'return {killed:!!death,backend:c.fracture,batches:c.fractureBatches.length,normal:(e.bridge.batches()??[]).some(b=>b.meshId.includes("E-04")),stats:c.mobileDebrisStats};})()');
  details.npc=npc;
  check('已配置碎裂的 E-04 在手机保留普通死亡渲染且不生成碎片',npc?.killed&&npc.normal&&npc.backend===null&&npc.batches===0,JSON.stringify(npc));
  await stopProbe(cdp,check);

  await cdp.send('Emulation.setUserAgentOverride',{userAgent:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',platform:'Windows'});
  await navigateProbeScene(cdp,url,scene);
  await cdp.eval('(()=>{const p=document.querySelector("#fracture-panel");p.open=true;const nodes=p.querySelector("[aria-label=碎裂作者节点]");nodes.value="nd_fr_barrel";nodes.dispatchEvent(new Event("change"));const b=t=>[...p.querySelectorAll("button")].find(x=>x.textContent===t);b("打开碎裂资源").click();})()');
  const opened=await waitFor(()=>cdp.eval('document.querySelector("#fracture-panel [role=status]").textContent.includes("已打开正式碎裂资产")'),{label:'打开正式油桶配方'});
  if(!opened)throw new Error('碎裂编辑器未打开油桶配方');
  await cdp.eval('[...document.querySelectorAll("#fracture-panel button")].find(x=>x.textContent==="开始/重播碎裂预览").click()');
  const canExport=await waitFor(()=>cdp.eval('[...document.querySelectorAll("#fracture-panel button")].some(x=>x.textContent==="模拟并导出手机爆炸动画 GLB"&&!x.disabled)'),{label:'碎裂物理预览可烘焙'});
  if(!canExport)throw new Error('碎裂预览未就绪');
  const exported=await cdp.eval('(()=>{const p=document.querySelector("#fracture-panel"),make=URL.createObjectURL;return new Promise((resolve,reject)=>{const deadline=setTimeout(()=>{URL.createObjectURL=make;reject(new Error("烘焙导出超时："+p.querySelector("[role=status]").textContent));},6000);URL.createObjectURL=blob=>{if(blob.type==="model/gltf-binary"){URL.createObjectURL=make;clearTimeout(deadline);const read=new FileReader();read.onload=()=>resolve(read.result);read.onerror=reject;read.readAsDataURL(blob);return "#mobile-bake-probe";}return make.call(URL,blob);};[...p.querySelectorAll("button")].find(x=>x.textContent==="模拟并导出手机爆炸动画 GLB").click();});})()');
  const file=Buffer.from(exported.split(',')[1],'base64');
  const baseline=fs.readFileSync(assetPath);
  check('碎裂编辑器按钮运行实际物理烘焙并导出与正式资产相同的 GLB',file.equals(baseline),JSON.stringify({bytes:file.length,sha256:createHash('sha256').update(file).digest('hex')}));
  await cdp.eval('[...document.querySelectorAll("#fracture-panel button")].find(x=>x.textContent==="停止碎裂预览").click()');
});
process.exitCode=result;
