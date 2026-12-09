import './viewport-fps.css';

export type RunMode = 'test' | 'normal';

/** 链接可以在同一服务上分别启动测试与普通窗口。 */
export function resolveRunMode(
  search: string,
  configured: string | undefined,
  viteMode: string,
  defaultMode: RunMode,
): RunMode {
  const requested = new URLSearchParams(search).get('runMode');
  for (const mode of [requested, configured, viteMode]) {
    if (mode === 'test' || mode === 'normal') return mode;
  }
  return defaultMode;
}

/** 两个浏览器入口共用的基础视口读数。只统计各自主画布成功提交的帧。 */
export class ViewportFps {
  value = Number.NaN;
  private start: number | undefined;
  private submissions = 0;

  constructor(private readonly output: HTMLOutputElement) {
    const mode = resolveRunMode(
      location.search,
      import.meta.env.VITE_RUN_MODE,
      import.meta.env.MODE,
      import.meta.env.DEV ? 'test' : 'normal',
    );
    output.hidden = mode === 'normal';
  }

  sample(now: number, submitted: number): void {
    if (this.start === undefined) {
      this.start = now;
      this.submissions = submitted;
      return;
    }
    const elapsed = now - this.start;
    if (elapsed < 500) return;
    this.value = (submitted - this.submissions) * 1000 / elapsed;
    this.start = now;
    this.submissions = submitted;
    if (this.output.hidden) return;
    const reading = this.value.toFixed(1) + ' FPS';
    if (this.output.textContent !== reading) this.output.textContent = reading;
  }
}
