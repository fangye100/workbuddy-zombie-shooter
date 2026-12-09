import { afterEach, expect, it, vi } from 'vitest';
import { ViewportFps } from '../src/services/viewport-fps';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function mount(search: string) {
  vi.stubGlobal('location', { search });
  const output = { hidden: true, textContent: '— FPS' } as HTMLOutputElement;
  return { output, fps: new ViewportFps(output) };
}

it.each([
  ['?game=1&runMode=test', 'normal', 'normal', false, true],
  ['?runMode=normal', 'test', 'test', true, false],
  ['?runMode=unknown', 'test', 'normal', false, true],
  ['', 'normal', 'test', true, false],
  ['', '', 'normal', true, false],
  ['', 'typo', 'test', false, true],
  ['?game=1', undefined, 'development', true, true],
  ['', undefined, 'production', false, false],
] as const)('按链接、环境、Vite 模式、默认值依次选取有效开关 %s / %s / %s', (search, configured, mode, dev, shown) => {
  vi.stubEnv('VITE_RUN_MODE', configured);
  vi.stubEnv('MODE', mode);
  vi.stubEnv('DEV', dev);
  expect(mount(search).output.hidden).toBe(!shown);
});

it('首样本建立基线，满半秒按实际提交差和实际间隔计算，空提交窗口显示零', () => {
  const { fps, output } = mount('?runMode=test');
  fps.sample(0, 120);
  fps.sample(100, 120);
  fps.sample(499, 146);
  expect(fps.value).toBeNaN();
  expect(output.textContent).toBe('— FPS');

  fps.sample(500, 147);
  expect(fps.value).toBe(54);
  expect(output.textContent).toBe('54.0 FPS');
  fps.sample(1250, 179);
  expect(fps.value).toBeCloseTo(32 / .75);
  expect(output.textContent).toBe('42.7 FPS');
  fps.sample(1750, 179);
  expect(fps.value).toBe(0);
  expect(output.textContent).toBe('0.0 FPS');
});

it('普通模式隐藏读数，编辑器诊断仍能获取同一窗口的提交频率', () => {
  const { fps, output } = mount('?game=1&runMode=normal');
  fps.sample(80, 4);
  fps.sample(680, 19);
  expect(fps.value).toBe(25);
  expect(output.hidden).toBe(true);
  expect(output.textContent).toBe('— FPS');
});
