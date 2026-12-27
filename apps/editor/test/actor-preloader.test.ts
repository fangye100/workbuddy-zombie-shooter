import { expect, it, vi } from 'vitest';
import type { SceneDocument } from '@aether/scene';
import { ActorPreloader, sceneActorIds } from '../src/services/actor-preloader';
const doc = (...ids: string[]) => ({ nodes: ids.map(id => ({ components: [{ kind: 'SpawnPoint', enabled: true, count: 2, characterId: id }] })) }) as SceneDocument;
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
it('includes later waves, deduplicates actors and excludes disabled/empty spawns', () => {
  const scene = doc('E-01', 'E-02', 'E-01', 'E-03', 'E-04');
  Object.assign(scene.nodes[1]!.components[0]!, { wave: 5 });
  Object.assign(scene.nodes[3]!.components[0]!, { enabled: false });
  Object.assign(scene.nodes[4]!.components[0]!, { count: 0 });
  expect(sceneActorIds(scene)).toEqual(['E-01', 'E-02']);
});
it('waits for the catalog, deduplicates demand and accepts script/debug requests', async () => {
  let ready!: () => void;
  const library = { preload: vi.fn(async (_id: string) => true), resetFailure: vi.fn(), get: () => null }, changed = vi.fn(), failed = vi.fn();
  const queue = new ActorPreloader(library, new Promise<void>(r => { ready = r; }), changed, failed);
  queue.start(doc('E-01', 'E-02')); queue.request('E-01');
  await settle(); expect(library.preload).not.toHaveBeenCalled();
  ready(); await settle(); queue.request('B-01'); queue.request('B-01'); await settle();
  expect(library.preload.mock.calls.map(c => c[0])).toEqual(['E-01', 'E-02', 'B-01']);
  expect(changed).toHaveBeenCalledTimes(3); expect(failed).not.toHaveBeenCalled();
});
it('does not upload stale completions or consume the restarted session queue', async () => {
  const finishOld: ((changed: boolean) => void)[] = [];
  const library = { preload: vi.fn((_id: string) => new Promise<boolean>(r => { finishOld.push(r); })), resetFailure: vi.fn(), get: () => null }, changed = vi.fn();
  const queue = new ActorPreloader(library, Promise.resolve(), changed, vi.fn());
  queue.start(doc('E-01', 'E-02')); await settle();
  queue.stop(); library.preload.mockImplementation(async () => true);
  queue.start(doc('E-03')); await settle(); finishOld.forEach(finish=>finish(true)); await settle();
  expect(library.preload.mock.calls.map(c => c[0])).toEqual(['E-01', 'E-02', 'E-03']);
  expect(changed).toHaveBeenCalledOnce(); expect(library.resetFailure).toHaveBeenCalledWith('E-01');
});

it('publishes the first ready actor without waiting for slower tasks and fills the free lane', async () => {
  const finish = new Map<string,(v:boolean)=>void>();
  const library = { preload: vi.fn((id:string) => new Promise<boolean>(resolve=>finish.set(id,resolve))), resetFailure: vi.fn(), get: () => null };
  const changed=vi.fn(), queue=new ActorPreloader(library,Promise.resolve(),changed,vi.fn());
  queue.start(doc('slow','ready','other','queued')); await settle();
  expect([...finish.keys()]).toEqual(['slow','ready','other']);
  finish.get('ready')!(true);await settle();
  expect(changed).toHaveBeenCalledTimes(1);
  expect([...finish.keys()]).toEqual(['slow','ready','other','queued']);
  queue.stop();finish.get('slow')!(true);finish.get('other')!(false);finish.get('queued')!(false);
  await settle();expect(changed).toHaveBeenCalledTimes(1);
});
it('reports failures instead of creating an unhandled preload rejection', async () => {
  const failed = vi.fn(), library = { preload: vi.fn(async () => { throw new Error('Upload failed'); }), resetFailure: vi.fn(), get: () => null };
  const queue = new ActorPreloader(library, Promise.resolve(), vi.fn(), failed);
  queue.start(doc('E-01')); await settle(); expect(failed).toHaveBeenCalledOnce();
});
it('旧代返回时保留新一轮同角色的装配失败', async () => {
  let finish!: (changed: boolean) => void;
  const library = {
    preload: vi.fn(async (_id: string) => false).mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; })),
    resetFailure: vi.fn(), get: () => null,
  };
  const changed = vi.fn();
  const queue = new ActorPreloader(library, Promise.resolve(), changed, vi.fn());
  queue.start(doc('E-01')); await settle();
  queue.stop(); queue.start(doc('E-01')); await settle();
  finish(false); await settle();
  expect(library.resetFailure).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
});

it('原网格揭幕等最后一个角色；已装配时返回 false 也可使用，失败角色允许重载', async () => {
  const assembled = new Set(['cached']);
  let finish!: (changed: boolean) => void;
  const library = {
    preload: vi.fn((id: string) => id === 'opening'
      ? new Promise<boolean>(resolve => { finish = resolve; })
      : Promise.resolve(false)),
    resetFailure: vi.fn(),
    get: (id: string) => assembled.has(id),
  };
  const queue = new ActorPreloader(library, Promise.resolve(), vi.fn(), vi.fn());
  const first = queue.prepareOriginal(doc('cached', 'opening', 'opening'));
  await settle();
  expect(queue.preparing).toBe(true);
  finish(false);
  expect(await first).toEqual(['opening']);
  expect(queue.preparing).toBe(false);
  const reopened = queue.prepareOriginal(doc('opening'));
  await settle();
  assembled.add('opening');
  finish(true);
  expect(await reopened).toEqual([]);
  expect(library.preload.mock.calls.flat()).toEqual(['cached', 'opening', 'opening']);
});

it('换场景取消旧原网格揭幕，旧角色迟到不会完成新场景的准备', async () => {
  const finish = new Map<string,(v:boolean)=>void>();
  const assembled = new Set<string>();
  const library = { preload: vi.fn((id: string) => new Promise<boolean>(resolve=>finish.set(id,resolve))),
    resetFailure: vi.fn(), get: (id: string) => assembled.has(id) };
  const queue = new ActorPreloader(library, Promise.resolve(), vi.fn(), vi.fn());
  const old = queue.prepareOriginal(doc('old'));
  await settle();
  const next = queue.prepareOriginal(doc('new'));
  await settle();
  expect(await old).toBeNull();
  finish.get('old')!(true);
  await settle();
  expect(queue.preparing).toBe(true);
  assembled.add('new');
  finish.get('new')!(true);
  expect(await next).toEqual([]);
});
