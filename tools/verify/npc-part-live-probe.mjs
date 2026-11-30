/** 正式 Play、武器输入和 WebGPU 读证据。只在有界面的 DISPLAY1 执行。 */
import fs from 'node:fs';
import path from 'node:path';
import { createRecorder, isHardwareGpu, makeArgParser, waitFor } from './editor-smoke-lib.mjs';
import { playPaused, runGameProbe, stopProbe } from './game-probe-lib.mjs';

const { arg, has } = makeArgParser(process.argv);
const { results, check, summary } = createRecorder();
const mobile = has('mobile');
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
    for(let i=-120;i<=120;i++) {
      const a=angle+i*.005, dx=Math.cos(a), dz=Math.sin(a);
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
  function frame() {
    const placed=c.npcPartBatches, body=b.batches()?.find(x=>x.meshId==='actor:E-04');
    const [loose]=placed;
    const piece=c.npcParts?.loose[0], [draw]=placed;
    const shadow=loose&&[...loose.contactBoxes.slice(0,6)];
    let groundGap=null;
    if(piece&&draw) {
      const xyz=piece.sample.xyz,m=draw.rigid,t=draw.instances;
      const y=piece.ready.topology.geometry.looseVertices.reduce((v,i)=>Math.min(v,
        t[1]+xyz[i*3]*m[1]+xyz[i*3+1]*m[5]+xyz[i*3+2]*m[9]),Infinity);
      groundGap=y-shadow[1];
    }
    const present=npc()&&b.presentedNpcPose(npc());
    return {tick:c.tick,npc:npc()??null,shot:r.lastShot,pose:present&&{index:present.poseIndex,weight:present.weight},
      body:body&&{count:body.count,meshId:body.meshId,geometryKey:body.geometryKey,indexCount:body.indexCount,
        flags:body.instances[14],shadow:body.detachedBounds},
      loose:loose&&{count:loose.count,geometryKey:loose.geometryKey,meshId:loose.meshId,indexStart:loose.indexStart,
        root:[...loose.instances.slice(0,3)],basis:[...loose.rigid.slice(0,12)],ready:e.renderer.core.dynamicBatchState(placed),
        shadow,groundGap,sampleIndex:piece?.pose.poseIndex,sampleWeight:piece?.pose.weight},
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
  window.__partProbe={npc,plan,fire,frame,retreat};
})()`;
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
  await playPaused(cdp);
  await cdp.eval(installReads);
  await waitFor(() => cdp.eval('!window.__editor.playCtl.preparingMobileDebris'), { label: 'Play 预载完成' });
  await cdp.eval(`(()=>{for(let i=0;i<18;i++)document.querySelector('#btn-step').click()})()`);
  const ready = await waitFor(() => cdp.eval('window.__partProbe.frame().body?.geometryKey?.startsWith("npc-part-live:")'), {
    label: 'E-04 正式角色、预拆配方及 GPU 几何就绪', timeout: 30000,
  });
  requireCondition(ready, 'E-04 部位几何未就绪');
  const candidates = await cdp.eval(`(()=>{
    const points=[];
    for(let i=0;i<110;i++){
      const aim=window.__partProbe.plan('arm-l-forearm');
      if(aim){points.push(aim); break;}
      document.querySelector('#btn-step').click();
    }
    return points;
  })()`);
  details.candidates = candidates;
  requireCondition(candidates.length, '原手枪在实际三角形上没有无遮挡的前臂命中');
  // Re-check the exact pose frozen before the only shot.
  const plan = requireCondition(await cdp.eval('window.__partProbe.plan("arm-l-forearm")'), '当前帧不再有有效前臂交点');
  await cdp.eval(`(()=>{
    const e=window.__editor,n=window.__partProbe.npc();
    document.querySelector('#btn-observation-camera').click();
    e.camera.target=[n.x,(n.y??0)+1,n.z];e.camera.distance=5;e.camera.yaw=.55;
  })()`);
  await capture(cdp, '01-attached');
  await cdp.eval(`window.__partProbe.fire(${JSON.stringify(plan)})`);
  await capture(cdp, '02-detached-first-frame');
  const first = details.first = await cdp.eval('window.__partProbe.frame()');
  check('原手枪非致死命中并只脱离一次', first.direct.length === 1 && first.direct[0].weaponId === 'pistol' &&
    first.direct[0].detachedPart === 'arm-l-forearm' && first.npc?.hp === plan.n.hp - 12, JSON.stringify(first.direct));
  check('脱离首帧复用出膛前同身份根变换和姿态', first.loose?.sampleIndex === plan.sample.poseIndex &&
    first.loose?.sampleWeight === plan.sample.weight && first.loose?.root.every((v, i) => Math.abs(v-plan.sample.position[i]) < 0.00001));
  check('角色仍在原 actor 批次，掉件使用同一网格的独立实例范围', first.body?.meshId === 'actor:E-04' &&
    (first.body.flags & 4) !== 0 && first.loose?.geometryKey === first.body.geometryKey && first.loose?.count === 1 &&
    first.loose?.ready === 'ready' && first.drawErrors === null);
  check('已脱离状态移除部位命中', !await cdp.eval('window.__partProbe.plan("arm-l-forearm")'));

  const tick = n => cdp.eval(`(()=>{for(let i=0;i<${n};i++)document.querySelector('#btn-step').click()})()`);
  await tick(9);
  await capture(cdp, '03-flight');
  const flight = details.flight = await cdp.eval('window.__partProbe.frame()');
  check('飞出并翻滚，角色继续移动', flight.loose?.groundGap > 0.01 && first.npc && flight.npc &&
    Math.hypot(flight.npc.x-first.npc.x, flight.npc.z-first.npc.z) > 0.01 &&
    JSON.stringify(flight.loose.basis) !== JSON.stringify(first.loose.basis));
  await cdp.eval('window.__partProbe.retreat(63)');
  await capture(cdp, '04-landed');
  const landed = details.landed = await cdp.eval('window.__partProbe.frame()');
  check('落地贴合且原角色与掉件均有掩码后的接触阴影数据', Math.abs(landed.loose?.groundGap ?? Infinity) < 0.002 &&
    landed.loose?.shadow.every(Number.isFinite) && landed.body?.shadow?.min.every(Number.isFinite));
  check('角色仍选取后续动作帧，掉件保持原命中姿态', JSON.stringify(landed.pose) !== JSON.stringify(first.pose) &&
    landed.loose?.sampleIndex === first.loose?.sampleIndex && landed.loose?.sampleWeight === first.loose?.sampleWeight);
  check('移动 UA 使用同轨迹且无碎片物理', landed.mobile === mobile && landed.physics === !mobile);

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
  check('脱离后原武器仍可击杀目标', dead);
  if (dead && !mobile) {
    const chunks = await waitFor(async () => {
      await tick(1);
      return cdp.eval('(()=>{const a=window.__editor.playCtl.fracture.runtime.active;return a.length>0?a.map(x=>x.chunkId):null})()');
    }, { label: '桌面死亡碎裂接管', timeout: 10000 });
    details.deathChunks = chunks;
    check('桌面真实死亡碎裂保留九块且没有已掉前臂', chunks?.length === 9 && !chunks.includes('arm-l-forearm'));
  }
  if (dead && mobile) {
    const tail = await cdp.eval(`(()=>{const c=window.__editor.playCtl,r=c.session.runtime;
      return c.fracture===null&&c.bridge.batches().some(b=>b.meshId==='actor:E-04')&&r.combatEvents.some(e=>e.type==='kill'&&e.defeated?.detachedPart==='arm-l-forearm');})()`);
    check('移动端保留原死亡动画批次且无实时碎裂', tail);
  }
  const reset = details.reset = await cdp.eval(`(()=>{const e=window.__editor,c=e.playCtl,r=c.session.runtime,run=r.runId;
    document.querySelector('#btn-reset').click();
    const core=e.renderer.core;
    return {changed:r.runId!==run,count:c.npcPartBatches.length,ids:[...core.dynamicMeshes.keys(),...core.dynamicOwnedInstSlots.keys()]};})()`);
  check('Reset 换代并释放掉件资源', reset.changed && reset.count === 0 && !reset.ids.some(x=>x.startsWith('npc-part-live:')));
  details.stop = await stopProbe(cdp, check);
});
process.exitCode = summaryResult;
