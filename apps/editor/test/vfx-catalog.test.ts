import { expect, it, vi } from 'vitest';
import { VfxCatalog } from '../src/services/vfx-catalog';

it('shares one load and obtains a fresh projection after a catalog edit', async () => {
  const sprite = { name: 'sprite.vfx.json', path: 'assets/vfx/sprite.vfx.json', hasGraph: false };
  const graph = { name: 'graph.vfx.json', path: 'assets/vfx/graph.vfx.json', hasGraph: true };
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockImplementationOnce(async () => Response.json({ entries: [sprite] }))
    .mockImplementationOnce(async () => Response.json({ entries: [sprite, graph] }));
  try {
    const catalog = new VfxCatalog();
    const loaded = await Promise.all(Array.from({ length: 5 }, () => catalog.read()));
    expect(loaded.every(items => items.length === 1 && !items[0]?.hasGraph)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    await catalog.refresh();
    expect(await catalog.read()).toEqual([sprite, graph]);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { fetch.mockRestore(); }
});
