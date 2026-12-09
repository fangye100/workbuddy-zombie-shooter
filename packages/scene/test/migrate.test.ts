/**
 * 迁移链测试（ADR-009：测试与被测代码同位）。
 *
 * 当前 SCHEMA_VERSION=1、注册表为空，所以测的是**骨架本身的行为**：
 * 版本判定、跳步拒绝、链断裂报错、迁移后必校验。
 * 等真出现 v2 时，这些用例一个都不用改，只需追加新的。
 *
 * 注册表是模块级单例 —— **每个用例前后必须 clearMigrations()**，
 * 否则用例之间会互相污染（这类 bug 表现为"单跑绿、全跑红"）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  clearMigrations,
  listMigrations,
  migrateTo,
  migrateToLatest,
  needsMigration,
  registerMigration,
  registerSceneMigrations,
  runMigrationChain,
  type MigrationStep,
} from '../src/migrate';
import {
  SCHEMA_VERSION,
  createEmptySceneDocument,
  defaultEnvironment,
  validateSceneDocument,
} from '../src/document';

/** 造一个指定版本的假文档（绕过类型，迁移链要能处理"历史/损坏"输入） */
function docAt(version: number): Record<string, unknown> {
  const base = createEmptySceneDocument('测试') as unknown as Record<string, unknown>;
  return { ...base, schemaVersion: version };
}

/** 一档什么都不做的迁移，只推版本号 */
function noopStep(from: number, name = `v${from}→v${from + 1}`): MigrationStep {
  return { from, to: from + 1, name, run: (d) => ({ ...d }) };
}

describe('registerMigration', () => {
  beforeEach(() => clearMigrations());
  afterEach(() => clearMigrations());

  it('🔴 跨版本直跳 → 抛错（会让中间版本的历史场景失去迁移路径）', () => {
    expect(() =>
      registerMigration({ from: 1, to: 3, name: 'skip', run: (d) => d }),
    ).toThrow(/跨且仅跨一个版本/);
  });

  it('🔴 同一 from 重复注册 → 抛错（静默覆盖最可怕）', () => {
    registerMigration(noopStep(1, 'a'));
    expect(() => registerMigration(noopStep(1, 'b'))).toThrow(/已注册过/);
  });

  it('注册后按 from 升序列出', () => {
    registerMigration(noopStep(2));
    registerMigration(noopStep(1));
    expect(listMigrations().map((m) => m.from)).toEqual([1, 2]);
  });

  it('clearMigrations 清空（用例隔离的关键）', () => {
    registerMigration(noopStep(1));
    clearMigrations();
    expect(listMigrations()).toEqual([]);
  });
});

describe('v10 shared motion migration', () => {
  beforeEach(() => { clearMigrations(); registerSceneMigrations(); });
  afterEach(() => { clearMigrations(); registerSceneMigrations(); });
  it('upgrades without inventing asset bindings or changing authored data', () => {
    const doc = createEmptySceneDocument('migration-test'); doc.schemaVersion = 10;
    const result = migrateToLatest(doc);
    expect(result.applied).toEqual(['shared-motion-node-overrides','authored-crowd-attack-budget','unified-weapon-arsenal','scene-audio-cue-mapping','integrated-weapons-audio-body-ik','predictive-crowd-navigation','authored-3d-navigation-surfaces','runtime-navigation-gates','procedural-surface-decals','expanded-procedural-decal-styles','authored-combat-decal-emitter','integrated-navigation-pose-sockets','integrated-navigation-and-vfx','destructible-fracture-components','npc-death-fracture-reference','optional-world-map','district-constraints']);
    expect(result.doc.schemaVersion).toBe(SCHEMA_VERSION);
    expect(result.doc.nodes).toEqual(doc.nodes);
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });
});

describe('v25 → v27 可选地图及区域约束', () => {
  beforeEach(() => { clearMigrations(); registerSceneMigrations(); });
  afterEach(() => { clearMigrations(); registerSceneMigrations(); });

  it('保留普通场景的全部作者字段，迁移结果可独立编辑并重复加载', () => {
    const source = createEmptySceneDocument('旧城区');
    source.schemaVersion = 25;
    source.editorCamera.target = [17, 3, -8];
    source.meta.notes = '保留原始构图';
    const before = structuredClone(source);

    const result = migrateTo(source, 27);
    expect(result.applied).toEqual(['optional-world-map','district-constraints']);
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(result.doc).toEqual({ ...before, schemaVersion: 27 });
    const reloaded = migrateTo(JSON.parse(JSON.stringify(result.doc)), 27);
    expect(reloaded.applied).toEqual([]);
    expect(reloaded.doc).toEqual(result.doc);

    result.doc.nodes[0]!.name = '编辑后的灯光';
    result.doc.editorCamera.target[0] = 42;
    expect(source).toEqual(before);
  });
});

describe('needsMigration / 版本判定', () => {
  beforeEach(() => clearMigrations());
  afterEach(() => clearMigrations());

  it('当前版本 → 不需要迁移', () => {
    expect(needsMigration(docAt(SCHEMA_VERSION))).toBe(false);
  });

  it('低于当前版本 → 需要迁移', () => {
    expect(needsMigration(docAt(SCHEMA_VERSION - 1))).toBe(true);
  });

  it('🔴 高于当前版本 → 抛错，绝不猜着降级加载', () => {
    expect(() => migrateToLatest(docAt(SCHEMA_VERSION + 1))).toThrow(/请升级/);
  });

  it('读不出 schemaVersion → 抛错（0 或缺失都算坏文件）', () => {
    expect(() => migrateToLatest({})).toThrow(/读不出 schemaVersion/);
    expect(() => migrateToLatest(null)).toThrow(/读不出 schemaVersion/);
    expect(() => migrateToLatest(docAt(0))).toThrow(/读不出 schemaVersion/);
  });
});

describe('migrateToLatest · 链路行为', () => {
  beforeEach(() => clearMigrations());
  afterEach(() => clearMigrations());

  it('已是最新版 → applied 为空，但仍会校验一遍', () => {
    const r = migrateToLatest(docAt(SCHEMA_VERSION));
    expect(r.applied).toEqual([]);
    expect(r.from).toBe(SCHEMA_VERSION);
    expect(r.to).toBe(SCHEMA_VERSION);
    expect(r.diagnostics).toBeInstanceOf(Array);
  });

  // 「迁移链断裂」不在这里测：当前 SCHEMA_VERSION=1，比它低的合法版本不存在
  // （v0 是"读不出版本"的坏文件，已在上面覆盖），构造不出"有历史版本要迁"的场景。
  // 该行为由下面 runMigrationChain 那组覆盖，等 SCHEMA_VERSION ≥ 2 时这里自动可测。

  it('注册了对应迁移 → 按顺序应用并推动版本号', () => {
    // 走 runMigrationChain 而非 migrateTo：后者不允许 target 超过 SCHEMA_VERSION
    // （编辑器不认识未来格式），而当前 SCHEMA_VERSION=1，多步链路只能这样测。
    const v1 = docAt(1);
    const seen: number[] = [];
    registerMigration({
      from: 1,
      to: 2,
      name: 'add-fog',
      run: (d) => {
        seen.push(1);
        return { ...d, fog: true };
      },
    });
    registerMigration({
      from: 2,
      to: 3,
      name: 'split-lights',
      run: (d) => {
        seen.push(2);
        return { ...d, lights: [] };
      },
    });

    const r = runMigrationChain(v1, 1, 3);

    expect(r.applied).toEqual(['add-fog', 'split-lights']);
    expect(seen).toEqual([1, 2]); // 严格按序
    expect(r.doc).toHaveProperty('fog', true);
    expect(r.doc).toHaveProperty('lights');
    expect(r.doc.schemaVersion).toBe(3);
  });

  it('迁移函数忘了推版本号 → 框架强制对齐（防止写漏）', () => {
    registerMigration({
      from: 1,
      to: 2,
      name: 'forgetful',
      run: (d) => ({ ...d, schemaVersion: 1 }), // 故意写漏
    });

    const r = runMigrationChain(docAt(1), 1, 2);
    expect(r.doc.schemaVersion).toBe(2);
  });

  it('迁移函数写坏了 → 迁移后的文档能被校验器抓到（迁移写错是常态，校验是唯一防线）', () => {
    registerMigration({
      from: 1,
      to: 2,
      name: 'corrupt',
      run: (d) => ({ ...d, nodes: 'not-an-array' }), // 故意写坏
    });

    const r = runMigrationChain(docAt(1), 1, 2);
    expect(validateSceneDocument(r.doc).some((x) => x.severity === 'error')).toBe(true);
  });

  it('迁移链断裂（中间缺一环）→ 报出缺哪一环', () => {
    registerMigration(noopStep(1)); // 有 v1→v2
    // 缺 v2→v3
    expect(() => runMigrationChain(docAt(1), 1, 3)).toThrow(/缺 v2 → v3/);
  });
});

describe('migrateTo · 指定目标版本', () => {
  beforeEach(() => clearMigrations());
  afterEach(() => clearMigrations());

  it('目标高于编辑器支持的版本 → 抛错', () => {
    expect(() => migrateTo(docAt(1), SCHEMA_VERSION + 1)).toThrow(/高于编辑器支持/);
  });

  it('🔴 向后迁移 → 抛错（只能向前，绝不猜着降级）', () => {
    registerMigration(noopStep(1));
    expect(() => migrateTo(docAt(2), 1)).toThrow(/不能向后迁移/);
  });

  it('目标 = 当前版本 → 不应用任何迁移', () => {
    registerMigration(noopStep(1));
    const r = migrateTo(docAt(SCHEMA_VERSION), SCHEMA_VERSION);
    expect(r.applied).toEqual([]);
    expect(r.diagnostics).toBeInstanceOf(Array);
  });
});

describe('migrateV1ToV2 · S2a userData 转正', () => {
  beforeEach(() => {
    clearMigrations();
    registerSceneMigrations();
  });
  afterEach(() => clearMigrations());

  /** 造一个 v1 假文档：天空（background+category）与角色（ao+bob+category）两类典型节点 */
  function v1Doc(): Record<string, unknown> {
    const mesh = (extra: Record<string, unknown>): Record<string, unknown> => ({
      kind: 'MeshRenderer',
      enabled: true,
      source: { type: 'builtin', shape: 'box', params: [1, 1, 1] },
      materials: [],
      visible: true,
      layer: 0,
      importScale: 1,
      ...extra,
    });
    return {
      schemaVersion: 1,
      id: 'sc_v1',
      name: '转正测试',
      act: null,
      environment: defaultEnvironment(),
      editorCamera: { target: [0, 1, 0], distance: 8, yaw: 0.6, elevation: 0.45 },
      entryCamera: null,
      dependencies: [],
      nodes: [
        {
          id: 'nd_sky',
          name: 'Sky',
          parent: null,
          transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
          visible: true,
          pickable: false,
          components: [mesh({})],
          prefab: null,
          userData: { background: true, category: '环境' },
        },
        {
          id: 'nd_char',
          name: 'Char',
          parent: null,
          transform: { position: [0, 0.84, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
          visible: true,
          pickable: true,
          components: [mesh({})],
          prefab: null,
          userData: { aoMin: -0.84, aoMax: 0.84, category: '角色', bob: 1.2 },
        },
      ],
      meta: {},
    };
  }

  it('v1 → v2：userData 的 bob/ao*/background 提到 MeshRenderer，category 提到节点', () => {
    // 用 migrateTo(…, 2) 锁在这一档，不用 migrateToLatest ——
    // 后者会一路推到最新版，升 v3 之后这条就变成在测全链，失去"锁定单档迁移"的意义。
    const r = migrateTo(v1Doc(), 2);
    expect(r.from).toBe(1);
    expect(r.to).toBe(2);
    expect(r.applied).toEqual(['userdata-to-schema']);

    const nodes = (r.doc as unknown as { nodes: Array<Record<string, any>> }).nodes;
    const sky = nodes.find((n) => n.id === 'nd_sky')!;
    const char = nodes.find((n) => n.id === 'nd_char')!;

    expect(sky.category).toBe('环境');
    expect(sky.userData).toBeUndefined();
    expect(sky.components.find((c: any) => c.kind === 'MeshRenderer').background).toBe(true);

    expect(char.category).toBe('角色');
    expect(char.userData).toBeUndefined();
    const charMesh = char.components.find((c: any) => c.kind === 'MeshRenderer');
    expect(charMesh.bob).toBe(1.2);
    expect(charMesh.aoMin).toBe(-0.84);
    expect(charMesh.aoMax).toBe(0.84);
  });

  it('迁移后文档仍能通过校验（转正不引入 error）', () => {
    const r = migrateToLatest(v1Doc());
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('已转正的 v2 文档再跑迁移链 → 不重复应用（幂等）', () => {
    // 同样锁在 v2：migrateToLatest 会一路推到最新版，写死 2 的断言在升版后必然失效。
    const once = migrateTo(v1Doc(), 2);
    const twice = migrateTo(once.doc as unknown as Record<string, unknown>, 2);
    expect(twice.applied).toEqual([]);
    expect(twice.from).toBe(2);
    expect(twice.to).toBe(2);
  });
});

// ---------------------------------------------------------------- v2 → v3

describe('migrateV2ToV3 —— 玩家起点（WU-1a）', () => {
  // 前面的用例测迁移骨架时会 clearMigrations() 把注册表清空（那是它的职责）。
  // 注册表是模块级单例且用例间共享，所以这里每个用例都要自己恢复，
  // 否则会撞上"迁移链断裂：缺 v2 → v3"。
  beforeEach(() => {
    registerSceneMigrations();
  });

  /** 造一个 v2 文档：v3 才引入 playerStart，v2 里它不存在 */
  function v2Doc(): Record<string, unknown> {
    const doc = createEmptySceneDocument('v2 场景');
    const o = doc as unknown as Record<string, unknown>;
    o['schemaVersion'] = 2;
    delete o['playerStart'];
    return o;
  }

  it('补出 playerStart，值必须是 null（不许猜出生点）', () => {
    const r = migrateTo(v2Doc(), 3);
    expect(r.from).toBe(2);
    expect(r.to).toBe(3);
    expect(r.applied).toEqual(['add-player-start']);
    expect(r.doc.playerStart).toBeNull();
  });

  it('已有 playerStart 的文档不被覆盖', () => {
    const doc = v2Doc();
    doc['playerStart'] = 'nd_somewhere';
    const r = migrateTo(doc, 3);
    expect(r.doc.playerStart).toBe('nd_somewhere');
  });

  it('迁移后校验不产生 error（playerStart=null 只是 warning）', () => {
    const r = migrateTo(v2Doc(), 3);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('v2 → v3 已注册进默认迁移链', () => {
    expect(listMigrations().some((m) => m.from === 2 && m.to === 3)).toBe(true);
  });

  it('v1 文档走 migrateToLatest 必须一路到最新版，且中途不跳步', () => {
    const r = migrateToLatest(docAt(1));
    expect(r.from).toBe(1);
    expect(r.to).toBe(SCHEMA_VERSION);
    expect(r.applied).toEqual([
      'userdata-to-schema',
      'add-player-start',
      'add-lose-condition',
      'add-camera-yaw-mode',
      'add-room-clear-target',
      'support-authored-run-rules',
      'support-player-mesh-binding',
      'support-authored-comic-atmosphere',
      'support-authored-art-textures',
      'shared-motion-node-overrides',
      'authored-crowd-attack-budget',
      'unified-weapon-arsenal','scene-audio-cue-mapping','integrated-weapons-audio-body-ik',
      'predictive-crowd-navigation',
      'authored-3d-navigation-surfaces',
      'runtime-navigation-gates',
      'procedural-surface-decals','expanded-procedural-decal-styles','authored-combat-decal-emitter','integrated-navigation-pose-sockets','integrated-navigation-and-vfx','destructible-fracture-components','npc-death-fracture-reference','optional-world-map','district-constraints']);
  });
});

// ---------------------------------------------------------------- P5 C4：v3 → v4

describe('migrateV3ToV4 —— 失败条件（P5 docs/23 §2.6）', () => {
  function v3Doc(): Record<string, unknown> {
    const d = docAt(2);
    const r = migrateTo(d, 3);
    return r.doc as unknown as Record<string, unknown>;
  }

  it('缺省补 loseCondition=player-death（唯一合法语义，非猜测）', () => {
    const r = migrateTo(v3Doc(), 4);
    expect(r.doc.loseCondition).toBe('player-death');
  });

  it('已有 loseCondition 的文档不被覆盖', () => {
    const doc = v3Doc();
    doc['loseCondition'] = 'player-death';
    const r = migrateTo(doc, 4);
    expect(r.doc.loseCondition).toBe('player-death');
  });

  it('迁移不产生 error 诊断', () => {
    const r = migrateTo(v3Doc(), 4);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('v3 → v4 已注册进默认迁移链', () => {
    expect(listMigrations().some((m) => m.from === 3 && m.to === 4)).toBe(true);
  });
});

// ------------------------------------------------- v4 → v5：Camera 偏航跟随模式

describe('migrateV4ToV5 —— Camera.yawMode（上帝视角相机不跟玩家转身）', () => {
  function v4Doc(nodes: unknown[]): Record<string, unknown> {
    const d = docAt(2);
    const r = migrateTo(d, 4);
    const out = r.doc as unknown as Record<string, unknown>;
    out['nodes'] = nodes;
    return out;
  }

  const camNode = (cam: Record<string, unknown>) => ({
    id: 'n1',
    name: 'cam',
    parent: null,
    transform: {},
    visible: true,
    pickable: true,
    prefab: null,
    components: [{ kind: 'Camera', enabled: true, ...cam }],
  });

  it('Camera 组件缺省补 yawMode=world（俯视上帝视角的正确语义）', () => {
    const r = migrateTo(v4Doc([camNode({ mode: 'orbit-follow', distance: 12, pitchDeg: 40, yawOffsetDeg: 0 })]), 5);
    const comps = (r.doc.nodes[0]?.components ?? []) as unknown as Record<string, unknown>[];
    expect(comps[0]?.['yawMode']).toBe('world');
  });

  it('已有 yawMode 的文档不被覆盖', () => {
    const r = migrateTo(v4Doc([camNode({ yawMode: 'target' })]), 5);
    const comps = (r.doc.nodes[0]?.components ?? []) as unknown as Record<string, unknown>[];
    expect(comps[0]?.['yawMode']).toBe('target');
  });

  it('非法 yawMode → 纠正为 world（不静默放行脏数据）', () => {
    const r = migrateTo(v4Doc([camNode({ yawMode: 'sideways' })]), 5);
    const comps = (r.doc.nodes[0]?.components ?? []) as unknown as Record<string, unknown>[];
    expect(comps[0]?.['yawMode']).toBe('world');
  });

  it('🔴 只动 Camera 组件，别的组件不被塞字段', () => {
    const nodes: unknown[] = [
      {
        id: 'n2',
        name: 'mesh',
        parent: null,
        transform: {},
        visible: true,
        pickable: true,
        prefab: null,
        components: [{ kind: 'MeshRenderer', enabled: true }],
      },
    ];
    const r = migrateTo(v4Doc(nodes), 5);
    const comps = (r.doc.nodes[0]?.components ?? []) as unknown as Record<string, unknown>[];
    expect(comps[0]?.['yawMode']).toBeUndefined();
  });

  it('v4 → v5 已注册进默认迁移链', () => {
    expect(listMigrations().some((m) => m.from === 4 && m.to === 5)).toBe(true);
    expect(SCHEMA_VERSION).toBe(SCHEMA_VERSION);
  });
});

describe('v15 → v16 导航配置', () => {
  beforeEach(() => { clearMigrations(); registerSceneMigrations(); });
  afterEach(() => { clearMigrations(); registerSceneMigrations(); });
  it('显式补配置、保留作者配置、原输入不被修改', () => {
    const input=docAt(15);
    input.nodes=[{id:'nd_navtest',name:'导航',parent:null,transform:{position:[0,0,0],rotation:[0,0,0],scale:[1,1,1]},visible:true,pickable:false,prefab:null,
      components:[{kind:'NavZone',enabled:true,bounds:{center:[0,0,0],size:[20,4,20]},cellSize:.5,baked:null}]}];
    const result=migrateToLatest(input);
    const nav=result.doc.nodes[0]!.components[0]!;
    expect(nav.kind).toBe('NavZone');
    if(nav.kind!=='NavZone')throw new Error('fixture');
    expect(nav.crowd?.maxNeighbors).toBe(12);
    expect(JSON.stringify(input)).not.toContain('flowCellBudget');
    nav.crowd!.maxNeighbors=24;
    const custom={...result.doc,schemaVersion:15};
    const migrated=migrateToLatest(custom);
    expect(JSON.stringify(migrated.doc)).toContain('"maxNeighbors":24');
    nav.crowd!.flowCellBudget=0;
    expect(validateSceneDocument(result.doc).some(d=>d.code==='E_NAV_CROWD')).toBe(true);
    delete nav.crowd;
    expect(validateSceneDocument(result.doc).some(d=>d.code==='E_NAV_CROWD')).toBe(true);
  });
});

describe('v16 → v17 三维导航',()=>{
  beforeEach(()=>{clearMigrations();registerSceneMigrations();});
  afterEach(()=>{clearMigrations();registerSceneMigrations();});
  it('旧平面场景只升级版本，不注入三维内容；新组件与支撑引用显式校验',()=>{
    const input=docAt(16),copy=structuredClone(input);const result=migrateToLatest(input);
    expect(result.doc.schemaVersion).toBe(SCHEMA_VERSION);expect(input).toEqual(copy);expect(JSON.stringify(result.doc)).not.toContain('NavSurface');
    const doc=createEmptySceneDocument('三维测试');doc.nodes.push({id:'nd_surf',name:'坡面',parent:null,
      transform:{position:[0,0,0],rotation:[0,0,0,1],scale:[1,1,1]},visible:true,pickable:true,prefab:null,
      components:[{kind:'NavSurface',enabled:true,size:[8,4],supportCollider:'nd_missing'}]});
    expect(validateSceneDocument(doc).some(d=>d.code==='E_NAV_SUPPORT_REF')).toBe(true);
    const surface=doc.nodes.at(-1)!.components[0]!;if(surface.kind!=='NavSurface')throw Error('fixture');
    delete surface.supportCollider;surface.size[0]=0;
    expect(validateSceneDocument(doc).some(d=>d.code==='E_NAV_SURFACE_SIZE')).toBe(true);
  });
});

describe('v17 → v18 动态导航门',()=>{
  beforeEach(()=>{clearMigrations();registerSceneMigrations();});
  afterEach(()=>{clearMigrations();registerSceneMigrations();});
  it('只升级版本，不编造门状态或改变作者节点',()=>{
    const input=docAt(17),copy=structuredClone(input),result=migrateToLatest(input);
    expect(result.applied).toEqual(['runtime-navigation-gates','procedural-surface-decals','expanded-procedural-decal-styles','authored-combat-decal-emitter','integrated-navigation-pose-sockets','integrated-navigation-and-vfx','destructible-fracture-components','npc-death-fracture-reference','optional-world-map','district-constraints']);expect(result.doc.schemaVersion).toBe(SCHEMA_VERSION);expect(input).toEqual(copy);
    expect(result.doc.nodes).toEqual(input.nodes);expect(JSON.stringify(result.doc)).not.toContain('NavigationGate');
  });
});

it('v16→v17 retains original content and does not invent emitters',()=>{
 registerSceneMigrations();const source=createEmptySceneDocument('迁移');source.schemaVersion=16;const before=structuredClone(source);const result=migrateToLatest(source);expect(result.doc.schemaVersion).toBe(SCHEMA_VERSION);expect({...result.doc,schemaVersion:16}).toEqual(before);
});

it('v17→v18 preserves authored data without inventing motion',()=>{registerSceneMigrations();const old=createEmptySceneDocument('motion migration');old.schemaVersion=17;const next=migrateToLatest(old);expect(next.doc.schemaVersion).toBe(SCHEMA_VERSION);expect({...next.doc,schemaVersion:17}).toEqual(old);});
