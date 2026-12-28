import {afterEach,expect,it,vi} from 'vitest';
import {mat4,perspective,ortho} from '@aether/core';
import {SceneDepth} from '../src/scene-depth';
import {VfxSoftDepth,linearVfxDepth,projectionDepthCoefficients,softParticleFade} from '../src/vfx-soft-depth';
afterEach(()=>vi.unstubAllGlobals());
it('linearizes actual perspective/ortho projection depth in metres and fades monotonically at intersections',()=>{
 for(const mode of ['perspective','ortho']){const p=mat4();if(mode==='perspective')perspective(p,Math.PI/4,1.5,.1,200);else ortho(p,4,1.5,.1,200);const c=projectionDepthCoefficients(p),encode=(distance:number)=>(c[0]*-distance+c[1])/(c[2]*-distance+c[3]);for(const d of [.1,1,10,100])expect(linearVfxDepth(encode(d),c)).toBeCloseTo(d,6);const surface=encode(10),soft={fadeDistance:.5,bias:.01};expect(softParticleFade(surface,encode(10),c,soft)).toBe(0);expect(softParticleFade(surface,encode(9.74),c,soft)).toBeCloseTo(.5,6);expect(softParticleFade(surface,encode(9),c,soft)).toBe(1);expect(softParticleFade(1,encode(199.9),c,soft)).toBe(1);expect(softParticleFade(surface,encode(11),c,soft)).toBe(0);}
});
it('core depth resize destroys the old allocation once and invalidates Play depth groups without transferring ownership',()=>{
 vi.stubGlobal('GPUTextureUsage',{RENDER_ATTACHMENT:1,TEXTURE_BINDING:2});vi.stubGlobal('GPUBufferUsage',{UNIFORM:1,COPY_DST:2});vi.stubGlobal('GPUShaderStage',{FRAGMENT:2});const textures:any[]=[],buffers:any[]=[],groups:any[]=[],device:any={queue:{writeBuffer:vi.fn()},createTexture:(d:any)=>{const t={...d,destroy:vi.fn(),createView:()=>({texture:t})};textures.push(t);return t;},createBuffer:(d:any)=>{const b={...d,destroy:vi.fn()};buffers.push(b);return b;},createBindGroupLayout:()=>({}),createBindGroup:(d:any)=>{groups.push(d);return d;}};
 const writes:{source:Float32Array;uploaded:number[]}[]=[];
 device.queue.writeBuffer.mockImplementation((_buffer:GPUBuffer,_offset:number,source:Float32Array)=>{
  writes.push({source,uploaded:Array.from(source)});
 });
 const depth=new SceneDepth(device),soft=new VfxSoftDepth(device),p=mat4();
 perspective(p,Math.PI/4,1.5,.1,200);
 depth.resize(800,600);
 const first=depth.view!;
 const group=soft.update(first,p);
 const perspectiveCoefficients=projectionDepthCoefficients(p);
 ortho(p,4,1.5,.1,200);
 expect(soft.update(first,p)).toBe(group);
 expect(groups).toHaveLength(1);
 expect(writes[1]!.source).toBe(writes[0]!.source);
 expect(writes[0]!.uploaded).toEqual(perspectiveCoefficients);
 expect(writes[1]!.uploaded).toEqual(projectionDepthCoefficients(p));
 expect(soft.stats.uploadedBytes).toBe(16);

 depth.resize(800,600);expect(depth.view).toBe(first);
 depth.resize(400,300);expect(textures[0].destroy).toHaveBeenCalledOnce();expect(textures[1].usage).toBe(3);
 soft.update(depth.view!,p);expect(groups).toHaveLength(2);expect(soft.stats.viewChanges).toBe(2);
 expect(writes[2]!.source).toBe(writes[0]!.source);
 soft.destroy();soft.destroy();expect(buffers[0].destroy).toHaveBeenCalledOnce();expect(textures[1].destroy).not.toHaveBeenCalled();
 expect(()=>soft.update(depth.view!,p)).toThrow('softParticle 会话已销毁');expect(writes).toHaveLength(3);
 depth.destroy();depth.destroy();expect(textures[1].destroy).toHaveBeenCalledOnce();expect(depth.stats).toMatchObject({created:2,destroyed:2,generation:2});
});
