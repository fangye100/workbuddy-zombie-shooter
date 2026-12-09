import type { CoreHighlight, CoreObjectDraw, CoreSubMeshDraw } from './renderer-core';

export interface StaticInstance {
  model: Float32Array;
  bounds: Bounds;
}
interface Bounds { min: number[]; max: number[] }
interface Chunk extends Bounds { indices: number[] }
interface Batch {
  object: CoreObjectDraw;
  mesh: CoreSubMeshDraw;
  outline: GPUBindGroup | null;
  models: Float32Array[];
}

export const INSTANCE_MATRIX_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: 64, stepMode: 'instance',
  attributes: [0, 1, 2, 3].map(i => ({ shaderLocation: 7 + i, offset: i * 16, format: 'float32x4' })),
};

// WebGPU 裁剪空间：-w ≤ x,y ≤ w，0 ≤ z ≤ w。保守扩边给轮廓外壳留余量。
function clipPlanes(m: Float32Array): number[][] {
  return [0, 1, 2].flatMap(axis => [1, -1].map(sign => [0, 4, 8, 12].map(column =>
    sign * m[column + axis]! + (axis === 2 && sign === 1 ? 0 : m[column + 3]!))));
}

function visible(box: Bounds, planes: number[][]): boolean {
  return planes.every(plane => {
    let distance = plane[3]!;
    for (let axis = 0; axis < 3; axis++) {
      const normal = plane[axis]!;
      distance += normal * (normal >= 0 ? box.max[axis]! + 1 : box.min[axis]! - 1);
    }
    return distance >= 0;
  });
}

/** 分块只决定本帧提交范围。跨界物件以完整包围盒参与测试，实例身份始终是原物件索引。 */
export function collectStaticBatches(objects: readonly CoreObjectDraw[], viewProj: Float32Array,
  highlight: CoreHighlight, outlines: boolean) {
  const chunks = new Map<string, Chunk>();
  const planes = clipPlanes(viewProj);
  let total = 0, submitted = 0, visibleChunks = 0;
  for (const [index, object] of objects.entries()) {
    if (!object.visible || !object.instance) continue;
    total++;
    const { bounds, model } = object.instance;
    const key = Math.floor(model[12]! / 64) + '/' + Math.floor(model[14]! / 64);
    let chunk = chunks.get(key);
    if (!chunk) {
      chunk = { min: [...bounds.min], max: [...bounds.max], indices: [] };
      chunks.set(key, chunk);
    }
    for (let axis = 0; axis < 3; axis++) {
      chunk.min[axis] = Math.min(chunk.min[axis]!, bounds.min[axis]!);
      chunk.max[axis] = Math.max(chunk.max[axis]!, bounds.max[axis]!);
    }
    chunk.indices.push(index);
  }

  // 同一绑定组对应同一只读原型的一个子网格。高亮实例单独提交，避免影响同批其余实例。
  const groups = new Map<GPUBindGroup, Batch>();
  const batches: Batch[] = [];
  let matrices = 0;
  for (const chunk of chunks.values()) {
    if (!visible(chunk, planes)) continue;
    visibleChunks++;
    for (const index of chunk.indices) {
      const object = objects[index]!;
      const instance = object.instance!;
      if (!visible(instance.bounds, planes)) continue;
      submitted++;
      for (const [sub, mesh] of object.subMeshes.entries()) {
        if (!mesh.visible || !mesh.bindGroup) continue;
        const matches = (h: CoreHighlight['primary']) => h?.objIndex === index && (h.sub === null || h.sub === sub);
        const selected = matches(highlight.primary) ? highlight.primary : matches(highlight.secondary) ? highlight.secondary : null;
        let batch = selected ? undefined : groups.get(mesh.bindGroup);
        if (!batch) {
          const outline = selected?.bindGroup ?? (outlines && mesh.outline ? mesh.bindGroup : null);
          batch = { object, mesh, outline, models: [] };
          batches.push(batch);
          if (!selected) groups.set(mesh.bindGroup, batch);
        }
        batch.models.push(instance.model);
        matrices++;
      }
    }
  }
  return { batches, matrices, stats: { total, submitted, chunks: chunks.size, visibleChunks, batches: batches.length } };
}

/** 常驻原型由场景持有。核心只持有一个随可见批次扩容的矩阵流。 */
export class StaticInstanceStream {
  private buffer: GPUBuffer | null = null;
  private data = new Float32Array(0);
  stats = { total: 0, submitted: 0, chunks: 0, visibleChunks: 0, batches: 0, bytes: 0 };

  draw(device: GPUDevice, pass: GPURenderPassEncoder, main: GPURenderPipeline, outline: GPURenderPipeline,
    objects: readonly CoreObjectDraw[], viewProj: Float32Array, highlight: CoreHighlight, outlines: boolean): number {
    const { batches, matrices, stats } = collectStaticBatches(objects, viewProj, highlight, outlines);
    if (matrices * 16 > this.data.length) {
      const capacity = 2 ** Math.ceil(Math.log2(matrices));
      const next = device.createBuffer({ label: 'static-instance-matrices', size: capacity * 64,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      this.buffer?.destroy();
      this.buffer = next;
      this.data = new Float32Array(capacity * 16);
    }
    this.stats = { ...stats, bytes: this.data.byteLength };
    if (!matrices || !this.buffer) return 0;
    let offset = 0;
    for (const batch of batches) {
      for (const model of batch.models) {
        this.data.set(model, offset);
        offset += 16;
      }
    }
    device.queue.writeBuffer(this.buffer, 0, this.data, 0, offset);
    pass.setVertexBuffer(2, this.buffer);
    let first = 0, draws = 0;
    for (const batch of batches) {
      const { object, mesh, models } = batch;
      pass.setVertexBuffer(0, object.vertexBuffer);
      pass.setVertexBuffer(1, object.skinVb!);
      pass.setIndexBuffer(object.indexBuffer, 'uint32');
      pass.setPipeline(main);
      pass.setBindGroup(0, mesh.bindGroup!);
      pass.drawIndexed(mesh.indexCount, models.length, mesh.indexStart, 0, first);
      draws++;
      if (batch.outline) {
        pass.setPipeline(outline);
        pass.setBindGroup(0, batch.outline);
        pass.drawIndexed(mesh.indexCount, models.length, mesh.indexStart, 0, first);
        draws++;
      }
      first += models.length;
    }
    return draws;
  }

  destroy(): void {
    this.buffer?.destroy();
    this.buffer = null;
    this.data = new Float32Array(0);
    this.stats = { total: 0, submitted: 0, chunks: 0, visibleChunks: 0, batches: 0, bytes: 0 };
  }
}
