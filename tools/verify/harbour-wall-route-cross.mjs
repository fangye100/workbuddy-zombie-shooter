// 仅为港湾墙角 A/B 在当前隔离标签重放两份旧 AI 模块。其余模块保持 Vite 原响应。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { transformWithEsbuild } from 'vite';

const revision = 'eb790fbb';
const paths = ['packages/ai/src/navigation.ts', 'packages/ai/src/crowd-avoidance.ts'];
const hash = (text) => createHash('sha256').update(text).digest('hex');
const normalize = (js) => js.split('//# sourceMappingURL=')[0].trim();

async function replaceModule(cdp, paused, path) {
  const { requestId, request, responseStatusCode, responseHeaders } = paused;
  if (responseStatusCode !== 200) throw Error(`交叉模块 HTTP ${responseStatusCode}: ${path}`);
  const payload = await cdp.send('Fetch.getResponseBody', { requestId });
  const served = payload.base64Encoded ? Buffer.from(payload.body, 'base64').toString() : payload.body;
  const imports = [...served.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
  async function compile(source) {
    const { code } = await transformWithEsbuild(source, path, { target: 'esnext', sourcemap: false });
    return code.replace(/from\s+["']\.\/([^"']+)["']/g, (_, name) => {
      const url = imports.find((value) => value.split('?')[0].endsWith('/' + name + '.ts'));
      if (!url) throw Error(`无法对齐 Vite 依赖 ${name}`);
      return 'from "' + url + '"';
    });
  }
  const candidate = readFileSync(path, 'utf8');
  if (normalize(await compile(candidate)) !== normalize(served)) throw Error(`服务响应与当前源码不一致: ${path}`);
  const baseline = execFileSync('git', ['show', revision + ':' + path], { encoding: 'utf8' });
  const code = await compile(baseline);
  const headers = responseHeaders.filter(
    (h) => !['content-length', 'content-encoding', 'etag', 'transfer-encoding'].includes(h.name.toLowerCase()),
  );
  await cdp.send('Fetch.fulfillRequest', {
    requestId,
    responseCode: 200,
    responseHeaders: headers,
    body: Buffer.from(code).toString('base64'),
  });
  return {
    path,
    url: request.url,
    matched: true,
    candidateSha: hash(candidate),
    oldSha: hash(baseline),
    servedJsSha: hash(normalize(served)),
    replacedJsSha: hash(normalize(code)),
  };
}

export async function loadBaselineAi(cdp, origin, loadPage) {
  const modules = [],
    errors = [];
  const targets = new Map(paths.map((path) => ['/@fs/' + realpathSync(path).replaceAll('\\', '/'), path]));
  let rejectFetch;
  const failed = new Promise((_, reject) => {
    rejectFetch = reject;
  });
  const intercept = async (event) => {
    const message = JSON.parse(event.data);
    if (message.sessionId !== cdp.sessionId || message.method !== 'Fetch.requestPaused') return;
    const paused = message.params;
    try {
      const url = new URL(paused.request.url);
      const path = targets.get(decodeURIComponent(url.pathname));
      if (!path || url.origin !== origin) throw Error('交叉请求路径与当前检出不符');
      modules.push(await replaceModule(cdp, paused, path));
    } catch (error) {
      errors.push(String(error));
      rejectFetch(error);
    }
  };
  cdp.ws.addEventListener('message', intercept);
  try {
    await cdp.send('Fetch.enable', {
      patterns: paths.map((path) => ({ urlPattern: origin + '/@fs/*/' + path + '*', requestStage: 'Response' })),
    });
    await Promise.race([loadPage(), failed]);
    if (new Set(modules.map((m) => m.path)).size !== paths.length) throw Error('交叉验证缺少基线模块');
    return { old: revision, modules, errors };
  } finally {
    cdp.ws.removeEventListener('message', intercept);
    await cdp.send('Fetch.disable');
  }
}
