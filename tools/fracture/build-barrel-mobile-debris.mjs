#!/usr/bin/env node
/** 用编辑器同一制作入口和 Rapier 求解器生成可复现的 P-01 GLB。 */
import { readFileSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { readGlb } from './glb-io.mjs';
import { writeSidecar } from './build-fracture-assets.mjs';

const directory='assets/fracture/p01-barrel', path=directory+'/mobile-debris.glb';
const profilePath=directory+'/p01-barrel.fracture.json', guid='as_p01debr';
const profile=JSON.parse(readFileSync(profilePath,'utf8'));
const {json}=readGlb(profile.source.model.path);
const {min,max}=json.accessors[json.meshes[0].primitives[0].attributes.POSITION];
const output=await build({stdin:{contents:
  'export {bakeBarrelExplosion} from "@aether/runtime"; export {mobileFractureMotion, parseGlb} from "@aether/scene";',
  resolveDir:process.cwd()},bundle:true,platform:'node',format:'esm',write:false,tsconfig:'tsconfig.check.json'});
const api=await import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'));
const bytes=await api.bakeBarrelExplosion(Math.max(max[0]-min[0],max[2]-min[2])/2,max[1]-min[1]);
const model=api.parseGlb(bytes,null,'auto',{normalize:false,includeNodeMatrices:true}), motion=api.mobileFractureMotion(model);
writeFileSync(path,Buffer.from(bytes));
writeSidecar(path,'gltf',guid,{pieces:motion.pieces.length,triangles:model.triangles,durationSec:motion.duration,
  frameRate:30,simulationHz:120,solver:'Rapier'},'tools/fracture/build-barrel-mobile-debris.mjs');
profile.mobileDebris={path,guid};
writeFileSync(profilePath,JSON.stringify(profile,null,2)+String.fromCharCode(10));
writeSidecar(profilePath,'fracture',profile.id);
console.log(path+'：'+motion.pieces.length+' 片，'+model.triangles+' 面，'+motion.duration+' 秒，'+bytes.byteLength+' 字节');
