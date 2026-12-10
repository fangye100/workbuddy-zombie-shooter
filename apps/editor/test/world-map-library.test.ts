import { expect, it, vi } from 'vitest';
import { projectWorldMapUnit, verifyWorldMapUnits } from '../src/services/world-map-library';

const assets = import.meta.glob('/assets/art/models/harbour-district/game_ready/yard.glb.meta.json', { eager: true, import: 'default' });

it('hands off the exact verified GLB body and importer, even with multiple matching snapshots', async () => {
  const bytes = Uint8Array.from([1, 2, 3]).buffer;
  const raw = { ...(assets[Object.keys(assets)[0]!] as object),
    sourceHash: 'sha256:039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81' };
  const path = 'assets/art/models/harbour-district/game_ready/yard.glb';
  const { unit, importer } = projectWorldMapUnit(path, raw);
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    if (String(url).includes('.meta.json')) return Response.json(raw);
    const response = new Response();
    response.arrayBuffer = async () => bytes;
    return response;
  });
  try {
    const result = await verifyWorldMapUnits([unit, { ...unit, weight: 2 }]);
    expect(result.get(path)?.bytes).toBe(bytes);
    expect(result.get(path)?.importer).toEqual(importer);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(verifyWorldMapUnits([unit, { ...unit, name: 'changed' }])).rejects.toThrow('GUID 或接口规格已变');
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally { fetch.mockRestore(); }
});
