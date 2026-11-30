/** 正式 Play、武器输入和 WebGPU 读证据。只在有界面的 DISPLAY1 执行。 */
import fs from 'node:fs';
import path from 'node:path';
import { createRecorder, isHardwareGpu, makeArgParser, waitFor } from './editor-smoke-lib.mjs';
import { playPaused, runGameProbe, stopProbe } from './game-probe-lib.mjs';

const { arg, has } = makeArgParser(process.argv);
const { results, check, summary } = createRecorder();
const mobile = has('mobile');
const fault = arg('gpu-fault', '');
const badReplay = has('bad-live-replay');
const faults = ['allocation', 'validation', 'first-write', 'execute', 'first-late-validation',
  'replay-write', 'replay-execute', 'replay-validation'];
if ((fault && !faults.includes(fault)) || (badReplay && (mobile || fault))) {
  throw new Error('--gpu-fault 支持 ' + faults.join('、') + '。--bad-live-replay 单独在桌面运行。');
}
const failedPreload = fault === 'allocation' || fault === 'validation';
const firstLate = fault === 'first-late-validation';
const wholeDeath = badReplay || failedPreload || firstLate;
const scene = 'assets/scenes/sandbox/fracture-wu07.scene.json';
const outDir = path.resolve(arg('out', `.workbuddy/tmp/npc-part-live-${mobile ? 'mobile' : 'desktop'}`));
const screen = arg('display-bounds', '').split(',').map(Number);
if (!has('headed') || !arg('window-position', '') || screen.length !== 4 || !screen.every(Number.isFinite)) {
  throw new Error('使用 --headed --window-position x,y --display-bounds x,y,width,height（实测 DISPLAY1）');
}

// Aiming uses read-only ray queries to identify a narrow valid shot. Firing goes
// through RuntimeSession.setAim/setFire and the ordinary paused Play step.
const installReads = `(()=>{
  const e=window.__editor,c=e.playCtl,r=c.session.runtime,b=c.bridge;
  const npc=()=>r.view().find(v=>v.characterId==='E-04');
  function plan(want) {
    const n=npc(),p=r.player();
    const pose=n&&b.presentedNpcPose(n);
    if(!pose||!p||!p.hp) return null;
    const w=r.weapons.active, [mx,my,mz]=w.presentation.markers.muzzle.position;
    const height=r.defIdToStats.get(r.table.defId[p.id]).capsuleHeight;
    const world=r.weaponWorld(), angle=Math.atan2(n.z-p.z,n.x-p.x);
    for(let i=0;i<=120;i++) for(const sign of i===0?[1]:[-1,1]) {
      const a=angle+sign*i*.005, dx=Math.cos(a), dz=Math.sin(a);
      const from=[p.x+dx*mx-dz*mz,p.y+height/2+my,p.z+dz*mx+dx*mz], direction=[dx,0,dz];
      const h=world.trace(from,direction,w.rangeM,new Set(),0,true);
      const part=h.part??null;
      if(h.actor?.id===n.id && part===want) return {
        aim:[p.x+dx*8,p.z+dz*8], from,direction,n,
        sample:{tick:pose.tick,poseIndex:pose.poseIndex,weight:pose.weight,position:pose.position,yaw:pose.yaw},
      };
    }
    return null;
  }
  function fire(plan) {
    r.setAim(...plan.aim);
    r.setFire(true);
    document.querySelector('#btn-step').click();
    r.setFire(false);
  }
  function frame(batches=e.renderer.dynamicBatches??[], shadowRows=[]) {
    const placed=batches.filter(x=>x.owner?.startsWith('npc-part-live:')&&x.count>0);
    const body=batches.find(x=>x.meshId==='actor:E-04');
    const [loose]=placed;
    const [piece]=c.npcParts?.loose??[], draw=loose;
    const shadow=loose&&[...loose.contactBoxes.slice(0,6)];
    let groundGap=null;
    if(piece&&draw) {
      const xyz=piece.sample.xyz,m=draw.rigid,t=draw.instances;
      const y=piece.ready.topology.geometry.looseVertices.reduce((v,i)=>Math.min(v,
        t[1]+xyz[i*3]*m[1]+xyz[i*3+1]*m[5]+xyz[i*3+2]*m[9]),Infinity);
      groundGap=y-shadow[1];
    }
    const present=npc()&&b.presentedNpcPose(npc());
    const casts=(x,y,z)=>shadowRows.some(s=>Math.abs(s[0]-x)<.0001&&Math.abs(s[1]-y-.016)<.0001&&Math.abs(s[2]-z)<.0001);
    const stump=body?.detachedBounds, t=body?.instances;
    const stumpShadow=stump&&t&&(()=>{
      const {min,max}=stump, x=(min[0]+max[0])*t[4]/2, z=(min[2]+max[2])*t[6]/2;
      const c=Math.cos(t[3]),s=Math.sin(t[3]);
      return casts(t[0]+c*x+s*z,t[1]+min[1]*t[5],t[2]-s*x+c*z);
    })();
    return {tick:c.tick,npc:npc()??null,shot:r.lastShot,pose:present&&{index:present.poseIndex,weight:present.weight},
      body:body&&{count:body.count,meshId:body.meshId,geometryKey:body.geometryKey,indexCount:body.indexCount,
        flags:body.instances[14],shadow:body.detachedBounds,stumpShadow},
      loose:loose&&{count:loose.count,geometryKey:loose.geometryKey,meshId:loose.meshId,indexStart:loose.indexStart,
        root:[...loose.instances.slice(0,3)],basis:[...loose.rigid.slice(0,12)],ready:e.renderer.core.dynamicBatchState(placed),
        shadow,contactDrawn:!!shadow&&casts(...shadow),groundGap,sampleIndex:piece?.pose.poseIndex,sampleWeight:piece?.pose.weight,
        sampleTick:piece?.pose.tick,firstTick:piece?.firstTick,preparedTick:piece?.ready.front?.tick,slot:loose.instanceSlot},
      direct:r.combatEvents.filter(x=>x.characterId==='E-04'&&x.hitPart),mobile:c.useMobileDebris,physics:c.fracture!==null,
      drawErrors:e.renderer.core.dynamicError};
  }
  function retreat(steps) {
    for(let i=0;i<steps;i++) {
      const n=npc(),p=r.player();
      if(n&&p&&Math.hypot(p.x-n.x,p.z-n.z)<4) c.session.setInput(p.x-n.x,p.z-n.z);
      else c.session.setInput(0,0);
      document.querySelector('#btn-step').click();
    }
    c.session.setInput(0,0);
  }
  function planBlend(after) {
    const earliest=after+Math.ceil(r.weapons.active.cooldownSec/r.fixedStep);
    for(let i=0;i<26;i++) {
      const shot=plan('arm-l-forearm');
      if(r.tick>=earliest && shot?.sample.weight>0 && shot.sample.weight<1) return shot;
      document.querySelector('#btn-step').click();
    }
    return null;
  }
  function nextArmShot(after) {
    const earliest=after+Math.ceil(r.weapons.active.cooldownSec/r.fixedStep);
    for(let i=0;i<55;i++) {
      const shot=r.tick>=earliest&&plan('arm-l-forearm');
      if(shot) return shot;
      retreat(1);
    }
    return null;
  }
  window.__partProbe={npc,plan,fire,frame,retreat,planBlend,nextArmShot};
})()`;

const installGpuObservation = `(mode=>{
  const e=window.__editor,core=e.renderer.core,d=core.device;
  const state={preflights:[],frames:[],latest:null,record:false,injected:false,destroyed:0,
    named:()=>[...core.dynamicMaterials.keys()].filter(k=>k.includes('actor:E-04'))};
  const preload=core.preloadSnapshotDraw, drawFrame=core.drawFrame, drawContacts=core.contactPass.draw;
  const patchOnce=(object,method,inject,run)=>{
    const previous=object[method];
    object[method]=function(...args){
      if(state.injected) return previous.apply(this,args);
      state.injected=true;
      return inject(previous,this,args);
    };
    try { return run(); } finally { object[method]=previous; }
  };
  const rejectScope=(previous,self,args)=>previous.apply(self,args)
    .then(real=>real??new GPUValidationError('audit: snapshot validation'));
  const fail=()=>{throw new Error('audit: snapshot '+mode);};
  core.preloadSnapshotDraw=function(batch,capacity) {
    if(!batch.owner?.startsWith('npc-part-live:')) return preload.call(this,batch,capacity);
    const run=()=>preload.call(this,batch,capacity);
    const pending=mode==='allocation' ? patchOnce(d,'createBuffer',fail,run)
      : mode==='validation' ? patchOnce(d,'popErrorScope',rejectScope,run) : run();
    return pending.then(slot=>{
      state.preflights.push({slot:batch.instanceSlot,ready:!!slot});
      if(!slot) return null;
      const replay=()=>!!window.__partProbe?.npc()?.detachedPart;
      return {...slot,
        upload(b){
          const upload=()=>slot.upload(b);
          if(mode==='first-late-validation') return patchOnce(d,'popErrorScope',(previous,self,args)=>{
            const scope=previous.apply(self,args);
            const gate=new Promise(resolve=>{state.releaseLaunchValidation=resolve;});
            state.launchValidation={tick:e.playCtl.tick,slot:batch.instanceSlot};
            return scope.then(async real=>{
              state.launchValidation.nativeError=real?.message??null;
              await gate;
              return real??new GPUValidationError('audit: first snapshot upload validation');
            });
          },upload);
          if(mode==='first-write'||mode==='replay-write'&&replay()) return patchOnce(d.queue,'writeBuffer',fail,upload);
          if(mode==='replay-validation'&&replay()) return patchOnce(d,'popErrorScope',rejectScope,upload);
          return upload();
        },
        draw(...args){
          if(!state.injected) {
            if(mode==='execute') {
              state.injected=true;
              fail();
            }
            if(mode==='replay-execute'&&replay()) {
              const c=e.playCtl, ready=c.npcParts?.loose[0]?.ready;
              const front=ready?.front, staged=ready?.staged;
              // A paused repaint of the front is still the previous sample.
              if(staged?.batch===batch&&front?.batch.prepared?.valid()&&
                front.batch.instanceSlot!==batch.instanceSlot&&staged.tick>front.tick) {
                state.executeInjection={tick:c.tick,slot:batch.instanceSlot,stagedTick:staged.tick,
                  frontSlot:front.batch.instanceSlot,frontTick:front.tick};
                state.injected=true;
                fail();
              }
            }
          }
          return slot.draw(...args);
        },
      };
    });
  };
  let shadowRows=[];
  core.contactPass.draw=function(pass,data,...args){
    const draws=drawContacts.call(this,pass,data,...args);
    if(state.record&&draws>0) for(let i=0;i<data.length;i+=8) shadowRows.push(Array.from(data.subarray(i,i+3)));
    return draws;
  };
  core.drawFrame=function(input){
    shadowRows=[];
    const result=drawFrame.call(this,input);
    if(state.record&&window.__partProbe) {
      state.latest={...window.__partProbe.frame(input.dynamicBatches??[],shadowRows),drawCalls:input.stats.drawCalls};
      if(state.frames.length<12) state.frames.push(state.latest);
    }
    return result;
  };
  state.start=()=>{state.frames=[];state.latest=null;state.record=true;};
  state.watchMaterial=()=>{
    const texture=core.dynamicMaterials.get('mesh:actor:E-04')?.texture;
    if(!texture)return false;
    state.texture=texture;
    const destroy=texture.destroy;
    texture.destroy=function(){state.destroyed++;return destroy.call(this);};
    return true;
  };
  state.restore=()=>{
    core.preloadSnapshotDraw=preload;
    core.drawFrame=drawFrame;
    core.contactPass.draw=drawContacts;
  };
  window.__partGpu=state;
})`;
async function twoFrames(cdp) {
  await cdp.eval('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
}
async function capture(cdp, name) {
  await twoFrames(cdp);
  const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(outDir, name + '.png'), Buffer.from(image.data, 'base64'));
}
function requireCondition(value, label) {
  if (!value) throw new Error(label);
  return value;
}

const summaryResult = await runGameProbe({
  name: mobile ? 'npc-part-live-mobile' : 'npc-part-live-desktop', outDir, scene, results, check, summary,
  port: 5100, cdpPort: Number(arg('cdp', mobile ? 9497 : 9496)), headed: true, windowSize: '1280,800',
  windowPosition: arg('window-position', null), url: arg('url', null),
  chromePath: arg('chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe'),
  async beforeNavigation(cdp) {
    const win = await cdp.send('Browser.getWindowForTarget');
    const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId: win.windowId });
    const [x, y, w, h] = screen;
    if (!(bounds.left >= x && bounds.top >= y && bounds.left + bounds.width <= x + w && bounds.top + bounds.height <= y + h)) {
      throw new Error('窗口超出 DISPLAY1 ' + JSON.stringify(bounds));
    }
    if (mobile) await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Android',
    });
  },
}, async ({ cdp, details }) => {
  requireCondition(isHardwareGpu(await cdp.eval(`(()=>{const v=window.__editor.renderer.core.device.adapterInfo;
    return {secure:isSecureContext,fallback:v.isFallbackAdapter,info:{vendor:v.vendor,architecture:v.architecture,description:v.description}};})()`)),
  '编辑器必须使用已识别硬件 GPU');
  if (badReplay) await cdp.eval(`(()=>{
    const io=window.__editor.playCtl.fractureIO, read=io.readText;
    window.__badReplayReads=0;
    io.readText=async function(path,...args){
      const raw=await read.call(this,path,...args);
      if(!path.endsWith('/e04-bulwark.fracture.json'))return raw;
      const profile=JSON.parse(raw);
      profile.liveReplay.contactFrame=0;
      window.__badReplayReads++;
      return JSON.stringify(profile);
    };
    window.__restoreReplayRead=()=>{io.readText=read;};
  })()`);
  if (!badReplay) {
    const comic = await cdp.eval(`(()=>{
      document.querySelector('#inspector .insp-tab[data-tab="scene"]').click();
      const panel=document.querySelector('.atmosphere-panel');
      panel.querySelector('details').open=true;
      const enable=panel.querySelector('[aria-label="启用漫画画风"]');
      if(!enable.checked)enable.click();
      [...panel.querySelectorAll('button')].find(b=>b.textContent==='应用天空与画风').click();
      return window.__editor.renderer.getDocument().environment.comic;
    })()`);
    requireCondition(comic?.contactShadowOpacity > 0, '场景检查器的接触阴影未开启');
    details.contactShadowOpacity = comic.contactShadowOpacity;
    await cdp.eval(`${installGpuObservation}(${JSON.stringify(fault)})`);
  }
  await playPaused(cdp);
  await cdp.eval(installReads);
  const enterRange = async () => {
    requireCondition(await waitFor(() => cdp.eval('!window.__editor.playCtl.preparingMobileDebris'),
      { label: 'Play 预载完成' }), '移动预载超时');
    await cdp.eval(`(()=>{
      const c=window.__editor.playCtl;
      c.session.setInput(0,1);
      for(let i=0;i<18&&c.tick<18;i++)document.querySelector('#btn-step').click();
      c.session.setInput(0,0);
    })()`);
  };
  await enterRange();
  const tick = n => cdp.eval(`(()=>{for(let i=0;i<${n};i++)document.querySelector('#btn-step').click()})()`);
  const ready = await waitFor(() => cdp.eval(badReplay
    ? 'window.__badReplayReads>0 && !!window.__partProbe.plan(null)'
    : failedPreload
      ? 'window.__partGpu.preflights.length===2&&!!window.__partProbe.plan(null)'
      : 'window.__partProbe.frame().body?.geometryKey?.startsWith("npc-part-live:")'), {
    label: 'E-04 正式角色及预拆配方', timeout: 30000,
  });
  requireCondition(ready, 'E-04 部位几何未就绪');
  if (badReplay) {
    const before = details.badReplay = await cdp.eval(`(()=>({frame:window.__partProbe.frame(),reads:window.__badReplayReads}))()`);
    check('坏活体轨迹保留整身与正式武器命中', !before.frame.body?.geometryKey && !before.frame.npc?.detachedPart &&
      !await cdp.eval('window.__partProbe.plan("arm-l-forearm")'));
  } else {
    const torso = requireCondition(await cdp.eval('window.__partProbe.plan(null)'), '找不到身体预备射线');
    await cdp.eval(`window.__partProbe.fire(${JSON.stringify(torso)})`);
    const warm = details.bodyHit = await cdp.eval(`(()=>{
      const rt=window.__editor.playCtl.session.runtime;
      return rt.combatEvents.find(x=>x.characterId==='E-04'&&x.type==='damage');
    })()`);
    requireCondition(warm?.weaponId === 'pistol' && warm.amount === 12 && !warm.hitPart, '预备枪必须是正式手枪身体命中');
    let plan = requireCondition(await cdp.eval(`window.__partProbe.planBlend(${warm.tick})`), '冷却结束后未找到混合姿态前臂交点');
    details.blendedPlan = plan;
    check('真实预备枪驱动不同动作，在混合姿态命中前臂', plan.sample.poseIndex !== torso.sample.poseIndex &&
      plan.sample.weight > 0 && plan.sample.weight < 1);
    requireCondition(await cdp.eval('window.__partGpu.watchMaterial()'), 'E-04 共享材质未就绪');
    await cdp.eval(`(()=>{
      const e=window.__editor,n=window.__partProbe.npc();
      document.querySelector('#btn-observation-camera').click();
      e.camera.target=[n.x,(n.y??0)+1,n.z];e.camera.distance=5;e.camera.yaw=.55;
    })()`);
    const palette = details.palette = await cdp.eval(`(async()=>{
      const e=window.__editor,core=e.renderer.core;
      const before=core.paletteUploadCount, actor=e.actorLib.assembledIds;
      await e.actorLib.preload('E-02');
      const old=[...core.dynamicOwnedInstSlots.values()].flat().filter(x=>x?.snapshotArgs).map(s=>s.buf);
      e.renderer.setDynamicPalette(e.actorLib.buildPalette());e.playCtl.bridge.notifyActorsChanged();
      const slots=[...core.dynamicOwnedInstSlots.values()].flat();
      return {before,after:core.paletteUploadCount,actor,assembled:e.actorLib.assembledIds,
        frozen:old.length,preserved:old.every(buf=>slots.some(s=>s?.buf===buf)),materials:window.__partGpu.named()};
    })()`);
    check('真实角色 palette 重传保留冻结槽与一份 E-04 材质', palette.after > palette.before &&
      (failedPreload || palette.frozen === 2) && palette.preserved && palette.materials.join() === 'mesh:actor:E-04');
    await capture(cdp, '01-attached');
    plan = details.blendedPlan = requireCondition(await cdp.eval('window.__partProbe.plan("arm-l-forearm")'),
      'palette 重传后同一混合帧没有找到前臂射线');
    check('开火前实际姿态仍在原生混合区间', plan.sample.weight > 0 && plan.sample.weight < 1);
    const fireAndReadFirst = async aim => {
      await cdp.eval(`(()=>{window.__partGpu.start();window.__partProbe.fire(${JSON.stringify(aim)});})()`);
      const frames = await waitFor(() => cdp.eval('window.__partGpu.frames.length>=2&&window.__partGpu.frames'), {
        label: '开枪后的首个自然正式帧和下一帧',
      });
      return requireCondition(frames, '未记录开枪后正式帧');
    };
    let frames = await fireAndReadFirst(plan);
    if (failedPreload || fault === 'first-write' || fault === 'execute') {
      const failed = details.gpuFailure = { frames, ...(await cdp.eval(`(()=>
        ({injected:window.__partGpu.injected,preflights:window.__partGpu.preflights}))()`)) };
      const firstFailed = frames[0], hit = firstFailed.direct.at(-1);
      check('首发故障保留整个前臂与命中，正式伤害仍执行', failed.injected && hit?.hitPart === 'arm-l-forearm' &&
        firstFailed.tick === hit.tick + 1 && firstFailed.npc?.hp === plan.n.hp - 12 &&
        frames.every(f=>!f.npc?.detachedPart && !f.loose && !(f.body?.flags & 4) && !f.direct.at(-1)?.detachedPart));
      check('预载与首发故障有明确阶段', failed.preflights.length === 2 &&
        failed.preflights.every(p=>p.ready) === !failedPreload);
      await capture(cdp, '02-fault-attached');
      if (!failedPreload) {
        plan = requireCondition(await cdp.eval(`window.__partProbe.nextArmShot(${hit.tick})`), '故障后无法再次实弹瞄到前臂');
        details.recoveryPlan = plan;
        frames = await fireAndReadFirst(plan);
      }
    }
    if (firstLate) {
      details.firstFrames = frames;
      const first = frames[0], hit = first.direct.at(-1);
      const attempt = await cdp.eval('window.__partGpu.launchValidation');
      check('首发验证未回执时，真实伤害已扣 12 HP，首帧仍显示冻结姿态及切口阴影',
        hit?.weaponId === 'pistol' && hit?.amount === 12 && first.npc?.hp === plan.n.hp - 12 &&
        first.tick === hit.tick + 1 && first.tick === attempt?.tick && first.loose?.slot === attempt?.slot &&
        first.loose?.firstTick === first.tick && first.loose?.sampleTick === plan.sample.tick &&
        first.loose?.sampleIndex === plan.sample.poseIndex && first.loose?.sampleWeight === plan.sample.weight &&
        first.loose?.root.every((v,i)=>Math.abs(v-plan.sample.position[i])<.00001) &&
        (first.body?.flags & 4) && first.body?.stumpShadow && first.loose?.contactDrawn &&
        frames.every(f=>!f.npc?.detachedPart && !f.direct.some(e=>e.detachedPart)));
      await cdp.eval('window.__partGpu.releaseLaunchValidation()');
      const restored = requireCondition(await waitFor(() => cdp.eval(`(()=>{
        const f=window.__partProbe.frame();
        return !f.loose&&!(f.body?.flags&4)&&f.drawErrors?.includes('audit: first snapshot upload validation')&&f;
      })()`), { label: '首发写入拒绝后恢复完整前臂' }), '未观察到首发异步错误回滚');
      const aimable = await cdp.eval(`window.__partProbe.nextArmShot(${hit.tick})`);
      details.gpuFailure = { attempt: await cdp.eval('window.__partGpu.launchValidation'), restored, aimable };
      check('晚到的首发拒绝重新开放原前臂命中，且保留原伤害和角色身份',
        details.gpuFailure.attempt.nativeError === null && restored.npc?.hp === plan.n.hp - 12 &&
        !restored.npc?.detachedPart && !restored.direct.some(e=>e.detachedPart) &&
        aimable?.n.id === plan.n.id && aimable?.n.generation === plan.n.generation && aimable?.n.runId === plan.n.runId);
      await capture(cdp, '02-late-validation-restored');
      if (aimable) {
        await cdp.eval(`window.__partProbe.fire(${JSON.stringify(aimable)})`);
        await twoFrames(cdp);
        const retry = details.gpuFailure.afterRetry = await cdp.eval('window.__partProbe.frame()');
        const hitAgain = retry.direct.at(-1);
        check('原手枪再次命中同一前臂，退役槽未触发新脱离',
          hitAgain?.hitPart === 'arm-l-forearm' && hitAgain?.tick > hit.tick && hitAgain?.amount === 12 &&
          retry.npc?.hp === restored.npc.hp - 12 && !retry.npc.detachedPart && !(retry.body?.flags & 4));
      }
    }
    if (!wholeDeath) {
      details.firstFrames = frames;
      const first = details.first = frames[0];
      await capture(cdp, '03-detached-first-frame');
      const confirmed = details.confirmed = requireCondition(await waitFor(() => cdp.eval(`(()=>{
        const f=window.__partProbe.frame();
        return f.npc?.detachedPart==='arm-l-forearm'&&f;
      })()`), { label: '首发上传确认' }), '首发上传未确认');
      const detached = confirmed.direct.filter(x=>x.detachedPart);
      check('原手枪非致死命中并只脱离一次', detached.length === 1 && detached[0].weaponId === 'pistol' &&
        detached[0].detachedPart === 'arm-l-forearm' && first.npc?.hp === plan.n.hp - 12, JSON.stringify(first.direct));
      check('命中后第一自然提交帧原子接管，保留出膛前的精确采样 tick、姿态和根变换',
        first.drawCalls > 0 && first.tick === detached[0]?.tick + 1 && first.tick === first.loose?.firstTick &&
        first.tick === first.loose?.preparedTick && first.loose?.sampleTick === plan.sample.tick &&
        first.loose?.sampleTick === detached[0]?.tick && first.loose?.sampleIndex === plan.sample.poseIndex &&
        first.loose?.sampleWeight === plan.sample.weight &&
        first.loose?.root.every((v, i) => Math.abs(v-plan.sample.position[i]) < 0.00001));
      check('切口与掉件接触阴影进入同一提交帧', first.body?.stumpShadow && first.loose?.contactDrawn);
      check('角色仍在原 actor 批次，掉件使用同一网格的独立实例范围', first.body?.meshId === 'actor:E-04' &&
        (first.body.flags & 4) !== 0 && first.loose?.geometryKey === first.body.geometryKey && first.loose?.count === 1 &&
        first.loose?.ready === 'ready' && first.drawErrors === null);
      check('已脱离状态移除部位命中', !await cdp.eval('window.__partProbe.plan("arm-l-forearm")'));

      if (fault.startsWith('replay-')) {
        await cdp.eval(`(()=>{window.__partGpu.start();document.querySelector('#btn-step').click();})()`);
        const failure = details.replayFailure = requireCondition(await waitFor(() => cdp.eval(`(()=>{
          const {frames,injected,latest,executeInjection}=window.__partGpu;
          const observed=[...frames,latest];
          return injected&&frames.length>=3&&observed.some(f=>f.loose?.preparedTick===${first.tick})&&
            {frames:observed,executeInjection,stillAimable:!!window.__partProbe.plan('arm-l-forearm')};
        })()`), { label: '回放故障后的自然绘制帧' }), '未触发回放故障');
        if (fault === 'replay-execute') {
          const injected = failure.executeInjection;
          check('执行故障发生在新槽与新样本，故障帧仍绘制之前的前台槽',
            injected?.frontTick === first.loose?.preparedTick && injected?.frontSlot === first.loose?.slot &&
            injected?.stagedTick > injected?.frontTick && injected?.slot !== injected?.frontSlot &&
            failure.frames.some(f=>f.tick===injected.tick && f.drawErrors?.includes('audit: snapshot replay-execute') &&
              f.loose?.slot===injected.frontSlot && f.loose?.preparedTick===injected.frontTick && f.loose?.contactDrawn));
        }
        check('回放故障后沿用上次快照，且所有正式帧保持切口和碰撞关闭',
          failure.frames.some(f=>f.loose?.preparedTick===first.tick) && !failure.stillAimable &&
          failure.frames.every(f=>f.npc?.detachedPart==='arm-l-forearm' && (f.body?.flags & 4) &&
            f.direct.filter(x=>x.detachedPart).length===1));
        if (fault === 'replay-validation') {
          // A rejected slot stays retired until Reset. Check that the actor still
          // moves while the surviving previous batch holds its last sample.
          await tick(9);
          await twoFrames(cdp);
          const after=details.afterReplayFault=await cdp.eval('window.__partProbe.frame()');
          check('晚到的 GPU 错误退役坏槽，角色继续移动且部位仍不可命中',
            after.npc?.detachedPart==='arm-l-forearm' && Math.hypot(after.npc.x-first.npc.x,after.npc.z-first.npc.z)>.01 &&
            !await cdp.eval('window.__partProbe.plan("arm-l-forearm")'));
        }
      }
      if (fault !== 'replay-validation') {
        const waitPrepared = () => waitFor(() => cdp.eval(`(()=>{
          const f=window.__partProbe.frame();return !!f.loose&&f.loose.preparedTick===f.tick;
        })()`), { label: '当前模拟 tick 的 GPU 快照' });
        await tick(9);
        requireCondition(await waitPrepared(), '飞行取样超时');
        await capture(cdp, '04-flight');
        const flight = details.flight = await cdp.eval('window.__partProbe.frame()');
        check('飞出并翻滚，角色继续移动', flight.loose?.groundGap > 0.01 && first.npc && flight.npc &&
          Math.hypot(flight.npc.x-first.npc.x, flight.npc.z-first.npc.z) > 0.01 &&
          JSON.stringify(flight.loose.basis) !== JSON.stringify(first.loose.basis));
        await cdp.eval('window.__partProbe.retreat(63)');
        requireCondition(await waitPrepared(), '落地取样超时');
        await capture(cdp, '05-landed');
        const landed = details.landed = await cdp.eval('window.__partProbe.frame()');
        check('落地贴合且原角色与掉件均有掩码后的接触阴影数据', Math.abs(landed.loose?.groundGap ?? Infinity) < 0.002 &&
          landed.loose?.shadow.every(Number.isFinite) && landed.body?.shadow?.min.every(Number.isFinite));
        check('角色仍选取后续动作帧，掉件保持原命中姿态', JSON.stringify(landed.pose) !== JSON.stringify(first.pose) &&
          landed.loose?.sampleIndex === first.loose?.sampleIndex && landed.loose?.sampleWeight === first.loose?.sampleWeight);
        check('移动 UA 使用同轨迹且无碎片物理', landed.mobile === mobile && landed.physics === !mobile);
      }
    }
  }

  // A second weapon still uses the real fire/impact/death path after detachment.
  await cdp.eval('window.__editor.playCtl.session.runtime.equipWeapon("sniper")');
  await tick(18);
  for (let n=0;n<5;n++) {
    const aim=await cdp.eval('window.__partProbe.plan(null)??(window.__partProbe.retreat(20),window.__partProbe.plan(null))');
    if (!aim) break;
    await cdp.eval(`window.__partProbe.fire(${JSON.stringify(aim)})`);
    if (!(await cdp.eval('window.__partProbe.npc()!=null'))) break;
    await cdp.eval('window.__partProbe.retreat(55)');
  }
  const dead = await cdp.eval('window.__partProbe.npc()==null');
  check('正式武器仍可击杀目标', dead);
  if (dead && !mobile) {
    const chunks = await waitFor(async () => {
      await tick(1);
      const expected = wholeDeath ? 10 : 9;
      return cdp.eval(`(()=>{const a=window.__editor.playCtl.fracture.runtime.active;
        return a.length>=${expected}?a.map(x=>x.handle.chunkId):null;})()`);
    }, { label: '桌面死亡碎裂接管', timeout: 10000 });
    details.deathChunks = chunks;
    const expected = wholeDeath ? 10 : 9;
    check('桌面真实死亡碎裂数量唯一且前臂与脱离状态一致', chunks?.length === expected &&
      chunks.every(id=>typeof id==='string'&&id.length>0) && new Set(chunks).size === expected &&
      chunks.includes('arm-l-forearm') === wholeDeath);
    if (badReplay) check('坏轨迹确实经过活体和死亡读取', (await cdp.eval('window.__badReplayReads')) >= 2);
  }
  if (dead && mobile && !wholeDeath) {
    const tail = await cdp.eval(`(()=>{const c=window.__editor.playCtl,r=c.session.runtime;
      return c.fracture===null&&c.bridge.batches().some(b=>b.meshId==='actor:E-04')&&r.combatEvents.some(e=>e.type==='kill'&&e.defeated?.detachedPart==='arm-l-forearm');})()`);
    check('移动端保留原死亡动画批次且无实时碎裂', tail);
  }
  const reset = details.reset = await cdp.eval(`(()=>{const e=window.__editor,c=e.playCtl,r=c.session.runtime,run=r.runId;
    document.querySelector('#btn-reset').click();
    const core=e.renderer.core;
    const gpu=window.__partGpu;
    return {changed:r.runId!==run,count:c.npcPartBatches.length,ids:[...core.dynamicMeshes.keys(),...core.dynamicOwnedInstSlots.keys()],
      material:gpu&&{same:core.dynamicMaterials.get('mesh:actor:E-04')?.texture===gpu.texture,destroyed:gpu.destroyed,keys:gpu.named()}};})()`);
  check('Reset 换代并释放掉件资源', reset.changed && reset.count === 0 && !reset.ids.some(x=>x.startsWith('npc-part-live:')));
  if (!badReplay) check('Reset 保留同一 actor 材质且无掉件独立纹理', reset.material?.same &&
    reset.material.destroyed === 0 && reset.material.keys.join() === 'mesh:actor:E-04');
  if (firstLate) {
    await enterRange();
    const next = details.afterReset = requireCondition(await waitFor(() => cdp.eval(`(()=>{
      const f=window.__partProbe.frame();
      return f.npc&&f.body?.geometryKey?.startsWith('npc-part-live:')&&f;
    })()`), { label: 'Reset 后的新身份与完整角色绘制' }), 'Reset 后新角色未就绪');
    check('Reset 后新身份保留完整前臂和原始生命值', next.npc.runId !== details.gpuFailure.restored.npc.runId &&
      next.npc.hp === next.npc.maxHp && !next.npc.detachedPart && !(next.body.flags & 4) && !next.direct.length);
  }
  details.stop = await stopProbe(cdp, check);
  if (!badReplay) {
    const stopMaterial = details.stopMaterial = await cdp.eval(`(()=>{
      const gpu=window.__partGpu;gpu.restore();return {destroyed:gpu.destroyed,keys:gpu.named()};
    })()`);
    check('Stop 销毁共享 E-04 GPUTexture 恰好一次', stopMaterial.destroyed === 1 && stopMaterial.keys.length === 0);
  } else await cdp.eval('window.__restoreReplayRead()');
});
process.exitCode = summaryResult;
