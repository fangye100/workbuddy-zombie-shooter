#!/usr/bin/env node
/** Bake the accepted E-04 proxy on the canonical plane. Runtime reads samples only. */
import { readFileSync, writeFileSync } from 'node:fs';
import RAPIER from '@dimforge/rapier3d-compat';
import { writeSidecar } from './build-fracture-assets.mjs';

const path = 'assets/fracture/e04-bulwark/e04-bulwark.fracture.json';
const profile = JSON.parse(readFileSync(path, 'utf8'));
const chunkId = 'arm-l-forearm';
const chunk = profile.chunks.find(c => c.chunkId === chunkId);
const { halfExtents } = chunk.proxy.shape;
const fps = 30, solverHz = 120, startHeight = 1.05;
const rounded = n => Number(n.toFixed(6));

await RAPIER.init();
const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
try {
  world.timestep = 1 / solverHz;
  const ground = world.createCollider(RAPIER.ColliderDesc.cuboid(30, 0.25, 30)
    .setTranslation(0, -0.25, 0).setFriction(chunk.proxy.friction));
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, startHeight, 0)
    .setLinvel(2.2, 1.4, 0.15).setAngvel({ x: 1.8, y: 2.2, z: 7.5 })
    .setAngularDamping(0.4).setCcdEnabled(true));
  const piece = world.createCollider(RAPIER.ColliderDesc.cuboid(...halfExtents)
    .setMass(chunk.proxy.mass).setFriction(chunk.proxy.friction).setRestitution(chunk.proxy.restitution), body);
  const frames = [[0, 0, 0, 0, 0, 0, 1]];
  let contactFrame = 0;
  for (let i = 1; i <= fps * 4; i++) {
    for (let j = 0; j < solverHz / fps; j++) {
      world.step();
      if (!contactFrame) world.contactPair(ground, piece, manifold => {
        if (manifold.numSolverContacts() > 0) contactFrame = i;
      });
    }
    const { x, y, z } = body.translation(), q = body.rotation();
    frames.push([x, y - startHeight, z, q.x, q.y, q.z, q.w].map(rounded));
    if (body.isSleeping() && contactFrame) break;
  }
  if (!contactFrame || !body.isSleeping()) throw new Error('offline proxy did not land and settle within the bake budget');
  const geometry = profile.liveReplay?.chunkId === chunkId ? profile.liveReplay.geometry : undefined;
  profile.liveReplay = { chunkId, fps, contactFrame, frames, ...(geometry ? { geometry } : {}) };
  writeFileSync(path, JSON.stringify(profile, null, 2) + '\n');
  writeSidecar(path, 'fracture', profile.id);
  process.stdout.write(`${chunkId}: Rapier ${solverHz}Hz, ${frames.length} samples at ${fps}Hz, first contact frame ${contactFrame}\n`);
} finally {
  world.free();
}
