import type {RibbonTrail} from '@aether/runtime';
import {buildRibbonMesh,type RibbonSegment} from './vfx-ribbon-mesh';
import {createVfxGeometryPipelines} from './vfx-geometry-pipeline';
/** Shared indexed ribbon geometry; the existing VFX pass owns global transparent ordering. */
export class VfxRibbonRenderer {
 private readonly vertex:GPUBuffer;private readonly index:GPUBuffer;private readonly alpha:GPURenderPipeline;private readonly additive:GPURenderPipeline;private readonly sampler:GPUSampler;private groups=new Map<string,GPUBindGroup>();private disposed=false;
 private mesh:ReturnType<typeof buildRibbonMesh>|null=null;
 private readonly makeLuminous:()=>GPURenderPipeline;
 private luminous:GPURenderPipeline|null=null;
 readonly stats={points:0,vertices:0,indices:0,segments:0,draws:0,uploadedBytes:0,dropped:0,degenerate:0,buffers:2,destroyedBuffers:0};
 constructor(private readonly device:GPUDevice,private readonly frame:GPUBuffer,private readonly texture:(guid:string)=>{texture:GPUTexture}|undefined,readonly capacity=2048){
  const vertex=device.createBuffer({label:'vfx-ribbon-vertices',size:capacity*2*36,usage:GPUBufferUsage.VERTEX|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
  let index:GPUBuffer|undefined;
  try {
   index=device.createBuffer({label:'vfx-ribbon-indices',size:capacity*6*4,usage:GPUBufferUsage.INDEX|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
   this.sampler=device.createSampler({minFilter:'linear',magFilter:'linear',addressModeU:'repeat',addressModeV:'clamp-to-edge'});
   const pipelines=createVfxGeometryPipelines(device,'vfx-ribbon');
   this.alpha=pipelines.alpha;
   this.additive=pipelines.additive;
   this.makeLuminous=pipelines.luminous;
  } catch(error) {
   index?.destroy();
   vertex.destroy();
   throw error;
  }
  this.vertex=vertex;
  this.index=index;
 }
 prepare(trails:readonly RibbonTrail[],eye:readonly number[],view:Float32Array):readonly RibbonSegment[]{this.stats.draws=this.stats.uploadedBytes=0;if(this.disposed)return [];this.mesh=buildRibbonMesh(trails.filter(t=>!!this.texture(t.effect.texture.guid)),eye,view,this.capacity);const m=this.mesh;Object.assign(this.stats,{points:m.vertices.length/18,vertices:m.vertices.length/9,indices:m.indices.length,segments:m.segments.length,dropped:m.dropped,degenerate:m.degenerate});if(m.indices.length){this.device.queue.writeBuffer(this.vertex,0,m.vertices);this.device.queue.writeBuffer(this.index,0,m.indices);this.stats.uploadedBytes=m.vertices.byteLength+m.indices.byteLength;}return m.segments;}
 prepareLuminous():GPURenderPipeline{return this.luminous??=this.makeLuminous();}
 draw(pass:GPURenderPassEncoder,segment:RibbonSegment,indexCount=segment.indexCount){if(this.disposed)return;let group=this.groups.get(segment.texture);if(!group){const texture=this.texture(segment.texture);if(!texture)return;group=this.device.createBindGroup({layout:this.alpha.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.frame}},{binding:1,resource:texture.texture.createView()},{binding:2,resource:this.sampler}]});this.groups.set(segment.texture,group);}pass.setPipeline(segment.luminous?this.prepareLuminous():segment.blend==='alpha'?this.alpha:this.additive);pass.setBindGroup(0,group);pass.setVertexBuffer(0,this.vertex);pass.setIndexBuffer(this.index,'uint32');pass.drawIndexed(indexCount,1,segment.firstIndex);this.stats.draws++;}
 snapshot(){return {...this.stats,vertices:this.mesh?[...this.mesh.vertices]:[],indices:this.mesh?[...this.mesh.indices]:[],segments:this.mesh?.segments.map(s=>({...s}))??[]};}
 /** Diagnostic only; production draws bind the vertex/index buffers directly. */
 async readback(){const m=this.mesh;if(this.disposed || !m?.indices.length)throw new Error('Ribbon没有可读几何');const a=m.vertices.byteLength,b=m.indices.byteLength,read=this.device.createBuffer({label:'vfx-ribbon-diagnostic-readback',size:a+b,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});try{const encoder=this.device.createCommandEncoder();encoder.copyBufferToBuffer(this.vertex,0,read,0,a);encoder.copyBufferToBuffer(this.index,0,read,a,b);this.device.queue.submit([encoder.finish()]);await read.mapAsync(GPUMapMode.READ);const bytes=read.getMappedRange();return {vertices:[...new Float32Array(bytes,0,a/4)],indices:[...new Uint32Array(bytes,a,b/4)],segments:m.segments.map(s=>({...s})),points:this.stats.points};}finally{read.destroy();}}
 destroy(){if(this.disposed)return;this.disposed=true;this.vertex.destroy();this.index.destroy();this.stats.destroyedBuffers+=2;this.stats.buffers=0;this.groups.clear();this.mesh=null;}
}
