import {
  SharedMotionError, solveSharedMotion, type MotionSolveRequest, type MotionSolveReply,
} from './shared-motion-solve';

// 单线程按消息顺序求解。只转移新生成的轨道，宿主持有的骨架和缓存保持可用。
self.onmessage = async ({ data: { id, input } }: MessageEvent<MotionSolveRequest>) => {
  const stats = { solves: 0 };
  try {
    const result = await solveSharedMotion(input, stats);
    const buffers = new Set<ArrayBuffer>();
    for (const clip of result.clips) {
      for (const track of clip.tracks) {
        if (track.times.buffer instanceof ArrayBuffer) buffers.add(track.times.buffer);
        if (track.values.buffer instanceof ArrayBuffer) buffers.add(track.values.buffer);
      }
    }
    const reply: MotionSolveReply = { id, solves: stats.solves, result };
    self.postMessage(reply, { transfer: [...buffers] });
  } catch (cause) {
    const error = cause instanceof SharedMotionError
      ? { code: cause.code, message: cause.detail }
      : { code: null, message: cause instanceof Error ? cause.message : String(cause) };
    const reply: MotionSolveReply = { id, solves: stats.solves, error };
    self.postMessage(reply);
  }
};
self.onmessageerror = () => { throw new Error('无法读取共享动作求解请求'); };
