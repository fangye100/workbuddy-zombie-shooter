import {
  SharedMotionError, solveSharedMotion, type MotionSolveInput, type MotionSolveRequest,
  type MotionSolveReply, type ResolvedMotion,
} from './shared-motion-solve';

interface Pending {
  resolve(result: ResolvedMotion): void;
  reject(error: unknown): void;
}

/** 一次 Play 共用一个线程。输入保留在宿主，允许同一骨架和源数据再次求解。 */
export class SharedMotionSolver {
  private worker: Worker | null = null;
  private unavailable = false;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private timeout: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly stats: { solves: number; workerResults: number }) {}

  private start(): Worker | null {
    if (this.worker) return this.worker;
    if (this.unavailable || typeof Worker === 'undefined') return null;
    let worker: Worker;
    try {
      worker = new Worker(new URL('./shared-motion-worker.ts', import.meta.url), { type: 'module' });
    } catch (error) {
      // 仅在宿主禁止创建线程时回退。已提交的任务失败后直接报告，避免重复求解。
      if (!(error instanceof DOMException) || !['SecurityError', 'NotSupportedError'].includes(error.name)) throw error;
      this.unavailable = true;
      console.warn('当前环境不允许共享动作线程，改用分片求解', error);
      return null;
    }
    this.worker = worker;
    worker.onmessage = ({ data }: MessageEvent<MotionSolveReply>) => {
      if (this.worker !== worker) return;
      const task = this.pending.get(data?.id);
      if (!task) {
        this.stop(new Error('共享动作线程返回了未知任务'));
        return;
      }
      this.pending.delete(data.id);
      this.watchReplies();
      this.stats.solves += data.solves;
      if ('error' in data) {
        const { code, message } = data.error;
        task.reject(code ? new SharedMotionError(code, message) : new Error(message));
      } else {
        this.stats.workerResults++;
        task.resolve(data.result);
      }
    };
    worker.onerror = event => {
      if (this.worker === worker) this.stop(new Error(event.message || '共享动作线程执行失败'));
    };
    worker.onmessageerror = () => {
      if (this.worker === worker) this.stop(new Error('无法读取共享动作求解结果'));
    };
    return worker;
  }

  /** 每次收到一组结果才重新计时，排队的骨架共享同一段无响应期限。 */
  private watchReplies(): void {
    clearTimeout(this.timeout);
    if (this.pending.size) {
      this.timeout = setTimeout(() => this.stop(new Error('共享动作线程超过 60 秒未返回结果')), 60_000);
    }
  }

  async solve(input: MotionSolveInput, signal: AbortSignal): Promise<ResolvedMotion> {
    signal.throwIfAborted();
    const worker = this.start();
    if (!worker) {
      return solveSharedMotion(input, this.stats, async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        signal.throwIfAborted();
      });
    }
    const request: MotionSolveRequest = { id: ++this.nextId, input };
    return new Promise<ResolvedMotion>((resolve, reject) => {
      worker.postMessage(request);
      this.pending.set(request.id, { resolve, reject });
      if (this.pending.size === 1) this.watchReplies();
    });
  }

  stop(reason: unknown): void {
    clearTimeout(this.timeout);
    this.worker?.terminate();
    this.worker = null;
    for (const task of this.pending.values()) task.reject(reason);
    this.pending.clear();
  }
}
