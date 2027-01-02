import {expect,it} from 'vitest';import {RibbonHistory} from '@aether/runtime';import type {VfxEffectDefinition} from '@aether/scene';import {buildRibbonMesh} from '../src/vfx-ribbon-mesh';
const e:VfxEffectDefinition={kind:'ribbon',frames:1,texture:{guid:'r',path:'assets/r.svg'},duration:2,size:[.4,1],color:'#ffffff',blend:'alpha',ribbon:{maxPoints:128,minDistance:.01,breakDistance:3,uvMetersPerTile:.5}},view=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
it('turns use truly shared indexed edges and arc-length monotonic UVs',()=>{const h=new RibbonHistory();h.push('x',e,[0,0,0],0,.1);h.push('x',e,[1,0,0],1,.1);h.push('x',e,[1,0,1],2,.1);const m=buildRibbonMesh(h.active,[2,4,4],view);expect(m.vertices).toHaveLength(6*9);expect([...m.indices]).toEqual([0,1,2,1,3,2,2,3,4,3,5,4]);expect([m.vertices[3],m.vertices[21],m.vertices[39]]).toEqual([0,2,4]);expect([...m.vertices].every(Number.isFinite)).toBe(true);expect(m.segments.map(s=>s.depth)).toEqual([0,.5]);});
it('breaks/generations never produce connecting triangles; capacity is bounded',()=>{const h=new RibbonHistory();for(const [key,positions] of [['old',[[0,0,0],[1,0,0],[8,0,0],[9,0,0]]],['new',[[1,0,1],[2,0,1]]]] as const)positions.forEach((p,i)=>h.push(key,e,p,i,.1,4));const m=buildRibbonMesh(h.active,[2,3,4],view);expect(m.segments.map(s=>s.key)).toEqual(['old','old','new']);expect([...m.indices]).toEqual([0,1,2,1,3,2,4,5,6,5,7,6,8,9,10,9,11,10]);const limited=buildRibbonMesh(h.active,[2,3,4],view,3);expect(limited.vertices.length).toBeLessThanOrEqual(3*18);expect(limited.indices.every(i=>i<limited.vertices.length/9)).toBe(true);expect(limited.dropped).toBe(3);});
it('eye/tangent parallel and duplicate geometry stays finite without degenerate triangles',()=>{const h=new RibbonHistory();h.push('x',e,[0,0,0],0,.1);h.push('x',e,[1,0,0],1,.1);const trail=h.active[0]!;trail.points.push({...trail.points[1]!,position:[1,0,0]});const m=buildRibbonMesh([trail],[3,0,0],view);expect([...m.vertices].every(Number.isFinite)).toBe(true);expect(m.degenerate).toBe(1);expect(m.indices).toHaveLength(6);});
it('luminous ribbons reuse the same indexed geometry while carrying unclamped HDR vertex light', () => {
  const build = (glow?: number) => {
    const h = new RibbonHistory(), definition: VfxEffectDefinition = { ...e, blend: 'additive',
      ribbon: { ...e.ribbon!, ...(glow !== undefined && { glow }) } };
    h.push('x',definition,[0,0,0],0,.1); h.push('x',definition,[1,0,1],1,.1);
    return buildRibbonMesh(h.active,[2,4,4],view);
  };
  const flat = build(), luminous = build(4);
  expect(luminous.indices).toEqual(flat.indices);
  expect(luminous.vertices.byteLength).toBe(flat.vertices.byteLength);
  expect(luminous.segments[0]).toMatchObject({luminous:true,indexCount:6});
  expect(luminous.vertices[5]).toBe(4);
  expect(flat.vertices[5]).toBe(1);
});
