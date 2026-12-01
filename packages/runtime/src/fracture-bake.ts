import { assembleGlb, MOBILE_DEBRIS_BUDGET, MOBILE_FRACTURE_CLIP } from '@aether/scene';
import { ensureRapier, RapierFractureBackend, type RapierBodySpec } from './fracture-rapier';
import type { FractureBodyHandle } from './fracture';

export interface FractureBakePiece {
  name: string;
  /** Geometry local to the body pivot; start holds the pivot in the assembled prop. */
  positions: readonly number[];
  indices: readonly number[];
  body: RapierBodySpec;
  color: readonly [number, number, number, number];
}

/** Authoring only: solve actual body/ground and body/body contacts, record a GLB TR clip, then free the world. */
export async function bakeFractureGlb(pieces: readonly FractureBakePiece[], durationSec: number, floorY = 0): Promise<ArrayBuffer> {
  const fps = 30, substeps = 4;
  const frames = Math.round(durationSec * fps) + 1;
  if (!Number.isFinite(durationSec) || pieces.length < 2 || pieces.length > MOBILE_DEBRIS_BUDGET.pieces || frames < 2 || frames > MOBILE_DEBRIS_BUDGET.frames ||
    pieces.reduce((n,p)=>n+p.indices.length/3,0) > MOBILE_DEBRIS_BUDGET.triangles) throw new Error('碎裂烘焙超预算');
  const api = await ensureRapier();
  const world = new RapierFractureBackend(api, { fixedStepSec: 1/(fps*substeps) });
  const rows = pieces.map(p => ({handle: { key: p.name, chunkId: p.name, layer: 'rigid' } satisfies FractureBodyHandle, t: [] as number[], r: [] as number[]}));
  try {
    // Asset-space test stage for the offline bake; no scene or gameplay collider is changed.
    world.upsertStatic('bake-floor', { position:[0,floorY-.15,0], rotation:[0,0,0,1], shape:{type:'box',halfExtents:[24,.15,24]} });
    pieces.forEach((p,i)=>world.addBody(rows[i]!.handle, p.body));
    for (let frame=0; frame<frames; frame++) {
      if (frame > 0) for(let k=0;k<substeps;k++) world.step((frame-1)*substeps+k);
      for (const row of rows) {
        const pose = world.snapshot(row.handle);
        if (!pose) throw new Error('缺失碎块刚体：'+row.handle.chunkId);
        row.t.push(...pose.position);
        const last=row.r.length-4;
        const flip=last>=0 && pose.rotation.reduce((dot,v,k)=>dot+v*row.r[last+k]!,0)<0;
        row.r.push(...(flip ? pose.rotation.map(v=>-v) : pose.rotation));
      }
    }
    // Lock to a physically settled last sample rather than cutting while a fragment is flying.
    if (rows.some(row=>{
      const pose=world.snapshot(row.handle)!;
      return !pose.sleeping && (Math.hypot(...pose.linearVelocity)>0.08 || Math.hypot(...pose.angularVelocity)>0.3);
    })) throw new Error('烘焙末帧尚未落稳，请降低冲量或延长时长');
  } finally { world.destroy(); }

  const chunks: Uint8Array[] = [], bufferViews: object[] = [], accessors: object[] = [];
  let offset = 0;
  function access(data: Float32Array | Uint32Array, type: string, stride: number, bounds=false) {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const count = data.length/stride;
    const min=Array.from({length:stride},()=>Infinity), max=min.map(()=>-Infinity);
    if(bounds) for(let i=0;i<data.length;i++) { const d=i%stride;min[d]=Math.min(min[d]!,data[i]!);max[d]=Math.max(max[d]!,data[i]!); }
    bufferViews.push({buffer:0,byteOffset:offset,byteLength:bytes.length});
    chunks.push(bytes);offset+=bytes.length;
    return accessors.push({bufferView:bufferViews.length-1,type,count,componentType:data instanceof Float32Array?5126:5125,
      ...(bounds ? {min,max} : {})})-1;
  }
  const times = access(Float32Array.from({length:frames},(_,i)=>i/fps),'SCALAR',1,true);
  const samplers: object[] = [], channels: object[] = [];
  const meshes=pieces.map((p,node)=>{
    const row=rows[node]!;
    for(const [path,values] of [['translation',row.t],['rotation',row.r]] as const) {
      const output=access(new Float32Array(values),path==='translation'?'VEC3':'VEC4',path==='translation'?3:4);
      channels.push({sampler:samplers.length,target:{node,path}});
      samplers.push({input:times,output,interpolation:'LINEAR'});
    }
    return {primitives:[{attributes:{POSITION:access(new Float32Array(p.positions),'VEC3',3,true)},
      indices:access(new Uint32Array(p.indices),'SCALAR',1),material:node}]};
  });
  const bin=new Uint8Array(offset);let at=0;for(const data of chunks){bin.set(data,at);at+=data.length;}
  // GLB 打开未播放时，默认静置在第 0 帧；播放时同一根节点由绝对 TR 轨道驱动。
  const nodes=pieces.map((p,mesh)=>({ name:p.name,mesh,translation:rows[mesh]!.t.slice(0,3) }));
  const glb=assembleGlb({asset:{version:'2.0',generator:'Aether Rapier fracture bake'},scene:0,scenes:[{nodes:nodes.map((_,i)=>i)}],
    nodes,meshes,bufferViews,accessors,buffers:[{byteLength:bin.length}],
    materials:pieces.map(p=>({pbrMetallicRoughness:{baseColorFactor:p.color,roughnessFactor:.8}})),
    animations:[{name:MOBILE_FRACTURE_CLIP,samplers,channels}]},bin);
  if(glb.byteLength>MOBILE_DEBRIS_BUDGET.bytes) throw new Error('爆炸动画 GLB 超过 32 KiB');
  return glb;
}
