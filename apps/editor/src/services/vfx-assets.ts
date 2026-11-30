import { VFX_GRAPH_VERSION,validateVfxAsset, validVfxRef, type AssetMeta, type AssetRef, type VfxAsset,type VfxGraphAsset } from '@aether/scene';
import { fileUrl, readProjectFile } from '../asset-util';
import {compileVfxGraph} from '@aether/runtime';

function readVfxJson(path:string,signal?:AbortSignal){
  return signal?readProjectFile(path,url=>fetch(url,{signal})):readProjectFile(path);
}

/** Source admission is shared by disk playback and unsaved graph previews. No draft/hash comparison. */
export async function readVfxAssetSource(path:string,guid:string,signal?:AbortSignal):Promise<unknown> {
  // Editor working-copy paths use the existing project-file reader boundary; stored refs remain assets/**.
  if(typeof path!=='string' || !path.endsWith('.vfx.json') || typeof guid!=='string' || !guid)throw new Error('VFX 源文件需要 .vfx.json 和 GUID');
  signal?.throwIfAborted();
  const [source,sidecar]=await Promise.all([readVfxJson(path,signal),readVfxJson(`${path}.meta.json`,signal)]);
  signal?.throwIfAborted();
  if(!source.ok || !sidecar.ok)throw new Error(`VFX 读取失败：${path}`);
  const asset=source.json as Partial<VfxAsset>|null,meta=sidecar.json as AssetMeta|null;
  if(asset?.id!==guid || meta?.guid!==guid || meta?.kind!=='vfx')throw new Error(`VFX GUID 不匹配：${path}`);
  if(asset.status!=='accepted' || meta.userData?.status==='quarantined')throw new Error(`VFX 资源被隔离：${path}`);
  return source.json;
}
export async function readVfxAsset(ref:AssetRef,{allowGraph=true,onDiagnostic=(message:string)=>console.info(message),signal}:{allowGraph?:boolean;onDiagnostic?:(message:string)=>void;signal?:AbortSignal}={}):Promise<VfxAsset> {
  if(!validVfxRef(ref) || !ref.path.endsWith('.vfx.json'))throw new Error('VFX 引用需要 .vfx.json 和 GUID');
  const source=await readVfxAssetSource(ref.path,ref.guid,signal),errors=validateVfxAsset(source);
  signal?.throwIfAborted();
  if(errors.length)throw new Error(errors.join('；'));
  const raw=source as VfxAsset;
  let asset=raw;
  if(Object.hasOwn(raw,'graph')){
    if(!allowGraph)throw new Error('此资源的图是唯一真源，请使用“VFX · 可视节点图”编辑；禁止保存派生effects');
    const result=compileVfxGraph(raw);if(!result.asset)throw new Error(result.diagnostics.join('；'));asset=result.asset;
    const graph=(raw as unknown as VfxGraphAsset).graph;if(graph.version<VFX_GRAPH_VERSION)onDiagnostic(`VFX图兼容读取 v${graph.version}→${VFX_GRAPH_VERSION}，磁盘仅在保存时升级：${ref.path}`);
  }
  return asset;
}
export async function readVfxTexture(ref:AssetRef,signal?:AbortSignal):Promise<ImageBitmap> {
  signal?.throwIfAborted();
  const meta=await readVfxJson(`${ref.path}.meta.json`,signal);
  signal?.throwIfAborted();
  const m=meta.json as AssetMeta;
  if(!meta.ok || m.guid!==ref.guid || m.kind!=='texture' || m.userData?.status==='quarantined')throw new Error(`VFX 贴图身份/状态非法：${ref.path}`);
  const res=await fetch(fileUrl(ref.path),signal?{signal}:undefined);if(!res.ok)throw new Error(`VFX 贴图 HTTP ${res.status}`);
  const blob=await res.blob();
  signal?.throwIfAborted();
  if(ref.path.endsWith('.svg')){
    const url=URL.createObjectURL(blob),image=new Image();
    const abort=()=>image.removeAttribute('src');
    signal?.addEventListener('abort',abort,{once:true});
    try{image.src=url;await image.decode();
      signal?.throwIfAborted();
      if(!image.naturalWidth || !image.naturalHeight || image.naturalWidth>4096 || image.naturalHeight>4096)throw new Error('VFX SVG 尺寸超限');
      const canvas=new OffscreenCanvas(image.naturalWidth,image.naturalHeight),context=canvas.getContext('2d');if(!context)throw new Error('无法栅格化 VFX SVG');context.drawImage(image,0,0);return canvas.transferToImageBitmap();
    }finally{signal?.removeEventListener('abort',abort);URL.revokeObjectURL(url);}
  }
  const bitmap=await createImageBitmap(blob,{premultiplyAlpha:'none',colorSpaceConversion:'none'});
  if(signal?.aborted){bitmap.close();signal.throwIfAborted();}
  return bitmap;
}
