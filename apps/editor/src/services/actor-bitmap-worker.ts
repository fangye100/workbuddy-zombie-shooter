import { decodeBoundedBitmap } from './bounded-bitmap';

export interface BitmapRequest { blob: Blob; maxDimension: number }
export type BitmapReply = { bitmap: ImageBitmap } | { error: string };

self.onmessage = async ({ data }: MessageEvent<BitmapRequest>) => {
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await decodeBoundedBitmap(data.blob, data.maxDimension);
    const reply: BitmapReply = { bitmap };
    self.postMessage(reply, { transfer: [bitmap] });
  } catch (error) {
    // 如果移交失败，解码结果仍归当前线程。
    bitmap?.close();
    const reply: BitmapReply = { error: String(error) };
    self.postMessage(reply);
  }
};
self.onmessageerror = () => { throw new Error('无法读取角色贴图请求'); };
