#!/usr/bin/env node
/** Transfer the accepted left-forearm triangle partition onto the manifest's Play binding. */
import { readFileSync, writeFileSync } from 'node:fs';
import { readGlb, extractMesh, readSkin, nodeTransform } from './glb-io.mjs';
import { VertexPool, buildChunkWithCaps } from './split-core.mjs';
import { packPart, writeSidecar, writeSingleMeshGlb } from './build-fracture-assets.mjs';

const profilePath = 'assets/fracture/e04-bulwark/e04-bulwark.fracture.json';
const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
const manifest = JSON.parse(readFileSync('assets/_data/asset-manifest.json', 'utf8'));
const character = manifest.characters.find(c => c.id === 'E-04');
const sourcePath = 'assets/' + character.lods.find(lod => lod.label.includes('+骨骼')).file;
const oldChunk = profile.chunks.find(c => c.chunkId === profile.liveReplay.chunkId);
const bytes = readGlb(sourcePath), active = extractMesh(bytes), skin = readSkin(bytes);
const original = extractMesh(readGlb(profile.source.model.path));
const oldPart = extractMesh(readGlb(oldChunk.mesh.path));

const triangle = (indices, i) => Array.from(indices.subarray(i, i + 3));
const indexKey = t => [...t].sort((a, b) => a - b).join('/');
const vertexKey = (mesh, v) => [...mesh.positions.subarray(v * 3, v * 3 + 3), ...mesh.uvs.subarray(v * 2, v * 2 + 2)].join(',');
const triangleKey = (mesh, i) => triangle(mesh.indices, i).map(v => vertexKey(mesh, v)).sort().join('/');
// Verify vertex correspondence by the unmodified UVs and every oriented face's
// vertex membership. Winding may differ between the two exported GLBs.
if (active.uvs.length !== original.uvs.length || active.uvs.some((v, i) => v !== original.uvs[i]) ||
    active.indices.length !== original.indices.length) throw new Error('E-04 源网格不具备逐面对应关系');
const selected = new Map();
for (let i = 0; i < oldPart.indices.length; i += 3) {
  const key = triangleKey(oldPart, i);
  selected.set(key, (selected.get(key) ?? 0) + 1);
}
const outer = [];
for (let i = 0; i < original.indices.length; i += 3) {
  const current = triangle(active.indices, i);
  if (indexKey(current) !== indexKey(triangle(original.indices, i))) throw new Error('E-04 三角形索引映射已变化');
  const key = triangleKey(original, i), count = selected.get(key) ?? 0;
  if (count > 0) {
    selected.set(key, count - 1);
    outer.push(current);
  }
}
if (outer.length * 3 !== oldPart.indices.length) throw new Error('旧前臂外表面不能完整映射到正式 Play 网格');

const meshNodes = bytes.json.nodes.map((n, i) => [n, i]).filter(([n]) => n.mesh !== undefined);
const [[meshNode, meshNodeIndex]] = meshNodes;
const expected = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
if (meshNodes.length !== 1 || !bytes.json.scenes[0].nodes.includes(meshNodeIndex) || meshNode.matrix ||
    JSON.stringify(nodeTransform(meshNode)) !== JSON.stringify(expected)) throw new Error('Play 前臂制作需要单位变换的根网格');
const pool = new VertexPool();
for (let v = 0; v < active.positions.length / 3; v++) {
  pool.add(active.positions.subarray(v * 3, v * 3 + 3), active.normals.subarray(v * 3, v * 3 + 3),
    active.uvs.subarray(v * 2, v * 2 + 2), active.joints.subarray(v * 4, v * 4 + 4), active.weights.subarray(v * 4, v * 4 + 4));
}
const split = buildChunkWithCaps(pool, outer, oldChunk.chunkId);
const packed = packPart(split.local, split.triangles);
// Store only used joints, in bone-name order. The runtime validates and maps by name.
const used = [...new Set(packed.joints.filter((_, i) => packed.weights[i] > 0))]
  .sort((a, b) => skin.jointNames[a].localeCompare(skin.jointNames[b], 'en'));
const compact = new Map(used.map((bone, to) => [bone, to]));
for (let i = 0; i < packed.joints.length; i++) packed.joints[i] = packed.weights[i] > 0 ? compact.get(packed.joints[i]) : 0;
const childNodes = new Set(bytes.json.nodes.flatMap(n => n.children ?? []));
const nodes = bytes.json.nodes.map(({ name, children, translation, rotation, scale, matrix }) =>
  ({ name, children, translation, rotation, scale, matrix }));
const skeleton = { name: 'E-04 live part', nodes,
  roots: nodes.flatMap((_, i) => i === meshNodeIndex || childNodes.has(i) ? [] : [i]),
  joints: used.map(j => skin.joints[j]), ibm: used.flatMap(j => skin.inverseBindMatrices.slice(j * 16, (j + 1) * 16)) };
const path = 'assets/fracture/e04-bulwark/arm-l-forearm-live.glb', guid = 'as_e04forearmlive';
writeSingleMeshGlb(path, 'aether E-04 Play bind forearm', oldChunk.chunkId,
  { ...packed, outer: packed.triangles.slice(0, split.outerTriangles), caps: packed.triangles.slice(split.outerTriangles) },
  null, skeleton);
writeSidecar(path, 'gltf', guid, { outerTriangles: split.outerTriangles, capTriangles: split.capTriangles, paletteJoints: used.length },
  'tools/fracture/build-e04-live-geometry.mjs');
const sourceMeta = JSON.parse(readFileSync(sourcePath + '.meta.json', 'utf8'));
profile.liveReplay.geometry = { source: { path: sourcePath, guid: sourceMeta.guid }, mesh: { path, guid } };
writeFileSync(profilePath, JSON.stringify(profile, null, 2) + '\n');
writeSidecar(profilePath, 'fracture', profile.id);
console.log(`${sourcePath}: ${split.outerTriangles} exterior + ${split.capTriangles} cap triangles, ${used.length}/${skin.joints.length} binding joints`);
