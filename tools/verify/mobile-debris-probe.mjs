/** Headed 硬件 GPU：用移动 UA 走正式 Play 入口，核对物理烘焙动作与资源生命周期。 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readAccessor,readGlb} from '../fracture/glb-io.mjs';
import {createRecorder, makeArgParser, waitFor} from './editor-smoke-lib.mjs';
import {runGameProbe, playPaused, stopProbe, navigateProbeScene} from './game-probe-lib.mjs';

const {arg,has}=makeArgParser(process.argv);
const {results,check,summary}=createRecorder();
const outDir=path.resolve(arg('out','.workbuddy/tmp/mobile-debris'));
const scene='assets/scenes/sandbox/fracture-wu06.scene.json';
const assetPath='assets/fracture/p01-barrel/mobile-debris.glb';
const clip=readGlb(assetPath), animation=clip.json.animations[0];
const t0=animation.channels.find(c=>c.target.node===0&&c.target.path==='translation');
const pivot=[...readAccessor(clip,animation.samplers[t0.sampler].output).slice(0,3)];
const atPivot=({t,r})=>t.map((v,i)=>v+r[i]*pivot[0]+r[i+4]*pivot[1]+r[i+8]*pivot[2]);
const bounds=arg('display-bounds','').split(',').map(Number);
if(!has('headed')||bounds.length!==4||bounds.some(n=>!Number.isFinite(n))||!arg('window-position','')) {
  throw new Error('使用 --headed --window-position x,y --display-bounds x,y,width,height（实测 DISPLAY1）');
}

async function shot(cdp,name) {
  await cdp.eval('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
  const s=await cdp.send('Page.captureScreenshot',{format:'png'});
  fs.writeFileSync(path.join(outDir,name+'.png'),Buffer.from(s.data,'base64'));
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
  await cdp.eval('(()=>{document.querySelector("#btn-observation-camera").click();const e=window.__editor;e.camera.target=[0,0.45,0];e.camera.distance=5;e.camera.yaw=.55;e.params.cameraElevation=47;})()');
  await shot(cdp,'before');
  const state=await cdp.eval(
    '(()=>{const e=window.__editor,c=e.playCtl,r=c.session.runtime,player=r.player(),id="nd_fr_barrel";'+
    'const index=e.renderer.findObjectIndexByNodeId(id),barrel=e.renderer.state.objects[index];'+
    'const hits=[];for(let i=0;i<120&&!r.destructibleSnapshot().find(s=>s.nodeId===id).broken;i++){'+
    'r.setAim(0,0);r.setFire(true);c.step();if(r.lastShot)hits.push(r.lastShot);'+
    '}r.setFire(false);const b=c.fractureBatches[0];return {player,visible:barrel.visible,barrel:r.destructibleSnapshot().find(s=>s.nodeId===id),'+
    'collision:r.collisionSnapshot(),shots:hits.length,error:c.destructibleError,stats:c.mobileDebrisStats,mesh:b&&{id:b.meshId,n:b.indexCount,t:[...b.instances.slice(0,3)],r:[...b.rigid.slice(0,12)]},tri:c.fractureRenderStats.triangles,pieces:c.fractureBatches.length,'+
    'resources:performance.getEntriesByType("resource").map(e=>decodeURIComponent(e.name)).filter(n=>n.includes("assets/fracture/")||n.includes("dimforge")||n.endsWith(".wasm"))};})()');
  details.firstBreak=state;
  check('正式武器击破当帧隐藏完整桶并播出三块动画网格',state.shots>0&&state.barrel?.broken&&!state.visible&&state.pieces===3&&state.tri===180&&state.stats.active===1&&state.error===null,JSON.stringify({barrel:state.barrel,shown:state.visible,mesh:state.mesh,error:state.error}));
  check('破坏移除原碰撞和导航阻挡，保留邻墙',!state.collision.solids.includes('nd_fr_barrel')&&!state.collision.dynamicObstacles.includes('nd_fr_barrel')&&state.collision.solids.includes('nd_w6_wall_l'));
  const firstY=state.mesh ? atPivot(state.mesh)[1] : 0;
  check('开始时碎块仍拼在原桶处，只读烘焙 GLB，未加载 Rapier WASM',firstY>.8&&firstY<.9&&state.resources.some(n=>n.endsWith('/mobile-debris.glb'))&&!state.resources.some(n=>/chunk-.*glb|dimforge|[.]wasm/i.test(n)),JSON.stringify(state.resources));
  const drawn=await waitFor(()=>cdp.eval("(()=>{const c=window.__editor.playCtl;return window.__editor.renderer.core.dynamicBatchState(c.fractureBatches)==='ready';})()"),{label:'首帧原 GPU 绘制回执'});
  check('实际 GPU 绘制废片',drawn);
  await cdp.eval('(()=>{const e=window.__editor,c=e.playCtl,slots=e.renderer.core.dynamicOwnedInstSlots,key=c.fractureBatches[0].meshId;const old=slots.get(key);if(!old)throw new Error("无预建实例槽");slots.delete(key);window.__restoreDebrisSlot=()=>slots.set(key,old);})()');
  const diagnostic=await waitFor(()=>cdp.eval('document.querySelector(".scene-status").textContent.includes("移动废片绘制失败")'),{label:'顶栏显示废片绘制故障'});
  check('GPU 批次失败显示顶栏诊断',diagnostic);
  await cdp.eval('window.__restoreDebrisSlot()');
  const recovered=await waitFor(()=>cdp.eval('window.__editor.playCtl.destructibleError===null&&!document.querySelector(".scene-status").textContent.includes("移动废片绘制失败")'),{label:'正常 GPU 帧清除顶栏诊断'});
  check('原绘制恢复后清除顶栏失败诊断',recovered);
  await cdp.eval('(()=>{const e=window.__editor;e.camera.target=[0,0.75,0];e.camera.distance=6.4;e.camera.yaw=.55;e.params.cameraElevation=43;document.querySelector(".game-hud")?.style.setProperty("display","none","important");})()');
  await shot(cdp,'animation-start');
  const frames=[];
  for(const [name,steps] of [['airborne',6],['landing',11],['bounce',3],['settled',118]]) {
    const frame=await cdp.eval('(()=>{const e=window.__editor,c=e.playCtl;for(let i=0;i<'+steps+';i++)c.step();return c.fractureBatches.map(b=>({t:[...b.instances.slice(0,3)],r:[...b.rigid.slice(0,12)]}));})()');
    frames.push(frame);await shot(cdp,name);
  }
  details.animation=frames;
  const [air,land,bounce,last]=frames.map(p=>atPivot(p[0]));
  check('固定步驱动烘焙片段：上抛、翻滚、落地后反弹并停稳',air[1]>firstY+.25&&land[1]<air[1]-.5&&bounce[1]>land[1]+.03&&last[1]<bounce[1]&&Math.abs(frames[0][0].r[1])>.2,JSON.stringify({air,land,bounce,last}));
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
