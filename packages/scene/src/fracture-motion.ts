import type { AnimTrack, GltfResult } from './gltf';
import { MOBILE_DEBRIS_BUDGET as limits } from './fracture';

export const MOBILE_FRACTURE_CLIP = 'explode';
export interface MobileFractureMotion {
  duration: number;
  pieces: readonly { name: string; pivot: [number,number,number]; translation: AnimTrack; rotation: AnimTrack }[];
}

/** 仅接收本制作链的无纹理刚体 GLB：每个根节点一块网格、一对 TR 轨道。 */
export function mobileFractureMotion(model: GltfResult): MobileFractureMotion {
  const count = model.subMeshes.length, clips = model.animations;
  if (model.triangles < 1 || model.triangles > limits.triangles || model.image || model.skeleton || !model.nodeLocalMatrices ||
      count < 2 || count > limits.pieces || model.nodeTree.length !== count ||
      model.nodeTree.some(n => n.children.length || n.subCount !== 1) ||
      !model.mesh.vertices.every(Number.isFinite)) throw new Error('爆炸动画需要少量独立的无纹理低模碎块');
  const clip = clips[0];
  if (clips.length !== 1 || !clip || clip.name !== MOBILE_FRACTURE_CLIP || clip.duration <= 0 ||
      clip.duration > limits.durationSec || clip.tracks.length !== count * 2) throw new Error('缺少有效的爆炸动画');
  const ids = new Set<number>(), names = new Set<string>();
  const pieces = model.subMeshes.map(sm => {
    const id = sm.nodeIndex;
    if (sm.hasBaseColorTexture || id === undefined || id < 0 || ids.has(id) || names.has(sm.nodeName))
      throw new Error('爆炸碎块节点身份或材质非法');
    ids.add(id); names.add(sm.nodeName);
    const tr = clip.tracks.find(t => t.node === id && t.path === 'translation');
    const qr = clip.tracks.find(t => t.node === id && t.path === 'rotation');
    if (!validTrack(tr, 3, clip.duration) || !validTrack(qr, 4, clip.duration)) throw new Error('碎块轨道无效：' + sm.nodeName);
    for(let i=0;i<qr.values.length;i+=4) if(Math.abs(Math.hypot(...qr.values.subarray(i,i+4))-1)>1e-3)
      throw new Error('碎块旋转不是单位四元数：' + sm.nodeName);
    if (![...tr.values].some((v,i)=>i>=3&&Math.abs(v-tr.values[i%3]!)>0.01) ||
        !qr.times.some((_,i)=>i>0&&Math.abs(qr.values.subarray(4*i,4*i+4).reduce((d,v,k)=>d+v*qr.values[k]!,0))<.999))
      throw new Error('静止碎块不能作为爆炸动画：' + sm.nodeName);
    // GLB 的默认节点位置是第 0 帧的平移，通用加载器已将它并进顶点。
    const pivot: [number,number,number] = [tr.values[0]!,tr.values[1]!,tr.values[2]!];
    const matrix=model.nodeLocalMatrices![id];
    if(!matrix || Math.hypot(qr.values[0]!,qr.values[1]!,qr.values[2]!)>1e-4 ||
       matrix.some((v,i)=>Math.abs(v-(i>=12&&i<15 ? pivot[i-12]! : i%5===0 ? 1:0))>1e-4))
      throw new Error('碎块的默认节点变换必须与第 0 帧一致：'+sm.nodeName);
    return { name: sm.nodeName, pivot, translation: tr, rotation: qr };
  });
  return { duration: clip.duration, pieces };
}

function validTrack(track: AnimTrack | undefined, stride: number, duration: number): track is AnimTrack {
  return !!track && track.interpolation === 'LINEAR' && track.times.length >= 2 &&
    track.times.length <= limits.frames && track.times[0] === 0 && track.times[track.times.length-1] === duration &&
    track.times.every((t,i)=>Number.isFinite(t)&&(!i||t>track.times[i-1]!)) &&
    track.values.length === track.times.length * stride && track.values.every(v=>Number.isFinite(v)&&Math.abs(v)<=20);
}
