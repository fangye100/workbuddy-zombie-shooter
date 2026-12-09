import { afterEach, expect, it, vi } from 'vitest';
import { lookAt, multiply, perspective } from '@aether/core';
import type { FlatFlowDiagnostics, FlowDiagnosticNpc } from '@aether/zombie-game';
import { FlowDebugOverlay } from '../src/services/flow-debug-overlay';
import { isInCameraDepthRange } from '../src/services/picking';

// 记录 Canvas 绘制指令，独立核对近裁、同格标记和相机转向后的两根向量。
class Path {
  commands: number[][] = [];
  moveTo(...v: number[]) { this.commands.push(v); }
  lineTo(...v: number[]) { this.commands.push(v); }
  rect(...v: number[]) { this.commands.push(v); }
  arc(...v: number[]) { this.commands.push(v); }
  closePath() {}
}
afterEach(() => vi.unstubAllGlobals());

function mount(pixelsPerMeter = 40) {
  const drawn: Path[] = [];
  const fills = new Map<string, Path>();
  const context = {
    fillStyle: '',
    setTransform() {}, clearRect() { drawn.length = 0; fills.clear(); },
    stroke(path: Path) { drawn.push(path); },
    fill(path: Path) { fills.set(this.fillStyle, path); drawn.push(path); },
  };
  const nodes: { hidden: boolean; textContent: string; remove: ReturnType<typeof vi.fn> }[] = [];
  vi.stubGlobal('Path2D', Path);
  vi.stubGlobal('window', { devicePixelRatio: 2 });
  vi.stubGlobal('document', { createElement() {
    const node = { hidden: false, textContent: '', style: {}, getContext: () => context,
      setAttribute() {}, append() {}, remove: vi.fn() };
    nodes.push(node);
    return node;
  } });
  const canvas = {
    offsetLeft: 0, offsetTop: 0, after() {},
    getBoundingClientRect: () => ({ left: 100, top: 20, width: 800, height: 600 }),
  } as unknown as HTMLCanvasElement;
  const matrix = new Float32Array(16);
  matrix[14] = .5;
  matrix[15] = 1;
  const overlay = new FlowDebugOverlay(canvas, {
    core: { viewProj: matrix },
    // 旋转后的俯视相机。世界 +X 朝屏幕上方，+Z 朝右。
    worldToScreen: ([x, , z]) => ({ x: 400 + pixelsPerMeter * z, y: 300 - pixelsPerMeter * x, behind: false }),
    pointerRay: () => ({ o: [0, 10, 0], d: [0, -1, 0] }),
  }, { prepend() {} } as unknown as HTMLElement);
  const center = 50 * 100 + 50;
  const npc: FlowDiagnosticNpc = {
    id: 1, generation: 2, runId: 3, x: 0, y: 0, z: 0, radius: .4, height: 2, yaw: 0,
    vx: 0, vz: 2, flowX: 1, flowZ: 0, cell: center,
  };
  const reads = vi.fn();
  const flow: FlatFlowDiagnostics = {
    runId: 3, tick: 1, width: 100, height: 100, cellSize: 1, originX: -50.5, originZ: -50.5,
    version: 4, pending: false, playerCell: center, publishedGoal: center, cellIndexAtWorld: () => center,
    readCell(index, out) {
      reads(index);
      Object.assign(out, { x: index % 100 - 50, z: Math.floor(index / 100) - 50,
        blocked: index === center + 1, reachable: Math.abs(index - center) !== 1, flowX: 1, flowZ: 0 });
      return true;
    },
    npc: () => npc, occluded: vi.fn(() => false),
  };
  const render = (now: number, selected = true) => overlay.render({ flowDiagnostics: () => flow }, now, selected ? npc : null);
  return { overlay, drawn, fills, matrix, nodes, npc, flow, reads, render };
}

it('只读取局部格，同格玩家与发布目标分别画环和框，障碍和不可达各用独立符号', () => {
  const { render, drawn, reads, flow, overlay, nodes } = mount();
  render(0, false);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(17 * 17 + 3);
  expect(flow.occluded).not.toHaveBeenCalled();
  const commands = drawn.flatMap(p => p.commands);
  expect(commands).toContainEqual([386, 286, 28, 28]);
  expect(commands).toContainEqual([400, 300, 8, 0, 2 * Math.PI]);
  expect(commands).toContainEqual([396, 256]);
  expect(commands).toContainEqual([400, 335]);
  overlay.clear();
  expect(nodes.slice(0, 2).every(node => node.hidden)).toBe(true);
  overlay.dispose();
  for (const node of nodes.slice(0, 2)) expect(node.remove).toHaveBeenCalledOnce();
});

it('缩远隔格采样时按真实格边界分色，保留未采样的空隙', () => {
  const { render, fills, flow, reads } = mount(16);
  const read = flow.readCell;
  flow.readCell = (index, out) => {
    read(index, out);
    out.blocked = index === flow.playerCell + 2;
    out.reachable = index !== flow.playerCell - 2;
    return true;
  };
  render(0, false);
  expect(reads).not.toHaveBeenCalledWith(flow.playerCell + 1);
  expect(fills.get('#ff687338')?.commands).toEqual([[392, 276], [392, 260], [408, 260], [408, 276]]);
  expect(fills.get('#d6a2ff42')?.commands).toEqual([[392, 340], [392, 324], [408, 324], [408, 340]]);
});

it('按同一相机分别投影插值流向和实速，近静止改画点，遮挡后撤下角色标记', () => {
  const { render, drawn, npc, flow, nodes } = mount();
  render(0);
  expect(drawn.flatMap(p => p.commands)).toContainEqual([400, 252]);
  expect(drawn.flatMap(p => p.commands)).toContainEqual([432, 300]);
  expect(flow.occluded).toHaveBeenCalledOnce();
  Object.assign(npc, { vz: .001 });
  render(50);
  expect(drawn.flatMap(p => p.commands)).toContainEqual([400, 300, 5, 0, 2 * Math.PI]);
  expect(nodes[2]!.textContent).toContain('静止');
  vi.mocked(flow.occluded).mockReturnValue(true);
  render(100);
  expect(nodes[2]!.textContent).toContain('被遮挡');
  expect(drawn.flatMap(p => p.commands)).not.toContainEqual([400, 252]);
});

it('相机变化立即重投影，近裁面前、远裁面后及相机背后均不残留箭头', () => {
  const { render, drawn, matrix } = mount();
  render(0);
  expect(drawn.length).toBeGreaterThan(0);
  for (const [depth, w] of [[-.01, 1], [1.01, 1], [.5, -1]] as const) {
    matrix[14] = depth;
    matrix[15] = w;
    render(1);
    expect(drawn.flatMap(p => p.commands)).toEqual([]);
  }
});

it('拾取与绘制沿相机深度裁剪，保留远裁面以内的长斜射线', () => {
  const view = new Float32Array(16), projection = new Float32Array(16), matrix = new Float32Array(16);
  lookAt(view, [220, 1, 4], [100, 1, 4], [0, 1, 0]);
  perspective(projection, Math.PI / 4, 16 / 9, .1, 200);
  multiply(matrix, projection, view);
  // 中心射线 220 m 处已经离开画面。侧向偏移 110 m 的命中点虽距眼约 220 m，深度只有 190 m。
  expect(isInCameraDepthRange(matrix, 0, 1, 4)).toBe(false);
  expect(isInCameraDepthRange(matrix, 30, 1, 114)).toBe(true);
  expect(isInCameraDepthRange(matrix, 219.95, 1, 4)).toBe(false);
  expect(isInCameraDepthRange(matrix, 221, 1, 4)).toBe(false);

  // 使用能精确表示两个边界的投影，验证裁面本身也保留。
  perspective(projection, Math.PI / 4, 16 / 9, 8, 136);
  multiply(matrix, projection, view);
  expect(isInCameraDepthRange(matrix, 212, 1, 4)).toBe(true);
  expect(isInCameraDepthRange(matrix, 84, 1, 4)).toBe(true);
});
