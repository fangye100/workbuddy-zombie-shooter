import { expect, it, vi } from 'vitest';
import { FracturePanel } from '../src/services/fracture-panel';
import { VfxBindingPanel } from '../src/services/vfx-binding-panel';
import { VfxDecalPanel } from '../src/services/vfx-decal-panel';
import { VfxEmitterPanel } from '../src/services/vfx-emitter-panel';
import { VfxGraphPanel } from '../src/services/vfx-graph-panel';
import { VfxPanel } from '../src/services/vfx-panel';

// 浏览器给 fieldset 重复写同一 disabled 值也会让整棵表单重新计算无障碍状态。
// 记录写入次数才能捕获回归，仅断言表单最终值会漏掉逐帧失效。
for (const Panel of [FracturePanel, VfxBindingPanel, VfxDecalPanel, VfxEmitterPanel, VfxGraphPanel, VfxPanel]) {
  it(`${Panel.name} 只在状态变化时写入表单，锁定期间继续刷新预览数据`, () => {
    let locked = false, tick = 0;
    const writes = vi.fn();
    const control = () => new Proxy({ disabled: false, textContent: '' }, {
      set(target, key, value) {
        writes(key, value);
        return Reflect.set(target, key, value);
      },
    });
    const preview = { update: vi.fn(), stop: vi.fn(), snapshot: () => ({ tick }) };
    const panel = Object.assign(Object.create(Panel.prototype), {
      port: { locked: () => locked, document: () => null, selected: () => null, scenePath: () => '', playStats: () => ({ tick }) },
      form: control(), bakeButton: control(), stats: control(), current: control(), preview,
      scene: '', sceneKey: '', clock: 0, tick: 0, weapon: { replaceChildren() {} },
      refreshRibbonNodes() {}, stop() {}, authors: vi.fn(),
    });
    panel.frame(.25);
    writes.mockClear();
    for (const next of [true, true, false, false]) {
      locked = next;
      panel.frame(.25);
    }
    expect(writes.mock.calls).toEqual([['disabled', true], ['disabled', false]]);
    expect(panel.authors).not.toHaveBeenCalled();
    if (Panel === FracturePanel || Panel === VfxGraphPanel || Panel === VfxPanel) {
      const previous = panel.stats.textContent;
      locked = true;
      tick++;
      panel.frame(.25);
      expect(panel.stats.textContent).not.toBe(previous);
    }
  });
}
