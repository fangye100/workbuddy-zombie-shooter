import { expect, it, vi } from 'vitest';
import { lookupCharacterStats } from '@aether/content';
import { bakePosePalette, bindPoseIndex, DYNAMIC_PART_DETACHED, posedSkinPositions, readPalettePose } from '@aether/render';
import { readAcceptedNpcPart, type WeaponWorld } from '@aether/runtime';
import { parseGlb, type SceneDocument } from '@aether/scene';
import { PlaySession } from '@aether/zombie-game';
import { bindNpcPart } from '../src/services/npc-part-surfaces';
import { NpcPartPlayback } from '../src/services/npc-part-playback';
import { RuntimeBridge } from '../src/services/runtime-bridge';
import type { ActorMesh } from '../src/services/runtime-actors';
import { SharedMotionRuntime } from '../src/services/shared-motion-runtime';

const assets = import.meta.glob('../../../assets/fracture/e04-bulwark/*.json', { eager: true, query: '?raw', import: 'default' });
const meta = import.meta.glob('../../../assets/characters/models/E-04/rigged/*.glb.meta.json', { eager: true, query: '?raw', import: 'default' });
const models = import.meta.glob('../../../assets/{fracture/e04-bulwark,characters/models/E-04/rigged}/*.glb', { query: '?bytes', import: 'default' });
const motions = import.meta.glob('../../../assets/animations/{mixamo,gameplay}/*.{json,bvh}', { query: '?raw', import: 'default' });
const scene = import.meta.glob('../../../assets/scenes/sandbox/fracture-wu07.scene.json', { eager: true, import: 'default' });
const stem = 'assets/characters/models/E-04/rigged/E04_Bulwark_1600_rigged';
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

it('binds the actual forearm outer triangles to both active E-04 meshes and encloses animated samples', async () => {
  const asset = await readAcceptedNpcPart({
    path: 'assets/fracture/e04-bulwark/e04-bulwark.fracture.json', guid: 'as_e04frct',
  }, 'arm-l-forearm', io);
  const embedded = parseGlb(await io.readBinary(stem + '_animated.glb'), null);
  for (const path of [stem + '.glb', stem + '_animated.glb']) {
    const { mesh, skeleton } = path.endsWith('_animated.glb') ? embedded : parseGlb(await io.readBinary(path), null);
    const palette = bakePosePalette(embedded.skeleton!, embedded.animations, { fps: 6 });
    const poseIndex = bindPoseIndex(palette);
    const actor = { ...mesh, joints: mesh.joints!, weights: mesh.weights!, palette, restPose: poseIndex, paletteBase: 0,
      characterId: 'E-04', meshId: 'actor:E-04', feetOffset: 0, clips: [], jointNames: skeleton!.jointNames,
      normalization: skeleton!.normalization };
    const surface = bindNpcPart(actor, asset);
    expect(surface.part.length).toBe(331 * 3);
    expect(surface.part.length + surface.body.length).toBe(mesh.indices.length);
    const from = readPalettePose(palette, poseIndex, null, 1)!;
    const end = readPalettePose(palette, 0, null, 1)!;
    const mixed = readPalettePose(palette, 0, from, 0.25)!;
    expect(mixed).toEqual(from.map((v, i) => 0.75 * v + 0.25 * end[i]!));
    for (const matrices of [from, end, mixed]) {
      const xyz = posedSkinPositions(actor, matrices);
      for (let i = 0; i < xyz.length; i++) {
        if (xyz[i]! < surface.bounds.min[i % 3]! || xyz[i]! > surface.bounds.max[i % 3]!) {
          throw new Error('posed vertex escaped its conservative coarse bounds');
        }
      }
    }
  }
});

it('fires the scene pistol through the real moving skinned surface, shares the drawn part range, and settles', async () => {
  const { mesh, skeleton } = parseGlb(await io.readBinary(stem + '.glb'), null);
  const motions = new SharedMotionRuntime(io.readText);
  const sidecar = (await motions.assetMeta(stem + '.glb'))!;
  const motion = await motions.resolve(skeleton!, sidecar.sharedMotion!, sidecar);
  const palette = bakePosePalette(skeleton!, motion.clips);
  const actor: ActorMesh = { ...mesh, joints: mesh.joints!, weights: mesh.weights!, palette, restPose: bindPoseIndex(palette),
    paletteBase: 0, characterId: 'E-04', meshId: 'actor:E-04', feetOffset: 0, jointNames: skeleton!.jointNames,
    normalization: skeleton!.normalization, motion, clips: palette.clips.map((clip, i) => ({ ...clip, basePose: palette.clipBasePose[i]! })) };
  const play = new PlaySession();
  expect(play.play(structuredClone(Object.values(scene)[0]) as SceneDocument).ok).toBe(true);
  const rt = play.runtime!;
  const bridge = new RuntimeBridge({ get: id => id === actor.characterId ? actor : null });
  bridge.attach(rt);
  const gpu = { preloadDynamicGeometry: vi.fn(async () => true), releaseDynamicOwner: vi.fn() };
  const service = new NpcPartPlayback(io, id => bridge.presentedNpcPose(id), gpu, rt);
  bridge.bindNpcPartGeometry(service);
  service.start(rt);
  await vi.waitFor(() => expect(service.body(actor)).not.toBeNull(), { timeout: 3000 });
  const world = (rt as unknown as { weaponWorld(): WeaponWorld }).weaponWorld();
  const [mx, my, mz] = rt.weapons.active.presentation.markers.muzzle.position;
  const getNpc = () => rt.view().find(e => e.characterId === 'E-04')!;
  let direction: [number, number, number] | undefined, launch: [number, number, number] | undefined, target = getNpc();
  play.pause();
  for (let tick = 0; tick < 95 && !direction; tick++) {
    play.stepOnce(); bridge.refresh();
    target = getNpc();
    if (!target) continue;
    const p = rt.player()!, center = Math.atan2(target.z-p.z,target.x-p.x);
    for (let i = -100; i <= 100; i++) {
      const a = center + i * 0.006, dx = Math.cos(a), dz = Math.sin(a);
      const from: [number, number, number] = [p.x+dx*mx-dz*mz, (p.y??0)+lookupCharacterStats(p.characterId)!.capsuleHeight/2+my, p.z+dz*mx+dx*mz];
      if (world.trace(from,[dx,0,dz],rt.weapons.active.rangeM,new Set(),0,true).part === 'arm-l-forearm') {
        direction = [dx,0,dz];
        launch = from;
        break;
      }
    }
  }
  expect(direction).toBeDefined();
  const pose = bridge.presentedNpcPose(target)!;
  const p = rt.player()!;
  rt.setAim(p.x + direction![0] * 8, p.z + direction![2] * 8);
  play.setFire(true);
  play.stepOnce();
  play.setFire(false);
  expect(world.trace(launch!, direction!, rt.weapons.active.rangeM, new Set(), 0, true).part).toBeUndefined();
  bridge.refresh();
  const [loose] = service.batches();
  const body = bridge.batches()!.find(b => b.meshId === actor.meshId)!;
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
  expect(Array.from(service.batches()[0]!.rigid!.subarray(0,12))).not.toEqual(basis);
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
  service.dispose(rt);
  expect(service.batches()).toEqual([]);
  expect(gpu.releaseDynamicOwner).toHaveBeenCalledTimes(1);
}, 20000);
