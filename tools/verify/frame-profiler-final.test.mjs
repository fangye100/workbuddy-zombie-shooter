import { spawnSync } from 'node:child_process';
import { link, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { buildCallTree, profileWindow, rangeStats, sampleWindow, timingSeries, timingWindow } from './frame-profiler-analysis.mjs';
import { attachCpuAnalysis } from './frame-profiler-cpu-view.mjs';

const cliPath = fileURLToPath(new URL('./frame-profiler.mjs', import.meta.url));
const clock = { before: 4, after: 4, timeOriginBefore: 1770000000, timeOriginAfter: 1770000000, navigationStartUs: 100000, timestampUs: 104000 };
const profile = { nodes: [], startTime: 100000 };
const section = { profile, page: { frames: [], gpu: [] }, clocks: [clock, clock] };
const raw = JSON.stringify({ scene: 'fixture', target: 'object:fixture', sections: [{ ...section, kind: 'baseline' }, { ...section, kind: 'ab' }] });

async function reportFixture(t, inputName) {
  const directory = await mkdtemp(join(tmpdir(), 'aether-frame-profiler-final-'));
  t.after(async () => {
    for (const name of await readdir(directory)) await unlink(join(directory, name));
    await rmdir(directory);
  });
  await writeFile(join(directory, inputName), raw);
  return {
    directory,
    run: () => spawnSync(process.execPath, [cliPath, '--input', inputName], { cwd: directory, encoding: 'utf8' }),
  };
}

for (const name of ['index.html', 'gpu-target.json', ...(process.platform === 'win32' ? ['GPU-TARGET.JSON'] : [])]) {
  test('离线重建拒绝覆盖同名输入 ' + name, async t => {
    const { directory, run } = await reportFixture(t, name);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /报告输出路径与原始录制冲突/);
    assert.equal(await readFile(join(directory, name), 'utf8'), raw);
    assert.deepEqual(await readdir(directory), [name]);
  });
}

test('报告路径已有指向原始输入的硬链接时，两份报告均不写入', async t => {
  const { directory, run } = await reportFixture(t, 'capture.json');
  await link(join(directory, 'capture.json'), join(directory, 'index.html'));
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /报告输出路径与原始录制冲突/);
  assert.equal(await readFile(join(directory, 'capture.json'), 'utf8'), raw);
  assert.deepEqual((await readdir(directory)).sort(), ['capture.json', 'index.html']);
});

test('互不重合的原始抓帧和报告可离线重建', async t => {
  const { directory, run } = await reportFixture(t, 'capture.json');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readdir(directory)).sort(), ['capture.json', 'gpu-target.json', 'index.html']);
  assert.equal(await readFile(join(directory, 'capture.json'), 'utf8'), raw);
});

test('从 Worker 样点排行跳到 GPU 的 CPU 同步链时清理上一口径的 DOM 状态', () => {
  function element(text = '') {
    return { textContent: text, value: '', children: [], selectedOptions: [{ textContent: '本帧回调' }],
      append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; },
      hasChildNodes() { return this.children.length > 0; }, setAttribute() {}, addEventListener() {}, scrollIntoView() {} };
  }
  const elements = new Map();
  const id = key => {
    if (!elements.has(key)) elements.set(key, element());
    return elements.get(key);
  };
  const table = (headers, rows) => ({ children: rows.flat() });
  const adapters = { id, make: (tag, text) => element(text), table,
    button: (text, onclick) => ({ ...element(text), onclick }), ms: value => String(value), loc: () => 'fixture' };
  const report = runInNewContext('(' + attachCpuAnalysis + ')(adapters)', {
    adapters, buildCallTree, profileWindow, rangeStats, sampleWindow, timingWindow, document: { createElementNS: () => element() },
  });
  const frame = { frameId: 1, callbackStart: 0, callbackEnd: 2, passes: [] };
  const timing = timingSeries({ methods: [{ name: 'RendererCore.encodeFrame' }, { name: 'GPUQueue.submit' }],
    spans: [[-1, 0, 0, 2], [0, 1, .5, 1]] });
  const series = { start: 0, end: 2, intervalUs: 1000, paths: { 1: [0, 1] }, times: [1], leaves: [1], gaps: [1],
    locations: { 0: { name: '(root)' }, 1: { name: '(idle)' } } };
  report.update({ tracks: [{ id: 'main', label: '主线程', timing }, { id: 'worker', label: 'Worker', series }], frames: [frame] }, frame);
  id('cpu-thread').value = 'worker';
  id('cpu-thread').onchange();
  id('range-run').onclick();
  const [heading, ranking] = id('range-rank').children;
  assert.ok(heading);
  assert.match(ranking.children[0].textContent, /\(root\).*\(idle\)/);
  assert.ok(id('range-report').hasChildNodes());
  report.showScope([0, 1]);
  assert.equal(id('cpu-thread').value, 'main');
  assert.equal(id('cpu-mode').value, 'timing');
  assert.equal(id('range-chain').textContent, 'RendererCore.encodeFrame → GPUQueue.submit');
  assert.equal(id('range-rank').hasChildNodes(), false);
  assert.equal(id('range-report').hasChildNodes(), false);
  id('range-run').onclick();
  assert.ok(id('range-rank').children[1].children.some(cell => /RendererCore\.encodeFrame.*GPUQueue\.submit/.test(cell.textContent ?? '')));
});
