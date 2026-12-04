import { afterEach,expect,it,vi } from 'vitest';
import { VfxPool,type FractureEvent } from '@aether/runtime';
import { VFX_VERSION } from '@aether/scene';
import { FractureCompanionVfx } from '../src/services/fracture-companion-vfx';

const companion={resource:{path:'assets/vfx/puff.vfx.json',guid:'as_puff'},effectKey:'puff'};
const texture={path:'assets/vfx/puff.svg',guid:'as_puff_texture'};
const event:FractureEvent={sequence:1,tick:1,seed:1,profile:{path:'assets/p01.fracture.json',guid:'as_p01'},
 target:{kind:'scene-object',runId:'a',nodeId:'p01'},rotation:[0,0,0,1],scale:[1,1,1],position:[0,0,0],
 contact:[1,0,0],normal:[0,1,0],impulse:null,source:{weaponId:'pistol',hitSequence:1}};
const json=(value:unknown)=>new Response(JSON.stringify(value),{status:200});

afterEach(()=>vi.unstubAllGlobals());

it('取消挂起的贴图 sidecar 会取消请求，且三轮重开不会突破加载预算',async()=>{
 const waiting:{signal:AbortSignal;finish:()=>void}[]=[];
 const fetchFile=vi.fn((url:string,options:RequestInit)=>{
  const path=new URL(url,'https://probe.local').searchParams.get('path');
  if(path===texture.path+'.meta.json')return new Promise<Response>(resolve=>waiting.push({
   signal:options.signal!,finish:()=>resolve(json({guid:texture.guid,kind:'texture'})),
  }));
  if(path===companion.resource.path+'.meta.json')return Promise.resolve(json({guid:companion.resource.guid,kind:'vfx'}));
  if(path===companion.resource.path)return Promise.resolve(json({version:VFX_VERSION,id:companion.resource.guid,name:'puff',status:'accepted',effects:{
   puff:{kind:'sprite',texture,frames:1,duration:1,size:[1,1],color:'#ffffff',blend:'alpha'},
  }}));
  throw new Error('取消后不应读取贴图：'+path);
 });
 vi.stubGlobal('fetch',fetchFile);
 const pool=new VfxPool(), loaded=new FractureCompanionVfx(pool), acquire=vi.fn(), diagnostic=vi.fn();
 const runs=Array.from({length:32},()=>loaded.play(companion,event,acquire,diagnostic));
 await vi.waitFor(()=>expect(waiting).toHaveLength(32));
 for(let i=0;i<3;i++){
  loaded.clear();
  expect(waiting.every(r=>r.signal.aborted)).toBe(true);
  await loaded.play(companion,event,acquire,diagnostic);
 }
 expect(diagnostic).toHaveBeenCalledTimes(3);
 expect(diagnostic).toHaveBeenLastCalledWith(expect.stringContaining('加载预算已满'));
 const calls=fetchFile.mock.calls.length;
 waiting.splice(0).forEach(r=>r.finish());
 await Promise.all(runs);
 expect(fetchFile).toHaveBeenCalledTimes(calls);
 expect(acquire).not.toHaveBeenCalled();
 expect(pool.active).toHaveLength(0);
 const fresh=loaded.play(companion,event,acquire,diagnostic);
 await vi.waitFor(()=>expect(waiting).toHaveLength(1));
 expect(waiting[0]!.signal.aborted).toBe(false);
 loaded.clear();waiting[0]!.finish();await fresh;
 expect(diagnostic).toHaveBeenCalledTimes(3);
});
