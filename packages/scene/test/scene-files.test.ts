/**
 * 真实资产文件的门禁测试（`npm run scene:check`）。
 *
 * 与 `document.test.ts` / `asset-meta.test.ts` 的区别：那两个测**校验器本身**，
 * 这个测**仓库里实际存在的文件** —— 它是 CI 门禁，不是单元测试。
 *
 * 校验逻辑全部复用 `packages/scene/src/*` 的 TS 校验器，本文件不重复实现任何规则
 * （单一真源的延伸：校验规则也只能有一份）。
 *
 * ## 为什么用 import.meta.glob 而不是 node:fs
 *
 * 本仓库没装 `@types/node`，而 tsconfig 的 `types` 是白名单（只有 `@webgpu/types` + `vite/client`）。
 * 用 `import.meta.glob` 走 Vite 编译期静态分析，既拿得到文件清单又不需要 node 类型，
 * 还天然与 vitest 的模块图同步（新增资产文件不必手动登记）。
 *
 * 覆盖：
 *   1. aether.project.json 合法
 *   2. 每个 *.meta.json 合法
 *   3. 每个 *.scene.json 合法（当前没有场景文件时不算失败）
 *   4. **跨文件约束**：guid 全局唯一（单个文件的校验器查不到这一层）
 *   5. **孤儿检查**：*.meta.json 必须有对应的源资产
 */
import { describe, it, expect } from 'vitest';
import { validateProject, PROJECT_FILE_NAME } from '../src/project';
import { validateAssetMeta, META_FILE_SUFFIX } from '../src/asset-meta';
import { validateSceneDocument } from '../src/document';
import type { AssetMeta } from '../src/asset-meta';
import type { SceneDocument } from '../src/document';
import { validateSharedMotionLibrary, type SharedMotionLibrary, type SharedMotionBinding } from '../src/shared-motion';
import { validateVfxAsset,VFX_VERSION, type VfxAsset } from '../src/vfx';
import { resolveVfxComposition } from '../src/vfx-composition';
import { validateFractureAsset, fractureAssetRefs, type FractureAsset } from '../src/fracture';
import {VFX_GRAPH_VERSION,vfxGraphTextureRefs,type VfxGraphAsset} from '../src/vfx-graph';
import {compileVfxGraph} from '@aether/runtime';
import { validateModelAssetIdentity } from '../src/model-attachments';

/** eager + import:'default' → 直接拿解析后的 JSON 对象 */
const projectModules = import.meta.glob('/aether.project.json', {
  eager: true,
  import: 'default',
}) as Record<string, unknown>;

const metaModules = import.meta.glob('/assets/**/*.meta.json', {
  eager: true,
  import: 'default',
}) as Record<string, unknown>;

const sceneModules = import.meta.glob('/assets/**/*.scene.json', {
  eager: true,
  import: 'default',
}) as Record<string, unknown>;

/** eager:false 只拿键不加载内容 —— 用于孤儿检查（清单比内容便宜） */
const allAssetPaths = Object.keys(import.meta.glob('/assets/**/*', { eager: false }));
const motionModules = import.meta.glob('/assets/**/*.motion.json', { eager: true, import: 'default' }) as Record<string, unknown>;
it('正式武器模型与全部附件的 GUID/path 对应实际 GLB sidecar',()=>{
  const failures:string[]=[];
  for(const [path,data] of Object.entries(sceneModules))for(const node of (data as SceneDocument).nodes)for(const c of node.components){
    if(c.kind!=='RunRules'||!c.arsenal)continue;
    for(const weapon of c.arsenal.definitions){
      const refs=[...(weapon.presentation.model?[weapon.presentation.model]:[]),...(weapon.presentation.assembly?.attachments.map(a=>a.model)??[])];
      for(const ref of refs)failures.push(...validateModelAssetIdentity(ref,metaModules[`/${ref.path}.meta.json`] as AssetMeta|undefined,allAssetPaths.includes(`/${ref.path}`)).map(e=>`${path}:${node.id}:${weapon.id}: ${e}`));
    }
  }
  expect(failures).toEqual([]);
});

const vfxModules = import.meta.glob('/assets/**/*.vfx.json', { eager: true, import: 'default' }) as Record<string, unknown>;

const fractureModules = import.meta.glob('/assets/**/*.fracture.json', { eager: true, import: 'default' }) as Record<string, unknown>;

it('fracture profiles validate and all typed refs resolve real sidecar identities', () => {
  const failures:string[]=[],resolved:Record<string,FractureAsset>={};
  const check=(owner:string,ref:{path:string;guid?:string},kind:string)=>{
    const meta=metaModules[`/${ref.path}.meta.json`] as AssetMeta|undefined;
    if(!allAssetPaths.includes(`/${ref.path}`) || meta?.guid!==ref.guid || meta?.kind!==kind)failures.push(`${owner}: identity ${ref.path}`);
  };
  for(const [path,data] of Object.entries(fractureModules)){
    const errors=validateFractureAsset(data);failures.push(...errors.map(e=>`${path}: ${e}`));if(errors.length)continue;
    const a=data as FractureAsset;resolved[path]=a;
    check(path,{path:path.slice(1),guid:a.id},'fracture');
    for(const ref of fractureAssetRefs(a))check(path,ref,ref.path.endsWith('.vfx.json')?'vfx':'gltf');
  }
  for(const [path,data] of Object.entries(sceneModules))for(const node of (data as SceneDocument).nodes)for(const c of node.components){
    if(c.kind!=='Destructible')continue;
    check(`${path}:${node.id}`,c.profile,'fracture');
    const a=resolved[`/${c.profile.path}`];
    if(!a || a.status!=='accepted' || a.kind!=='object')failures.push(`${path}: invalid destructible profile ${node.id}`);
  }
  for(const [path,data] of Object.entries(sceneModules))for(const node of (data as SceneDocument).nodes)for(const c of node.components){
    if(c.kind!=='SpawnPoint')continue;
    if(c.deathFracture){
      check(`${path}:${node.id}`,c.deathFracture.profile,'fracture');
      const a=resolved[`/${c.deathFracture.profile.path}`];
      if(!a || a.status!=='accepted' || a.kind!=='npc')failures.push(`${path}: invalid NPC death fracture profile ${node.id}`);
    }
    if(c.liveFracture){
      check(`${path}:${node.id}`,c.liveFracture.profile,'fracture');
      const a=resolved[`/${c.liveFracture.profile.path}`];
      if(a?.status!=='accepted' || a.npc?.actorId!==c.characterId || a.liveReplay?.chunkId!==c.liveFracture.chunkId)
        failures.push(`${path}: invalid NPC live part profile ${node.id}`);
    }
  }
  expect(failures).toEqual([]);
});

it('VFX definitions, texture identities and weapon bindings resolve accepted resources', () => {
  const failures:string[]=[],resolved:Record<string,VfxAsset>={};
  const check=(owner:string,ref:{path:string;guid?:string},kind:string)=>{
    const meta=metaModules[`/${ref.path}.meta.json`] as AssetMeta|undefined;
    if(!allAssetPaths.includes(`/${ref.path}`) || meta?.guid!==ref.guid || meta?.kind!==kind)failures.push(`${owner}: identity ${ref.path}`);
  };
  for(const [path,data] of Object.entries(vfxModules)) {
    const errors=validateVfxAsset(data);failures.push(...errors.map(e=>`${path}: ${e}`));if(errors.length)continue;
    let a=data as VfxAsset;if(Object.hasOwn(data as object,'graph')){const source=data as VfxGraphAsset;if(source.graph.version<VFX_GRAPH_VERSION)console.info(`[VFX图兼容] ${path}：图v${source.graph.version}读取，编辑保存才升级v${VFX_GRAPH_VERSION}`);const result=compileVfxGraph(data);failures.push(...result.diagnostics.map(e=>`${path}: ${e}`));for(const ref of vfxGraphTextureRefs(data as VfxGraphAsset))check(path,ref,'texture');if(!result.asset)continue;a=result.asset;}
    if(a.version!==VFX_VERSION)failures.push(path+': effect table must at v'+VFX_VERSION);
    resolved[path]=a;check(path,{path:path.slice(1),guid:a.id},'vfx');
    for(const e of Object.values(a.effects))check(path,e.texture,'texture');
  }
  for(const [path,value] of Object.entries(fractureModules)){
    const profile=value as FractureAsset, companion=profile.playback?.companionVfx;if(!companion)continue;
    const asset=resolved['/'+companion.resource.path],kind=asset?.effects[companion.effectKey]?.kind;
    if(asset?.status!=='accepted' || (kind!=='sprite' && kind!=='muzzle' && kind!=='impact'
       && !(profile.kind==='object' && resolveVfxComposition(asset,companion.effectKey))))failures.push(path+': invalid fracture companion '+companion.effectKey);
  }
  for(const [path,data] of Object.entries(sceneModules))for(const node of (data as SceneDocument).nodes)for(const c of node.components) {
    if(c.kind==='VfxEmitter' || c.kind==='VfxDecal'){
      check(path,c.resource,'vfx');const a=resolved['/'+c.resource.path];
      const effect=a?.effects[c.effectKey],composition=a&&resolveVfxComposition(a,c.effectKey);
      if(a?.status!=='accepted' || (c.kind==='VfxDecal' ? effect?.kind!=='decal'
        : effect ? effect.kind==='decal' : !composition || !!c.motion))failures.push(path+': invalid VFX emitter '+node.id);
    }
    if(c.kind==='VfxBindings')for(const [tag,b] of Object.entries(c.bindings)){check(path,b.resource,'vfx');const a=resolved[`/${b.resource.path}`];if(!a || a.status!=='accepted' || !a.effects[b.effectKey])failures.push(`${path}: invalid VFX tag ${tag}`);}
    if(c.kind!=='RunRules' || !c.arsenal)continue;
    for(const w of c.arsenal.definitions){const v=w.presentation.vfx;if(!v.resource)continue;check(path,v.resource,'vfx');
      const a=resolved[`/${v.resource.path}`];
      if(!a || a.status!=='accepted' || !(['muzzle','trail','impact'] as const).every(k=>a.effects[v[k]]?.kind===k))failures.push(`${path}: invalid VFX binding ${w.id}`);
    }
  }
  expect(failures).toEqual([]);
});

it('scene audio resolves actual WAV identities, cue IDs and loop metadata', () => {
  const errors:string[]=[];
  for(const [path,data] of Object.entries(sceneModules)) for(const node of (data as SceneDocument).nodes) for(const c of node.components) {
    if(c.kind!=='RunRules' || !c.audio)continue;
    for(const cue of c.audio.cues) for(const ref of cue.variants) {
      const meta=metaModules[`/${ref.path}.meta.json`] as AssetMeta|undefined;
      if(!allAssetPaths.includes(`/${ref.path}`) || meta?.guid!==ref.guid || meta?.kind!=='audio' || meta.userData?.cueId!==cue.id
        || !meta.audio || cue.loop !== (meta.audio.loopStartSample!==null && meta.audio.loopEndSample!==null))errors.push(`${path}: ${cue.id}: ${ref.path}`);
    }
  }
  expect(errors).toEqual([]);
});

describe('shared motion references', () => {
  it('validates libraries and all source and binding identities across actual assets', () => {
    const failures: string[] = [];
    const check = (owner: string, ref: { path: string; guid?: string }) => {
      const meta = metaModules[`/${ref.path}.meta.json`] as AssetMeta | undefined;
      if (!ref.guid || !allAssetPaths.includes(`/${ref.path}`) || meta?.guid !== ref.guid) failures.push(`${owner}: missing or mismatched ${ref.path}`);
    };
    const binding = (owner: string, b: SharedMotionBinding | null | undefined) => {
      if (!b) return;
      check(owner, b.library);
      const lib = motionModules[`/${b.library.path}`] as SharedMotionLibrary | undefined;
      if (!lib || lib.id !== b.library.guid || !lib.profiles[b.profile]?.[b.defaultState]) failures.push(`${owner}: invalid motion profile/default state`);
    };
    for (const [path, data] of Object.entries(motionModules)) {
      failures.push(...validateSharedMotionLibrary(data).map(e => `${path}: ${e}`));
      const lib = data as SharedMotionLibrary;
      for (const clip of Object.values(lib.clips)) check(path, clip.source);
    }
    for (const [path, meta] of Object.entries(metaModules)) binding(path, (meta as AssetMeta).sharedMotion);
    for (const [path, data] of Object.entries(sceneModules)) for (const node of (data as SceneDocument).nodes) {
      for (const c of node.components) if (c.kind === 'MeshRenderer') binding(`${path}:${node.id}`, c.sharedMotion);
    }
    expect(failures).toEqual([]);
  });
});

describe('项目文件', () => {
  const key = `/${PROJECT_FILE_NAME}`;

  it('仓库根存在 aether.project.json', () => {
    expect(Object.keys(projectModules)).toContain(key);
  });

  it(`项目文件通过 validateProject（零 error）`, () => {
    const doc = projectModules[key];
    if (doc === undefined) return;
    const errors = validateProject(doc).filter((d) => d.severity === 'error');
    expect(errors.map((e) => `${e.path} ${e.code} ${e.message}`)).toEqual([]);
  });

  it('层表前 8 项是引擎内置层（layer 索引语义靠它稳定）', () => {
    const doc = projectModules[key] as { layers?: string[] } | undefined;
    expect(doc?.layers?.slice(0, 8)).toEqual([
      'Default',
      'TransparentFX',
      'IgnoreRaycast',
      'Background',
      'Environment',
      'Character',
      'Pickup',
      'Trigger',
    ]);
  });
});

describe('资产元数据文件', () => {
  it('assets 下至少有一个 .meta.json（否则说明还没跑 scene:gen）', () => {
    expect(Object.keys(metaModules).length).toBeGreaterThan(0);
  });

  it('每个 .meta.json 通过 validateAssetMeta（零 error）', () => {
    const failures: string[] = [];
    for (const [path, doc] of Object.entries(metaModules)) {
      for (const d of validateAssetMeta(doc)) {
        if (d.severity === 'error') failures.push(`${path} ${d.path} ${d.code} ${d.message}`);
      }
    }
    // 一次性报全部，不要一个一个失败重跑
    expect(failures).toEqual([]);
  });

  it('guid 全局唯一（跨文件约束，单个文件的校验器看不到）', () => {
    const seen = new Map<string, string>();
    const dups: string[] = [];
    for (const [path, doc] of Object.entries(metaModules)) {
      const g = (doc as { guid?: string }).guid;
      if (g === undefined) continue;
      const prev = seen.get(g);
      if (prev !== undefined) dups.push(`${g}：${prev} 与 ${path}`);
      else seen.set(g, path);
    }
    expect(dups).toEqual([]);
  });

  it('没有孤儿元数据（每个 .meta.json 都有对应的源资产）', () => {
    const assets = new Set(allAssetPaths);
    const orphans = Object.keys(metaModules).filter(
      (p) => !assets.has(p.slice(0, -META_FILE_SUFFIX.length)),
    );
    expect(orphans).toEqual([]);
  });
});

describe('场景文件', () => {
  it('assets 下至少有一个 .scene.json（否则说明场景系统还没落地）', () => {
    expect(Object.keys(sceneModules).length).toBeGreaterThan(0);
  });

  it('每个 .scene.json 通过 validateSceneDocument（零 error）', () => {
    const failures: string[] = [];
    for (const [path, doc] of Object.entries(sceneModules)) {
      for (const d of validateSceneDocument(doc)) {
        if (d.severity === 'error') failures.push(`${path} ${d.path} ${d.code} ${d.message}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('WorldMap 单元库中的每个模型和规格快照都与项目资产一致', () => {
    const assets = new Set(allAssetPaths);
    for (const [path, data] of Object.entries(sceneModules)) {
      for (const node of (data as SceneDocument).nodes) {
        for (const component of node.components) {
          if (component.kind !== 'WorldMap') continue;
          // 未落位的候选也会参与下次生成。权重由城区作者配置，其余规格来自模型。
          for (const { model, weight: _weight, ...spec } of component.grid.units) {
            const owner = `${path} · ${node.id} · ${spec.id} · ${model.path}`;
            const meta = metaModules[`/${model.path}${META_FILE_SUFFIX}`] as AssetMeta | undefined;
            const errors = validateModelAssetIdentity(model, meta, assets.has(`/${model.path}`));
            expect.soft(errors, owner).toEqual([]);
            expect.soft(meta?.mapUnit, `${owner} 的 mapUnit 规格已变，请核对并重读单元库`).toEqual(spec);
          }
        }
      }
    }
  });

  it('场景文件的 id 全局唯一（跨场景引用靠它）', () => {
    const seen = new Map<string, string>();
    const dups: string[] = [];
    for (const [path, doc] of Object.entries(sceneModules)) {
      const id = (doc as { id?: string }).id;
      if (id === undefined) continue;
      const prev = seen.get(id);
      if (prev !== undefined) dups.push(`${id}：${prev} 与 ${path}`);
      else seen.set(id, path);
    }
    expect(dups).toEqual([]);
  });

  it('🔴 每个场景都登记在 aether.project.json 的 scenes[]（项目容器是锚点，ADR-015）', () => {
    const project = projectModules[`/${PROJECT_FILE_NAME}`] as
      | { scenes?: { path?: string }[] }
      | undefined;
    // 项目里存相对路径，glob 给出的是 / 开头 —— 比较前统一去掉前导斜杠
    const registered = new Set(
      (project?.scenes ?? []).map((s) => (s.path ?? '').replace(/^\//, '')),
    );
    const orphans = Object.keys(sceneModules)
      .map((p) => p.replace(/^\//, ''))
      .filter((p) => !registered.has(p));

    expect(orphans).toEqual([]);
    expect(registered.size).toBeGreaterThan(0);
  });

  it('🔴 登记过的场景路径必须真实存在（project 不能指向空路径）', () => {
    const project = projectModules[`/${PROJECT_FILE_NAME}`] as
      | { scenes?: { path?: string }[] }
      | undefined;
    const onDisk = new Set(Object.keys(sceneModules).map((p) => p.replace(/^\//, '')));
    const dangling = (project?.scenes ?? [])
      .map((s) => (s.path ?? '').replace(/^\//, ''))
      .filter((p) => !onDisk.has(p));

    expect(dangling).toEqual([]);
  });
});
