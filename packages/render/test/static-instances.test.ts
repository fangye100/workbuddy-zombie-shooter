import { describe, expect, it } from 'vitest';
import type { CoreObjectDraw } from '../src/renderer-core';
import { collectStaticBatches } from '../src/static-instances';

const identity = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
const bindings = [{}, {}] as GPUBindGroup[];
const noHighlight = { primary: null, secondary: null };

function object(x: number, radius = .1): CoreObjectDraw {
  const model = identity.slice();
  model[12] = x;
  return {
    vertexBuffer: {} as GPUBuffer, indexBuffer: {} as GPUBuffer, skinVb: {} as GPUBuffer, visible: true,
    instance: { model, bounds: { min: [x - radius, 0, 0], max: [x + radius, 1, 1] } },
    subMeshes: bindings.map((bindGroup, i) => ({ indexStart: i * 3, indexCount: 3, bindGroup, visible: true, outline: true })),
  };
}

describe('静态实例提交', () => {
  it('按完整包围盒保留跨块长物件，并分别裁掉远块、块内远物件和隐藏子网格', () => {
    const near = object(.5);
    near.subMeshes[1]!.visible = false;
    const result = collectStaticBatches([near, object(30), object(80), object(-65, 66),
      { ...object(0), visible: false }], identity, noHighlight, false);
    expect(result.stats).toEqual({ total: 4, submitted: 2, chunks: 3, visibleChunks: 2, batches: 2 });
    expect(result.batches.map(b => b.models.length)).toEqual([2, 1]);
    expect(result.batches.every(b => !b.outline)).toBe(true);
  });

  it('只拆出命中的实例与子网格，主选优先，其他实例继续共享普通描边', () => {
    const primary = { objIndex: 1, sub: 0, bindGroup: {} as GPUBindGroup };
    const secondary = { objIndex: 1, sub: null, bindGroup: {} as GPUBindGroup };
    const objects = [object(0), object(.3), object(.7)];
    const result = collectStaticBatches(objects, identity, { primary, secondary }, true);
    expect(result.matrices).toBe(6);
    expect(result.batches).toHaveLength(4);
    for (const batch of result.batches) {
      if (batch.models.length === 1) {
        expect(batch.models[0]).toBe(objects[1]!.instance!.model);
        expect(batch.outline).toBe(batch.mesh.indexStart ? secondary.bindGroup : primary.bindGroup);
      } else expect(batch.outline).toBe(batch.mesh.bindGroup);
    }
  });
});
