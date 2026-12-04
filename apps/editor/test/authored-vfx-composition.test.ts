import { afterEach, expect, it, vi } from 'vitest';
import type { RendererCore } from '@aether/render';
import type { SceneDocument } from '@aether/scene';
import { RuntimeSession, loadLevelRuntime, type PlaySession } from '@aether/zombie-game';
import scene from '../../../assets/scenes/sandbox/vfx-m3-author.scene.json';
import motion from '../../../assets/vfx/comic-motion.vfx.json';
import motionMeta from '../../../assets/vfx/comic-motion.vfx.json.meta.json';
import pistol from '../../../assets/vfx/comic-pistol.vfx.json';
import pistolMeta from '../../../assets/vfx/comic-pistol.vfx.json.meta.json';
import { PlayVfx } from '../src/services/play-vfx';
import { readVfxTexture } from '../src/services/vfx-assets';

vi.mock('../src/services/vfx-assets',async original=>({...await original<typeof import('../src/services/vfx-assets')>(),readVfxTexture:vi.fn()}));
vi.mock('@aether/render',()=>({VfxPass:class {
  instances=[]; stats={draws:0,buffers:2,textures:0}; gpu=null; addTexture(){this.stats.textures++;}
  destroy(){this.stats.buffers=0;this.stats.textures=0;} drawable(){return true;}
}}));
afterEach(()=>{vi.resetAllMocks();vi.unstubAllGlobals();});

function formalPlay(withScene=true) {
  const doc=scene as unknown as SceneDocument;
  const pistolRef={path:'assets/vfx/comic-pistol.vfx.json',guid:pistol.id};
  const ref={path:'assets/vfx/comic-motion.vfx.json',guid:motion.id};
  const sources:Record<string,unknown>={[ref.path]:motion,[ref.path+'.meta.json']:motionMeta,[pistolRef.path]:pistol,[pistolRef.path+'.meta.json']:pistolMeta};
  const fetch=vi.fn(async (input:string)=>{
    const path=new URL(input,'https://editor.test').searchParams.get('path')!, source=sources[path];
    return source?new Response(JSON.stringify(source)):new Response(null,{status:404});
  });
  vi.stubGlobal('fetch',fetch);
  const core={vfx:null} as RendererCore;
  const runtime=new RuntimeSession({desc:loadLevelRuntime(doc).desc!,seed:7});
  const advance=(target:number)=>{while(runtime.tick<target)runtime.step();};
  const play=new PlayVfx(core), session={runtime} as unknown as PlaySession;
  const close=vi.fn();vi.mocked(readVfxTexture).mockImplementation(async()=>({width:96,close} as unknown as ImageBitmap));
  play.start(session,withScene ? doc : undefined);
  advance(1);
  return {play,session,advance,ref};
}

it('formal sandbox VfxEmitter consumes the migrated asset through Play, beside old single-effect consumers',async()=>{
  const {play,advance,session}=formalPlay();
  await vi.waitFor(()=>{
    play.update(session);
    expect(play.snapshot().authored.composition?.born).toBe(3);
    expect(play.snapshot().authored.ready).toHaveLength(5);
    expect(play.planner.ready.has('pistol')).toBe(true);
  });
  const particles=()=>play.planner.pool.active.filter(p=>p.key.startsWith('combo:'));
  expect(particles()).toHaveLength(3);expect(particles()[0]!.position).toEqual([expect.closeTo(1.8),expect.closeTo(.8),expect.closeTo(1.8)]);
  advance(4);play.update(session);expect(particles()).toHaveLength(15);expect(particles()[0]!.age).toBeCloseTo(.1);
  play.update(session);expect(particles()).toHaveLength(15);
  advance(67);play.update(session);expect(particles()).toHaveLength(0);
  play.stop();expect(play.snapshot()).toMatchObject({authored:{composition:null},pool:{active:0},gpu:null,lastReleased:{buffers:0,textures:0}});
});

it('late decorative requests deduplicate, close expired or cancelled decodes, and do not restore Stop resources',async()=>{
  const {play,advance,session,ref}=formalPlay(false);
  await vi.waitFor(()=>expect(play.planner.ready.has('pistol')).toBe(true));
  const event={id:'x',tick:0,seed:7,anchor:{position:[0,1,0]} as const};
  let finish!:(bitmap:ImageBitmap)=>void;
  vi.mocked(readVfxTexture).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  const pending=play.playComposition(session,ref,'layered-sprite-demo',event);
  await vi.waitFor(()=>expect(finish).toBeDefined());
  await play.playComposition(session,ref,'layered-sprite-demo',event);
  const previous=play.snapshot().gpu?.textures;
  advance(100);
  const close=vi.fn();finish({width:96,close} as unknown as ImageBitmap);await pending;
  expect(close).toHaveBeenCalledOnce();expect(play.snapshot().gpu?.textures).toBe(previous);
  play.update(session);expect(play.snapshot().authored.composition).toBeNull();

  let finishStop!:(bitmap:ImageBitmap)=>void;
  vi.mocked(readVfxTexture).mockImplementationOnce(()=>new Promise(resolve=>{finishStop=resolve;}));
  const after=play.playComposition(session,ref,'layered-sprite-demo',{...event,id:'after',tick:99});
  await vi.waitFor(()=>expect(finishStop).toBeDefined());play.stop();
  const closeStop=vi.fn();finishStop({width:96,close:closeStop} as unknown as ImageBitmap);await after;
  expect(closeStop).toHaveBeenCalledOnce();expect(play.snapshot().gpu).toBeNull();
});
