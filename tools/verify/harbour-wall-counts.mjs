/** 港湾正式模拟，每个固定步单独记账。计数插桩只进入内存 bundle，禁止用本工具推算帧率。
 * node tools/verify/harbour-wall-counts.mjs --out .workbuddy/tmp/walls/current.json
 * 可选 --ref 945c5c4b 读取同目录结构的基线源码，--end 450 缩短诊断。
 * 重复传 --browser <harbour-wall-route 的 report.json> 可核对同路线采样并附桌面 FPS。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '../..');
const { values } = parseArgs({
  options: {
    ref: { type: 'string' },
    end: { type: 'string', default: '2250' },
    browser: { type: 'string', multiple: true, default: [] },
    out: { type: 'string', default: '.workbuddy/tmp/walls/current.json' },
  },
});
const end = Number(values.end);
assert(Number.isSafeInteger(end) && end >= 390);
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 32 << 20, encoding: 'utf8' });
const revision = git('rev-parse', '--verify', (values.ref ?? 'HEAD') + '^{commit}').trim();
const changed = new Set(git('diff', '--name-only', revision, '--', 'packages', 'assets').trim().split('\n'));
const source = (path) =>
  values.ref && changed.has(path)
    ? git('show', revision + ':' + path)
    : readFileSync(resolve(root, path), 'utf8');
const sha = () => createHash('sha256');
const scenePath = 'assets/scenes/act1/harbour-district.scene.json';
const raw = source(scenePath);
const scene = JSON.parse(raw);

// 桌面 Play 实录。五波各取触发前一帧的 viewProj，共用前三列。
// 固定回放视锥，排除跟随相机与渲染帧调度差异。
const projection = [
  1.2990185022354126, 0, 0, 0, 0, 0.8257097005844116, -0.9712585210800171, -0.9396926164627075, 0,
  -2.2686188220977783, -0.35350921750068665, -0.3420201539993286,
];
const plaza = [77.94110870361328, 0, 20.155038833618164, 26];
const corner = [
  [72.98088836669922, -8.66243839263916, 18.805208206176758, 24.69403839111328],
  [68.02067565917969, -17.32489585876465, 17.45537567138672, 23.38807487487793],
  [63.060455322265625, -25.987321853637695, 16.105545043945312, 22.082115173339844],
  [58.10023498535156, -34.64973831176758, 14.755718231201172, 20.77615737915039],
  [56.312469482421875, -37.772457122802734, 14.26911735534668, 20.305370330810547],
];
function outside(m, x, y, z, radius, height) {
  let mask = 15;
  for (const px of [x - radius, x + radius])
    for (const pz of [z - radius, z + radius])
      for (const py of [y - radius, y + height + radius]) {
        const w = m[3] * px + m[7] * py + m[11] * pz + m[15];
        if (!(w > 0)) return false;
        const u = m[0] * px + m[4] * py + m[8] * pz + m[12],
          v = m[1] * px + m[5] * py + m[9] * pz + m[13];
        mask &= (u < -w ? 1 : 0) | (u > w ? 2 : 0) | (v < -w ? 4 : 0) | (v > w ? 8 : 0);
      }
  return mask !== 0;
}

// 只包裹真实调用、遍历和返回值。锚点失效时中止，避免悄悄漏计。
function replace(text, pattern, replacement, count = 1) {
  assert.equal([...text.matchAll(pattern)].length, count, String(pattern));
  return text.replace(pattern, replacement);
}
const hooks = {
  'crowd-navigation.ts': (text) =>
    replace(
      text,
      /this\.world\.move\((b\.x\[n\]![^\n]+?this\.point)\)(?=\s*&& Math\.hypot\(this\.point\.x-px,this\.point\.z-pz\)<\.01\))/g,
      'probe.move("direct",i,this.world,$1)',
    ),
  'crowd-avoidance.ts': (text) => {
    text = replace(text, /world\.move\(x,z,nextX/g, 'probe.move("solver",b.ids[i],world,x,z,nextX');
    return replace(text, /world\.move\(b\.nextX/g, 'probe.move("contacts",b.ids[i],world,b.nextX');
  },
  'disc-collision.ts': (text) => {
    for (const [pattern, phase] of [
      [/for \(const s of (this\.candidates\(x-radius-EPS,.*?\))\) \{/g, 'overlap'],
      [/for \(const s of (this\.candidates\(left, right, front, back\))\) \{/g, 'broad'],
      [/for \(const s of (this\.solids)\) \{/g, 'depenetrate'],
      [/for \(const s of (nearby)\) \{/g, 'slide'],
    ])
      text = replace(text, pattern, 'for (const s of probe.scan(this, $1, "' + phase + '")) {');
    return text;
  },
  'enemy-attacks.ts': (text) => replace(text, /world\.obstruction\(/g, 'probe.obstruction(e.source,world,', 3),
  'solid-ray.ts': (text) =>
    replace(
      text,
      /for \(const solid of solids\) \{\s*const hit = raySolid/g,
      'for (const solid of probe.scan(null,solids,"ray")) { const hit = raySolid',
    ),
};
const loaded = new Set();
const hashes = {};
const bundle = await build({
  stdin: {
    contents: "export { RuntimeSession, loadLevelRuntime } from './packages/zombie-game/src/index'",
    resolveDir: root,
  },
  tsconfig: resolve(root, 'tsconfig.check.json'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  plugins: [
    {
      name: 'wall-counts',
      setup(builder) {
        builder.onLoad({ filter: /\.ts$/ }, ({ path }) => {
          const file = relative(root, path).replaceAll('\\', '/');
          if (!file.startsWith('packages/') && !file.startsWith('assets/')) return;
          let contents = source(file);
          hashes[file] = sha().update(contents.replaceAll('\r\n', '\n')).digest('hex');
          const name = file.split('/').at(-1);
          if (Object.hasOwn(hooks, name)) {
            loaded.add(name);
            contents = 'const probe=globalThis.harbourWallProbe;\n' + hooks[name](contents);
          }
          return { contents, loader: 'ts' };
        });
      },
    },
  ],
});
assert.deepEqual(loaded, new Set(Object.keys(hooks)));

const phases = ['direct', 'solver', 'contacts', 'obstruction'];
const fields = [
  'queries',
  'reached',
  'blocked',
  'failedMove',
  'visits',
  'sameQuery',
  'otherNpc',
  'sameNpcAgain',
  'sameEndpoints',
  'fallbackQueries',
  'fallbackLists',
  'fallbackVisits',
  'depenetrateLists',
  'slideLists',
  'depenetrate',
  'broad',
  'overlap',
  'slide',
  'ray',
];
const empty = () => Object.fromEntries(fields.map((k) => [k, 0]));
// 每类、每个实际障碍保留上次访问编号，避免在千人全表扫描中每步创建几十万个 Set 条目。
const visits = Object.fromEntries(phases.map((k) => [k, new WeakMap()]));
let stepId = 0,
  queryId = 0;
function counters() {
  stepId++;
  return Object.fromEntries(
    phases.map((k) => [k, { counts: empty(), history: visits[k], endpoints: new Set() }]),
  );
}
let tick, active, decisions;
function begin(phase, actor, endpoints) {
  assert(!active);
  assert(Number.isInteger(actor) && actor >= 0 && actor < scene.playCapacity);
  queryId++;
  active = {
    counts: tick[phase].counts,
    history: tick[phase].history,
    endpoints: tick[phase].endpoints,
    actor,
    fallback: false,
  };
  const key = endpoints.join(',');
  if (active.endpoints.has(key)) active.counts.sameEndpoints++;
  active.endpoints.add(key);
  active.counts.queries++;
}
function finish(reached) {
  active.counts[reached ? 'reached' : 'blocked']++;
  active = null;
}
globalThis.harbourWallProbe = {
  move(phase, actor, world, ...args) {
    begin(phase, actor, args.slice(0, 5));
    const ok = world.move(...args);
    const [, , x, z, , out] = args;
    if (!ok) active.counts.failedMove++;
    const reached = ok && Math.hypot(out.x - x, out.z - z) < 0.01;
    if (phase === 'direct') decisions.update([actor, ...args.slice(0, 5), +reached].join(',') + '\n');
    finish(reached);
    return ok;
  },
  obstruction(actor, world, from, to) {
    begin('obstruction', actor, [...from, ...to]);
    const result = world.obstruction(from, to);
    finish(result === null);
    return result;
  },
  *scan(world, list, stage) {
    if (!active) {
      yield* list;
      return;
    }
    const { counts, history, actor } = active;
    const fallback = world && stage !== 'depenetrate' && list === world.solids;
    if (fallback) {
      if (!active.fallback) counts.fallbackQueries++;
      active.fallback = true;
      counts.fallbackLists++;
    }
    if (stage === 'depenetrate') counts.depenetrateLists++;
    if (stage === 'slide') counts.slideLists++;
    for (const solid of list) {
      counts.visits++;
      counts[stage]++;
      if (fallback) counts.fallbackVisits++;
      let prior = history.get(solid);
      if (!prior) {
        prior = { query: 0, step: 0, actors: new Uint32Array(scene.playCapacity) };
        history.set(solid, prior);
      }
      if (prior.query === queryId) counts.sameQuery++;
      else if (prior.actors[actor] === stepId) counts.sameNpcAgain++;
      else if (prior.step === stepId) counts.otherNpc++;
      prior.query = queryId;
      prior.step = stepId;
      prior.actors[actor] = stepId;
      yield solid;
    }
  },
};
const url = 'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64');
const { RuntimeSession, loadLevelRuntime } = await import(url);
const { desc, diagnostics } = loadLevelRuntime(scene);
assert.deepEqual(diagnostics, []);
const crowdFields = [
  'agents',
  'moving',
  'candidateChecks',
  'velocityConstraints',
  'contactPairs',
  'blockedMoves',
  'residualOverlapPairs',
  'stuckAgents',
];
// 与 harbour-wall-route.mjs 相同，逐槽位按坐标原始字节对齐桌面样本。
function positionHash(t) {
  let hash = 2166136261;
  for (const axis of [t.posX, t.posZ]) {
    for (const byte of new Uint8Array(axis.buffer, axis.byteOffset, axis.byteLength))
      hash = Math.imul(hash ^ byte, 16777619);
  }
  return hash >>> 0;
}
const reports = values.browser.map((file) => JSON.parse(readFileSync(resolve(root, file), 'utf8')));
for (const report of reports) assert(['plaza', 'corner'].includes(report.route), '桌面报告缺少有效路线');
function run(route) {
  const r = new RuntimeSession({ desc, capacity: scene.playCapacity, seed: 1 });
  assert.equal(r.fixedStep, 1 / 30);
  const t = r.table,
    p = r.playerEntityId;
  t.health[p] = t.maxHp[p] = 100000;
  const matrices = corner.map((last) => projection.concat(route === 'corner' ? last : plaza));
  r.setReinforcementVisibility((...args) =>
    outside(matrices[Math.min(4, Math.max(0, Math.floor(r.tick / 36) - 1))], ...args),
  );
  const steps = [],
    waves = [],
    samples = [],
    state = sha();
  decisions = sha();
  const totals = Object.fromEntries(phases.map((k) => [k, empty()]));
  const crowd = Object.fromEntries(crowdFields.map((k) => [k, 0]));
  const [targetX, targetZ] = route === 'corner' ? [-43.35, -16.65] : [-60, 0];
  let start;
  for (let i = 0; i < end; i++) {
    if (i === 389) start = performance.now();
    assert.equal(r.tick, i);
    const moving = route === 'corner' && i < 170;
    r.setInput(moving ? 1 : 0, moving ? -1 : 0);
    tick = counters();
    const report = r.step();
    if (report.spawned) waves.push([i, report.spawned, t.posX[p], t.posZ[p]]);
    if (i === 0 || report.spawned || [390, 600, 1200, 1800, 2191, 2250].includes(r.tick)) {
      samples.push({
        tick: r.tick,
        x: t.posX[p],
        z: t.posZ[p],
        hp: t.health[p],
        npc: r.countNpc(),
        hash: positionHash(t),
      });
    }
    if (r.tick < 390) continue;
    assert.equal(r.countNpc(), 1000);
    assert(Math.hypot(t.posX[p] - targetX, t.posZ[p] - targetZ) < 0.01 && t.health[p] > 0);
    const snapshot = r.navigationSnapshot().crowd;
    const row = [r.tick, t.posX[p], t.posZ[p], t.health[p]];
    for (const k of crowdFields) {
      assert(Number.isFinite(snapshot[k]), k);
      crowd[k] += snapshot[k];
      row.push(snapshot[k]);
    }
    for (const phase of phases)
      for (const k of fields) {
        const n = tick[phase].counts[k];
        totals[phase][k] += n;
        row.push(n);
      }
    steps.push(row);
    for (const data of [t.posX, t.posZ, t.velX, t.velZ, t.health, t.behavior, t.generation]) state.update(data);
  }
  assert.deepEqual(
    waves.map((w) => w.slice(0, 2)),
    [36, 72, 108, 144, 180].map((i) => [i, 200]),
  );
  const instrumentedStepsPerSecond = (steps.length * 1000) / (performance.now() - start);
  const browser = reports
    .filter((report) => report.route === route)
    .map((report) => {
      assert.equal(report.passed, true);
      for (const sample of samples) {
        const actual = report.samples.find((s) => s.tick === sample.tick);
        for (const key of Object.keys(sample))
          assert.equal(actual?.[key], sample[key], route + ' ' + sample.tick + ' ' + key);
      }
      return {
        date: report.date,
        revision: report.revision,
        fps: report.cadence.fps,
        slowestWindowFps: report.cadence.slowestWindowFps,
      };
    });
  const result = {
    waves,
    samples,
    browser,
    instrumentedStepsPerSecond,
    crowd,
    totals,
    stateSha256: state.digest('hex'),
    directSha256: decisions.digest('hex'),
    stepsSha256: sha().update(JSON.stringify(steps)).digest('hex'),
    steps,
  };
  console.log(
    route,
    '无渲染，固定 30 Hz，含计数',
    instrumentedStepsPerSecond.toFixed(1),
    'steps/s，桌面 FPS',
    browser.length ? browser.map((b) => b.fps) : '未附报告',
  );
  console.log(JSON.stringify(totals.direct));
  return result;
}
const result = {
  revision,
  source: values.ref ? 'git' : 'worktree',
  scenePath,
  sceneSha256: sha().update(raw).digest('hex'),
  sourceSha256: sha()
    .update(JSON.stringify(Object.entries(hashes).sort()))
    .digest('hex'),
  seed: 1,
  first: 390,
  end,
  hz: 30,
  method: [
    '离线无渲染。instrumentedStepsPerSecond 含插桩、快照和校验，只描述计数吞吐。可重复传 --browser 桌面报告路径，核验同路线采样后附画布提交 FPS。',
    '正式 RuntimeSession，玩家生命与上限改为十万，无主动攻击。广场静止，墙角在步前 tick 0..169 输入 (1,-1)，随后静止。waves 首列为步前编号，samples 与 steps 用步后 tick。',
    '四类分别为近距直达、求解移动、接触修正、NPC 三维遮挡。前三类 reached 表示 move 成功且距目标小于 0.01 米，blocked 含失败和滑移未到达。遮挡以真实空返回为可达。',
    'visits 计循环实际读到的障碍含停用项，短路后的未访问项不计。按同一步、同类和障碍对象身份，重复依次分为同次查询再访、同 NPC 后续查询首访、其他 NPC 首访。sameEndpoints 为起终点及半径精确相同的后续查询。',
    'fallback 为候选退回整表，显式去穿透整表另记。ray 为三维遮挡中的实际遍历。计数仅覆盖四类调用。crowd 字段累加正式导航快照。',
    'stateSha256 覆盖统计窗逐步全槽位位置、速度、生命、行为和代数。directSha256 覆盖自出生起所有直达查询的角色、参数与到达判定。',
  ],
  columns: ['tick', 'x', 'z', 'hp', ...crowdFields, ...phases.flatMap((p) => fields.map((k) => p + '.' + k))],
  routes: { plaza: run('plaza'), corner: run('corner') },
};
const output = resolve(root, values.out);
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(result) + '\n');
