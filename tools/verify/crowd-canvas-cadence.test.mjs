import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { crowdCanvasCadence } from './crowd-canvas-cadence.mjs';
import { crowdPerformanceBootstrap, installCrowdPerformance } from './crowd-performance-page.mjs';

const submitted = canvasSubmittedAt => ({ canvasGpuSubmissions: 1, canvasSubmittedAt });

test('90 Hz browser callbacks cannot certify 60 Hz fresh GPU submissions when a third skip WebGPU', () => {
  const frames = Array.from({length: 1081}, (_, i) => i % 3 === 1 ? {} : submitted(i * 1000 / 90));
  const cadence = crowdCanvasCadence(frames);
  assert.equal(cadence.missing, 360);
  assert.equal(cadence.submissions, 721);
  assert.equal(cadence.fps, 60);
  assert.ok(cadence.slowestWindowFps <= 60);
});

test('a slow GPU submission window fails even when whole-run cadence is above the target', () => {
  const frames = Array.from({length: 166}, (_, i) => submitted(i * 12))
    .concat(Array.from({length: 301}, (_, i) => submitted(2000 + i * 20)))
    .concat(Array.from({length: 167}, (_, i) => submitted(8012 + i * 12)));
  const cadence = crowdCanvasCadence(frames);
  assert.ok(cadence.fps > 60);
  assert.equal(cadence.slowestWindowFps, 50);
  assert.equal(cadence.missing + cadence.duplicate, 0);
});

test('duplicate submissions and invalid timestamps do not create eligible receipts', () => {
  const cadence = crowdCanvasCadence([submitted(4), {canvasGpuSubmissions: 2, canvasSubmittedAt: 6}, submitted(3), submitted(undefined)]);
  assert.equal(cadence.duplicate, 1);
  assert.equal(cadence.submissions, 1);
  assert.equal(cadence.invalid, true);
  assert.equal(cadence.slowestWindowFps, null);
});

function fixture(install = true) {
  const context = {};
  runInNewContext([
    'class GPUQueue { submit() {} onSubmittedWorkDone() { return Promise.reject(fault); } }',
    'class GPUDevice { queue = new GPUQueue(); createCommandEncoder() { return { beginRenderPass: () => ({draw() {}, end() {}}), finish: () => ({}) }; } }',
    'class GPUTexture { createView() { return {}; } }',
    'class GPUCanvasContext { getCurrentTexture() { return new GPUTexture(); } }',
    'const fault = new Error("GPU lost"), performance = {now: () => 123};',
    'const originals = () => [GPUQueue.prototype.submit, GPUDevice.prototype.createCommandEncoder, GPUTexture.prototype.createView, GPUCanvasContext.prototype.getCurrentTexture];',
    'const before = originals(), device = new GPUDevice(), ctx = new GPUCanvasContext(), depth = {};',
    'const core = {device, ctx, sceneDepth: {view: depth}, drawFrame() {}, drawDynamicBatches() {}};',
    'const window = {requestAnimationFrame() {}, __editor: {renderer: {device, core, render() {}}, playCtl: {update() {}}, bridge: {batches() {}}}};',
    '(' + crowdPerformanceBootstrap.toString() + ')(false, false, true);',
    install ? '(' + installCrowdPerformance.toString() + ')();' : 'delete window.__editor;',
    'const perf = window.__crowdPerf; perf.active=true; perf.inMainDraw=true; perf.current={};',
    'function encode(label, target, doDraw = true) { const enc = device.createCommandEncoder({label});',
    '  enc.beginRenderPass({label:"scene",depthStencilAttachment:{view:depth}}).end();',
    '  const post = enc.beginRenderPass({label:"post",colorAttachments:[{view:target}]});',
    '  if (doDraw) post.draw(3); post.end(); return enc.finish(); }',
    'Object.assign(globalThis,{device,ctx,perf,window,fault,encode,restored:()=>originals().every((fn,i)=>fn===before[i])});',
  ].join('\n'), context);
  return context;
}

test('a resource submit, wrong target or clear-only command cannot certify a main canvas frame', () => {
  const { device, ctx, perf, encode } = fixture();
  const output = ctx.getCurrentTexture().createView();
  const mip = device.createCommandEncoder({label: 'albedo-mip-chain'}).finish();
  device.queue.submit([mip, encode('frame', {}), encode('frame', output, false)]);
  assert.equal(perf.current.canvasGpuSubmissions, undefined);
  device.queue.submit([mip, encode('frame', output)]);
  assert.equal(perf.current.canvasGpuSubmissions, 1);
  assert.equal(perf.current.canvasSubmittedAt, 123);
});

test('a rejected GPU wait still restores canvas instrumentation and reports the original error', async () => {
  const { perf, fault, restored, window } = fixture();
  await assert.rejects(perf.dispose(), error => error === fault);
  assert.ok(restored());
  assert.equal(window.__crowdPerf, undefined);
});

test('editor startup failure can dispose bootstrap hooks before the editor installs the probe', async () => {
  const { perf, restored, window } = fixture(false);
  assert.equal(restored(), false);
  await perf.dispose();
  assert.ok(restored());
  assert.equal(window.__crowdPerf, undefined);
});
