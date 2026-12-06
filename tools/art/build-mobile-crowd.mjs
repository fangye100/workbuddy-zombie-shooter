import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [modulePath, outputDirectory] = process.argv.slice(2);
if (!modulePath || !outputDirectory) throw Error('usage: node tools/art/build-mobile-crowd.mjs <meshoptimizer-1.1.1/meshopt_simplifier.js> <output-directory>');
const { MeshoptSimplifier: meshopt } = await import(pathToFileURL(resolve(modulePath)));
fs.mkdirSync(outputDirectory, { recursive: true });
await meshopt.ready;
const manifest=JSON.parse(fs.readFileSync('assets/_data/asset-manifest.json'));
for(const c of manifest.characters.filter(x=>/^E-0[1-4]$/.test(x.id))){
  const path='assets/'+c.lods.find(o=>o.label.includes('+骨骼')).file;
  const b=fs.readFileSync(path),jsonEnd=20+b.readUInt32LE(12),j=JSON.parse(b.subarray(20,jsonEnd)),bin=b.subarray(jsonEnd+8);
  if (b.readUInt32LE(0)!==0x46546c67 || b.readUInt32LE(4)!==2 || b.readUInt32LE(jsonEnd+4)!==0x004e4942
    || j.meshes?.length!==1 || j.meshes[0].primitives.length!==1 || j.skins?.length!==1
    || j.skins[0].joints.length!==27 || j.animations?.length || j.buffers?.length!==1 || j.extensionsRequired?.length) {
    throw Error(path+' is not a supported single-primitive 27-joint source');
  }
  const p=j.meshes[0].primitives[0];
  const get=i=>{const a=j.accessors[i],v=j.bufferViews[a.bufferView],n={SCALAR:1,VEC2:2,VEC3:3,VEC4:4}[a.type];const t=a.componentType===5126?Float32Array:Uint16Array;
    if (!n || ![5126,5123].includes(a.componentType) || a.sparse || (v.byteStride && v.byteStride!==n*t.BYTES_PER_ELEMENT)) throw Error(path+' unsupported vertex layout');
    return new t(bin.buffer,bin.byteOffset+(v.byteOffset??0)+(a.byteOffset??0),a.count*n);};
  const pos=get(p.attributes.POSITION), normals=get(p.attributes.NORMAL),uv=get(p.attributes.TEXCOORD_0),w=get(p.attributes.WEIGHTS_0),joint=get(p.attributes.JOINTS_0),indices0=Uint32Array.from(get(p.indices));
  // Source author GLBs contain duplicated seam vertices. Weld rows that are already identical before simplifying.
  const stride=32, map=new Map(), remap=new Uint32Array(pos.length/3), old=[];
  for(let v=0;v<remap.length;v++){const key=[...pos.slice(v*3,v*3+3),...normals.slice(v*3,v*3+3),...uv.slice(v*2,v*2+2),...joint.slice(v*4,v*4+4),...w.slice(v*4,v*4+4)].map(x=>Math.round(x*1e6)).join(',');if(!map.has(key)){map.set(key,old.length);old.push(v);}remap[v]=map.get(key);}
  const positions=Float32Array.from(old.flatMap(v=>Array.from(pos.slice(v*3,v*3+3)))), attr=new Float32Array(old.length*stride);
  old.forEach((v,i)=>{attr.set(normals.slice(v*3,v*3+3),i*stride);attr.set(uv.slice(v*2,v*2+2),i*stride+3);for(let n=0;n<4;n++)attr[i*stride+5+joint[v*4+n]]+=w[v*4+n];});
  const idx=Uint32Array.from(indices0,i=>remap[i]);
  const weights=[.08,.08,.08,.12,.12,...Array(27).fill(.25)];
  const n=700;
    const [out,error]=meshopt.simplifyWithAttributes(idx,positions,3,attr,stride,weights,null,n*3,.14,['Permissive','Regularize']);
    const [mapping,count]=meshopt.compactMesh(out); console.log(c.id,n,out.length/3,count,error);
    if(out.length/3>n || error>.04)throw Error(c.id + " silhouette error exceeded the local bake budget");
    const inverse=[]; for(let i=0;i<mapping.length;i++) if(mapping[i]!==0xffffffff)inverse[mapping[i]]=old[i];
    const views=[], chunks=[];let offset=0;
    const add=chunk=>{const pad=(4-chunk.length%4)%4;views.push({buffer:0,byteOffset:offset,byteLength:chunk.length});offset+=chunk.length+pad;chunks.push(chunk,Buffer.alloc(pad));return views.length-1;};
    const cloned=structuredClone(j), retained=new Set([p.indices,...Object.values(p.attributes)]);
    for(let a=0;a<cloned.accessors.length;a++){
      const dest=cloned.accessors[a], src=j.accessors[a], prev=j.bufferViews[src.bufferView];
      let bytes;
      if(a===p.indices){const u=Uint16Array.from(out);bytes=Buffer.from(u.buffer); dest.count=u.length;dest.min=[0];dest.max=[count-1];}
      else if(retained.has(a)){
        const from=get(a), n={VEC2:2,VEC3:3,VEC4:4}[src.type], to=new from.constructor(count*n);
        inverse.forEach((v,i)=>to.set(from.subarray(v*n,v*n+n),i*n)); bytes=Buffer.from(to.buffer);dest.count=count;
        if(dest.min||dest.max){dest.min=Array.from({length:n},(_,k)=>Math.min(...inverse.map(v=>from[v*n+k])));dest.max=Array.from({length:n},(_,k)=>Math.max(...inverse.map(v=>from[v*n+k])));}
      } else bytes=bin.subarray(prev.byteOffset??0,(prev.byteOffset??0)+prev.byteLength);
      dest.bufferView=add(bytes);if(retained.has(a))dest.byteOffset=0;
    }
    for(const im of cloned.images??[]){const prev=j.bufferViews[im.bufferView]; im.bufferView=add(bin.subarray(prev.byteOffset??0,(prev.byteOffset??0)+prev.byteLength));}
    cloned.bufferViews=views; cloned.buffers=[{byteLength:offset}];
    const raw=Buffer.from(JSON.stringify(cloned)),enc=Buffer.concat([raw,Buffer.alloc((4-raw.length%4)%4,32)]),header=Buffer.alloc(20),binHeader=Buffer.alloc(8);
    header.writeUInt32LE(0x46546c67); header.writeUInt32LE(2,4); header.writeUInt32LE(28+enc.length+offset,8);header.writeUInt32LE(enc.length,12);header.writeUInt32LE(0x4e4f534a,16);
    binHeader.writeUInt32LE(offset);binHeader.writeUInt32LE(0x004e4942,4);
    fs.writeFileSync(resolve(outputDirectory,c.id+'-mobile-crowd.glb'),Buffer.concat([header,enc,binHeader,...chunks]),{flag:'wx'});
}
