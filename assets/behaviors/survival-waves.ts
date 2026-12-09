import { defineBehavior } from '@aether/scene';

/** 场景声明，由游戏装载器接入既有持续补波调度器。 */
export default defineBehavior<{ tick: number; log(message: string): void }>({
  id: 'survival-waves', label: '生存战：屏外四向补波', category: '生存战',
  params: [
    { key: 'batchSize', label: '每波最多人数', kind: 'int', min: 1, max: 1000, default: 200 },
    { key: 'minDistanceM', label: '距离玩家至少（米）', kind: 'number', min: 0, max: 256, default: 20 },
    { key: 'maxDistanceM', label: '距离玩家最多（米）', kind: 'number', min: 1, max: 256, default: 90 },
    { key: 'burstWaves', label: '连续波数', kind: 'int', min: 1, max: 60, default: 5 },
    { key: 'restSec', label: '连续波后额外喘息（秒）', kind: 'number', min: 0, max: 60, default: 5 },
  ],
  run(ctx) { if (ctx.tick === 0) ctx.log('当前宿主未解析生存战声明，请使用支持持续补波的游戏装载器'); },
});
