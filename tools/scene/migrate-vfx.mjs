/** Explicit offline only. Pass exact files; never sweeps or writes graph sources. */
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSceneContract } from './load-contract.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const mode = process.argv[2];
const files = process.argv.slice(3);
if (!['--check','--write'].includes(mode) || !files.length || new Set(files).size !== files.length) {
  throw new Error('用法：node tools/scene/migrate-vfx.mjs --check|--write assets/vfx/<name>.vfx.json […]');
}
const { migrateVfxAsset, VFX_VERSION } = await loadSceneContract();
const hash = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const writes = [];
for (const path of files) {
  if (!/^assets\/vfx\/[a-z0-9-]+\.vfx\.json$/.test(path)) throw new Error('仅处理显式 VFX 效果表路径：' + path);
  const abs=resolve(root,path), bytes=readFileSync(abs), asset=JSON.parse(bytes);
  if(Object.hasOwn(asset,'graph'))throw new Error('图是独立作者源，不能迁移：'+path);
  const metaPath=abs+'.meta.json', meta=JSON.parse(readFileSync(metaPath));
  if(meta.guid!==asset.id || meta.kind!=='vfx')throw new Error('sidecar 身份不符：'+path);
  if(meta.sourceHash!==hash(bytes))throw new Error('效果表的 sidecar 哈希不符：'+path);
  const next=migrateVfxAsset(asset);
  if(mode==='--check' && asset.version!==VFX_VERSION)throw new Error('效果表需要显式迁移：'+path);
  const out=asset.version===VFX_VERSION?bytes:Buffer.from(bytes.toString('utf8').replace(/("version"\s*:\s*)\d+/ ,(_all,prefix)=>prefix+next.version));
  if(JSON.stringify(JSON.parse(out))!==JSON.stringify(next))throw new Error('不能只更新版本而保全内容：'+path);
  console.log(path+': v'+asset.version+' → v'+next.version+' · '+asset.id+' · '+Object.keys(asset.effects).length+' effects');
  if(asset.version!==VFX_VERSION){writes.push([abs,out],[metaPath,JSON.stringify({...meta,sourceHash:hash(out)},null,2)+'\n']);}
}
if(mode==='--write'){
  for(const [path,bytes] of writes)writeFileSync(path+'.pe02b-'+process.pid,bytes,{flag:'wx'});
  for(const [path] of writes)renameSync(path+'.pe02b-'+process.pid,path);
}
