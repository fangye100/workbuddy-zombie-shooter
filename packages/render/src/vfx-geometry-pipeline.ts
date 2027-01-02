const SHADER=/* wgsl */`
struct Frame {vp:mat4x4f};
@group(0) @binding(0) var<uniform> frame:Frame;
@group(0) @binding(1) var image:texture_2d<f32>;
@group(0) @binding(2) var samp:sampler;
struct Out {@builtin(position) position:vec4f,@location(0) uv:vec2f,@location(1) color:vec4f};
@vertex fn vs(@location(0) position:vec3f,@location(1) uv:vec2f,@location(2) color:vec4f)->Out {var o:Out;o.position=frame.vp*vec4f(position,1);o.uv=uv;o.color=color;return o;}
struct Fragment {@location(0) color:vec4f,@location(1) aux:vec4f};
@fragment fn fs(i:Out)->Fragment {let t=textureSample(image,samp,i.uv);let a=t.a*i.color.a;if(a<.003){discard;}var o:Fragment;o.color=vec4f(t.rgb*i.color.rgb*a,a);o.aux=vec4f(0,0,0,a);return o;}
@fragment fn fs_glow(i:Out)->Fragment {
 let across=abs(i.uv.y*2.0-1.0);
 let core=1.0-smoothstep(.065,.34,across);
 let skirt=(1.0-smoothstep(.13,1.0,across))*.44;
 let peak=max(i.color.r,max(i.color.g,i.color.b));
 let tint=mix(i.color.rgb,vec3f(peak),core*.56);
 let intensity=i.color.a*(core*.88+skirt);
 var o:Fragment;
 o.color=vec4f(tint*intensity,clamp(intensity,0.0,1.0));
 o.aux=vec4f(0,0,0,o.color.a*.70);
 return o;
}
`;
/** Common indexed world-position/UV/premultiplied-color pipelines for real VFX geometry. */
export function createVfxGeometryPipelines(device:GPUDevice,label:string){const module=device.createShaderModule({label:label,code:SHADER});
  const layout=device.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.VERTEX,buffer:{type:'uniform'}},{binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{}},{binding:2,visibility:GPUShaderStage.FRAGMENT,sampler:{}}]}),pipelineLayout=device.createPipelineLayout({bindGroupLayouts:[layout]});
  const pipeline=(additive:boolean,glow=false)=>device.createRenderPipeline({label:label+'-'+(glow?'luminous':additive?'additive':'alpha'),layout:pipelineLayout,vertex:{module,entryPoint:'vs',buffers:[{arrayStride:36,attributes:[{shaderLocation:0,offset:0,format:'float32x3'},{shaderLocation:1,offset:12,format:'float32x2'},{shaderLocation:2,offset:20,format:'float32x4'}]}]},fragment:{module,entryPoint:glow?'fs_glow':'fs',targets:[{format:'rgba16float',blend:{color:{srcFactor:'one',dstFactor:additive?'one':'one-minus-src-alpha'},alpha:{srcFactor:'one',dstFactor:'one-minus-src-alpha'}}},{format:'rgba16float',writeMask:GPUColorWrite.ALPHA,blend:{color:{srcFactor:'zero',dstFactor:'one'},alpha:{srcFactor:'zero',dstFactor:'one-minus-src-alpha'}}}]},primitive:{topology:'triangle-list'},depthStencil:{format:'depth24plus',depthCompare:'less-equal',depthWriteEnabled:false}});return {alpha:pipeline(false),additive:pipeline(true),luminous:()=>pipeline(true,true)};
}
