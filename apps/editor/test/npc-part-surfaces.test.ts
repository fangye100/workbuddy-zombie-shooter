import { expect, it, vi } from 'vitest';
import { lookupCharacterStats } from '@aether/content';
import { bakeProfileForTier, bakeSkinVertices, DYNAMIC_PART_DETACHED, paletteForNamedPose, posedSkinPositions, readPalettePose, type SnapshotDrawSlot } from '@aether/render';
import { readAcceptedNpcPart, type WeaponPoint, type WeaponWorld } from '@aether/runtime';
import { parseGlb, type SceneDocument } from '@aether/scene';
import { PlaySession } from '@aether/zombie-game';
import { bindNpcPart } from '../src/services/npc-part-surfaces';
import { NpcPartPlayback } from '../src/services/npc-part-playback';
import { RuntimeBridge } from '../src/services/runtime-bridge';
import { ActorLibrary } from '../src/services/runtime-actors';
import { SharedMotionRuntime } from '../src/services/shared-motion-runtime';

const assets = import.meta.glob('../../../assets/fracture/e04-bulwark/*.json', { eager: true, query: '?raw', import: 'default' });
const meta = import.meta.glob('../../../assets/characters/models/E-04/rigged/*.glb.meta.json', { eager: true, query: '?raw', import: 'default' });
const models = import.meta.glob('../../../assets/{fracture/e04-bulwark,characters/models/E-04/rigged}/*.glb', { query: '?bytes', import: 'default' });
const motions = import.meta.glob('../../../assets/animations/{mixamo,gameplay}/*.{json,bvh}', { query: '?raw', import: 'default' });
const scene = import.meta.glob('../../../assets/scenes/sandbox/fracture-wu07.scene.json', { eager: true, import: 'default' });
const manifest = import.meta.glob('../../../assets/_data/asset-manifest.json', { eager: true, import: 'default' });
const project = import.meta.glob('../../../aether.project.json', { eager: true, import: 'default' });
const io = {
  async readText(path: string) {
    const key = '../../../' + path;
    const text = assets[key] ?? meta[key] ?? await motions[key]?.();
    if (typeof text !== 'string') throw new Error(path);
    return text;
  },
  async readBinary(path: string) {
    const bytes = await models['../../../' + path]!() as Uint8Array;
    return new Uint8Array(bytes).buffer;
  },
};

async function loadPlayActor() {
  const tier = (Object.values(project)[0] as { render: { targetTier: string } }).render.targetTier;
  const library = new ActorLibrary(Object.values(manifest)[0], io.readBinary, bakeProfileForTier(tier));
  library.setSharedMotions(new SharedMotionRuntime(io.readText));
  expect(await library.preload('E-04')).toBe(true);
  const actor = library.get('E-04')!;
  expect(actor.binding?.path).toMatch(/E04_Bulwark_1600_animation_ready\.glb$/);
  expect(actor.jointNames).toHaveLength(27);
  expect(actor.jointNames[6]).toBe('HeadTip');
  return actor;
}

it('maps the same-source cap to the 27-bone Play palette and rejects the legacy 22-bone bind', async () => {
  const actor = await loadPlayActor();
  const asset = await readAcceptedNpcPart({
    path: 'assets/fracture/e04-bulwark/e04-bulwark.fracture.json', guid: 'as_e04frct',
  }, 'arm-l-forearm', io);
  const legacy = parseGlb(await io.readBinary(asset.chunk.mesh.path), null, 'auto', { normalize: false });
  expect(legacy.skeleton?.jointNames).toHaveLength(22);
  expect(legacy.skeleton?.jointNames[6]).toBe('LeftShoulder');
  expect(() => bindNpcPart(actor, { ...asset, model: legacy })).toThrow('逆绑定矩阵不一致');

  const { jointNames } = asset.model.skeleton!;
  expect(jointNames).toHaveLength(7);
  expect(jointNames.indexOf('LeftForeArm')).not.toBe(actor.jointNames.indexOf('LeftForeArm'));
  const surface = bindNpcPart(actor, asset);
  expect(surface.part.length).toBe(331 * 3);
  expect(surface.part.length + surface.body.length).toBe(actor.indices.length);
  const { palette, restPose } = actor;
  const from = readPalettePose(palette, restPose, null, 1)!;
  const end = readPalettePose(palette, 0, null, 1)!;
  const mixed = readPalettePose(palette, 0, from, 0.25)!;
  expect(mixed).toEqual(from.map((v, i) => 0.75 * v + 0.25 * end[i]!));
  const { mesh, stump } = surface.geometry;
  for (const matrices of [from, end, mixed]) {
    const matrixByName = Object.fromEntries(actor.jointNames.map((name, j) => [name, matrices.subarray(j * 16, (j + 1) * 16)]));
    const oracle = bakeSkinVertices(asset.model.mesh, paletteForNamedPose(jointNames, matrixByName), actor.normalization!);
    const xyz = posedSkinPositions(mesh, matrices);
    const capStart = asset.model.subMeshes[1]!.indexStart;
    for (let i = 0; i < stump.length; i++) {
      const flip = [0, 2, 1][i % 3]!;
      const source = asset.model.mesh.indices[capStart + i - i % 3 + flip]!;
      for (let axis = 0; axis < 3; axis++) {
        expect(xyz[stump[i]! * 3 + axis]).toBeCloseTo(oracle[source * 15 + axis]!, 5);
      }
    }
    for (let i = 0; i < xyz.length; i++) {
      if (xyz[i]! < surface.bounds.min[i % 3]! || xyz[i]! > surface.bounds.max[i % 3]!) {
        throw new Error('posed vertex escaped its conservative coarse bounds');
      }
    }
  }
}, 20000);

it.each(['ready', 'preflight-pending', 'first-write', 'first-draw', 'submit-rejected',
  'late-rejection', 'death-before-receipt', 'reset-before-receipt', 'stop-before-receipt',
])('fires both formal pistol shots with a mixed palette pose and handles %s handoff', async mode => {
  const actor = await loadPlayActor();
  const { palette } = actor;
  const play = new PlaySession();
  expect(play.play(structuredClone(Object.values(scene)[0]) as SceneDocument).ok).toBe(true);
  const rt = play.runtime!;
  const bridge = new RuntimeBridge({ get: id => id === actor.characterId ? actor : null });
  bridge.attach(rt);
  let settleGpu!: (draw: SnapshotDrawSlot) => void;
  let rejectWrite = mode === 'first-write';
  const holdReceipt = mode === 'late-rejection' || mode.endsWith('-before-receipt');
  let resolveReceipt!: (accepted: boolean) => void;
  const receipt = new Promise<boolean>(resolve => { resolveReceipt = resolve; });
  const pending = new Promise<SnapshotDrawSlot>(resolve => { settleGpu = resolve; });
  const upload = vi.fn(() => {
    if (!rejectWrite) return holdReceipt ? receipt : Promise.resolve(true);
    rejectWrite = false;
    return null;
  });
  const draw: SnapshotDrawSlot = { valid: () => true, draw: () => 1, upload };
  const gpu = { hasSnapshotMaterial: () => true, preloadDynamicGeometry: vi.fn(async () => true), releaseDynamicOwner: vi.fn(),
    preloadSnapshotDraw: vi.fn<() => Promise<SnapshotDrawSlot>>()
      .mockReturnValueOnce(mode === 'preflight-pending' ? pending : Promise.resolve(draw)).mockResolvedValue(draw) };
  const service = new NpcPartPlayback(io, id => bridge.presentedNpcPose(id), gpu, rt);
  bridge.bindNpcPartGeometry(service);
  service.start(rt);
  await vi.waitFor(() => {
    const result = service.body(actor);
    expect(gpu.preloadSnapshotDraw).toHaveBeenCalledTimes(2);
    if (mode !== 'preflight-pending') expect(result).not.toBeNull();
  }, { timeout: 3000 });
  const world = (rt as unknown as { weaponWorld(): WeaponWorld }).weaponWorld();
  const [mx, my, mz] = rt.weapons.active.presentation.markers.muzzle.position;
  const getNpc = () => rt.view().find(e => e.characterId === 'E-04')!;
  const plan = (part?: string) => {
    const npc = getNpc(), p = rt.player()!;
    if (!npc) return null;
    const center = Math.atan2(npc.z-p.z,npc.x-p.x);
    for (let i = 0; i <= 120; i++) for (const sign of i === 0 ? [1] : [-1, 1]) {
      const a = center + sign * i * 0.005, dx = Math.cos(a), dz = Math.sin(a);
      const from: WeaponPoint = [p.x+dx*mx-dz*mz, (p.y??0)+lookupCharacterStats(p.characterId)!.capsuleHeight/2+my, p.z+dz*mx+dx*mz];
      const direction: WeaponPoint = [dx, 0, dz];
      const hit = world.trace(from, direction, rt.weapons.active.rangeM, new Set(), 0, true);
      if (hit.actor?.id === npc.id && hit.part === part) return { from, direction };
    }
    return null;
  };
  const step = () => { play.stepOnce(); bridge.refresh(); };
  const fire = ({ direction }: { direction: WeaponPoint }) => {
    const p = rt.player()!;
    rt.setAim(p.x + direction[0] * 8, p.z + direction[2] * 8);
    play.setFire(true);
    play.stepOnce();
    play.setFire(false);
  };
  play.pause();
  play.setInput(0, 1);
  for (let i = 0; i < 18; i++) step();
  play.setInput(0, 0);
  const torso = plan();
  expect(torso).not.toBeNull();
  fire(torso!);
  const firstHit = rt.combatEvents.find(e => e.characterId === 'E-04')!;
  expect(firstHit).toMatchObject({ weaponId: 'pistol', type: 'damage', amount: 12 });
  expect(firstHit.hitPart).toBeUndefined();
  bridge.refresh();
  let aim: ReturnType<typeof plan> = null;
  for (let i = 0; i < 26; i++) {
    const pose = bridge.presentedNpcPose(getNpc())!;
    if (rt.tick >= firstHit.tick + Math.ceil(rt.weapons.active.cooldownSec / rt.fixedStep)
      && pose.weight > 0 && pose.weight < 1) aim = plan('arm-l-forearm');
    if (aim) break;
    step();
  }
  expect(aim, 'mixed pose after cooldown').not.toBeNull();
  const target = getNpc(), pose = bridge.presentedNpcPose(target)!;
  const partStillHit = () => world.trace(aim!.from, aim!.direction, rt.weapons.active.rangeM, new Set(), 0, true).part;
  fire(aim!);
  const firstFrame = service.batches();
  expect(getNpc().hp).toBe(target.hp - 12);
  expect(getNpc().detachedPart).toBeUndefined();
  expect(partStillHit()).toBe('arm-l-forearm');
  expect(rt.combatEvents.at(-1)?.hitPart).toBe('arm-l-forearm');
  if (mode !== 'ready' && !holdReceipt) {
    if (mode === 'preflight-pending') {
      expect(firstFrame).toEqual([]);
      settleGpu(draw);
      await vi.waitFor(() => expect(service.body(actor)).not.toBeNull());
    } else if (mode === 'first-draw' || mode === 'submit-rejected') {
      expect(firstFrame).toHaveLength(1);
      if (mode === 'submit-rejected') {
        firstFrame[0]!.onPreparedEncoded!();
        expect(bridge.batches()!.find(b => b.meshId === actor.meshId)!.instances[14]! & DYNAMIC_PART_DETACHED)
          .toBe(DYNAMIC_PART_DETACHED);
      }
      firstFrame[0]!.onPreparedFailure!();
    }
    expect(service.batches()).toEqual([]);
    expect(partStillHit()).toBe('arm-l-forearm');
    expect(rt.combatEvents.at(-1)?.detachedPart).toBeUndefined();
    expect(bridge.batches()!.find(b => b.meshId === actor.meshId)!.instances[14]! & DYNAMIC_PART_DETACHED).toBe(0);
    bridge.refresh();
    const earliest = rt.lastShot!.tick + Math.ceil(rt.weapons.active.cooldownSec / rt.fixedStep);
    let retry: ReturnType<typeof plan> = null;
    for (let i = 0; i < 55 && !retry; i++) {
      const n = getNpc(), player = rt.player()!;
      if (rt.tick >= earliest) retry = plan('arm-l-forearm');
      if (retry) break;
      const dx = player.x - n.x, dz = player.z - n.z;
      if (Math.hypot(dx,dz) < 4) play.setInput(dx,dz);
      else play.setInput(0,0);
      step();
    }
    play.setInput(0,0);
    expect(retry, 'formal follow-up shot after GPU recovery').not.toBeNull();
    fire(retry!);
    const [retryBatch] = service.batches();
    retryBatch!.onPreparedEncoded!();
    retryBatch!.onPreparedSubmitted!();
    await Promise.resolve();
    expect(getNpc().detachedPart).toBe('arm-l-forearm');
    expect(rt.combatEvents.filter(e => e.detachedPart)).toHaveLength(1);
    service.dispose(rt);
    return;
  }
  expect(partStillHit()).toBe('arm-l-forearm');
  bridge.refresh();
  const [loose] = firstFrame;
  loose!.onPreparedEncoded!();
  const body = bridge.batches()!.find(b => b.meshId === actor.meshId)!;
  expect(body.instances[14]! & DYNAMIC_PART_DETACHED).toBe(DYNAMIC_PART_DETACHED);
  expect(getNpc().detachedPart).toBeUndefined();
  loose!.onPreparedSubmitted!();
  expect(rt.lastShot!.tick + 1).toBe(rt.tick);
  expect(pose.tick).toBe(rt.lastShot!.tick);
  expect(partStillHit()).toBeUndefined();
  expect(getNpc().detachedPart).toBeUndefined();
  expect(rt.combatEvents.some(e => e.detachedPart)).toBe(false);
  if (holdReceipt) {
    play.stepOnce();
    expect(service.batches()).toEqual([loose]);
    expect(upload).toHaveBeenCalledTimes(1);
    if (mode === 'reset-before-receipt') {
      play.reset();
      service.dispose(rt);
      for (let i = 0; i < 18; i++) step();
      const next = getNpc();
      expect(next.runId).not.toBe(target.runId);
      resolveReceipt(true);
      await receipt;
      expect(getNpc()).toMatchObject({ runId: next.runId, id: next.id, generation: next.generation, hp: next.hp });
      expect(getNpc().detachedPart).toBeUndefined();
      expect(rt.combatEvents.some(e => e.detachedPart)).toBe(false);
      expect(service.batches()).toEqual([]);
      return;
    }
    if (mode === 'stop-before-receipt') {
      service.dispose(rt);
      play.stop();
      resolveReceipt(true);
      await receipt;
      expect(rt.combatEvents.some(e => e.detachedPart)).toBe(false);
      expect(service.batches()).toEqual([]);
      return;
    }
    if (mode === 'late-rejection') {
      resolveReceipt(false);
      await receipt;
      expect(service.batches()).toEqual([]);
      expect(partStillHit()).toBe('arm-l-forearm');
      expect(getNpc().hp).toBe(target.hp - 12);
      body.syncPartFlags!();
      expect(body.instances[14]! & DYNAMIC_PART_DETACHED).toBe(0);
    }
    // Force the death boundary deterministically, including before a successful receipt.
    rt.applyDamage(target.id, target.hp);
    const defeated = rt.combatEvents.find(e => e.type === 'kill' && e.characterId === 'E-04')?.defeated;
    expect(defeated).toMatchObject({ id: target.id, generation: target.generation, runId: target.runId });
    expect(defeated?.detachedPart).toBeUndefined();
    resolveReceipt(true);
    await receipt;
    expect(rt.combatEvents.some(e => e.detachedPart)).toBe(false);
    expect(service.batches()).toEqual([]);
    service.dispose(rt);
    return;
  }
  await Promise.resolve();
  expect(rt.combatEvents.find(e => e.detachedPart)).toMatchObject({ weaponId: 'pistol', hpAfter: target.hp - 12 });
  expect(body.instances[14]! & DYNAMIC_PART_DETACHED).toBe(DYNAMIC_PART_DETACHED);
  expect(loose?.geometryKey).toBe(body.geometryKey);
  expect(loose?.indexStart).toBeLessThan(body.indexCount!);
  expect(loose?.vertices).toBe(body.vertices);
  expect(Array.from(loose!.instances.subarray(0,3))).toEqual(pose.position);
  expect(loose!.poseTransitions!.data.subarray(0,palette.jointCount*16))
    .toEqual(readPalettePose(palette,pose.poseIndex,pose.from,pose.weight));
  expect(getNpc().alive).toBe(true);
  const basis = Array.from(loose!.rigid!.subarray(0,12));
  for (let i = 0; i < 9; i++) play.stepOnce();
  const [flight] = service.batches();
  expect(Array.from(flight!.rigid!.subarray(0,12))).not.toEqual(basis);
  flight!.onPreparedSubmitted!();
  expect(Math.hypot(getNpc().x-target.x,getNpc().z-target.z)).toBeGreaterThan(0.01);
  for (let i = 0; i < 59; i++) play.stepOnce();
  const [landed] = service.batches();
  expect(Array.from(landed!.instances.subarray(0,3))).not.toEqual(pose.position);
  expect(Array.from(landed!.contactBoxes!).slice(0,6).every(Number.isFinite)).toBe(true);
  const posed = posedSkinPositions({ ...landed!, joints: landed!.skin!.joints, weights: landed!.skin!.weights },
    landed!.poseTransitions!.data);
  const matrix = landed!.rigid!, root = landed!.instances;
  const lowest = landed!.indices.subarray(landed!.indexStart).reduce((min, ix) => {
    const at = ix * 3;
    return Math.min(min, root[1]! + posed[at]! * matrix[1]! + posed[at + 1]! * matrix[5]! + posed[at + 2]! * matrix[9]!);
  }, Infinity);
  expect(lowest).toBeCloseTo(landed!.contactBoxes![1]!, 4);
  expect(landed!.onPreparedFailure!()).toBe(flight);
  expect(service.batches()).toEqual([flight]);
  flight!.onPreparedFailure!();
  expect(service.batches()).toEqual([]);
  expect(getNpc().detachedPart).toBe('arm-l-forearm');
  expect(partStillHit()).toBeUndefined();
  expect(plan('arm-l-forearm')).toBeNull();
  expect(getNpc().hp).toBe(target.hp - 12);
  expect(rt.combatEvents.filter(e => e.detachedPart)).toHaveLength(1);
  body.syncPartFlags!();
  expect(body.instances[14]! & DYNAMIC_PART_DETACHED).toBe(DYNAMIC_PART_DETACHED);
  service.dispose(rt);
  expect(service.batches()).toEqual([]);
  expect(gpu.releaseDynamicOwner).toHaveBeenCalledTimes(1);
}, 20000);
