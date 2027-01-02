import { describe, it, expect } from 'vitest';
import { applyWorldMap, SpawnEditStore, cloneDocument, findSpawnComponent, listSpawnPoints, sceneFingerprint } from '@aether/runtime';
import { createEmptySceneDocument, migrateToLatest, SCHEMA_VERSION, type SceneDocument } from '@aether/scene';
import { AuthorSceneSaver, authorSaveViolations, type AuthorSceneSavePort } from '../src/services/author-scene-save';

const MODULES = import.meta.glob('../../../assets/scenes/act1/floor-1.scene.json', { eager: true });
const STORMGATE = Object.values(import.meta.glob('../../../assets/scenes/act1/stormgate-horde.scene.json',
  { eager: true, import: 'default' }))[0] as SceneDocument;
const COVER = 'nd_f1r0_cv0';
function fixture(): SceneDocument {
  return cloneDocument((Object.values(MODULES)[0] as { default: SceneDocument }).default);
}
function setup(source = fixture()) {
  let disk = cloneDocument(source);
  const store = new SpawnEditStore(migrateToLatest(cloneDocument(source)).doc);
  let writes = 0, reads = 0;
  const port: AuthorSceneSavePort = {
    read: async () => { reads++; return { ok: true, status: 200, json: cloneDocument(disk), error: null }; },
    write: async (_path, body) => {
      writes++;
      if (sceneFingerprint(disk) !== body.baseHash) return { ok: false, status: 409, error: 'conflict', conflict: true, currentHash: sceneFingerprint(disk) };
      disk = JSON.parse(body.content) as SceneDocument;
      return { ok: true, status: 200, bytes: body.content.length, error: null, hash: sceneFingerprint(disk) };
    },
  };
  const saver = new AuthorSceneSaver(port);
  return { store, port, saver, disk: () => disk, writes: () => writes, reads: () => reads,
    baseline: (path: string) => saver.acceptBaseline(store, path, sceneFingerprint(source)), external: () => { disk.name = 'external'; } };
}

describe('author scene save authority and snapshot contract', () => {
  it('旧场景首次保存使用磁盘原始指纹，并将迁移后的版本写回', async () => {
    const s = setup({ ...fixture(), schemaVersion: 25 });
    s.baseline('legacy.scene.json');
    expect(s.store.setTransform(COVER, { posX: -4 }).ok).toBe(true);
    expect((await s.saver.save(s.store, 'legacy.scene.json')).status).toBe('saved');
    expect(s.disk().schemaVersion).toBe(SCHEMA_VERSION);
    expect(s.disk()).toEqual(s.store.document);
    expect(s.reads()).toBe(0);
  });

  it('磁盘外部迁移到等价版本后，冲突分支仍可用新基准写入', async () => {
    const s = setup({ ...fixture(), schemaVersion: 25 });
    s.baseline('legacy.scene.json');
    Object.assign(s.disk(), migrateToLatest(cloneDocument(s.disk())).doc);
    s.store.setTransform(COVER, { posX: -4 });
    expect((await s.saver.save(s.store, 'legacy.scene.json')).status).toBe('saved');
    expect(s.reads()).toBe(1);
    expect(s.writes()).toBe(2);
    expect(s.disk()).toEqual(s.store.document);
  });

  it('迁移比较和实际落盘之间发生外部写入时保留旧文件及本地历史', async () => {
    const s = setup({ ...fixture(), schemaVersion: 25 });
    s.baseline('legacy.scene.json');
    s.store.setTransform(COVER, { posX: -4 });
    const write = s.port.write;
    s.port.write = async (...args) => { s.external(); return write(...args); };
    expect((await s.saver.save(s.store, 'legacy.scene.json')).status).toBe('conflict');
    expect(s.disk()).toMatchObject({ name: 'external', schemaVersion: 25 });
    expect(s.store.undoDepth).toBe(1);
    expect(s.store.dirty).toBe(true);
    expect((await s.saver.save(s.store, 'legacy.scene.json')).status).toBe('conflict');
    expect(s.writes()).toBe(2);
  });

  it('地图与模型依赖可保存重开，派生节点的直接变换无法借普通字段权限写盘', async () => {
    const s = setup(createEmptySceneDocument('地图'));
    s.baseline('map.scene.json');
    const port = { x: 0, z: 0, side: 'N' as const, socket: 'road' };
    const model = { path: 'assets/street.glb', guid: 'as_street' };
    const result = applyWorldMap(s.store, null, '街区', {
      kind: 'WorldMap', enabled: true, worldId: 'world', cellSize: 20, links: [], generated: [],
      grid: {
        width: 1, height: 1, seed: 42, ports: [port],
        units: [{ id: 'street', name: '街道', width: 1, height: 1, cellSize: 20,
          rotations: [0], weight: 1, ports: [port], colliders: [], model }],
        placements: [{ id: 'entry', unitId: 'street', x: 0, z: 0, rotation: 0, locked: true }],
      },
    });
    expect(result.ok).toBe(true);
    s.store.document.dependencies = [];
    expect((await s.saver.save(s.store, 'map.scene.json')).message).toContain('dependencies');
    expect(s.writes()).toBe(0);
    s.store.document.dependencies = [model.path];
    expect((await s.saver.save(s.store, 'map.scene.json')).status).toBe('saved');
    expect(s.disk().dependencies).toEqual([model.path]);
    const reopened = migrateToLatest(s.disk());
    expect(reopened.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const store = new SpawnEditStore(reopened.doc);
    const mesh = store.document.nodes.find(n => n.components.some(c => c.kind === 'MeshRenderer'))!;
    mesh.transform.position[0] += 1;
    const rejected = await s.saver.save(store, 'map.scene.json');
    expect(rejected.status).toBe('rejected');
    expect(rejected.message).toContain('transform.position');
    expect(s.writes()).toBe(1);
    expect(store.dirty).toBe(true);
  });

  it('saves atmosphere edits and sky enable/disable while rejecting out-of-range values', async () => {
    const s = setup();
    s.baseline('fixture.scene.json');
    const environment = cloneDocument(s.store.document).environment;
    environment.sky!.cloudCoverage = 0.6; environment.sky!.sunDirection[0] = 0.5;
    environment.comic!.contactShadowOpacity = 0.3;
    environment.sky!.textureYaw = 123; environment.sky!.textureMix = 0.4;
    environment.sky!.texture = {path:'assets/other-sky.png',guid:'as_abc123'};
    expect(s.store.setEnvironment(environment).ok).toBe(true);
    expect((await s.saver.save(s.store, 'fixture.scene.json')).status).toBe('saved');
    expect(s.disk().environment).toEqual(environment);
    expect(s.store.setEnvironment({...environment, sky:null}).ok).toBe(true);
    expect((await s.saver.save(s.store, 'fixture.scene.json')).status).toBe('saved');
    expect(s.reads()).toBe(0);
    expect(s.store.setEnvironment(environment).ok).toBe(true);
    expect((await s.saver.save(s.store, 'fixture.scene.json')).status).toBe('saved');
    s.store.document.environment.sky!.cloudCoverage = 1.2;
    expect((await s.saver.save(s.store, 'fixture.scene.json')).status).toBe('rejected');
  });

  it('saves and reloads map mist edits, including removal, without losing the tidegate receiver', async () => {
    const state = setup(STORMGATE);
    const path = 'stormgate-horde.scene.json';
    state.baseline(path);
    const environment = structuredClone(state.store.document.environment);
    environment.fog.worldEdge!.opacity = .28;
    environment.fog.worldEdge!.outerHalfSize[1] += 2;
    expect(state.store.setEnvironment(environment).ok).toBe(true);
    expect((await state.saver.save(state.store, path)).status).toBe('saved');
    expect(migrateToLatest(state.disk()).doc.environment).toEqual(environment);
    const next = structuredClone(environment);
    delete next.fog.worldEdge;
    expect(state.store.setEnvironment(next).ok).toBe(true);
    expect((await state.saver.save(state.store, path)).status).toBe('saved');
    expect(migrateToLatest(state.disk()).doc.environment).toEqual(next);
    expect(state.reads()).toBe(0);
  });
  it('saves mixed position/rotation/scale/spawn edits, reopens identically, and preserves unknown fields', async () => {
    const s = setup();
    s.baseline('fixture.scene.json');
    const sp = listSpawnPoints(s.store.document)[0]!.nodeId;
    s.store.setTransform(COVER, { posX: -4, scale: 2, rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] });
    s.store.set(sp, 'radius', 4); s.store.set(sp, 'count', 7);
    const wanted = cloneDocument(s.store.document);
    const result = await s.saver.save(s.store, 'fixture.scene.json');
    expect(result.status).toBe('saved');
    expect(s.writes()).toBe(1);
    const reopened = new SpawnEditStore(s.disk());
    expect(reopened.document).toEqual(wanted);
    expect(s.store.dirty).toBe(false);
    expect(findSpawnComponent(reopened.document, sp)!.count).toBe(7);
  });

  it('rejects unrelated field and misleading component changes with a path diagnostic before I/O', async () => {
    const s = setup();
    s.store.setTransform(COVER, { posX: -4 });
    s.store.document.name = 'unexpected';
    expect((await s.saver.save(s.store, 'fixture.scene.json')).message).toContain('name');
    expect(s.writes()).toBe(0);
    expect(s.store.undoDepth).toBe(1);
    expect(s.store.dirty).toBe(true);
    const base = fixture(); const saved = cloneDocument(base);
    const spawn = listSpawnPoints(base)[0]!.nodeId;
    const component = findSpawnComponent(saved, spawn)!;
    (component as { kind: string }).kind = 'Collider'; component.radius = 9;
    expect(authorSaveViolations(base, saved).some((d) => d.path.endsWith('.radius'))).toBe(true);
  });

  it('does not authorize deleting transform axes or corrupting quaternion/number values', () => {
    const base = fixture();
    for (const mutate of [
      (doc: SceneDocument) => { delete (doc.nodes[0] as unknown as Record<string, unknown>).transform; },
      (doc: SceneDocument) => { doc.nodes[0]!.transform.scale.pop(); },
      (doc: SceneDocument) => { doc.nodes[0]!.transform.rotation = [0, 0, 0, 2]; },
      (doc: SceneDocument) => { doc.nodes[0]!.transform.position[0] = NaN; },
    ]) {
      const saved = cloneDocument(base); mutate(saved);
      expect(authorSaveViolations(base, saved).length).toBeGreaterThan(0);
    }
  });

  it('early and service-side conflicts preserve edits and undo', async () => {
    const early = setup(); early.store.setTransform(COVER, { posX: -4 }); early.external();
    early.baseline('fixture.scene.json');
    expect((await early.saver.save(early.store, 'fixture.scene.json')).status).toBe('conflict');
    expect(early.writes()).toBe(1);
    expect(early.store.dirty).toBe(true); expect(early.store.undoDepth).toBe(1);
    const late = setup(); late.store.setTransform(COVER, { posX: -4 });
    late.baseline('fixture.scene.json');
    const write = late.port.write;
    late.port.write = async (...args) => { late.external(); return write(...args); };
    expect((await late.saver.save(late.store, 'fixture.scene.json')).status).toBe('conflict');
    expect(late.store.dirty).toBe(true); expect(late.store.undoDepth).toBe(1);
  });

  it('write I/O failure or thrown port leaves local state and releases the save gate', async () => {
    const s = setup(); s.store.setTransform(COVER, { posX: -4 });
    s.baseline('fixture.scene.json');
    s.port.read = async () => { throw new Error('unexpected pre-read'); };
    const write = s.port.write;
    s.port.write = async () => ({ ok: false, status: 500, error: 'disk full' });
    expect((await s.saver.save(s.store, 'fixture.scene.json')).status).toBe('failed');
    s.port.write = async () => { throw new Error('unexpected I/O'); };
    expect((await s.saver.save(s.store, 'fixture.scene.json')).status).toBe('failed');
    expect(s.store.undoDepth).toBe(1); expect(s.store.dirty).toBe(true);
    s.port.write = write;
    expect((await s.saver.save(s.store, 'fixture.scene.json')).status).toBe('saved');
  });

  it('edits during asynchronous save remain dirty and undoable while only the sent version is confirmed', async () => {
    const s = setup(); s.store.setTransform(COVER, { posX: -4 });
    s.baseline('fixture.scene.json');
    const write = s.port.write;
    let release!: () => void;
    s.port.write = async (...args) => { await new Promise<void>((resolve) => { release = resolve; }); return write(...args); };
    const save = s.saver.save(s.store, 'fixture.scene.json');
    s.store.setTransform(COVER, { posZ: 22 });
    expect((await s.saver.save(s.store, 'fixture.scene.json')).status).toBe('busy');
    release();
    expect((await save).status).toBe('saved');
    expect(s.disk().nodes.find((n) => n.id === COVER)!.transform.position[2]).not.toBe(22);
    expect(s.store.dirty).toBe(true); expect(s.store.undoDepth).toBe(1);
    s.store.undo();
    expect(s.store.document).toEqual(s.disk()); expect(s.store.dirty).toBe(false);
  });
});


it('environment edits undo, redo and save while preserving unexposed fields', async () => {
  const s = setup();
  s.baseline('fixture.scene.json');
  const before = structuredClone(s.store.document.environment);
  const target = { ...structuredClone(before), exposure: 1.35, fog: { ...before.fog, color: '#243536' } };
  expect(s.store.setEnvironment(target).ok).toBe(true);
  expect(s.store.dirty).toBe(true);
  s.store.undo(); expect(s.store.document.environment).toEqual(before);
  s.store.redo(); expect(s.store.document.environment).toEqual(target);
  expect((await s.saver.save(s.store, 'fixture.scene.json')).status).toBe('saved');
  expect(s.disk().environment).toEqual(target);
  expect(s.disk().environment.postOverride).toEqual(before.postOverride);
  expect(s.store.setEnvironment({ ...target, exposure: NaN }).ok).toBe(false);
  const invalid = cloneDocument(s.store.document); invalid.environment.postOverride = 'changed' as never;
  expect(authorSaveViolations(s.store.document, invalid).length).toBeGreaterThan(0);
});
