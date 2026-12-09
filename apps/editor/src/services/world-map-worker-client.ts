import type { WorldMapSolveOptions, WorldMapSolveResult } from '@aether/runtime';
import type { WorldMapGrid } from '@aether/scene';

/** 每次求解独占一个 Worker，取消或超时可立即中止深度回溯。 */
export async function solveInWorker(grid: WorldMapGrid, options: WorldMapSolveOptions, signal?: AbortSignal): Promise<WorldMapSolveResult> {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./world-map-worker.ts', import.meta.url), { type: 'module' });
  const lifetime = new AbortController();
  const cancel = () => lifetime.abort(new Error('已取消生成，保留上次布局'));
  signal?.addEventListener('abort', cancel);
  const timeout = setTimeout(() => lifetime.abort(new Error('生成超过 60 秒，请缩小选区或调整约束')), 60_000);
  try {
    return await new Promise<WorldMapSolveResult>((resolve, reject) => {
      lifetime.signal.onabort = () => reject(lifetime.signal.reason);
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => reject(new Error(event.message || '地图求解线程启动失败'));
      worker.onmessageerror = () => reject(new Error('无法读取地图求解结果'));
      worker.postMessage({ grid, options });
    });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
    worker.terminate();
  }
}
