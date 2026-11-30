#!/usr/bin/env node
/** P-01 手机专用：三块压扁的桶皮合成一个无贴图网格。坐标为油桶局部米，Y=0 为落地面。 */
import { readFileSync, writeFileSync } from 'node:fs';
import { GlbBuilder } from './glb-io.mjs';
import { writeSidecar } from './build-fracture-assets.mjs';

const directory = 'assets/fracture/p01-barrel';
const path = directory + '/mobile-debris.glb';
const profilePath = directory + '/p01-barrel.fracture.json';
const guid = 'as_p01debr';
// 从上看是三个不规则弧形薄钢片，折脊抬高，保留轮廓和厚度。
const pieces = [
  [[-.39,.023,-.15],[-.23,.036,-.23],[-.05,.025,-.17],[-.08,.097,-.045],[-.23,.13,.015],[-.39,.025,-.03]],
  [[.055,.021,-.16],[.19,.036,-.215],[.34,.017,-.14],[.37,.09,.018],[.24,.11,.09],[.12,.023,.005]],
  [[-.18,.024,.115],[-.035,.04,.083],[.15,.031,.152],[.12,.087,.29],[-.05,.106,.34],[-.19,.026,.237]],
];
const positions = [], normals = [], indices = [];
function triangle(a, b, c) {
  const u = b.map((v,i) => v-a[i]), v = c.map((n,i) => n-a[i]);
  const cross = [u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
  const n = cross.map(x => x / Math.hypot(...cross));
  for (const point of [a,b,c]) { indices.push(positions.length/3); positions.push(...point); normals.push(...n); }
}
for (const top of pieces) {
  const bottom = top.map(([x,y,z]) => [x,y-.017,z]);
  for (let i=1;i<top.length-1;i++) { triangle(top[0],top[i+1],top[i]); triangle(bottom[0],bottom[i],bottom[i+1]); }
  for (let i=0;i<top.length;i++) {
    const j=(i+1)%top.length;
    triangle(top[i],top[j],bottom[j]); triangle(top[i],bottom[j],bottom[i]);
  }
}
const builder = new GlbBuilder('aether P-01 mobile static debris');
const p = builder.vec3Float(positions), n = builder.vec3Float(normals), i = builder.scalarUint(indices);
const bytes = builder.build({ sceneNodes: [0], nodes: [{ name: 'P-01 scrap', mesh: 0 }],
  meshes: [{ primitives: [{ attributes: { POSITION: p, NORMAL: n }, indices: i, material: 0 }] }],
  materials: [{ name: 'painted-steel', pbrMetallicRoughness: { baseColorFactor: [.41,.24,.16,1], roughnessFactor: .87 } }],
});
const tool = 'tools/fracture/build-barrel-mobile-debris.mjs';
writeFileSync(path, bytes);
writeSidecar(path, 'gltf', guid, { pieces: pieces.length, triangles: indices.length/3 }, tool);
const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
profile.mobileDebris = { path, guid };
writeFileSync(profilePath, JSON.stringify(profile, null, 2) + String.fromCharCode(10));
writeSidecar(profilePath, 'fracture', profile.id);
console.log(path + '：' + pieces.length + ' 片，' + (indices.length/3) + ' 三角形，' + bytes.length + ' 字节');
