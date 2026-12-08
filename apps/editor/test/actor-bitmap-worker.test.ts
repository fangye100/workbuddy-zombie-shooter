import { afterEach, expect, it, vi } from 'vitest';
import { decodeActorBitmap } from '../src/services/actor-bitmap-worker-client';
import type { BitmapRequest } from '../src/services/actor-bitmap-worker';

const source = new Blob(['png'], { type: 'image/png' });
function bitmap(width = 1024, height = 512) {
  return { width, height, close: vi.fn() };
}

function installWorker() {
  const worker = {
    postMessage: vi.fn(), terminate: vi.fn(),
    onmessage: (_event: { data: unknown }) => {},
  };
  vi.stubGlobal('Worker', class { constructor() { return worker; } });
  return worker;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('线程沿用原色和高质量等比缩放，仅移交缩放结果，移交失败则回收', async () => {
  const thread = { postMessage: vi.fn(), onmessage: async (_event: { data: BitmapRequest }) => {} };
  vi.stubGlobal('self', thread);
  await import('../src/services/actor-bitmap-worker');
  const raw = bitmap(4096, 2048), result = bitmap();
  const decode = vi.fn().mockResolvedValueOnce(raw).mockResolvedValueOnce(result);
  vi.stubGlobal('createImageBitmap', decode);
  const request = { data: { blob: source, maxDimension: 1024 } };
  await thread.onmessage(request);
  expect(decode.mock.calls).toEqual([
    [source, { colorSpaceConversion: 'none' }],
    [raw, { colorSpaceConversion: 'none', resizeWidth: 1024, resizeHeight: 512, resizeQuality: 'high' }],
  ]);
  expect(raw.close).toHaveBeenCalledOnce();
  expect(result.close).not.toHaveBeenCalled();
  expect(thread.postMessage).toHaveBeenCalledWith({ bitmap: result }, { transfer: [result] });

  const failed = bitmap();
  decode.mockResolvedValueOnce(failed);
  thread.postMessage.mockImplementationOnce(() => { throw new Error('transfer denied'); });
  await thread.onmessage(request);
  expect(failed.close).toHaveBeenCalledOnce();
  expect(thread.postMessage).toHaveBeenLastCalledWith({ error: 'Error: transfer denied' });
});

it('成功时宿主持有线程返回的同一位图，回收线程且不再解码', async () => {
  const worker = installWorker(), result = bitmap(), decode = vi.fn();
  vi.stubGlobal('createImageBitmap', decode);
  const pending = decodeActorBitmap(source, 1024, new AbortController().signal);
  expect(worker.postMessage).toHaveBeenCalledWith({ blob: source, maxDimension: 1024 });
  worker.onmessage({ data: { bitmap: result } });
  expect(await pending).toBe(result);
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(result.close).not.toHaveBeenCalled();
  expect(decode).not.toHaveBeenCalled();
});

it.each(['before', 'after'])('Stop 在位图移交 %s 时关闭失效结果，跳过宿主重试', async order => {
  const worker = installWorker(), late = bitmap(), decode = vi.fn();
  vi.stubGlobal('createImageBitmap', decode);
  const play = new AbortController();
  const pending = decodeActorBitmap(source, 1024, play.signal);
  if (order === 'after') worker.onmessage({ data: { bitmap: late } });
  play.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  if (order === 'before') worker.onmessage({ data: { bitmap: late } });
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(late.close).toHaveBeenCalledOnce();
  expect(decode).not.toHaveBeenCalled();
});

it('超限回包立即回收并以同源、同色参数在宿主重试', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const worker = installWorker(), invalid = bitmap(4096), result = bitmap();
  const decode = vi.fn().mockResolvedValue(result);
  vi.stubGlobal('createImageBitmap', decode);
  const pending = decodeActorBitmap(source, 1024, new AbortController().signal);
  worker.onmessage({ data: { bitmap: invalid } });
  expect(await pending).toBe(result);
  expect(invalid.close).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(decode.mock.calls).toEqual([[source, { colorSpaceConversion: 'none' }]]);
});

it('丢失回包会超时释放，宿主仍失败时错误交给原有角色诊断', async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const worker = installWorker();
  vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('invalid png')));
  const pending = decodeActorBitmap(source, 1024, new AbortController().signal);
  const rejected = expect(pending).rejects.toThrow('invalid png');
  await vi.advanceTimersByTimeAsync(60_000);
  await rejected;
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('Worker 创建被拒后宿主接管，Stop 同样回收迟到结果', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('Worker', class { constructor() { throw new Error('CSP denied'); } });
  const play = new AbortController(), late = bitmap();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => {
    play.abort();
    return late;
  }));
  await expect(decodeActorBitmap(source, 1024, play.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(late.close).toHaveBeenCalledOnce();
});
