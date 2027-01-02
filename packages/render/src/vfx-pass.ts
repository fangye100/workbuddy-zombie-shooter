import {createVfxSpritePipelines} from './vfx-sprite-shader';
import {VfxSoftDepth} from './vfx-soft-depth';
import {sampleVfxVisual} from './vfx-visual';
import {crossVector,dotVector,normalizeVector,scaleVector,subtractVector,type VfxVector} from './vfx-vector';
import type { VfxInstance } from '@aether/runtime';
import type {VfxAnchor} from '@aether/runtime';
import type {VfxEffectDefinition} from '@aether/scene';
import {gpuVfxReason} from '@aether/scene';
import {VfxGpuSimulation} from './vfx-simulation';
import {VfxDecalRenderer} from './vfx-decal';
import type {VfxDecalReceiver} from './vfx-decal-mesh';
import type {VfxDecalInstance} from '@aether/runtime';
import {VfxRibbonRenderer} from './vfx-ribbon';
import type {RibbonTrail} from '@aether/runtime';

type V3=readonly number[];
type VfxTexture = {texture:GPUTexture;group:GPUBindGroup;width:number;height:number};
interface SpriteDraw {
  kind:'sprite'; instance:VfxInstance; age:number; visual:ReturnType<typeof sampleVfxVisual>;
  depth:number; i:number; key:string; blend:VfxEffectDefinition['blend']; soft:boolean;
}
const MAX_TEXTURES=16, MAX_TEXTURE_SIZE=4096;
const SPRITE_FLOATS=24;
const EMPTY_RIBBON_SEGMENTS = [] as const;
const DEFAULT_FLOW_VELOCITY = [0, 1, 0] as const;
const AXIS_X = [1, 0, 0] as const, AXIS_Y = [0, 1, 0] as const, AXIS_Z = [0, 0, 1] as const;

function projectTangent(out: VfxVector, normal: V3, direction: V3): void {
  const dot = dotVector(direction, normal);
  for (let i = 0; i < 3; i++) out[i] = direction[i]! - normal[i]! * dot;
}

function surfaceTangent(out: VfxVector, normal: V3, direction?: V3): void {
  if (direction) {
    projectTangent(out, normal, direction);
    if (!(Math.hypot(out[0], out[1], out[2]) > 1e-8)) projectTangent(out, normal, Math.abs(normal[0]!) > .95 ? AXIS_Z : AXIS_X);
  } else {
    crossVector(out, Math.abs(normal[1]!) > .95 ? AXIS_X : AXIS_Y, normal);
  }
  normalizeVector(out);
}

/** Fixed-capacity instancing. Covered pixels attenuate existing outline mask by (1-alpha). */
export class VfxPass {
  private readonly uniform:GPUBuffer;
  private readonly buffer:GPUBuffer;
  private spriteData:Float32Array<ArrayBuffer>|null=null;
  private readonly sampler:GPUSampler;
  private readonly alpha:GPURenderPipeline;
  private readonly additive:GPURenderPipeline;
  private soft:VfxSoftDepth|null=null;private softAlpha:GPURenderPipeline|null=null;private softAdditive:GPURenderPipeline|null=null;private readonly layout:GPUBindGroupLayout;
  private readonly textures=new Map<string,VfxTexture>();
  private disposed=false;
  gpu:VfxGpuSimulation|null=null;
  ribbon:VfxRibbonRenderer|null=null;
  ribbons:readonly RibbonTrail[]=[];
  private ribbonHadTrails=false;
  decal:VfxDecalRenderer|null=null;decals:readonly VfxDecalInstance[]=[];receivers:readonly VfxDecalReceiver[]=[];
  gpuCompatibilityReason:string|null=null;
  /** Capability seam also permits explicitly labelled validation restrictions. */
  gpuSupport=()=>VfxGpuSimulation.capability(this.device);
  instances:readonly VfxInstance[]=[];
  private ageOffsetSeconds=0;
  private ageOffsetPrefix='';
  readonly stats={active:0,draws:0,uploadedBytes:0,ribbonPoints:0,ribbonSegments:0,ribbonDraws:0,buffers:2,textures:0,destroyedBuffers:0,destroyedTextures:0,softInstances:0,softDepthRebinds:0,decalInstances:0,decalTriangles:0,decalDraws:0};
  constructor(private readonly device:GPUDevice,readonly capacity=256) {
    this.uniform=device.createBuffer({label:'vfx-frame',size:64,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
    this.buffer=device.createBuffer({label:'vfx-instances',size:capacity*SPRITE_FLOATS*Float32Array.BYTES_PER_ELEMENT,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
    this.sampler=device.createSampler({minFilter:'linear',magFilter:'linear',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge'});
    const layout=device.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.VERTEX,buffer:{type:'uniform'}},{binding:1,visibility:GPUShaderStage.VERTEX,buffer:{type:'read-only-storage'}},{binding:2,visibility:GPUShaderStage.FRAGMENT,texture:{}},{binding:3,visibility:GPUShaderStage.FRAGMENT,sampler:{}}]});
    this.layout=layout;const pipelines=createVfxSpritePipelines(device,[layout]);this.alpha=pipelines.alpha;this.additive=pipelines.additive;
  }
  /** A render sample for the current frame; instance ages and pool lifetime stay authoritative. */
  setPresentationAgeOffset(keyPrefix:string, seconds:number):void {
    this.ageOffsetPrefix=keyPrefix;
    this.ageOffsetSeconds=seconds;
  }

  /** Prepare once when a loaded effect declares soft particles, before its first draw. */
  prepareSoftParticles(): void {
    if (this.disposed || this.soft) return;
    const depth = new VfxSoftDepth(this.device);
    try {
      const pipelines = createVfxSpritePipelines(this.device,[this.layout,depth.layout],true);
      this.softAlpha = pipelines.alpha;
      this.softAdditive = pipelines.additive;
      this.soft = depth;
      this.stats.buffers = this.bufferCount();
    } catch (error) {
      depth.destroy();
      this.stats.destroyedBuffers++;
      throw error;
    }
  }

  /** Prepare gameplay ribbon resources before the first eligible combat frame. */
  prepareRibbon(): void {
    if (this.disposed || this.ribbon) return;
    this.ribbon = new VfxRibbonRenderer(this.device,this.uniform,key=>this.textures.get(key));
    this.stats.buffers = this.bufferCount();
  }

  addTexture(key:string,bitmap:ImageBitmap):void {
    if(this.disposed)return;
    this.addTextureBatch([{key,bitmap}]);
  }

  /** Atomic budget admission and synchronous uploads. Async device errors use the existing WebGPU path. */
  addTextureBatch(entries:readonly {key:string;bitmap:ImageBitmap}[]):void {
    if(this.disposed)throw new Error('VFX 会话已停止');
    const pending=new Map<string,ImageBitmap>();
    for(const {key,bitmap} of entries)if(!this.textures.has(key) && !pending.has(key))pending.set(key,bitmap);
    if(this.textures.size+pending.size>MAX_TEXTURES || [...pending.values()].some(b=>b.width>MAX_TEXTURE_SIZE || b.height>MAX_TEXTURE_SIZE)){
      throw new Error('VFX 纹理预算超限（16张/4096px）');
    }
    const uploaded=new Map<string,VfxTexture>();
    try{
      for(const [key,bitmap] of pending)uploaded.set(key,this.uploadTexture(key,bitmap));
    }catch(error){
      for(const {texture} of uploaded.values()){texture.destroy();this.stats.destroyedTextures++;}
      throw error;
    }
    for(const [key,texture] of uploaded)this.textures.set(key,texture);
    this.stats.textures=this.textures.size;
  }

  private uploadTexture(key:string,bitmap:ImageBitmap):VfxTexture {
    const texture=this.device.createTexture({label:`vfx:${key}`,size:[bitmap.width,bitmap.height],format:'rgba8unorm-srgb',usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT});
    try{
      this.device.queue.copyExternalImageToTexture({source:bitmap},{texture,premultipliedAlpha:false},[bitmap.width,bitmap.height]);
      const group=this.device.createBindGroup({layout:this.alpha.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.uniform}},{binding:1,resource:{buffer:this.buffer}},{binding:2,resource:texture.createView()},{binding:3,resource:this.sampler}]});
      return {texture,group,width:bitmap.width,height:bitmap.height};
    }catch(error){texture.destroy();this.stats.destroyedTextures++;throw error;}
  }
  drawable(p:VfxInstance):boolean{const texture=this.textures.get(p.effect.texture.guid);return !this.disposed && p.effect.kind!=='ribbon' && p.effect.kind!=='decal' && !!texture && texture.width%(p.effect.frameWindow?.[1]??p.effect.frames)===0 && (p.effect.orientation!=='surface' || !!p.normal);}
  ribbonDrawable(t:RibbonTrail):boolean{return !this.disposed && this.textures.has(t.effect.texture.guid) && t.points.some((p,i)=>i>0 && !p.breakBefore);}
  private alphaPresent(){return this.decals.some(p=>p.effect.blend==='alpha' && this.textures.has(p.effect.texture.guid)) || this.instances.some(p=>p.effect.blend==='alpha' && this.drawable(p)) || this.ribbons.some(t=>t.effect.blend==='alpha' && this.textures.has(t.effect.texture.guid) && t.points.some((p,i)=>i>0 && !p.breakBefore));}
  private bufferCount(){return 2+(this.gpu?.stats.buffers??0)+(this.ribbon?.stats.buffers??0)+(this.soft?.stats.buffers??0)+(this.decal?.stats.buffers??0);}
  updateGpuEmitter(key:string,effect:VfxEffectDefinition,anchor:VfxAnchor,tick:number,step:number,seed:number,playing=true):string|null {
    if(this.disposed)return 'VFX会话已停止';const reason=this.gpuSupport()??gpuVfxReason(effect)??(this.alphaPresent()?'同屏 CPU alpha（含Ribbon/投影贴花）需要统一排序，GPU发射器使用有界 CPU 兼容':null);this.gpuCompatibilityReason=reason;if(reason){this.gpu?.release(key);this.stats.buffers=this.bufferCount();return reason;}
    if(!this.textures.has(effect.texture.guid))return 'GPU模拟纹理未就绪';this.gpu??=new VfxGpuSimulation(this.device,key=>this.textures.get(key),this.sampler);
    const result=this.gpu.update(key,effect,anchor,tick,step,seed,playing);if(result)this.gpu.release(key);this.stats.buffers=this.bufferCount();return result;
  }
  private drawGpu(encoder:GPUCommandEncoder,color:GPUTextureView,aux:GPUTextureView,depth:GPUTextureView,vp:Float32Array,eye:V3){if(this.alphaPresent()){this.gpuCompatibilityReason='同屏 CPU alpha（含Ribbon/投影贴花）需要统一排序，GPU发射器使用有界 CPU 兼容';if(this.gpu)for(const key of this.gpu.snapshot().keys)this.gpu.release(key);this.stats.buffers=this.bufferCount();this.gpu?.encode(encoder,color,aux,depth,vp,eye);return;}this.gpu?.encode(encoder,color,aux,depth,vp,eye);if(this.gpu){this.stats.draws+=this.gpu.stats.draws;this.stats.uploadedBytes+=this.gpu.stats.uploadedBytes;}}
  draw(encoder:GPUCommandEncoder,color:GPUTextureView,aux:GPUTextureView,depth:GPUTextureView,vp:Float32Array,eye:V3,view:Float32Array,projection:Float32Array):number {
    this.stats.active=0;this.stats.draws=0;this.stats.uploadedBytes=0;this.stats.softInstances=0;
    if(this.disposed)return 0;
    // Far-to-near alpha. Preserve that order; batch only consecutive compatible items.
    const depthOf=(p:V3)=>view[2]!*p[0]!+view[6]!*p[1]!+view[10]!*p[2]!+view[14]!;
    const items:SpriteDraw[]=[];
    let softInstances=0;
    for(const instance of this.instances){
      if(items.length===this.capacity)break;
      if(!this.drawable(instance))continue;
      const e=instance.effect,soft=!!e.softParticle;
      const age=this.ageOffsetSeconds && this.ageOffsetPrefix && instance.key.startsWith(this.ageOffsetPrefix)
        ? instance.age+this.ageOffsetSeconds : instance.age;
      const visual=sampleVfxVisual(instance,age);
      items.push({kind:'sprite',instance,age,visual,depth:depthOf(visual.position),i:0,key:e.texture.guid,blend:e.blend,soft});
      if(soft)softInstances++;
    }
    items.sort((a,b)=>a.depth-b.depth);
    const hasRibbons = this.ribbons.length > 0;
    const prepareRibbons = hasRibbons || this.ribbonHadTrails;
    this.ribbonHadTrails = hasRibbons;
    if (hasRibbons) this.prepareRibbon();
    const segments = prepareRibbons && this.ribbon ? this.ribbon.prepare(this.ribbons,eye,view) : EMPTY_RIBBON_SEGMENTS;
    this.stats.ribbonPoints=this.ribbon?.stats.points??0;this.stats.ribbonSegments=segments.length;this.stats.ribbonDraws=0;this.stats.buffers=this.bufferCount();
    if(this.decals.length)this.decal??=new VfxDecalRenderer(this.device,this.uniform,key=>this.textures.get(key));
    const projected=this.decal?.prepare(this.decals,this.receivers,view)??[];this.stats.decalInstances=this.decal?.stats.instances??0;this.stats.decalTriangles=projected.length;this.stats.decalDraws=0;this.stats.buffers=this.bufferCount();
    if(!items.length && !segments.length && !projected.length){this.drawGpu(encoder,color,aux,depth,vp,eye);return this.stats.draws;}
    const hasSoft=softInstances>0;let softGroup:GPUBindGroup|null=null;if(hasSoft){this.prepareSoftParticles();softGroup=this.soft!.update(depth,projection);}this.stats.softInstances=softInstances;this.stats.softDepthRebinds=this.soft?.stats.viewChanges??0;this.stats.buffers=this.bufferCount();
    const spriteFloats=items.length*SPRITE_FLOATS;
    const data=spriteFloats?(this.spriteData??=new Float32Array(this.capacity*SPRITE_FLOATS)):null;
    if(data){
      const facing: VfxVector = [0, 0, 0], right: VfxVector = [0, 0, 0], up: VfxVector = [0, 0, 0];
      const positionScratch: VfxVector = [0, 0, 0], directionScratch: VfxVector = [0, 0, 0];
      for(let i=0;i<items.length;i++){
        const item=items[i]!,{instance:p,age,visual}=item,e=p.effect,o=i*SPRITE_FLOATS;let position:V3=visual.position;
        item.i=i;
        subtractVector(facing, eye, position); normalizeVector(facing);
        crossVector(right, AXIS_Y, facing); normalizeVector(right);
        crossVector(up, facing, right); normalizeVector(up);
        if (e.kind === 'trail' && p.end) {
          for (let k = 0; k < 3; k++) positionScratch[k] = (p.position[k]! + p.end[k]!) / 2;
          position = positionScratch;
          subtractVector(right, p.end, p.position);
          subtractVector(directionScratch, eye, position);
          crossVector(up, right, directionScratch); normalizeVector(up); scaleVector(up, e.size[1]);
        }
        else {
          if (p.normal && e.orientation !== 'camera') {
            const normal = directionScratch;
            for (let k = 0; k < 3; k++) normal[k] = p.normal[k]!;
            normalizeVector(normal);
            surfaceTangent(right, normal, p.direction);
            crossVector(up, normal, right); normalizeVector(up);
            for (let k = 0; k < 3; k++) positionScratch[k] = position[k]! + normal[k]! * .008;
            position = positionScratch;
          }
          else if(e.flow){
            const velocity=p.velocity??DEFAULT_FLOW_VELOCITY, acceleration=e.emission?.acceleration;
            const projected=directionScratch;
            for(let k=0;k<3;k++)projected[k]=velocity[k]!+(acceleration?.[k]??0)*age;
            const dot=dotVector(projected,facing);
            for(let k=0;k<3;k++)projected[k]=projected[k]!-dot*facing[k]!;
            if(Math.hypot(...projected)>.0001){
              normalizeVector(projected);
              for(let k=0;k<3;k++)up[k]=projected[k]!;
              crossVector(right,up,facing);normalizeVector(right);
            }
          }
          else {
            const angle=(p.seed%6283)/1000,c=Math.cos(angle),s=Math.sin(angle);
            for(let k=0;k<3;k++){const r=right[k]!,u=up[k]!;right[k]=r*c+u*s;up[k]=u*c-r*s;}
          }
          scaleVector(right,e.size[0]*visual.size);scaleVector(up,e.size[1]*visual.size);
        }
        const rgb=visual.color;
        const progress=e.loop?(age%e.duration)/e.duration:age/e.duration;
        const tex=this.textures.get(e.texture.guid)!,frame=(e.frameWindow?.[0]??0)+Math.min(e.frames-1,Math.floor(progress*e.frames)),columns=e.frameWindow?.[1]??e.frames;
        const alpha=p.lifetime===undefined?Math.max(0,1-age/e.duration):Math.min(1,Math.max(0,(p.lifetime-age)/.15));
        data[o]=position[0]!;data[o+1]=position[1]!;data[o+2]=position[2]!;data[o+3]=0;
        data[o+4]=right[0]!;data[o+5]=right[1]!;data[o+6]=right[2]!;data[o+7]=0;
        data[o+8]=up[0]!;data[o+9]=up[1]!;data[o+10]=up[2]!;data[o+11]=0;
        data[o+12]=rgb[0]!;data[o+13]=rgb[1]!;data[o+14]=rgb[2]!;data[o+15]=alpha*visual.alpha;
        data[o+16]=frame/columns+.5/tex.width;data[o+17]=(frame+1)/columns-.5/tex.width;
        data[o+18]=.5/tex.height;data[o+19]=1-.5/tex.height;
        data[o+20]=e.softParticle?.fadeDistance??0;data[o+21]=e.softParticle?.bias??0;
        data[o+22]=e.flow?.strength??0;data[o+23]=e.flow?age*e.flow.speed+p.seed*.013:0;
      }
    }
    this.device.queue.writeBuffer(this.uniform,0,vp as Float32Array<ArrayBuffer>);
    if(data)this.device.queue.writeBuffer(this.buffer,0,data,0,spriteFloats);
    const pass=encoder.beginRenderPass({label:'vfx',colorAttachments:[{view:color,loadOp:'load',storeOp:'store'},{view:aux,loadOp:'load',storeOp:'store'}],depthStencilAttachment:{view:depth,depthReadOnly:true}});
    const order=segments.length || projected.length
      ? [...items,...segments.map(s=>({kind:'ribbon' as const,depth:s.depth,segment:s,key:s.texture,blend:s.blend})),...projected.map(t=>({kind:'decal' as const,depth:t.depth,triangle:t,key:t.texture,blend:t.blend}))].sort((a,b)=>a.depth-b.depth)
      : items;
    for(let i=0;i<order.length;){const first=order[i]!;let end=i+1;
      if(first.kind==='sprite'){while(end<order.length){const n=order[end]!,prev=order[end-1]!;if(n.kind!=='sprite' || prev.kind!=='sprite' || n.key!==first.key || n.blend!==first.blend || n.i!==prev.i+1 || n.soft!==first.soft)break;end++;}pass.setPipeline(first.soft?(first.blend==='additive'?this.softAdditive!:this.softAlpha!):(first.blend==='additive'?this.additive:this.alpha));if(first.soft)pass.setBindGroup(1,softGroup!);pass.setBindGroup(0,this.textures.get(first.key)!.group);pass.draw(6,end-i,0,first.i);}
      else if(first.kind==='ribbon'){let count=first.segment.indexCount;while(end<order.length){const n=order[end]!;if(n.kind!=='ribbon' || n.key!==first.key || n.blend!==first.blend || n.segment.luminous!==first.segment.luminous || n.segment.firstIndex!==first.segment.firstIndex+count)break;count+=n.segment.indexCount;end++;}this.ribbon!.draw(pass,first.segment,count);}
      else{let count=first.triangle.indexCount;while(end<order.length){const n=order[end]!;if(n.kind!=='decal' || n.key!==first.key || n.blend!==first.blend || n.triangle.firstIndex!==first.triangle.firstIndex+count)break;count+=n.triangle.indexCount;end++;}this.decal!.draw(pass,first.triangle,count);}
      this.stats.draws++;i=end;
    }
    pass.end();this.stats.ribbonDraws=this.ribbon?.stats.draws??0;this.stats.decalDraws=this.decal?.stats.draws??0;this.stats.active=items.length+this.stats.decalInstances;this.stats.uploadedBytes=spriteFloats*Float32Array.BYTES_PER_ELEMENT+64+(this.ribbon?.stats.uploadedBytes??0)+(hasSoft?16:0)+(this.decal?.stats.uploadedBytes??0);this.drawGpu(encoder,color,aux,depth,vp,eye);return this.stats.draws;
  }
  destroy():void {if(this.disposed)return;this.disposed=true;this.spriteData=null;this.uniform.destroy();this.buffer.destroy();this.stats.destroyedBuffers+=2;this.gpu?.destroy();this.ribbon?.destroy();this.soft?.destroy();this.decal?.destroy();this.stats.destroyedBuffers+=(this.gpu?.stats.destroyedBuffers??0)+(this.ribbon?.stats.destroyedBuffers??0)+(this.soft?.stats.destroyedBuffers??0)+(this.decal?.stats.destroyedBuffers??0);for(const {texture} of this.textures.values()){texture.destroy();this.stats.destroyedTextures++;}this.textures.clear();this.instances=[];this.ribbons=[];this.decals=[];this.receivers=[];this.stats.active=this.stats.draws=this.stats.buffers=this.stats.textures=this.stats.ribbonPoints=this.stats.ribbonSegments=this.stats.ribbonDraws=this.stats.softInstances=this.stats.decalInstances=this.stats.decalTriangles=this.stats.decalDraws=0;}
}
