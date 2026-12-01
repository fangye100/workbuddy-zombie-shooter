import { describe, expect, it } from 'vitest';
import { mobileFractureMotion, parseGlb } from '@aether/scene';
import { bakeBarrelExplosion } from '../src/barrel-fracture-recipe';

const parse = (bytes:ArrayBuffer)=>parseGlb(bytes,null,'auto',{normalize:false,includeNodeMatrices:true});

describe('油桶爆炸物理烘焙',()=>{
  it('入库动画具备升空、旋转、真实落地反弹及稳定末帧；历史静态网格无轨道不能冒充',async()=>{
    const load=Object.values(import.meta.glob('/assets/fracture/p01-barrel/mobile-debris.glb',{query:'?bytes',import:'default'}))[0]!;
    const bytes=(await load() as Uint8Array).slice().buffer;
    const model=parse(bytes), clip=mobileFractureMotion(model);
    expect(model.triangles).toBe(180);
    expect(clip.duration).toBe(4.5);
    expect(clip.pieces).toHaveLength(3);
    for(const p of clip.pieces){
      const y=Array.from(p.translation.values).filter((_,i)=>i%3===1);
      const top=Math.max(...y.slice(0,12));
      expect(top-y[0]!).toBeGreaterThan(.15);
      expect(y.slice(15,34).some((h,i)=>h<-.2&&y[i+16]!>h+.003)).toBe(true);
      expect(Math.hypot(...p.rotation.values.slice(18,21))).toBeGreaterThan(.35);
      expect(Math.max(...y.slice(-12))-Math.min(...y.slice(-12))).toBeLessThan(.001);
    }
    expect(()=>mobileFractureMotion({...model,animations:[]})).toThrow('缺少有效的爆炸动画');
  });

  it('制作端用同一 Rapier 解算：修改向上初速改变轨迹，导出有可解码 TR',async()=>{
    const a=mobileFractureMotion(parse(await bakeBarrelExplosion(.3,.9,1.25,2.15,7)));
    const b=mobileFractureMotion(parse(await bakeBarrelExplosion(.3,.9,1.25,2.65,7)));
    expect(b.pieces[0]!.translation.values[19]!-a.pieces[0]!.translation.values[19]!).toBeGreaterThan(.04);
    expect(Math.abs(a.pieces[0]!.translation.values.at(-2)! + .45)).toBeLessThan(.13);
    expect(Math.abs(b.pieces[0]!.translation.values.at(-2)! + .45)).toBeLessThan(.13);
  });
});
