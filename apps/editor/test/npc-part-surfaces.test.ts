import { expect, it } from 'vitest';
import { bakePosePalette, bindPoseIndex, posedSkinPositions, readPalettePose } from '@aether/render';
import { readAcceptedNpcPart } from '@aether/runtime';
import { parseGlb } from '@aether/scene';
import { bindNpcPart } from '../src/services/npc-part-surfaces';

const assets = import.meta.glob('../../../assets/fracture/e04-bulwark/*.json', { eager: true, query: '?raw', import: 'default' });
const meta = import.meta.glob('../../../assets/characters/models/E-04/rigged/*.glb.meta.json', { eager: true, query: '?raw', import: 'default' });
const models = import.meta.glob('../../../assets/{fracture/e04-bulwark,characters/models/E-04/rigged}/*.glb', { query: '?bytes', import: 'default' });
const io = {
  async readText(path: string) {
    const key = '../../../' + path;
    const text = assets[key] ?? meta[key];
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
  const stem = 'assets/characters/models/E-04/rigged/E04_Bulwark_1600_rigged';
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
