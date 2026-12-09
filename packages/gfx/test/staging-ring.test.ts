import { afterEach, describe, expect, it, vi } from 'vitest';
import { StagingRing } from '../src/device';

class DeferredBuffer {
  mapState: GPUBufferMapState = 'unmapped';
  bytes = new ArrayBuffer(8);
  resolve!: () => void;
  reject!: (error: Error) => void;

  mapAsync = vi.fn(() => {
    if (this.mapState !== 'unmapped') throw new Error('重复映射');
    this.mapState = 'pending';
    return new Promise<void>((resolve, reject) => {
      this.resolve = () => {
        this.mapState = 'mapped';
        resolve();
      };
      this.reject = error => {
        this.mapState = 'unmapped';
        reject(error);
      };
    });
  });

  getMappedRange = vi.fn(() => {
    if (this.mapState !== 'mapped') throw new Error('映射尚未完成');
    return this.bytes;
  });

  unmap = vi.fn(() => {
    this.mapState = 'unmapped';
    this.bytes = new ArrayBuffer(8);
  });
}

function setup(slots: number) {
  vi.stubGlobal('GPUBufferUsage', { MAP_WRITE: 2, COPY_SRC: 4 });
  vi.stubGlobal('GPUMapMode', { WRITE: 2 });
  const buffers: DeferredBuffer[] = [];
  const device = {
    createBuffer() {
      const buffer = new DeferredBuffer();
      buffers.push(buffer);
      return buffer;
    },
  };
  return { ring: new StagingRing(device as unknown as GPUDevice, 8, slots), buffers };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('StagingRing', () => {
  it('回绕跳过 pending，跨帧完成只写原槽，帧末释放后可以再次映射', async () => {
    const { ring, buffers } = setup(2);
    const first = buffers[1]!, second = buffers[0]!;
    const bytes = Uint8Array.of(7);
    ring.beginFrame();
    ring.endFrame();
    ring.beginFrame();
    ring.endFrame();
    ring.beginFrame();
    expect(first.mapAsync).toHaveBeenCalledTimes(1);
    expect(ring.write(bytes)).toBeNull();
    ring.endFrame();
    ring.beginFrame();
    first.resolve();
    await Promise.resolve();
    expect(ring.write(bytes)).toBeNull();
    ring.endFrame();
    expect(second.unmap).not.toHaveBeenCalled();
    expect(first.unmap).not.toHaveBeenCalled();

    ring.beginFrame();
    expect(first.mapAsync).toHaveBeenCalledTimes(1);
    expect(ring.write(bytes)?.buffer).toBe(first);
    expect(new Uint8Array(first.bytes)[0]).toBe(7);
    ring.endFrame();
    expect(first.unmap).toHaveBeenCalledTimes(1);
    expect(ring.write(bytes)).toBeNull();

    ring.beginFrame();
    second.resolve();
    await Promise.resolve();
    expect(ring.write(bytes)?.buffer).toBe(second);
    ring.endFrame();
    ring.beginFrame();
    expect(first.mapAsync).toHaveBeenCalledTimes(2);
    first.resolve();
    await Promise.resolve();
    expect(ring.write(bytes)?.buffer).toBe(first);
    expect(new Uint8Array(first.bytes)[0]).toBe(7);
    ring.endFrame();
  });

  it('异步拒绝和获取范围失败均报告槽号并允许重试', async () => {
    const { ring, buffers } = setup(1);
    const buffer = buffers[0]!;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new Error('map failed');
    ring.beginFrame();
    buffer.reject(error);
    await Promise.resolve();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('staging-0'), error);
    ring.endFrame();

    buffer.getMappedRange.mockImplementationOnce(() => { throw error; });
    ring.beginFrame();
    buffer.resolve();
    await Promise.resolve();
    expect(log).toHaveBeenCalledTimes(2);
    expect(buffer.unmap).toHaveBeenCalledTimes(1);
    ring.endFrame();

    ring.beginFrame();
    buffer.resolve();
    await Promise.resolve();
    expect(ring.write(Uint8Array.of(1))?.buffer).toBe(buffer);
    ring.endFrame();
  });
});
