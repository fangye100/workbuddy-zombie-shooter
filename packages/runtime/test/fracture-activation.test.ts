/**
 * WU-04 生产准入与激活准备 owner 测试（R1）。
 * 用注入 IO 端口读取真实 .fracture.json / .meta.json（import.meta.glob，不用 node:fs），
 * 验证：正式 P-01/E-04 准入与分层、错误 GUID/kind、quarantined→accepted 恢复、
 * 打开后外改 sidecar、seed 确定性、不同来向差异、convex 端口契约。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { admitFractureProfile, createGlbConvexResolver, openFracturePreparation, prepareFractureActivation, readAcceptedNpcPart, type FractureAssetIO } from '../src/fracture-activation';
import { parseGlb, validateFractureAsset, VERTEX_FLOATS, type FractureAsset, type GltfResult } from '@aether/scene';
import { bakePosePalette, PalettePoseTransitions } from '@aether/render';
import { ensureRapier, RapierFractureBackend, type RapierModule } from '../src/fracture-rapier';
import { createFractureRuntime } from '../src/fracture-runtime';

let rapier: RapierModule;
import { frozenFractureEvent, type FractureEvent } from '../src/fracture';

// 仓库门禁规约：测试用 import.meta.glob 读正式资产（禁 node:fs）。
const textGlob = import.meta.glob('../../../assets/fracture/*/*.json', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>;
// 二进制通道：?raw 会把 GLB 按 UTF-8 解码（BIN chunk 被替换字符污染，实测 2480172 字节
// 只剩 2349234 码位），不能用来证明「真实 GLB 被解析」。?bytes 由 vitest.config.ts 的
// 加载器在配置层读原始字节，测试侧只拿到 Uint8Array（仍不 import node:fs）。
const binLoaders = import.meta.glob('../../../assets/fracture/*/*.glb', { query: '?bytes', import: 'default' }) as Record<string, () => Promise<Uint8Array>>;
// 源模型/角色模型的二进制通道（准入要核验引用资产真的可读且是 GLB）
const modelLoaders = import.meta.glob('../../../assets/environment/models/*/*/*.glb', { query: '?bytes', import: 'default' }) as Record<string, () => Promise<Uint8Array>>;
const charLoaders = import.meta.glob('../../../assets/characters/models/*/*/*.glb', { query: '?bytes', import: 'default' }) as Record<string, () => Promise<Uint8Array>>;
// 额外加载源模型 sidecar（R1 引用核验需要）
const srcMetaGlob = import.meta.glob('../../../assets/environment/models/*/*/*.glb.meta.json', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>;
// NPC 源模型 sidecar（E-04 在 characters 目录）
const charMetaGlob = import.meta.glob('../../../assets/characters/models/*/*/*.glb.meta.json', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>;

let e04Source: GltfResult;
beforeAll(async () => {
  rapier = await ensureRapier();
  const io = makeIO();
  const meta = JSON.parse(await io.readText(e04Profile().source.model.path + '.meta.json'));
  e04Source = parseGlb(await io.readBinary(e04Profile().source.model.path), meta.importer.normalizeHeightM);
  // 真实固定夹具的模块装载归setup；每次生产IO仍返回新字节，不跨准入缓存。
  for(const path of [P01,E04]){const p=JSON.parse(await io.readText(path)) as FractureAsset;await Promise.all([p.source.model.path,...p.chunks.map(c=>c.mesh.path)].map(ref=>io.readBinary(ref)));}
}, 30000);

const P01 = 'assets/fracture/p01-barrel/p01-barrel.fracture.json';
const E04 = 'assets/fracture/e04-bulwark/e04-bulwark.fracture.json';

it('rejects a corrupt live trajectory in author and live loading and still prepares all ten death chunks', async () => {
  const base = makeIO(), bad = e04Profile();
  bad.liveReplay!.contactFrame = 0;
  const io = { ...base, readText: (path: string) => path === E04 ? Promise.resolve(JSON.stringify(bad)) : base.readText(path) };
  const event = ev(E04, bad.id, {
    target: { kind: 'npc', runId: 'run-1', slot: 3, id: 42, generation: 2 },
    npcPose: e04Pose(() => [...IDENTITY16]),
  });
  expect(validateFractureAsset(bad)).not.toEqual([]);
  expect(await admitFractureProfile(event.profile, io)).toMatchObject({ ok: false, failure: { stage: 'profile-validate' } });
  await expect(readAcceptedNpcPart(event.profile, 'arm-l-forearm', io)).rejects.toThrow('轨迹');
  const result = await prepareFractureActivation(event, { io });
  expect(result.ok && result.activation.chunks.map(c => c.chunkId)).toEqual(bad.chunks.map(c => c.chunkId));
  expect(bad.chunks).toHaveLength(10);
}, 30000);

it('WU09可选CPU观测不改变正式激活；准入失败重置旧测量且不产生激活',async()=>{
  const io=makeIO(),profile=JSON.parse(await io.readText(P01)),event=ev(P01,profile.id);
  const measurements={admissionWallMs:-1,chunkDecodeCpuMs:-1,poseBakeCpuMs:-1,planningCpuMs:-1};
  const plain=await prepareFractureActivation(event,{io});
  const measured=await prepareFractureActivation(event,{io,measurements});
  expect(measured).toEqual(plain);expect(measured.ok).toBe(true);
  expect(measurements.admissionWallMs).toBeGreaterThanOrEqual(0);
  expect(measurements.planningCpuMs).toBeGreaterThanOrEqual(0);
  expect(measurements.poseBakeCpuMs).toBe(0);expect(measurements.chunkDecodeCpuMs).toBe(0);
  measurements.poseBakeCpuMs=999;measurements.planningCpuMs=999;
  const failed=await prepareFractureActivation({...event,profile:{...event.profile,guid:'wrong'}},{io,measurements});
  expect(failed.ok).toBe(false);expect(measurements.planningCpuMs).toBe(0);expect(measurements.poseBakeCpuMs).toBe(0);
});

it.each(['source','chunk'].flatMap(role=>['negative','sum','zero','joint-range','nan','infinity','normal-fallback','zero-unused','identity-tail'].map(mode=>[role,mode])))
('WU08 F08-07：真实NPC %s 的 %s 蒙皮输入沿同一静态合同准入/拒绝并恢复',async(role,mode)=>{
  const io=makeIO(),profile=e04Profile(),ref={path:E04,guid:profile.id};
  const path=role==='source'?profile.source.model.path:profile.chunks[0]!.mesh.path;
  const original=await io.readBinary(path),bad=original.slice(0),v=new DataView(bad);
  const gltf=JSON.parse(new TextDecoder().decode(bad.slice(20,20+v.getUint32(12,true))));
  let bin=12;while(bin<bad.byteLength&&v.getUint32(bin+4,true)!==0x004e4942)bin+=8+v.getUint32(bin,true);
  bin+=8;
  const primitive=gltf.meshes.flatMap((m:{primitives:unknown[]})=>m.primitives).find((p:{attributes:Record<string,number>})=>p.attributes.WEIGHTS_0!==undefined);
  const weights=gltf.accessors[primitive.attributes.WEIGHTS_0],joints=gltf.accessors[primitive.attributes.JOINTS_0];
  expect(weights.componentType).toBe(5126);
  const offset=(a:{bufferView:number;byteOffset?:number})=>bin+(gltf.bufferViews[a.bufferView].byteOffset??0)+(a.byteOffset??0);
  const wo=offset(weights),jo=offset(joints),count=parseGlb(original,null,'auto',{normalize:false}).skeleton!.jointNames.length;
  const jw=(i:number,n:number)=>joints.componentType===5123?v.setUint16(jo+i*2,n,true):v.setUint8(jo+i,n);
  let values=[1,0,0,0];
  if(mode==='negative')values=[-.25,1.25,0,0];
  if(mode==='sum')values=[.5,0,0,0];
  if(mode==='zero')values=[0,0,0,0];
  if(mode==='nan')values=[NaN,0,0,0];
  if(mode==='infinity')values=[Infinity,0,0,0];
  values.forEach((n,i)=>v.setFloat32(wo+i*4,n,true));
  if(mode==='joint-range')jw(0,count+1);
  if(mode==='zero-unused'){jw(0,0);for(let i=1;i<4;i++)jw(i,joints.componentType===5123?65535:255);}
  if(mode==='identity-tail')jw(0,count);
  if(mode==='normal-fallback'){
    const normal=gltf.accessors[primitive.attributes.NORMAL];expect(normal.componentType).toBe(5126);
    for(let i=0;i<3;i++)v.setFloat32(offset(normal)+i*4,0,true);
  }
  // 原parseGlb将零NORMAL解释为Y-up；保留该既有语义，而不是伪造解码后零方向负例。
  if(mode==='normal-fallback')expect(Array.from(parseGlb(bad,null,'auto',{normalize:false}).mesh.vertices.subarray(3,6))).toEqual([0,1,0]);
  const valid=mode==='zero-unused'||mode==='identity-tail'||mode==='normal-fallback';
  const event=ev(E04,profile.id,{target:{kind:'npc',runId:'skin-admit',slot:0,id:1,generation:1},npcPose:e04Pose(()=>[...IDENTITY16])});
  expect((await admitFractureProfile(ref,io,profile)).ok).toBe(true);
  io.setBin(path,bad);
  for(const draft of [undefined,profile]){
    const admission=await admitFractureProfile(ref,io,draft),prepared=await prepareFractureActivation(event,draft?{io,draftProfile:draft}:{io});
    expect(admission.ok).toBe(valid);expect(prepared.ok).toBe(valid);
    if(!admission.ok){expect(admission.failure.stage).toBe('ref-binary');expect(admission.failure.detail).toContain(path);}
  }
  io.setBin(path,original);
  expect((await admitFractureProfile(ref,io,profile)).ok).toBe(true);
  expect((await prepareFractureActivation(event,{io,draftProfile:profile})).ok).toBe(true);
});

it.each(['coincident','collinear','coplanar','short','near-flat','valid','thin-valid'])
('WU08 F08-08：真实GLB的 %s convex沿公共准入/正式prepare一致判定并恢复',async mode=>{
  const io=makeIO(),profile=JSON.parse(await io.readText(P01)) as FractureAsset,c=profile.chunks[0]!;
  const proxy={path:'assets/fracture/p01-barrel/checked-convex.glb',guid:'as_checked_convex'};
  c.proxy.shape={type:'convex',mesh:proxy};io.set(P01,JSON.stringify(profile));
  const meta=JSON.parse(await io.readText(c.mesh.path+'.meta.json'));meta.guid=proxy.guid;io.set(proxy.path+'.meta.json',JSON.stringify(meta));
  const good=makePointCloudGlb(new Float32Array([0,0,0,1,0,0,0,1,0,0,0,1]));io.setBin(proxy.path,good);
  const ref={path:P01,guid:profile.id},event=ev(P01,profile.id),resolver=createGlbConvexResolver();
  expect((await admitFractureProfile(ref,io)).ok).toBe(true);
  let pts=[0,0,0,1,0,0,0,1,0,0,0,1];
  if(mode==='coincident')pts=Array(12).fill(0);
  if(mode==='collinear')pts=[0,0,0,1,0,0,2,0,0,3,0,0];
  if(mode==='coplanar')pts=[0,0,0,1,0,0,0,1,0,1,1,0];
  if(mode==='short')pts=[0,0,0,1,0,0];
  if(mode==='near-flat')pts=[0,0,0,1,0,0,0,1,0,0,0,1e-7];
  if(mode==='thin-valid')pts=[0,0,0,1,0,0,0,1,0,0,0,2e-6];
  io.setBin(proxy.path,makePointCloudGlb(new Float32Array(pts)));
  const valid=mode==='valid'||mode==='thin-valid';
  for(const draft of [undefined,profile]){
    const admission=await admitFractureProfile(ref,io,draft),prepared=await prepareFractureActivation(event,draft?{io,draftProfile:draft,resolveConvexPoints:resolver}:{io,resolveConvexPoints:resolver});
    expect(admission.ok).toBe(valid);expect(prepared.ok).toBe(valid);
    if(!admission.ok){expect(admission.failure.stage).toBe('proxy-load');expect(admission.failure.detail).toContain(proxy.path);expect(admission.failure.detail).toContain(c.chunkId);}
  }
  if(!valid){
    let calls=0;const substitute=()=>{calls++;return new Float32Array([0,0,0,1,0,0,0,1,0,0,0,1]);};
    expect((await admitFractureProfile(ref,io,profile,substitute)).ok).toBe(false);
    expect((await prepareFractureActivation(event,{io,draftProfile:profile,resolveConvexPoints:substitute})).ok).toBe(false);
    expect(calls).toBe(0);
  }
  io.setBin(proxy.path,good);
  expect((await admitFractureProfile(ref,io,profile)).ok).toBe(true);
  expect((await prepareFractureActivation(event,{io,draftProfile:profile,resolveConvexPoints:resolver})).ok).toBe(true);
});

it('WU08 F08-08：convex只读一次且pivot只减一次，resolver缓存与当次已验点集相互隔离',async()=>{
  const io=makeIO(),profile=JSON.parse(await io.readText(P01)) as FractureAsset,c=profile.chunks[0]!;
  const proxy={path:'assets/fracture/p01-barrel/snapshot-convex.glb',guid:'as_snapshot_convex'};
  c.proxy.shape={type:'convex',mesh:proxy};c.pivot=[10,20,30];io.set(P01,JSON.stringify(profile));
  const meta=JSON.parse(await io.readText(c.mesh.path+'.meta.json'));meta.guid=proxy.guid;io.set(proxy.path+'.meta.json',JSON.stringify(meta));
  const raw=new Float32Array([10,20,30,11,20,30,10,21,30,10,20,31]);io.setBin(proxy.path,makePointCloudGlb(raw));
  const base=io.readBinary;let reads=0,calls=0;
  io.readBinary=async path=>{if(path===proxy.path)reads++;return base(path);};
  const resolve=()=>{calls++;return raw;};
  const result=await prepareFractureActivation(ev(P01,profile.id),{io,resolveConvexPoints:resolve});
  expect(result.ok).toBe(true);expect(reads).toBe(1);expect(calls).toBe(1);
  expect(Array.from(raw)).toEqual([10,20,30,11,20,30,10,21,30,10,20,31]);
  raw.fill(99);
  if(result.ok){const shape=result.activation.chunks[0]!.shape;expect(shape.type).toBe('convex');if(shape.type==='convex')expect(Array.from(shape.points)).toEqual([0,0,0,1,0,0,0,1,0,0,0,1]);}
});

it.each(['object-scale','object-quat','npc-bind','npc-sphere','npc-capsule','npc-convex'])
('WU08静态支持条件 %s 在两种Apply共用准入与prepare前一致拒绝并恢复',async mode=>{
  const io=makeIO(),npc=mode.startsWith('npc'),path=npc?E04:P01,original=await io.readText(path),profile=JSON.parse(original) as FractureAsset,c=profile.chunks[0]!;
  const ref={path,guid:profile.id},event=npc?ev(path,profile.id,{target:{kind:'npc',runId:'static-support',id:1,slot:0,generation:1},npcPose:e04Pose(()=>[...IDENTITY16])}):ev(path,profile.id);
  expect((await admitFractureProfile(ref,io)).ok).toBe(true);
  if(mode==='object-scale')c.bind.scale=[1,2,1];
  if(mode==='object-quat')c.bind.rotation=[0,0,0,2];
  if(mode==='npc-bind')c.bind.position[0]=1;
  if(mode==='npc-sphere')c.proxy.shape={type:'sphere',radius:.2};
  if(mode==='npc-capsule')c.proxy.shape={type:'capsule',radius:.2,halfHeight:.3};
  if(mode==='npc-convex')c.proxy.shape={type:'convex',mesh:c.mesh};
  io.set(path,JSON.stringify(profile));
  const admission=await admitFractureProfile(ref,io,profile),prepared=await prepareFractureActivation(event,{io,draftProfile:profile});
  expect(admission.ok).toBe(false);expect(prepared.ok).toBe(false);
  if(!admission.ok&&!prepared.ok)expect(admission.failure).toEqual(prepared.failure);
  io.set(path,original);expect((await admitFractureProfile(ref,io)).ok).toBe(true);expect((await prepareFractureActivation(event,{io})).ok).toBe(true);
});

it('WU08合法未保存配方进入正式prepare，当前隔离/外改身份仍先拒绝，恢复可重试',async()=>{
  const io=makeIO(),disk=JSON.parse(await io.readText(P01)) as FractureAsset;
  const draft=structuredClone(disk);draft.playback.lifetimeSec=9;draft.playback.fadeSec=2;draft.chunks[0]!.proxy.mass=17;
  const prepare=()=>prepareFractureActivation(ev(P01,draft.id),{io,draftProfile:draft,resolveConvexPoints:createGlbConvexResolver()});
  const first=await prepare();expect(first.ok).toBe(true);if(first.ok){expect(first.activation.lifetimeSec).toBe(9);expect(first.activation.fadeSec).toBe(2);expect(first.activation.chunks[0]!.mass).toBe(17);}
  expect(JSON.parse(await io.readText(P01))).toEqual(disk);
  const meta=JSON.parse(await io.readText(P01+'.meta.json'));
  io.set(P01+'.meta.json',JSON.stringify({...meta,userData:{...meta.userData,status:'quarantined'}}));expect((await prepare()).ok).toBe(false);
  io.set(P01+'.meta.json',JSON.stringify(meta));io.set(P01,JSON.stringify({...disk,status:'quarantined'}));expect((await prepare()).ok).toBe(false);
  io.set(P01,JSON.stringify({...disk,id:'as_external'}));expect((await prepare()).ok).toBe(false);
  io.set(P01,JSON.stringify(disk));expect((await prepare()).ok).toBe(true);
});
it('WU08坏草稿不触发二进制读取，future磁盘不能被有效草稿遮蔽',async()=>{
  const io=makeIO(),disk=JSON.parse(await io.readText(P01)) as FractureAsset;
  let reads=0;const base=io.readBinary;io.readBinary=async path=>{reads++;return base(path);};
  const bad=structuredClone(disk);bad.chunks[0]!.proxy.mass=-1;
  const rejected=await prepareFractureActivation(ev(P01,disk.id),{io,draftProfile:bad});expect(rejected.ok).toBe(false);expect(reads).toBe(0);
  io.set(P01,JSON.stringify({...disk,version:999}));const future=await prepareFractureActivation(ev(P01,disk.id),{io,draftProfile:disk});expect(future.ok).toBe(false);expect(reads).toBe(0);
});

it.each(['source','chunk','convex'] as const)('WU08 F08-01：当前 %s sidecar隔离在二进制/World前拒绝，草稿不能绕过且恢复可重试',async kind=>{
  const io=makeIO(),profile=JSON.parse(await io.readText(P01)) as FractureAsset;
  const chunk=profile.chunks[0]!;
  const ref=kind==='source'?profile.source.model:kind==='chunk'?chunk.mesh:{path:'assets/fracture/p01-barrel/test-convex.glb',guid:chunk.mesh.guid};
  if(kind==='convex'){
    chunk.proxy.shape={type:'convex',mesh:ref};
    io.set(ref.path+'.meta.json',await io.readText(chunk.mesh.path+'.meta.json'));
    io.set(P01,JSON.stringify(profile));
  }
  const meta=JSON.parse(await io.readText(ref.path+'.meta.json'));
  const base=io.readBinary;let reads=0;
  io.readBinary=async path=>{reads++;return base(path===ref.path&&kind==='convex'?chunk.mesh.path:path);};
  const prepare=(draft=false)=>prepareFractureActivation(ev(P01,profile.id),{io,...(draft?{draftProfile:profile}:{}),resolveConvexPoints:createGlbConvexResolver()});
  expect((await prepare()).ok).toBe(true);reads=0;
  io.set(ref.path+'.meta.json',JSON.stringify({...meta,userData:{...meta.userData,status:'quarantined'}}));
  for(const draft of [false,true]){
    const result=await prepare(draft);expect(result.ok).toBe(false);
    if(!result.ok){expect(result.failure.stage).toBe('quarantined');expect(result.failure.detail).toContain(ref.path);}
    expect(reads).toBe(0);
  }
  io.set(ref.path+'.meta.json',JSON.stringify(meta));expect((await prepare(true)).ok).toBe(true);expect(reads).toBeGreaterThan(0);
});

it.each(['source','chunk','convex','assemblyScale'] as const)('WU08 F08-04：当前磁盘 %s 只读漂移不能被合法作者草稿遮蔽',async kind=>{
  const io=makeIO(),profile=JSON.parse(await io.readText(P01)) as FractureAsset;
  if(kind==='convex')profile.chunks[0]!.proxy.shape={type:'convex',mesh:{...profile.chunks[0]!.mesh}};
  io.set(P01,JSON.stringify(profile));
  const draft=structuredClone(profile);draft.playback.lifetimeSec=9;draft.chunks[0]!.proxy.mass=17;
  const prepare=(withDraft:boolean)=>prepareFractureActivation(ev(P01,profile.id),{io,...(withDraft?{draftProfile:draft}:{}),resolveConvexPoints:createGlbConvexResolver()});
  expect((await prepare(true)).ok).toBe(true);
  const changed=structuredClone(profile);
  if(kind==='source')changed.source.model.guid='as_current_external_wrong';
  if(kind==='chunk')changed.chunks[0]!.mesh.guid='as_current_external_wrong';
  if(kind==='convex'&&changed.chunks[0]!.proxy.shape.type==='convex')changed.chunks[0]!.proxy.shape.mesh.guid='as_current_external_wrong';
  if(kind==='assemblyScale')changed.assemblyScale=2;
  io.set(P01,JSON.stringify(changed));
  let reads=0;const base=io.readBinary;io.readBinary=async path=>{reads++;return base(path);};
  const rejected=await prepare(true);expect(rejected.ok).toBe(false);expect(reads).toBe(0);
  if(!rejected.ok){expect(rejected.failure.stage).toBe('profile-validate');expect(rejected.failure.detail).toContain('只读');}
  if(kind!=='assemblyScale')expect((await prepare(false)).ok).toBe(false);
  io.set(P01,JSON.stringify(profile));const recovered=await prepare(true);expect(recovered.ok).toBe(true);
  if(recovered.ok){expect(recovered.activation.lifetimeSec).toBe(9);expect(recovered.activation.chunks[0]!.mass).toBe(17);}
  expect(draft.playback.lifetimeSec).toBe(9);expect(draft.chunks[0]!.proxy.mass).toBe(17);
});
it('WU08当前磁盘仅作者参数变化时，合法未保存参数仍可预览而不强制Save',async()=>{
  const io=makeIO(),profile=JSON.parse(await io.readText(P01)) as FractureAsset,draft=structuredClone(profile);
  draft.playback.lifetimeSec=9;draft.chunks[0]!.proxy.mass=17;
  profile.playback.lifetimeSec=11;profile.chunks[0]!.proxy.mass=3;io.set(P01,JSON.stringify(profile));
  const result=await prepareFractureActivation(ev(P01,profile.id),{io,draftProfile:draft});expect(result.ok).toBe(true);
  if(result.ok){expect(result.activation.lifetimeSec).toBe(9);expect(result.activation.chunks[0]!.mass).toBe(17);}
  expect(JSON.parse(await io.readText(P01))).toEqual(profile);
});

it.each(['source','chunk','convex'] as const)('WU08 F08-05/06：Apply共用当前 %s 完整引用准入，九类坏引用拒绝并恢复',async kind=>{
  const io=makeIO(),profile=JSON.parse(await io.readText(P01)) as FractureAsset;
  const chunk=profile.chunks[0]!;
  const ref=kind==='source'?profile.source.model:kind==='chunk'?chunk.mesh:{path:'assets/fracture/p01-barrel/admission-convex.glb',guid:'as_admission_convex'};
  if(kind==='convex'){
    const meta=JSON.parse(await io.readText(chunk.mesh.path+'.meta.json'));meta.guid=ref.guid;
    io.set(ref.path+'.meta.json',JSON.stringify(meta));io.setBin(ref.path,await io.readBinary(chunk.mesh.path));
    chunk.proxy.shape={type:'convex',mesh:ref};io.set(P01,JSON.stringify(profile));
  }
  const originalMeta=await io.readText(ref.path+'.meta.json'),base=io.readBinary;
  const draft=structuredClone(profile);draft.playback.lifetimeSec=9;draft.chunks[0]!.proxy.mass=17;
  const options={io,draftProfile:draft,resolveConvexPoints:createGlbConvexResolver()};
  let fault='',reads=0;
  io.readBinary=async path=>{reads++;if(path===ref.path){if(fault==='binary-missing')throw new Error('current binary missing');if(fault==='binary-invalid')return new ArrayBuffer(4);if(fault==='binary-content'){const b=new ArrayBuffer(20),v=new DataView(b);v.setUint32(0,0x46546c67,true);v.setUint32(4,2,true);v.setUint32(8,20,true);v.setUint32(16,0x4e4f534a,true);return b;}if(fault==='binary-nonfinite')return makePointCloudGlb(new Float32Array([NaN,0,0,1,0,0,0,1,0,0,0,1]));}return base(path);};
  expect((await admitFractureProfile({path:P01,guid:profile.id},io,draft)).ok).toBe(true);
  for(const mode of ['guid','kind','quarantined','future','meta-missing','binary-missing','binary-invalid','binary-content','binary-nonfinite']){
    const meta=JSON.parse(originalMeta);
    if(mode==='guid')meta.guid='as_wrong_current';
    if(mode==='kind')meta.kind='fracture';
    if(mode==='quarantined')meta.userData={...meta.userData,status:'quarantined'};
    if(mode==='future')meta.schemaVersion=999;
    io.set(ref.path+'.meta.json',mode==='meta-missing'?undefined as unknown as string:JSON.stringify(meta));fault=mode;reads=0;
    const expected=mode==='quarantined'?'quarantined':mode==='meta-missing'?'ref-read':mode.startsWith('binary-')?'ref-binary':'ref-identity';
    const results=[await admitFractureProfile({path:P01,guid:profile.id},io,draft),await prepareFractureActivation(ev(P01,profile.id),options),await prepareFractureActivation(ev(P01,profile.id),{io,resolveConvexPoints:options.resolveConvexPoints})];
    for(const result of results){expect(result,kind+'/'+mode).toMatchObject({ok:false,failure:{stage:expected}});if(!result.ok)expect(result.failure.detail).toContain(ref.path);}
    if(!mode.startsWith('binary-'))expect(reads).toBe(0);
    io.set(ref.path+'.meta.json',originalMeta);fault='';
    const recovered=await admitFractureProfile({path:P01,guid:profile.id},io,draft);expect(recovered.ok).toBe(true);if(recovered.ok){expect(recovered.profile.playback.lifetimeSec).toBe(9);expect(recovered.profile.chunks[0]!.proxy.mass).toBe(17);}
    expect((await prepareFractureActivation(ev(P01,profile.id),options)).ok).toBe(true);
    expect(draft.playback.lifetimeSec).toBe(9);expect(JSON.parse(await io.readText(P01))).toEqual(profile);
  }
});
it('死亡身份、完整准入和姿态烘焙共享当次解析，不重读配方或同一chunk',async()=>{
  const io=makeIO(),profile=e04Profile(),base=io.readBinary,text=io.readText,reads=new Map<string,number>();
  io.readBinary=async path=>{reads.set(path,(reads.get(path)??0)+1);return base(path);};
  io.readText=async path=>{reads.set(path,(reads.get(path)??0)+1);return text(path);};
  const opened=await openFracturePreparation({path:E04,guid:profile.id},{io},true);
  expect(opened.ok).toBe(true);if(!opened.ok)return;
  const admitted=await opened.preparation.admit();expect(admitted.ok).toBe(true);
  if(admitted.ok)for(const c of profile.chunks)expect(admitted.chunks.get(c.mesh.path)?.mesh.vertices.length).toBeGreaterThan(0);
  expect((await prepareFractureActivation(ev(E04,profile.id,{target:{kind:'npc',runId:'admission-bytes',slot:0,id:1,generation:1},npcPose:e04Pose(()=>[...IDENTITY16])}),{io,preparation:opened.preparation})).ok).toBe(true);
  expect(reads.get(E04)).toBe(1);
  for(const c of profile.chunks)expect(reads.get(c.mesh.path)).toBe(1);
});

/** 内存 IO 端口：从 glob 取文本/二进制；可被测试外改以模拟 sidecar 状态变化。 */
function makeIO(
  overrides: Record<string, string> = {},
  binOverrides: Record<string, ArrayBuffer> = {},
): FractureAssetIO & { set(path: string, v: string): void; setBin(path: string, v: ArrayBuffer): void } {
  const store = new Map<string, string>();
  for (const [k, v] of Object.entries(textGlob)) {
    // k 形如 ../../../assets/fracture/...；规范化为 assets/ 前缀
    store.set(k.replace(/^.*?(?=assets\/)/, ''), v);
  }
  for (const [k, v] of Object.entries(srcMetaGlob)) {
    store.set(k.replace(/^.*?(?=assets\/)/, ''), v);
  }
  for (const [k, v] of Object.entries(charMetaGlob)) {
    store.set(k.replace(/^.*?(?=assets\/)/, ''), v);
  }
  for (const [k, v] of Object.entries(overrides)) store.set(k, v);
  const binStore = new Map<string, ArrayBuffer>();
  for (const [k, v] of Object.entries(binOverrides)) binStore.set(k, v);
  const binLoaderByPath = new Map<string, () => Promise<Uint8Array>>();
  for (const [k, loader] of Object.entries({ ...binLoaders, ...modelLoaders, ...charLoaders })) {
    binLoaderByPath.set(k.replace(/^.*?(?=assets\/)/, ''), loader);
  }
  return {
    async readText(path: string) {
      const v = store.get(path);
      if (v === undefined) throw new Error('未找到资产：' + path);
      return v;
    },
    async readBinary(path: string) {
      const over = binStore.get(path);
      if (over !== undefined) return over;
      const loader = binLoaderByPath.get(path);
      if (loader === undefined) throw new Error('未找到二进制资产：' + path);
      const bytes = await loader();
      // 复制到独立 ArrayBuffer，避免与模块缓存共享（与真实 IO 语义一致）
      return bytes.slice().buffer;
    },
    set(path: string, v: string) { store.set(path, v); },
    setBin(path: string, v: ArrayBuffer) { binStore.set(path, v); },
  };
}

/** 点集包围盒（仅位置分量）。 */
function bounds(pts: Float32Array): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pts.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (pts[i + k]! < min[k]!) min[k] = pts[i + k]!;
      if (pts[i + k]! > max[k]!) max[k] = pts[i + k]!;
    }
  }
  return { min, max };
}

/** 手写合法 GLB：单 mesh 单 primitive，只有 POSITION（无 node 变换）。 */
function makePointCloudGlb(positions: Float32Array): ArrayBuffer {
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: positions.length / 3, type: 'VEC3' }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: positions.byteLength }],
    buffers: [{ byteLength: positions.byteLength }],
  };
  const encoded = new TextEncoder().encode(JSON.stringify(json));
  const jsonSize = Math.ceil(encoded.length / 4) * 4;
  const out = new Uint8Array(28 + jsonSize + positions.byteLength);
  const header = new DataView(out.buffer);
  header.setUint32(0, 0x46546c67, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, out.length, true);
  header.setUint32(12, jsonSize, true);
  header.setUint32(16, 0x4e4f534a, true);
  out.fill(32, 20, 20 + jsonSize);
  out.set(encoded, 20);
  header.setUint32(20 + jsonSize, positions.byteLength, true);
  header.setUint32(24 + jsonSize, 0x004e4942, true);
  out.set(new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength), 28 + jsonSize);
  return out.buffer;
}

/** 与准入判定同口径的非退化检查：存在「离基面距离 > 1e-6」的第四点。 */
function hasNonCoplanar(pts: Float32Array): boolean {
  const n = pts.length / 3;
  let maxDist = 0, i0 = 0, i1 = 1;
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
    const dx = pts[a*3]!-pts[b*3]!, dy = pts[a*3+1]!-pts[b*3+1]!, dz = pts[a*3+2]!-pts[b*3+2]!;
    const d = dx*dx + dy*dy + dz*dz;
    if (d > maxDist) { maxDist = d; i0 = a; i1 = b; }
  }
  const ax = pts[i0*3]!, ay = pts[i0*3+1]!, az = pts[i0*3+2]!;
  const abx = pts[i1*3]!-ax, aby = pts[i1*3+1]!-ay, abz = pts[i1*3+2]!-az;
  let maxArea = 0, i2 = -1;
  for (let a = 0; a < n; a++) {
    if (a === i0 || a === i1) continue;
    const acx = pts[a*3]!-ax, acy = pts[a*3+1]!-ay, acz = pts[a*3+2]!-az;
    const nx = aby*acz - abz*acy, ny = abz*acx - abx*acz, nz = abx*acy - aby*acx;
    const area = nx*nx + ny*ny + nz*nz;
    if (area > maxArea) { maxArea = area; i2 = a; }
  }
  if (maxArea < 1e-12 || i2 < 0) return false;
  const cx = pts[i2*3]!, cy = pts[i2*3+1]!, cz = pts[i2*3+2]!;
  const nx = aby*(cz-az) - abz*(cy-ay), ny = abz*(cx-ax) - abx*(cz-az), nz = abx*(cy-ay) - aby*(cx-ax);
  const nLen = Math.sqrt(nx*nx + ny*ny + nz*nz) || 1;
  let maxVol = 0;
  for (let a = 0; a < n; a++) {
    if (a === i0 || a === i1 || a === i2) continue;
    const dx = pts[a*3]!-ax, dy = pts[a*3+1]!-ay, dz = pts[a*3+2]!-az;
    const v = Math.abs(nx*dx + ny*dy + nz*dz) / nLen;
    if (v > maxVol) maxVol = v;
  }
  return maxVol > 1e-6;
}

let seq = 0;
function ev(profilePath: string, guid: string, opts: Partial<FractureEvent> = {}): FractureEvent {
  return frozenFractureEvent({
    sequence: ++seq, tick: 0, seed: 42,
    profile: { path: profilePath, guid },
    target: { kind: 'scene-object', runId: 'run-1', nodeId: 'n' + seq },
    position: [0, 2, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1],
    contact: [0, 2, 0], normal: [0, 1, 0], impulse: [1, 2, 0.5],
    source: { weaponId: 'w_pistol', hitSequence: seq },
    ...(opts.target?.kind === 'npc' ? { npcNormalization: IDENTITY16 } : {}),
    ...opts,
  });
}

/** 读 E-04 profile 原文（测试自身解析，不复用被测实现）。 */
function e04Profile(): FractureAsset {
  const key = Object.keys(textGlob).find(k => k.includes('e04-bulwark.fracture.json'))!;
  return JSON.parse(textGlob[key]!);
}

/** 按正式 source skeleton 的全部关节取数，不以单块 boneMap 替代 skin。 */
function e04Pose(fn: (bone: string) => number[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const bone of e04Source.skeleton!.jointNames) if (bone) out[bone] = fn(bone);
  return out;
}

const IDENTITY16 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** 独立参照先加权整矩阵，再乘齐次向量；不调用生产 bake helper。 */
function surfaceOracle(parsed: GltfResult, pose: Readonly<Record<string, readonly number[]>>, normalization: readonly number[]): Float64Array {
  const { vertices, joints, weights } = parsed.mesh;
  const names = parsed.skeleton!.jointNames;
  const transform = (m: readonly number[], p: number[]): number[] => [0, 1, 2, 3].map(
    row => p.reduce((sum, value, col) => sum + value * m[col * 4 + row]!, 0),
  );
  const result = new Float64Array(vertices);
  for (let v = 0; v < vertices.length / VERTEX_FLOATS; v++) {
    const matrix = Array<number>(16).fill(0);
    for (let k = 0; k < 4; k++) {
      const joint = joints![v * 4 + k]!, weight = weights![v * 4 + k]!;
      if (weight <= 0) continue;
      const m = joint === names.length ? IDENTITY16 : pose[names[joint]!]!;
      for (let j = 0; j < 16; j++) matrix[j] = matrix[j]! + weight * m[j]!;
    }
    for (const offset of [0, 3, 6]) {
      const i = v * VERTEX_FLOATS + offset;
      const normalized = transform(normalization, [vertices[i]!, vertices[i + 1]!, vertices[i + 2]!, offset === 0 ? 1 : 0]);
      const xyz = transform(matrix, normalized).slice(0, 3);
      const length = offset === 0 ? 1 : Math.hypot(...xyz);
      for (let axis = 0; axis < 3; axis++) result[i + axis] = xyz[axis]! / length;
    }
  }
  return result;
}

describe('WU-04 生产准入与激活准备（R1）', () => {
  it('P-01 正式 profile 准入成功：12 块全部 large，box 代理，playback 进入激活', async () => {
    const r = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io: makeIO() });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.activation.chunks.length).toBe(12);
    expect(r.activation.chunks.every((c) => c.cls === 'large')).toBe(true);
    expect(r.activation.priority).toBe(2);
    expect(r.activation.lifetimeSec).toBe(4);
    expect(r.activation.fadeSec).toBeCloseTo(0.8);
    // 物理参数来自 profile（质量/摩擦/恢复真实进入 chunk 输入）
    expect(r.activation.chunks[0]!.mass).toBeGreaterThan(0);
    expect(r.activation.chunks[0]!.friction).toBe(0.6);
  }, 30000);

  it('E-04 正式 NPC profile 准入成功：3 大 7 小分层（走 NPC 身份链）', async () => {
    // NPC 事件目标带 slot/id/generation：同一次激活的句柄代次必须能区分回收后的新实体。
    const event = ev(E04, 'as_e04frct', {
      target: { kind: 'npc', runId: 'run-1', slot: 3, id: 42, generation: 2 },
      npcPose: e04Pose(() => [...IDENTITY16]),
    });
    const io=makeIO(),measurements={admissionWallMs:0,chunkDecodeCpuMs:0,poseBakeCpuMs:0,planningCpuMs:0};
    const r = await prepareFractureActivation(event, { io, measurements });
    expect(r).toEqual(await prepareFractureActivation(event,{io}));
    expect(Object.values(measurements).every(v=>Number.isFinite(v)&&v>=0)).toBe(true);
    expect(measurements.poseBakeCpuMs).toBeGreaterThan(0);
    expect(measurements.chunkDecodeCpuMs).toBeGreaterThan(0);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.activation.chunks.filter((c) => c.cls === 'large').length).toBe(3);
    expect(r.activation.chunks.filter((c) => c.cls === 'small').length).toBe(7);
    const remaining = await prepareFractureActivation({ ...event, npcExcludedChunkId: 'arm-l-forearm' }, { io });
    expect(remaining.ok && remaining.activation.chunks.map(c => c.chunkId)).toEqual(
      r.activation.chunks.map(c => c.chunkId).filter(id => id !== 'arm-l-forearm'));
  }, 30000);

  it('WU-07：NPC 事件缺姿态快照在分配前显式拒绝（不回退 bind/T-pose）', async () => {
    const r = await prepareFractureActivation(ev(E04, 'as_e04frct', {
      target: { kind: 'npc', runId: 'run-1', slot: 3, id: 42, generation: 2 },
    }), { io: makeIO() });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failure.stage).toBe('pose-missing');
  }, 30000);

  it('WU-07：正式22骨过渡表面与源mesh独立oracle一致，posed bounds驱动真Rapier', async () => {
    const io = makeIO();
    const sourceRaw = parseGlb(await io.readBinary(e04Profile().source.model.path), null, 'auto', { normalize: false });
    const sk = e04Source.skeleton!;
    expect(sk.joints.length).toBe(22);
    const normalization = Array.from(sk.normalization);
    expect(normalization).not.toEqual(IDENTITY16);
    const palette = bakePosePalette(sk, e04Source.animations, { fps: 8 });
    const fromPose = palette.clipBasePose[0]! + 1, toPose = palette.clipBasePose[1]! + 2;
    const transitions = new PalettePoseTransitions();
    transitions.sample('run-1:42:2', palette, 0, fromPose, 10, 0.5);
    transitions.sample('run-1:42:2', palette, 1, toPose, 10.1, 0.5);
    const blend = transitions.sample('run-1:42:2', palette, 1, toPose, 10.3, 0.5);
    expect(blend.from).not.toBeNull();
    expect(blend.weight).toBeGreaterThan(0);
    expect(blend.weight).toBeLessThan(1);
    const pose: Record<string, number[]> = {};
    let shearCount = 0;
    for (let j = 0; j < sk.joints.length; j++) {
      const mixed = Array.from({ length: 16 }, (_, k) =>
        blend.from![j * 16 + k]! * (1 - blend.weight) + palette.data[(toPose * palette.jointCount + j) * 16 + k]! * blend.weight);
      pose[sk.jointNames[j]!] = mixed;
      const dotXY = mixed[0]! * mixed[4]! + mixed[1]! * mixed[5]! + mixed[2]! * mixed[6]!;
      if (Math.abs(dotXY) > 1e-5) shearCount++;
    }
    expect(shearCount).toBeGreaterThan(0);
    const sourceSurface = surfaceOracle(sourceRaw, pose, normalization);
    const key = (vertices: ArrayLike<number>, i: number) => [0, 1, 2].map(k => vertices[i + k]!.toFixed(5)).join(',');
    const sourceByPosition = new Map<string, number[]>();
    for (let i = 0; i < sourceRaw.mesh.vertices.length; i += VERTEX_FLOATS) {
      const k = key(sourceRaw.mesh.vertices, i);
      sourceByPosition.set(k, [...(sourceByPosition.get(k) ?? []), i]);
    }
    const readCounts = new Map<string, number>();
    const event = ev(E04, 'as_e04frct', {
      target: { kind: 'npc', runId: 'run-1', slot: 3, id: 42, generation: 2 },
      npcPose: pose, npcNormalization: normalization,
      position: [3, -4, 5], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2], scale: [1.7, 1.7, 1.7],
    });
    const r = await prepareFractureActivation(event, { io: {
      readText: path => io.readText(path),
      readBinary: path => { readCounts.set(path, (readCounts.get(path) ?? 0) + 1); return io.readBinary(path); },
    } });
    expect(r.ok, !r.ok ? r.failure.detail : '').toBe(true);
    if (!r.ok) return;
    const matchedSource = new Set<number>();
    let maxError = 0, sourceError = 0, mixedWeightVertices = 0;
    for (const c of r.activation.chunks) {
      expect(readCounts.get(c.mesh.path)).toBe(1);
      const raw = parseGlb(await io.readBinary(c.mesh.path), null, 'auto', { normalize: false });
      expect(raw.skeleton!.jointNames.length).toBe(22);
      const want = surfaceOracle(raw, pose, normalization), got = c.bakedVertices!;
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      expect(got.length).toBe(raw.mesh.vertices.length);
      expect(c.rotation).toEqual(event.rotation);
      expect(c.scale).toBe(1.7);
      for (let i = 0; i < got.length; i += VERTEX_FLOATS) {
        for (let k = 0; k < 9; k++) maxError = Math.max(maxError, Math.abs(got[i + k]! - want[i + k]!));
        expect(Array.from(got.subarray(i + 9, i + 15))).toEqual(Array.from(raw.mesh.vertices.subarray(i + 9, i + 15)));
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis]!, want[i + axis]!);
          max[axis] = Math.max(max[axis]!, want[i + axis]!);
        }
        const v = i / VERTEX_FLOATS;
        if (Array.from(raw.mesh.weights!.subarray(v * 4, v * 4 + 4)).filter(w => w > 0).length > 1) mixedWeightVertices++;
        const candidates = sourceByPosition.get(key(raw.mesh.vertices, i)) ?? [];
        for (const si of candidates) {
          if ([3, 4, 5].some(k => Math.abs(raw.mesh.vertices[i + k]! - sourceRaw.mesh.vertices[si + k]!) > 2e-5)) continue;
          matchedSource.add(si);
          for (let k = 0; k < 6; k++) sourceError = Math.max(sourceError, Math.abs(got[i + k]! - sourceSurface[si + k]!));
        }
        // event 为90度yaw：世界 xyz 的闭式结果，无需复用生产四元数函数。
        const fromBody = [
          c.position[0] + 1.7 * (got[i + 2]! - c.pivot![2]),
          c.position[1] + 1.7 * (got[i + 1]! - c.pivot![1]),
          c.position[2] - 1.7 * (got[i]! - c.pivot![0]),
        ];
        const expectedWorld = [3 + 1.7 * want[i + 2]!, -4 + 1.7 * want[i + 1]!, 5 - 1.7 * want[i]!];
        for (let axis = 0; axis < 3; axis++) maxError = Math.max(maxError, Math.abs(fromBody[axis]! - expectedWorld[axis]!));
      }
      const center = min.map((value, k) => (value + max[k]!) / 2);
      for (let k = 0; k < 3; k++) expect(c.pivot![k]!).toBeCloseTo(center[k]!, 5);
      expect(c.shape.type).toBe('box');
      if (c.shape.type === 'box') for (let k = 0; k < 3; k++) expect(c.shape.halfExtents[k]!).toBeCloseTo((max[k]! - min[k]!) / 2, 5);
      expect(c.position[0]).toBeCloseTo(3 + 1.7 * center[2]!, 5);
      expect(c.position[1]).toBeCloseTo(-4 + 1.7 * center[1]!, 5);
      expect(c.position[2]).toBeCloseTo(5 - 1.7 * center[0]!, 5);
    }
    expect(mixedWeightVertices).toBeGreaterThan(100);
    expect(matchedSource.size, '源表面共享顶点覆盖').toBe(sourceRaw.mesh.vertices.length / VERTEX_FLOATS);
    expect(sourceError).toBeLessThan(3e-5);
    expect(maxError).toBeLessThan(3e-5);
    const backend = new RapierFractureBackend(rapier, { fixedStepSec: 1 / 60, gravity: [0, 0, 0] });
    const rt = createFractureRuntime(backend);
    try {
      const activation = { ...r.activation, chunks: r.activation.chunks.map(c => ({ ...c,
        linearVelocity: [0, 0, 0] as const, angularVelocity: [0, 0, 0] as const,
      })) };
      const original = activation.chunks.map(c => new Float32Array(c.bakedVertices!));
      expect(rt.play(activation).accepted).toBe(true);
      // runtime 入队时复制，准备结果/外部后续改动不能污染活动 mesh。
      for (const c of activation.chunks) c.bakedVertices!.fill(0);
      rt.stepOnce();
      expect(rt.stats.rigidActive).toBe(3);
      expect(rt.stats.simplifiedActive).toBe(7);
      for (let i = 0; i < activation.chunks.length; i++) {
        const input = activation.chunks[i]!, active = rt.active.find(c => c.mesh.guid === input.mesh.guid)!;
        expect(active.bakedVertices).toEqual(original[i]);
        expect(active.bakedVertices).not.toBe(input.bakedVertices);
        if (input.cls !== 'large') continue;
        const body = backend.snapshot(active.handle)!;
        expect(body).not.toBeNull();
        for (let k = 0; k < 3; k++) expect(body.position[k]!).toBeCloseTo(input.position[k]!, 5);
        for (let k = 0; k < 4; k++) expect(body.rotation[k]!).toBeCloseTo(input.rotation[k]!, 5);
      }
      for (let k = 0; k < 5; k++) rt.stepOnce();
      for (const c of activation.chunks) expect(readCounts.get(c.mesh.path)).toBe(1);
    } finally { rt.dispose(); }
    expect(backend.ledger.destroyed).toBe(true);
  }, 30000);

  it.each([
    ['非均匀尺度', [4, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0.5, -0.25, 1]],
    ['shear', [1, 0, 0, 0, 0.5, 1, 0, 0, 0, 0, 1, 0, 0.5, -0.25, 1, 1]],
    ['reflection', [-2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0.5, -0.25, 1, 1]],
  ])('WU-07：%s 完整烘入顶点而非刚体分解/镜像近似', async (_label, matrix) => {
    const pose = e04Pose(() => [...matrix]);
    const io = makeIO();
    const r = await prepareFractureActivation(ev(E04, 'as_e04frct', {
      target: { kind: 'npc', runId: 'run-1', slot: 3, id: 42, generation: 2 }, npcPose: pose,
    }), { io });
    expect(r.ok, !r.ok ? r.failure.detail : '').toBe(true);
    if (!r.ok) return;
    for (const c of r.activation.chunks) {
      const raw = parseGlb(await io.readBinary(c.mesh.path), null, 'auto', { normalize: false });
      const want = surfaceOracle(raw, pose, IDENTITY16);
      let error = 0;
      for (let i = 0; i < want.length; i++) error = Math.max(error, Math.abs(c.bakedVertices![i]! - want[i]!));
      expect(error).toBeLessThan(3e-5);
      expect(c.rotation).toEqual([0, 0, 0, 1]);
      expect(c.scale).toBe(1);
    }
  }, 30000);

  it.each(['missing-joint', 'short-matrix', 'nan', 'infinity', 'projective', 'missing-normalization', 'bad-normalization', 'singular-normalization'])
  ('WU-07：%s 在分配前拒绝', async kind => {
    const pose = e04Pose(() => [...IDENTITY16]);
    // 选一个不在 boneMap 中的关节，旧单骨近似会漏过。
    const bone = Object.keys(pose).find(n => !Object.values(e04Profile().npc!.boneMap).includes(n))!;
    expect(bone).toBeDefined();
    let normalization: number[] | undefined = [...IDENTITY16];
    if (kind === 'missing-joint') delete pose[bone];
    if (kind === 'short-matrix') pose[bone] = IDENTITY16.slice(0, 15);
    if (kind === 'nan') pose[bone]![5] = NaN;
    if (kind === 'infinity') pose[bone]![12] = Infinity;
    if (kind === 'projective') pose[bone]![3] = 0.25;
    if (kind === 'missing-normalization') normalization = undefined;
    if (kind === 'bad-normalization') normalization = IDENTITY16.slice(0, 15);
    if (kind === 'singular-normalization') normalization![0] = 0;
    const event = ev(E04, 'as_e04frct', {
      target: { kind: 'npc', runId: 'run-1', slot: 3, id: 42, generation: 2 }, npcPose: pose,
      ...(normalization ? { npcNormalization: normalization } : {}),
    });
    const { npcNormalization: _norm, ...withoutNormalization } = event;
    const r = await prepareFractureActivation(kind === 'missing-normalization' ? withoutNormalization : event, { io: makeIO() });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failure.stage).toBe(kind === 'missing-joint' || kind === 'missing-normalization' ? 'pose-missing' : 'pose-invalid');
  }, 30000);

  it.each(['sphere', 'capsule', 'convex'] as const)('WU-07：NPC %s 代理明确拒绝，不静默错用bind形状', async type => {
    const profile = e04Profile(), c = profile.chunks[0]!;
    c.proxy.shape = type === 'sphere' ? { type, radius: 0.2 }
      : type === 'capsule' ? { type, radius: 0.2, halfHeight: 0.3 }
      : { type, mesh: c.mesh };
    const r = await prepareFractureActivation(ev(E04, 'as_e04frct', {
      target: { kind: 'npc', runId: 'run-1', slot: 3, id: 42, generation: 2 }, npcPose: e04Pose(() => [...IDENTITY16]),
    }), { io: makeIO({ [E04]: JSON.stringify(profile) }) });
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.failure.stage).toBe('proxy-load'); expect(r.failure.detail).toContain(type); }
  }, 30000);

  it('WU-07：缺失正式skin数据与非单位NPC bind均明确拒绝', async () => {
    const profile = e04Profile();
    const event = ev(E04, 'as_e04frct', {
      target: { kind: 'npc', runId: 'run-1', slot: 3, id: 42, generation: 2 }, npcPose: e04Pose(() => [...IDENTITY16]),
    });
    const io = makeIO({}, { [profile.chunks[0]!.mesh.path]: makePointCloudGlb(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 1])) });
    const missing = await prepareFractureActivation(event, { io });
    expect(missing.ok).toBe(false);
    if (!missing.ok) { expect(missing.failure.stage).toBe('ref-binary'); expect(missing.failure.detail).toContain(profile.chunks[0]!.mesh.path); expect(missing.failure.detail).toContain('具名骨架'); }
    profile.chunks[0]!.bind.position[0] = 1;
    const bind = await prepareFractureActivation(event, { io: makeIO({ [E04]: JSON.stringify(profile) }) });
    expect(bind.ok).toBe(false);
    if (!bind.ok) expect(bind.failure.stage).toBe('transform');
  }, 30000);

  it('目标类型与 profile.kind 不匹配时在分配前拒绝', async () => {
    // NPC profile 收到 scene-object 事件
    const r1 = await prepareFractureActivation(ev(E04, 'as_e04frct'), { io: makeIO() });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.failure.stage).toBe('target-kind');
    // 场景物件 profile 收到 NPC 事件
    const r2 = await prepareFractureActivation(ev(P01, 'as_p01frct', {
      target: { kind: 'npc', runId: 'run-1', slot: 1, id: 7, generation: 1 },
    }), { io: makeIO() });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.failure.stage).toBe('target-kind');
  });

  it('引用资产二进制不可读/不是 GLB 时在分配前拒绝', async () => {
    const io = makeIO();
    const original = io.readBinary.bind(io);
    // 令源模型读取失败（只坏这一个路径）
    io.readBinary = async (path: string) => {
      if (path.includes('P-01_baked.glb')) throw new Error('EIO 读取失败');
      return original(path);
    };
    const r = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failure.stage).toBe('ref-binary');

    // 坏文件（LFS 指针/空文件）
    const io2 = makeIO();
    const orig2 = io2.readBinary.bind(io2);
    io2.readBinary = async (path: string) => (path.includes('chunk-0001.glb') ? new ArrayBuffer(12) : orig2(path));
    const r2 = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io: io2 });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.failure.stage).toBe('ref-binary');

    // 不做跨调用缓存：每次准入都重读当前字节。这样才能发现"上次可读、这次失效"。
    let reads = 0;
    const io3 = makeIO();
    const orig3 = io3.readBinary.bind(io3);
    let broken = false;
    io3.readBinary = async (path: string) => {
      reads++;
      if (broken && path.includes('chunk-0001.glb')) throw new Error('EIO 资源已失效');
      return orig3(path);
    };
    const ok1 = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io: io3 });
    expect(ok1.ok).toBe(true);
    const readsAfterFirst = reads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    // 同代第二次仍然重读（不是拿"路径曾成功过"当当前可用性）
    const ok2 = await prepareFractureActivation(ev(P01, 'as_p01frct', { sequence: 999 }), { io: io3 });
    expect(ok2.ok).toBe(true);
    expect(reads).toBeGreaterThan(readsAfterFirst);
    // 同一路径随后失效：下一次准入必须被拒（旧缓存实现会错误放行）
    broken = true;
    const r3 = await prepareFractureActivation(ev(P01, 'as_p01frct', { sequence: 1000 }), { io: io3 });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.failure.stage).toBe('ref-binary');
    // 恢复合法源后可重试成功
    broken = false;
    const r4 = await prepareFractureActivation(ev(P01, 'as_p01frct', { sequence: 1001 }), { io: io3 });
    expect(r4.ok).toBe(true);
  });

  it('错误 GUID（事件/profile/sidecar 不一致）在分配前拒绝', async () => {
    const r = await prepareFractureActivation(ev(P01, 'as_wrong_guid'), { io: makeIO() });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure.stage).toBe('identity');
  });

  it('quarantined 隔离资产在分配前拒绝；恢复 accepted 后可重新准入', async () => {
    const io = makeIO();
    // 外改 profile 为 quarantined
    const p01 = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json']!) as Record<string, unknown>;
    io.set(P01, JSON.stringify({ ...p01, status: 'quarantined' }));
    const r1 = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.failure.stage).toBe('quarantined');
    // 恢复 accepted：下一次准入成功（不缓存隔离状态绕开复查）
    io.set(P01, JSON.stringify({ ...p01, status: 'accepted' }));
    const r2 = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io });
    expect(r2.ok).toBe(true);
  });

  it('打开后外改 sidecar（guid 改成他值）下一次播放重新核对并拒绝', async () => {
    const io = makeIO();
    expect((await prepareFractureActivation(ev(P01, 'as_p01frct'), { io })).ok).toBe(true);
    // 外改 sidecar guid
    const meta = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json.meta.json']!) as Record<string, unknown>;
    io.set(P01 + '.meta.json', JSON.stringify({ ...meta, guid: 'as_tampered' }));
    const r = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failure.stage).toBe('identity');
  });

  it('sidecar kind 非 fracture 拒绝', async () => {
    const meta = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json.meta.json']!) as Record<string, unknown>;
    const io = makeIO({ [P01 + '.meta.json']: JSON.stringify({ ...meta, kind: 'gltf' }) });
    const r = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failure.stage).toBe('identity');
  });

  it('同 seed 同输入的初始运动可复现；不同 seed/来向有对应差异', async () => {
    const a1 = await prepareFractureActivation(ev(P01, 'as_p01frct', { seed: 7 }), { io: makeIO() });
    const a2 = await prepareFractureActivation(ev(P01, 'as_p01frct', { seed: 7 }), { io: makeIO() });
    const b = await prepareFractureActivation(ev(P01, 'as_p01frct', { seed: 8 }), { io: makeIO() });
    expect(a1.ok && a2.ok && b.ok).toBe(true);
    if (!a1.ok || !a2.ok || !b.ok) return;
    // 同 seed：首块线速度完全一致（确定性）
    expect(a1.activation.chunks[0]!.linearVelocity).toEqual(a2.activation.chunks[0]!.linearVelocity);
    // 不同 seed：初始运动有差异
    expect(a1.activation.chunks[0]!.linearVelocity).not.toEqual(b.activation.chunks[0]!.linearVelocity);
    // 不同来向：impulse 反向 → 水平速度符号不同
    const fwd = await prepareFractureActivation(ev(P01, 'as_p01frct', { impulse: [2, 1, 0] }), { io: makeIO() });
    const back = await prepareFractureActivation(ev(P01, 'as_p01frct', { impulse: [-2, 1, 0] }), { io: makeIO() });
    if (fwd.ok && back.ok) {
      expect(Math.sign(fwd.activation.chunks[0]!.linearVelocity[0])).not.toBe(Math.sign(back.activation.chunks[0]!.linearVelocity[0]));
    }
  });

  it('convex 代理需要 resolveConvexPoints 端口；缺失时拒绝', async () => {
    const io = makeIO();
    // 构造含 convex 块的 profile（外改 P-01 第一块为 convex）
    const p01 = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json']!);
    p01.chunks[0].proxy.shape = { type: 'convex', mesh: { path: 'assets/fracture/p01-barrel/chunk-0001.glb', guid: 'as_29a7ad90' } };
    io.set(P01, JSON.stringify(p01));
    const r = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failure.stage).toBe('proxy-load');
  });

  it('profile 格式非法（坏版本/缺块）经 scene 校验拒绝', async () => {
    const io = makeIO({ [P01]: JSON.stringify({ version: 99, id: 'as_p01frct' }) });
    const r = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failure.stage).toBe('profile-validate');
  });

  it('R1：引用资产 sidecar 缺失/外改/guid 不符在分配前拒绝', async () => {
    // 源模型 sidecar 缺失（P-01 源模型在 environment 目录）
    const io1 = makeIO();
    io1.set('assets/environment/models/P-01/tex2/P-01_baked.glb.meta.json', undefined as unknown as string);
    const r1 = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io: io1 });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.failure.stage).toBe('ref-read');

    // 碎块 mesh sidecar guid 被外改
    const chunkMeta = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/chunk-0001.glb.meta.json'] ?? '{}');
    if (Object.keys(chunkMeta).length > 0) {
      const io2 = makeIO({ 'assets/fracture/p01-barrel/chunk-0001.glb.meta.json': JSON.stringify({ ...chunkMeta, guid: 'as_tampered' }) });
      const r2 = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io: io2 });
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.failure.stage).toBe('ref-identity');
    }
  });

  it('R1：凸代理退化（Float32Array(3)）/含非有限值/解析抛错均拒绝', async () => {
    const p01 = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json']!);
    p01.chunks[0].proxy.shape = { type: 'convex', mesh: { path: 'assets/fracture/p01-barrel/chunk-0001.glb', guid: 'as_29a7ad90' } };
    const io = makeIO({ [P01]: JSON.stringify(p01) });

    // 退化：Float32Array(3)
    const r1 = await prepareFractureActivation(ev(P01, 'as_p01frct'), {
      io, resolveConvexPoints: () => new Float32Array(3),
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.failure.stage).toBe('proxy-load');

    // 含 NaN
    const bad = new Float32Array(9); bad[4] = NaN;
    const r2 = await prepareFractureActivation(ev(P01, 'as_p01frct'), {
      io, resolveConvexPoints: () => bad,
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.failure.stage).toBe('proxy-load');

    // 解析抛错
    const r3 = await prepareFractureActivation(ev(P01, 'as_p01frct'), {
      io, resolveConvexPoints: () => { throw new Error('GLB parse fail'); },
    });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.failure.stage).toBe('proxy-load');

    // 端口契约：合法点集（此处是替身常量，仅证明端口被调用，不代表 GLB 解析；
    // 真实 GLB 正路径见下一条「R1：真实 chunk GLB 经生产 resolver」用例）。
    const r4 = await prepareFractureActivation(ev(P01, 'as_p01frct'), {
      io, resolveConvexPoints: () => new Float32Array([0,0,0, 1,0,0, 0,1,0, 0,0,1]),
    });
    expect(r4.ok).toBe(true);

    // 零体积：四点完全重合
    const r5 = await prepareFractureActivation(ev(P01, 'as_p01frct'), {
      io, resolveConvexPoints: () => new Float32Array([0,0,0, 0,0,0, 0,0,0, 0,0,0]),
    });
    expect(r5.ok).toBe(false);
    if (!r5.ok) expect(r5.failure.stage).toBe('proxy-load');

    // 共线：三点共线
    const r6 = await prepareFractureActivation(ev(P01, 'as_p01frct'), {
      io, resolveConvexPoints: () => new Float32Array([0,0,0, 1,0,0, 2,0,0, 3,0,0]),
    });
    expect(r6.ok).toBe(false);
    if (!r6.ok) expect(r6.failure.stage).toBe('proxy-load');

    // 共面：四点在 XY 平面
    const r7 = await prepareFractureActivation(ev(P01, 'as_p01frct'), {
      io, resolveConvexPoints: () => new Float32Array([0,0,0, 1,0,0, 0,1,0, 1,1,0]),
    });
    expect(r7.ok).toBe(false);
    if (!r7.ok) expect(r7.failure.stage).toBe('proxy-load');
  });

  it('R1：真实 chunk GLB 经生产 resolver 解析出非退化凸点集并完成准入', async () => {
    // 这条用例证明的是「真实 GLB 二进制 → scene 的真解析器 → 合法凸点集 → 准入通过」，
    // 不是端口替身：resolver 用生产实现 createGlbConvexResolver()，输入是仓库里
    // 真正的 chunk-0001.glb 字节（?bytes 通道，文件头 glTF）。
    const vecGlob = import.meta.glob('../../../assets/fracture/*/*.glb', { query: '?bytes', import: 'default' }) as Record<string, () => Promise<Uint8Array>>;
    const key = Object.keys(vecGlob).find((k) => /chunk-0001\.glb$/.test(k))!;
    const bytes = await vecGlob[key]!();
    // 输入自证：GLB 魔数 + 版本 2 + 声明长度 == 实际字节数
    const magic = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
    expect(magic).toBe('glTF');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint32(4, true)).toBe(2);
    expect(view.getUint32(8, true)).toBe(bytes.byteLength);
    expect(bytes.byteLength).toBeGreaterThan(1_000_000);

    // 生产 resolver：同一份字节交给真解析器
    const resolver = createGlbConvexResolver();
    const pts = resolver(bytes.slice().buffer);
    expect(pts).toBeInstanceOf(Float32Array);
    expect(pts.length % 3).toBe(0);
    // 顶点缓冲是 15 浮点交错（pos3+normal3+smooth3+uv2+color4）：点数 = 顶点数，
    // 不是 15 倍。旧实现把整块当 XYZ，点数会膨胀 15 倍且 bounds 撑到 [-1,1]。
    const parsed = parseGlb(bytes.slice().buffer, null, 'auto', { normalize: false }).mesh;
    const vertexCount = parsed.vertices.length / VERTEX_FLOATS;
    expect(vertexCount).toBe(5286);
    expect(pts.length / 3).toBe(vertexCount);
    for (let i = 0; i < pts.length; i++) expect(Number.isFinite(pts[i]!)).toBe(true);
    // 坐标 = 资产原始 POSITION（不居中、不贴地）。独立参照：直接读 glTF accessor
    // 的 min/max（不是 parseGlb 输出）——chunk-0001 原始包围盒
    // [-4.5e-5, 0.000285, -3.2e-5] .. [0.300037, 0.300274, 0.299973]。
    const b = bounds(pts);
    expect(b.min[0]).toBeCloseTo(-4.5e-5, 4);
    expect(b.max[0]).toBeCloseTo(0.300037, 4);
    expect(b.min[1]).toBeCloseTo(0.000285, 4);
    expect(b.max[1]).toBeCloseTo(0.300274, 4);
    expect(b.min[2]).toBeCloseTo(-3.2e-5, 4);
    expect(b.max[2]).toBeCloseTo(0.299973, 4);
    // 旧缺陷的包围盒形状（被法线/UV/颜色撑到 ±1）必须排除
    expect(Math.max(b.max[0], b.max[1], b.max[2])).toBeLessThan(0.5);
    // 非退化：存在非共面四点（与准入判定同口径）
    expect(hasNonCoplanar(pts)).toBe(true);

    // 实际 Rapier 形状/接触：从上方竖直投射，命中真实碎块顶面（≈0.30m），
    // 而不是旧缺陷把碰撞体撑成 1m 高后的 ~1.0m。
    // RapierModule 只声明后端用到的窄面；测试这里补上射线查询所需的 API 视图。
    const R = rapier as unknown as {
      World: new (g: { x: number; y: number; z: number }) => {
        createRigidBody(d: unknown): unknown;
        createCollider(d: unknown, b: unknown): unknown;
        step(): void;
        castRay(ray: unknown, maxToi: number, solid: boolean): { timeOfImpact: number } | null;
        free(): void;
      };
      Ray: new (origin: { x: number; y: number; z: number }, dir: { x: number; y: number; z: number }) => unknown;
      RigidBodyDesc: { fixed(): unknown };
      ColliderDesc: { convexHull(p: Float32Array): unknown | null };
    };
    const world = new R.World({ x: 0, y: -9.81, z: 0 });
    const body = world.createRigidBody(R.RigidBodyDesc.fixed());
    const hull = R.ColliderDesc.convexHull(pts);
    expect(hull).not.toBeNull();
    world.createCollider(hull!, body);
    world.step(); // 建立查询管线（castRay 依赖其广相结构）
    // 质心必在凸包内部，保证竖线与凸多面体相交（碎块是弧形薄壁，正中心可能是空的）
    let cx = 0, cz = 0;
    for (let i = 0; i < pts.length; i += 3) { cx += pts[i]!; cz += pts[i + 2]!; }
    cx /= pts.length / 3; cz /= pts.length / 3;
    const hit = world.castRay(new R.Ray({ x: cx, y: 5, z: cz }, { x: 0, y: -1, z: 0 }), 10, true);
    expect(hit).not.toBeNull();
    const topY = 5 - hit!.timeOfImpact;
    expect(topY).toBeGreaterThan(0.05);
    expect(topY).toBeLessThan(0.35);
    world.free();

    // 走完整准入：profile 第一块改为 convex 代理，直接引用同一 chunk GLB
    const p01 = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json']!);
    p01.chunks[0].proxy.shape = { type: 'convex', mesh: { path: 'assets/fracture/p01-barrel/chunk-0001.glb', guid: 'as_29a7ad90' } };
    const io = makeIO({ [P01]: JSON.stringify(p01) });
    const r = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io, resolveConvexPoints: resolver });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // 显示 mesh 的 pivot 必须随激活一起交给运行时（WU-05 首帧放置用）
    expect(r.activation.chunks[0]!.pivot).toEqual([0.162673, 0.114231, 0.168472]);
    const sh = r.activation.chunks[0]!.shape;
    expect(sh.type).toBe('convex');
    if (sh.type === 'convex') {
      expect(sh.points.length).toBe(pts.length);
      // 代理局部系以 pivot 为原点：chunk-0001 raw − pivot(0.162673,0.114231,0.168472)
      const pb = bounds(sh.points);
      expect(pb.min[0]).toBeCloseTo(-0.162673, 4);
      expect(pb.max[0]).toBeCloseTo(0.137364, 4);
      expect(pb.min[1]).toBeCloseTo(-0.113946, 4);
      expect(pb.max[1]).toBeCloseTo(0.186043, 4);
      expect(pb.min[2]).toBeCloseTo(-0.168472, 4);
      expect(pb.max[2]).toBeCloseTo(0.131501, 4);
    }

    // 回归监督反例：chunk-0009 的 pivot 远离原始包围盒原点
    // （raw y 0.6005..0.9005，pivot.y=0.789352）。代理必须以 pivot 为原点，
    // 否则 body 在 pivot 上而碰撞体仍以原始原点为基准，整体错位约 0.79m。
    const p09 = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json']!);
    const c9 = p09.chunks.find((c: { chunkId: string }) => c.chunkId === 'chunk-0009');
    c9.proxy.shape = { type: 'convex', mesh: { path: 'assets/fracture/p01-barrel/chunk-0009.glb', guid: c9.mesh.guid } };
    // 只留这一块，便于定位（必须在序列化进 IO 之前裁剪）
    p09.chunks = [c9];
    const io9 = makeIO({ [P01]: JSON.stringify(p09) });
    const r9 = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io: io9, resolveConvexPoints: resolver });
    expect(r9.ok).toBe(true);
    if (!r9.ok) return;
    const sh9 = r9.activation.chunks[0]!.shape;
    expect(sh9.type).toBe('convex');
    if (sh9.type === 'convex') {
      const pb = bounds(sh9.points);
      // raw(0009) = [-0.000045,0.600549,-0.000032]..[0.297902,0.900504,0.298546]
      expect(pb.min[0]).toBeCloseTo(-0.162939, 4);
      expect(pb.max[0]).toBeCloseTo(0.135008, 4);
      expect(pb.min[1]).toBeCloseTo(-0.188803, 4);
      expect(pb.max[1]).toBeCloseTo(0.111152, 4);
      expect(pb.min[2]).toBeCloseTo(-0.158422, 4);
      expect(pb.max[2]).toBeCloseTo(0.140156, 4);
      // 关键：代理不再以原始原点（y≈0.6→0.0 附近）为基准
      expect(pb.max[1]).toBeLessThan(0.2);
      expect(pb.min[1]).toBeGreaterThan(-0.3);
    }

    // 负例：同一 resolver 对损坏 GLB 必须抛错（证明它真的在解析，不是忽略输入）
    expect(() => resolver(new ArrayBuffer(12))).toThrow();
  });

  it('R1：带已知非零偏移的合法 GLB 按解析布局取 POSITION（独立参照）', () => {
    // 独立参照：手写一份合法 GLB，顶点在 x∈[10,14]、y∈[2,6]、z∈[20,24]。
    // parseGlb(buffer, null, 'auto') 的规整化合同 = node 变换烘焙 + 居中 XZ + 底面贴 0
    // （不缩放），因此期望坐标可闭式算出：x'∈[-2,2]、y'∈[0,4]、z'∈[-2,2]。
    // 若把交错缓冲当 XYZ，点数会是 5×15 且 bounds 会被法线撑到 ±1 附近。
    const positions = new Float32Array([
      10, 2, 20,
      14, 2, 20,
      10, 6, 24,
      10, 2, 24,
      14, 6, 24,
    ]);
    const glb = makePointCloudGlb(positions);
    const pts = createGlbConvexResolver()(glb);
    expect(pts.length / 3).toBe(5);
    // 代理局部系 = 资产原始坐标（pivot 由 prepare 负责减去，resolver 不居中）
    const got = [...pts].map((v) => Math.round(v * 1e6) / 1e6);
    expect(got).toEqual([
      10, 2, 20,
      14, 2, 20,
      10, 6, 24,
      10, 2, 24,
      14, 6, 24,
    ]);
    const b = bounds(pts);
    expect(b.min).toEqual([10, 2, 20]);
    expect(b.max).toEqual([14, 6, 24]);
  });

  it('事件/bind 旋转必须是有限单位四元数（分配前拒绝）', async () => {
    // 零四元数：姿态退化，Rapier 不报错但物理失效，必须在准入阶段拒绝
    const r1 = await prepareFractureActivation(ev(P01, 'as_p01frct', {
      rotation: [0, 0, 0, 0] as [number, number, number, number],
    }), { io: makeIO() });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.failure.stage).toBe('transform');

    // 非单位四元数
    const r2 = await prepareFractureActivation(ev(P01, 'as_p01frct', {
      rotation: [0, 0, 0, 3] as [number, number, number, number],
    }), { io: makeIO() });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.failure.stage).toBe('transform');

    // bind.rotation 同样拒绝
    const p01 = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json']!);
    p01.chunks[0].bind.rotation = [0, 0, 0, 0];
    const r3 = await prepareFractureActivation(ev(P01, 'as_p01frct'), {
      io: makeIO({ [P01]: JSON.stringify(p01) }),
    });
    expect(r3.ok).toBe(false);
    // 零 bind 四元数会被 scene 的 profile 校验更早拒绝（profile-validate）；
    // 若校验放宽，transform 层的单位长度检查仍是第二道闸。
    if (!r3.ok) expect(['profile-validate', 'transform']).toContain(r3.failure.stage);
  });

  it('事件 normal 参与初始运动（无 impulse 时由来向决定方向）', async () => {
    const withImpulse = ev(P01, 'as_p01frct', { impulse: null, normal: [1, 0, 0] });
    const reversed = ev(P01, 'as_p01frct', { impulse: null, normal: [-1, 0, 0] });
    const a = await prepareFractureActivation(withImpulse, { io: makeIO() });
    const b = await prepareFractureActivation(reversed, { io: makeIO() });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    // 来向反转后，同一块的水平初速度符号必须相反（不能完全相同）
    const va = a.activation.chunks[0]!.linearVelocity[0];
    const vb = b.activation.chunks[0]!.linearVelocity[0];
    expect(Math.sign(va)).not.toBe(Math.sign(vb));
    expect(va).toBeGreaterThan(0);
    expect(vb).toBeLessThan(0);
  });

  it('R6：capsule 代理的 halfHeight→全高→圆柱段半高语义逐级正确', async () => {
    // profile capsule：halfHeight=0.5（含端帽的总半高）、radius=0.25
    // → chunk 输入 height = 2*halfHeight = 1.0（全高）
    // → 后端 capsule 圆柱段半高 = height/2 - radius = 0.25
    // 世界顶点高度 = 圆柱半高 + radius = 0.5（相对 body 中心）。
    const p01 = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json']!);
    p01.chunks = [{
      ...p01.chunks[0],
      proxy: { ...p01.chunks[0].proxy, shape: { type: 'capsule', halfHeight: 0.5, radius: 0.25 } },
    }];
    const io = makeIO({ [P01]: JSON.stringify(p01) });
    const r = await prepareFractureActivation(ev(P01, 'as_p01frct'), { io });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.activation.chunks[0]!.shape).toEqual({ type: 'capsule', radius: 0.25, height: 1 });
  });

  it('R6：bind 旋转/尺度组合、事件世界 TRS、非均匀尺度拒绝', async () => {
    // 构造 pivot=[1,0,0]、bind 绕 Z 旋转 90°、均匀 scale=3 的单块 profile
    const p01 = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json']!);
    p01.chunks = [{
      chunkId: 'c1', class: 'large',
      mesh: { path: 'assets/fracture/p01-barrel/chunk-0001.glb', guid: 'as_29a7ad90' },
      bind: { position: [0, 0, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], scale: [3, 3, 3] },
      pivot: [1, 0, 0],
      proxy: { shape: { type: 'box', halfExtents: [0.15, 0.15, 0.15] }, mass: 1.5, friction: 0.6, restitution: 0.35, collisionGroup: 'debris' },
    }];
    const io = makeIO({ [P01]: JSON.stringify(p01) });
    const r = await prepareFractureActivation(ev(P01, 'as_p01frct', { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }), { io });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // bind: pivot[1,0,0] * scale[3,3,3] = [3,0,0]；绕 Z 转 90° → [0,3,0]；event 单位 TRS → 世界 [0,3,0]
    expect(r.activation.chunks[0]!.position[0]).toBeCloseTo(0, 5);
    expect(r.activation.chunks[0]!.position[1]).toBeCloseTo(3, 5);
    expect(r.activation.chunks[0]!.position[2]).toBeCloseTo(0, 5);
    // 姿态含 bind 旋转（非单位四元数）
    expect(Math.abs(r.activation.chunks[0]!.rotation[2])).toBeCloseTo(Math.SQRT1_2, 4);
    // 尺度 = bind.scale * event.scale = 3
    expect(r.activation.chunks[0]!.scale).toBeCloseTo(3, 5);

    // 非均匀事件尺度拒绝
    const r2 = await prepareFractureActivation(ev(P01, 'as_p01frct', { scale: [1, 2, 3] }), { io: makeIO() });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.failure.stage).toBe('transform');

    // P2：bindT ≠ 0 钉住变换链——bind 平移不随 bind 旋转/尺度改变（公式 T + R·S·pivot）。
    // 同 pivot/旋转/尺度，bindT 从 [0,0,0] 改为 [10,20,30]：世界位置应恰好平移 [10,20,30]。
    const p01b = JSON.parse(textGlob['../../../assets/fracture/p01-barrel/p01-barrel.fracture.json']!);
    p01b.chunks = [{
      chunkId: 'c1', class: 'large',
      mesh: { path: 'assets/fracture/p01-barrel/chunk-0001.glb', guid: 'as_29a7ad90' },
      bind: { position: [10, 20, 30], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], scale: [3, 3, 3] },
      pivot: [1, 0, 0],
      proxy: { shape: { type: 'box', halfExtents: [0.15, 0.15, 0.15] }, mass: 1.5, friction: 0.6, restitution: 0.35, collisionGroup: 'debris' },
    }];
    const io2 = makeIO({ [P01]: JSON.stringify(p01b) });
    const r3 = await prepareFractureActivation(ev(P01, 'as_p01frct', { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }), { io: io2 });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    // bind 局部质心 = bindT + bindR·(bindS·pivot) = [10,20,30] + [0,3,0] = [10,23,30]
    expect(r3.activation.chunks[0]!.position[0]).toBeCloseTo(10, 5);
    expect(r3.activation.chunks[0]!.position[1]).toBeCloseTo(23, 5);
    expect(r3.activation.chunks[0]!.position[2]).toBeCloseTo(30, 5);
  });
});
