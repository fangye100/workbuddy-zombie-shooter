import { expect, it } from 'vitest';
import motion from '../../../assets/vfx/comic-motion.vfx.json';
import { validateVfxAsset, type VfxAsset } from '@aether/scene';
import { VfxPool } from '../src/vfx';
import { vfxCompositionEndTick, vfxCompositionProgram, VfxCompositionScheduler } from '../src/vfx-composition';

const ASSET = motion as unknown as VfxAsset, key = 'layered-sprite-demo', step = 1/30;
const anchor = {position:[1,2,3], direction:[0,1,0]} as const;
const program = vfxCompositionProgram(ASSET,key);

it('validates same-file Sprite references, duplicate IDs, finite times and total enabled budget',()=>{
  expect(validateVfxAsset(ASSET)).toEqual([]);
  const invalid = (change:(asset:VfxAsset)=>void,reason:string)=>{
    const draft=structuredClone(ASSET);change(draft);expect(validateVfxAsset(draft).join('；')).toContain(reason);
  };
  invalid(a=>{a.compositions![key]!.layers[0]!.effectKey=key;},'同一文件中的 Sprite');
  invalid(a=>{const layers=a.compositions![key]!.layers;layers[1]!.id=layers[0]!.id;},'ID 非法或重复');
  invalid(a=>{a.compositions![key]!.layers[0]!.startSec=NaN;},'延迟');
  invalid(a=>{a.compositions!.flame=a.compositions![key]!;},'重名');
  invalid(a=>{a.effects.smoke!.emission!.maxParticles=128;a.compositions![key]!.layers=Array.from({length:3},(_,i)=>({id:'s-'+i,effectKey:'smoke',enabled:true,startSec:0,mode:'continuous',durationSec:1}));},'384 超过 256');
  const gpu=structuredClone(ASSET);gpu.effects.smoke!.backend='gpu';gpu.effects.smoke!.emission!.rate=600;gpu.effects.smoke!.emission!.maxParticles=1024;
  expect(vfxCompositionProgram(gpu,key).layers[2]?.effect.emission).toMatchObject({rate:120,maxParticles:128});
  expect(gpu.effects.smoke!.emission).toMatchObject({rate:600,maxParticles:1024});
});

it('uses one caller-owned pool clock, exact delayed births, reproducible catch-up and no duplicate triggers',()=>{
  const pool=new VfxPool(), scheduler=new VfxCompositionScheduler(pool,step);
  expect(scheduler.start('event',program,anchor,10,7)).toBe(true);
  expect(scheduler.start('event',program,anchor,10,7)).toBe(false);
  const at=(tick:number)=>{pool.advance(step);scheduler.update(tick);};
  at(9);expect(pool.active).toHaveLength(0);
  at(10);expect(pool.active.map(p=>p.age)).toEqual([0,0,0]);
  at(11);at(12);at(13);expect(pool.active).toHaveLength(15);
  expect(pool.active[0]!.age).toBeCloseTo(.1,10);
  scheduler.update(13);expect(pool.active).toHaveLength(15);
  for(let i=14;i<=29;i++)at(i);
  const latePool=new VfxPool(), late=new VfxCompositionScheduler(latePool,step);
  late.start('event',program,anchor,10,7);late.update(29);
  const quantized=(p:VfxPool)=>p.active.map(({key,seed,position,velocity,age})=>({key,seed,position,velocity,ticks:Math.round(age/step)}));
  expect(quantized(latePool)).toEqual(quantized(pool));
  expect(late.stats.skippedExpired).toBe(15);
  const end=10+vfxCompositionEndTick(program,step);
  for(let i=30;i<=end;i++)at(i);
  expect(pool.active).toHaveLength(0);expect(scheduler.snapshot().jobs).toEqual([]);
  expect(scheduler.start('event',program,anchor,10,7)).toBe(false);
  scheduler.clear();expect(scheduler.start('event',program,anchor,0,7)).toBe(true);
  const solo=vfxCompositionProgram(ASSET,key,'sparks');expect(solo.particles).toBe(12);expect(solo.layers.map(x=>x.layer.id)).toEqual(['sparks']);
});
