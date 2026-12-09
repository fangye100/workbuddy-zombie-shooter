import { decodeBoundedBitmap } from './bounded-bitmap';
import type { BitmapRequest, BitmapReply } from './actor-bitmap-worker';

/** 每次装配只移交缩放后的位图，贴图线程的异常和取消不影响共享动作求解。 */
async function decodeInWorker(request: BitmapRequest, signal: AbortSignal): Promise<ImageBitmap> {
  const worker = new Worker(new URL('./actor-bitmap-worker.ts', import.meta.url), { type: 'module' });
  const lifetime = new AbortController();
  const cancel = () => lifetime.abort(signal.reason);
  signal.addEventListener('abort', cancel);
  const timeout = setTimeout(() => lifetime.abort(new Error('角色贴图解码超过 60 秒')), 60_000);
  try {
    return await new Promise<ImageBitmap>((resolve, reject) => {
      lifetime.signal.onabort = () => reject(lifetime.signal.reason);
      worker.onmessage = ({ data }: MessageEvent<BitmapReply>) => {
        if (data && 'error' in data) { reject(new Error(data.error)); return; }
        const bitmap = data?.bitmap;
        if (lifetime.signal.aborted) { bitmap?.close(); return; }
        if (!bitmap || !(bitmap.width > 0 && bitmap.height > 0 && Math.max(bitmap.width, bitmap.height) <= request.maxDimension)) {
          bitmap?.close();
          reject(new Error('角色贴图线程返回无效尺寸'));
          return;
        }
        resolve(bitmap);
      };
      worker.onerror = event => reject(new Error(event.message || '角色贴图线程执行失败'));
      worker.onmessageerror = () => reject(new Error('无法接收角色贴图'));
      worker.postMessage(request);
    });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
    lifetime.abort();
    worker.terminate();
  }
}

/** 线程不可用或图片移交失败时，仍按相同的源图、色彩和缩放参数尝试宿主解码。 */
export async function decodeActorBitmap(blob: Blob, maxDimension: number, signal: AbortSignal): Promise<ImageBitmap> {
  signal.throwIfAborted();
  let bitmap: ImageBitmap | undefined;
  if (typeof Worker !== 'undefined') {
    try { bitmap = await decodeInWorker({ blob, maxDimension }, signal); }
    catch (error) {
      signal.throwIfAborted();
      console.warn('角色贴图线程不可用，改用宿主解码', error);
    }
  }
  bitmap ??= await decodeBoundedBitmap(blob, maxDimension);
  if (signal.aborted) {
    bitmap.close();
    signal.throwIfAborted();
  }
  return bitmap;
}
