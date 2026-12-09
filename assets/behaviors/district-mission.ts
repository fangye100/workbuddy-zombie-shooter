import { defineBehavior } from '@aether/scene';

/** 装载期声明。游戏装载器将其编译为任务图，逐帧执行由 RuntimeSession 统一推进。 */
export default defineBehavior<{ tick: number; log(message: string): void }>({
  id: 'district-mission',
  label: '城区行动目标与撤离',
  category: '城区行动',
  params: [
    { key: 'district', label: '所属城区', kind: 'nodeRef', default: '' },
    { key: 'role', label: '用途', kind: 'enum', options: ['objective', 'exit'], default: 'objective' },
    { key: 'order', label: '剧情顺序（0 为可选）', kind: 'int', min: 0, default: 0 },
    { key: 'required', label: '自由撤离所需目标数', kind: 'int', min: 1, default: 1 },
    { key: 'radius', label: '撤离交互半径（米）', kind: 'number', min: .1, default: 5 },
  ],
  run(ctx) { if (ctx.tick === 0) ctx.log('当前宿主未解析城区行动声明，请使用支持城区行动的游戏装载器'); },
});
