import { compareSubmitSpans, framePairMismatch } from './frame-profiler-model.mjs';
import { buildCallTree, frameFunctionRanking, frameGpuRanking, gpuPassDifferences, lowerBound, profileFunctionKey, profileWindow,
  rangeStats, rankingDifferences, sampleWindow, timingPath, timingWindow } from './frame-profiler-analysis.mjs';
import { attachCpuAnalysis } from './frame-profiler-cpu-view.mjs';
import { attachFrameRankings, attachRankingSort, orderRankingRows, settlementPhaseLabel } from './frame-profiler-ranking-view.mjs';
import { attachSingleFrameRankings } from './frame-profiler-single-view.mjs';
import { attachGpuDebugger } from './frame-profiler-gpu-view.mjs';
import { attachFrameTraceView } from './frame-profiler-trace-view.mjs';
import { attachAllocationView } from './frame-profiler-allocation-view.mjs';
import { selectAllocationWindows } from './frame-profiler-allocation-model.mjs';

/** Entire viewer is plain local HTML: no server, dependencies, uploads, or fetch. */
function frameProfilerViewer() {
  const data = JSON.parse(document.querySelector('#capture-data').textContent);
  const hasTrace = data.options?.trace || data.sections.some(section => section.trace);
  const id = s => document.getElementById(s);
  const make = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (text !== undefined && text !== null) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  };
  const ms = n => Number.isFinite(n) ? n.toFixed(3) : '—';
  const signed = n => Number.isFinite(n) ? (n > 0 ? '+' : '') + ms(n) : '—';
  const loc = f => f?.url ? f.url.replace(/^https?:\/\/[^/]+/, '') + ':' + (f.line ?? '?') + ':' + (f.column ?? '?') + (f.mapped ? '' : ' [生成位置]') : '无源码位置';
  const moves = { first: '潮刃', second: '回潮', finisher: '碎闸', ultimate: '雷暴过载' };
  const skillName = cast => (moves[cast.move] ?? cast.move) + ' #' + cast.sequence;
  const move = frame => frame.cast ? skillName(frame.cast) + '（结算 tick ' + frame.cast.tick + '）' : '—';
  const pendingSkill = frame => {
    const cast = frame.pendingCast;
    if (!cast) return '—';
    if (frame.skill?.phase === 'recovery') return skillName(cast) + ' · 结算后 ' + frame.skill.offset + ' tick';
    if (frame.skill?.phase === 'windup') return skillName(cast) + ' · 距计划结算 ' + -frame.skill.offset + ' tick';
    if (frame.skill?.phase === 'impact-due') return skillName(cast) + ' · 已到计划 tick ' + cast.impactTick + '，尚未结算';
    return skillName(cast) + ' · 计划结算 tick ' + (cast.impactTick ?? '—');
  };
  const signal = frame => [frame.canvasGpuSubmissions ? '画布已提交' : '未证实画布提交', frame.focused && frame.visible ? '前台' : '失焦／隐藏', frame.variant].join(' · ');
  const count = frame => frame.passes.reduce((n, p) => n + p.events.filter(e => e.count !== undefined).length, 0);
  const ns = 'http://www.w3.org/2000/svg', graph = id('timeline');
  let section = 0, selected = 0;
  const comparison = { a: null, b: null };
  const current = () => data.sections[section];
  const cachedSections = new WeakMap();
  let drawnSection, drawnFilter, drawCursors;
  const button = (text, fn) => { const el = make('button', text); el.addEventListener('click', fn); return el; };
  function table(headers, rows) {
    const tbl = make('table'), thead = tbl.createTHead(), row = thead.insertRow();
    for (const val of headers) row.append(make('th', val));
    const body = tbl.createTBody();
    for (const line of rows) {
      const entry = body.insertRow();
      for (const val of line) {
        const cell = entry.insertCell();
        if (val instanceof Node) cell.append(val); else cell.textContent = val ?? '—';
      }
    }
    return tbl;
  }
  function metric(label, text, tone) {
    const node = make('div', null, 'metric'); node.append(make('small', label), make('strong', text, tone)); return node;
  }
  id('intro').textContent = data.scene + ' · ' + (data.revision ?? '版本未知').slice(0, 12) + ' · ' + data.recordedAt + ' · ' + (data.hardware?.info?.description || data.hardware?.info?.vendor || 'GPU 未知');
  id('raw-capture').href = data.rawLink;
  const warnings = [];
  const runtimeErrors = (data.consoleErrors?.length ?? 0) + (data.exceptions?.length ?? 0);
  if (runtimeErrors) warnings.push('浏览器报告 ' + runtimeErrors + ' 条错误或异常。');
  if (!data.hardware?.timestampQuery) warnings.push('实际 GPU 没有开启 timestamp-query；GPU 时长不可用。');
  if (data.stop?.state !== 'stopped' || data.stop?.pending !== 0 || data.closeError) warnings.push('测试 Play 或窗口清理回执缺失。');
  id('runtime-warning').textContent = warnings.length ? warnings.join(' ') + ' 详见原始记录。' : '';
  function selectSection(index) {
    section = index; comparison.a = comparison.b = null;
    const { frames, droppedGpu } = current();
    if (!cachedSections.has(current())) cachedSections.set(current(), new Map(frames.map((frame, i) => [frame.frameId, i])));
    selected = frames.reduce((best, frame, i) =>
      (frame.submitSpan?.totalMs ?? -1) > (frames[best]?.submitSpan?.totalMs ?? -1) ? i : best, 0);
    id('status').textContent = frames.length + ' 个回调 · ' + frames.filter(frame => frame.canvasGpuSubmissions).length + ' 个主画布提交帧 · ' +
      frames.filter(frame => frame.submitSpan?.segments).length + ' 个可分解的提交间隔 · ' + frames.filter(frame => Number.isFinite(frame.gpuMs)).length +
      ' 个有 GPU 时间的帧 · ' + (droppedGpu ?? '—') + ' 次缺少空闲／可用 GPU 查询槽。';
  }
  data.sections.forEach((s, index) => id('sections').append(button(index ? '目标 GPU 对照' : '正常场景', () => {
    selectSection(index);
    id('cast-filter').value = 'all'; render();
  })));
  id('ab').replaceChildren(make('p', data.ab ? '目标键：' + data.ab.target + '。命中 ' + data.ab.hitFrames + ' 帧、未命中 ' + data.ab.missedFrames + ' 帧、跳过 ' + data.ab.skippedDraws + ' 条绘制命令、有 ' + data.ab.incompatible + ' 项因缺时间戳、形状／焦点变化等不可比。' : '当前是正常录制。点某一条绘制记录可复制目标命令，运行后这里显示 ABBA 实测。'));
  if (data.ab) {
    const a = document.createElement('a'); a.href = './gpu-target.json'; a.textContent = '下载 GPU A/B 原始配对'; id('ab').append(a);
    const verdict = { insufficient: '可比样本不足', 'overlaps-zero': '实测噪声跨过零', observed: '此段观察到差值' };
    if (!data.ab.passes.length) id('ab').append(make('p', '没有可比配对。尝试复现可见目标、保持画面稳定并增加录制时间。'));
    else id('ab').append(table(['Pass', '配对数 AB/BA', '有目标 P50', '无目标 P50', 'A−B P50', '差值 P10 / P90', '判读'], data.ab.passes.map(p => [p.pass, p.ab + ' / ' + p.ba, ms(p.aP50), ms(p.bP50), ms(p.median), ms(p.p10) + ' / ' + ms(p.p90), verdict[p.verdict]])));
  }
  function choose(index) {
    selected = Math.max(0, Math.min(current().frames.length - 1, index));
    render();
  }
  function timeline(frames) {
    const filter = id('cast-filter').value;
    if (drawnSection === current() && drawnFilter === filter && drawCursors) { drawCursors(); return; }
    drawnSection = current(); drawnFilter = filter; drawCursors = null;
    graph.replaceChildren();
    if (!frames.length) return;
    const size = width => Math.max(1, width), width = 1200, height = 164;
    const max = Math.max(17, ...frames.map(f => Math.max(f.submitSpan?.totalMs ?? 0, f.cpuMs ?? 0, f.gpuMs ?? 0)));
    const append = (name, attrs, title) => {
      const node = document.createElementNS(ns, name);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      if (title) { const t = document.createElementNS(ns, 'title'); t.textContent = title; node.append(t); }
      graph.append(node);
      return node;
    };
    const xAt = i => width * i / frames.length, yAt = value => height - (value ?? 0) / max * (height - 12);
    append('line', { x1: 0, x2: width, y1: yAt(16.667), y2: yAt(16.667), class: 'reference' });
    frames.forEach((frame, i) => {
      const x = xAt(i), w = size(xAt(i + 1) - x);
      const hintedMoves = [frame.pendingCast?.move, ...(frame.submitSpan?.settlements ?? []).map(cast => cast.move)].filter(Boolean);
      const dim = filter !== 'all' && (filter === 'no-cast' ? hintedMoves.length > 0 : !hintedMoves.includes(filter));
      const title = '#' + frame.frameId + ' · 提交间隔 ' + ms(frame.submitSpan?.totalMs) + ' ms · CPU ' + ms(frame.cpuMs) + ' ms · GPU ' + ms(frame.gpuMs) + ' ms · 当前技能 ' + pendingSkill(frame);
      append('rect', { x, y: 0, width: w, height, class: 'hoverarea' }, title);
      for (const [value, cls, offset] of [[frame.submitSpan?.totalMs, 'interval', 0], [frame.cpuMs, 'cpu', .24], [frame.gpuMs, 'gpu', .54]]) {
        const y = yAt(value);
        append('rect', { x: x + w * offset, y, width: size(w * .26), height: height - y, class: cls + (dim ? ' dim' : ''), 'pointer-events': 'none' });
      }
      if (frame.settlements?.length && !dim) append('circle', { cx: x, cy: 8, r: 3, class: 'cast', 'pointer-events': 'none' });
    });
    const overlay = cls => append('line', { y1: 0, y2: height, class: cls, 'pointer-events': 'none' });
    const aLine = overlay('compare'), bLine = overlay('compare compare-b'), selectedLine = overlay('cursor');
    drawCursors = () => {
      for (const [line, index] of [[aLine, comparison.a], [bLine, comparison.b], [selectedLine, selected]]) {
        line.style.display = index === null ? 'none' : '';
        line.setAttribute('x1', xAt(index)); line.setAttribute('x2', xAt(index));
      }
    };
    drawCursors();
    graph.onclick = event => { const r = graph.getBoundingClientRect(); choose(Math.floor(frames.length * (event.clientX - r.left) / r.width)); };
    id('scale').textContent = '时间轴从左到右按帧编号；虚线是 16.667 ms 参考线。纵轴上限 ' + ms(max) + ' ms。';
  }
  const targetCommand = key => {
    const q = text => "'" + String(text).replaceAll("'", "''") + "'";
    const opts = data.options ?? {};
    const sameEnvironment = [opts.url && ' --url ' + q(opts.url), opts.port && ' --port ' + opts.port,
      opts.chrome && ' --chrome ' + q(opts.chrome), opts.position !== '1920,80' && opts.position && ' --window-position ' + q(opts.position)].filter(Boolean).join('');
    const command = 'pnpm run verify:frame-profiler -- --scene ' + q(data.scene) + ' --seconds ' + data.seconds +
      (data.manual ? ' --manual' : '') + (opts.deep ? ' --deep' : '') + sameEnvironment + ' --target ' + q(key);
    const field = make('textarea'); field.readOnly = true; field.rows = 2; field.value = command;
    const node = make('div');
    node.append(make('p', '使用此稳定键运行目标绘制 ABBA。瞬态网格再次出现前可能未命中。'), field,
      button('选中命令', () => { field.focus(); field.select(); }));
    return node;
  };
  const analysis = attachCpuAnalysis({ id, make, table, button, ms, loc, choose });
  const debuggerView = attachGpuDebugger({ id, make, table, button, ms, targetCommand, showScope: analysis.showScope });
  const single = attachSingleFrameRankings({ id, make, button, table, ms, signed, loc, showPass: debuggerView.showPass });
  const rankings = attachFrameRankings({ id, make, button, ms, loc, choose, skillName, pendingSkill, cpuRanking: single.cpuRanking });
  const traceView = attachFrameTraceView({ id, make, table, button, ms, choose });
  const allocationView = attachAllocationView({ id, make, table, button, ms, loc, choose });
  function stackEvidence(segment, baseline) {
    const evidence = make('div');
    const coverage = row => row.samples + ' 点，约 ' + ms(row.estimateMs) + ' ms，采样空洞 ' + ms(row.unsampledMs) +
      ' ms，最长采样间距 ' + ms(row.longestSampleGapMs) + ' ms';
    evidence.append(make('small', coverage(segment) + (baseline ? ' ／ 对照 ' + coverage(baseline) : '')));
    if (!segment.samples || baseline && !baseline.samples) {
      evidence.append(make('small', '样点不足，无法比较栈。'));
      if (!segment.samples) return evidence;
    }
    const comparable = baseline?.samples && segment.samples;
    const old = new Map(baseline?.stacks.map(row => [row.leaf, row.estimateMs]));
    const stacks = segment.stacks.map(row => ({ ...row, value: comparable ? row.estimateMs - (old.get(row.leaf) ?? 0) : row.estimateMs }))
      .filter(row => row.value > 0).sort((a, b) => b.value - a.value).slice(0, 3);
    if (!stacks.length && comparable) evidence.append(make('small', '没有观察到增加的采样栈。'));
    const { locations, stackLocations } = current();
    for (const row of stacks) {
      const leaf = locations[row.leaf];
      const detail = make('details');
      detail.append(make('summary', (comparable ? 'Δ ≈ ' + signed(row.value) : '所选 ≈ ' + ms(row.value)) + ' ms · ' +
        (leaf?.name ?? '?') + ' · ' + loc(leaf)));
      const list = make('ol');
      for (const node of stackLocations[row.leaf] ?? []) {
        const f = locations[node];
        list.append(make('li', (f?.name ?? '?') + ' · ' + loc(f)));
      }
      detail.append(list); evidence.append(detail);
    }
    return evidence;
  }
  function settlementEvidence(frame) {
    const events = frame.submitSpan?.settlements ?? [];
    if (!events.length) return '区间内没有观察到新结算';
    return events.map(cast => settlementPhaseLabel(cast.phase, true) + ' · ' + skillName(cast) + ' · tick ' + cast.tick +
      ' · 命中 ' + (cast.hits ?? '—') + ' · 击杀 ' + (cast.kills ?? '—')).join('；');
  }
  function submission(f, d) {
    const result = id('submission'), span = f.submitSpan;
    result.replaceChildren();
    if (d) {
      const mismatch = framePairMismatch(f, d);
      const facts = frame => frame.dynamicInstances === undefined ? '负载未记录' :
        frame.dynamicInstances + ' 动态实例 / ' + (frame.drawDispatchCount ?? '—') + ' 绘制或调度';
      result.append(make('p', (mismatch.length ? '当前固定对照有差异。' + mismatch.join('、') + '。' :
        '招式、阶段、相对结算 tick 和观测负载匹配。') + ' 所选 ' + facts(f) + '，固定 ' + facts(d) + '。'));
    }
    if (!span?.segments) {
      result.append(make('p', '提交间隔不可分解。' + (span?.reason ?? '没有采集分段时间戳') + '。', 'warning'));
      return;
    }
    const diff = d && compareSubmitSpans(f, d);
    if (d && !diff) result.append(make('p', '固定帧没有完整提交区间。' + (d.submitSpan?.reason ?? '时间戳缺失') + '。', 'warning'));
    if (diff) {
      const gains = diff.segments.filter(row => row.deltaMs > .0005).sort((a, b) => b.deltaMs - a.deltaMs).slice(0, 3);
      result.append(make('h3', '#' + f.frameId + ' 减 #' + d.frameId + ' · 提交间隔 ' + signed(diff.totalMs) + ' ms'),
        make('p', gains.length ? '主要增加项　' + gains.map(row => row.segment.label + ' ' + signed(row.deltaMs) + ' ms').join(' · ') :
          '各分段没有超过显示精度的增加。'));
    }
    result.append(make('p', '相邻原生 submit 返回 #' + span.previousFrameId + ' → #' + f.frameId + '，共 ' + ms(span.totalMs) + ' ms。六段依次相接，差值含增加和减少。'));
    const rows = span.segments.map((segment, i) => {
      const old = diff?.segments[i];
      return [segment.label, ms(segment.ms), ...(diff ? [ms(old.baseline.ms), signed(old.deltaMs)] : []), stackEvidence(segment, old?.baseline)];
    });
    result.append(table(['分段', '所选 ms', ...(diff ? ['固定 ms', 'Δ ms'] : []), '主线程采样线索（估算）'], rows));
    result.append(make('p', '所选区间技能结算　' + settlementEvidence(f)));
    if (diff) result.append(make('p', '固定区间技能结算　' + settlementEvidence(d)));
    result.append(make('p', '回调间空档包含浏览器调度等未知因素。每个样点的估计权重上限为请求间隔，空洞表示未分配到样点的时间。GPU Pass 为异步证据，单独显示。', 'hint'));
  }
  function compareOtherSignals(f, d) {
    const out = id('difference');
    out.replaceChildren();
    if (!d) return;
    const delta = (x, y) => Number.isFinite(x) && Number.isFinite(y) ? signed(x - y) : '—';
    out.append(make('h3', '回调观测 · B−A'),
      table(['指标', 'B', 'A', 'B−A'], [
        ['rAF 时间戳差 ms', ms(f.intervalMs), ms(d.intervalMs), delta(f.intervalMs, d.intervalMs)],
        ['CPU 回调墙钟 ms', ms(f.cpuMs), ms(d.cpuMs), delta(f.cpuMs, d.cpuMs)],
        ['CPU 回调样点', f.cpuSamples, d.cpuSamples, f.cpuSamples - d.cpuSamples],
        ['GPU 已测合计 ms', ms(f.gpuMs), ms(d.gpuMs), '按上方可比 Pass 读差值'],
        ['GPU 绘制／调度条数', count(f), count(d), count(f) - count(d)],
      ]));
  }
  function crowdEvidence(selected, pinned) {
    const out = id('crowd-evidence'), { crowdDiagnostics, tracks } = current();
    out.replaceChildren();
    if (!crowdDiagnostics) return;
    const spans = tracks[0].timing?.spans;
    const choice = value => value == null ? '—' : value ? '是' : '否';
    out.append(make('h3', 'Deep · 避让与提交时序'));
    for (const frame of [selected, pinned].filter(Boolean)) {
      const submit = frame.canvasSubmitWindows?.length === 1 ? frame.canvasSubmitWindows[0] : null;
      const relative = time => Number.isFinite(time) ? ms(time - frame.callbackStart) : '—';
      const updates = frame.playUpdates ?? [], solves = frame.crowdSolves ?? [];
      out.append(make('p', '#' + frame.frameId + ' · 主画布 submit ' + relative(submit?.start) + '–' + relative(submit?.end) +
        ' ms · 渲染 tick ' + (frame.renderTick ?? '—') + ' · solve ' + (crowdDiagnostics.solverProbe ? solves.length + ' 次' : '未挂钩')));
      if (updates.length) out.append(table(['update 时段 ms¹', '相对 submit', '更新前后 tick', '步数返回值', 'dt ms / 时间倍率', 'arena.auto', '移动 / 开火'],
        updates.map(row => {
          const span = spans?.[row.spanId];
          const order = !submit || !span ? '—' : span[3] <= submit.start ? '提交前' : span[2] >= submit.end ? '提交后' : '重叠';
          return [relative(span?.[2]) + '–' + relative(span?.[3]), order, (row.tick ?? '—') + ' → ' + (row.tickAfter ?? '—'),
            row.steps, ms(row.dtSec * 1000) + ' / ' + (row.scale ?? '—'), choice(row.arenaAuto),
            (row.move?.map(ms).join(', ') ?? '—') + ' / ' + choice(row.firing)];
        })));
      if (solves.length) out.append(table(['tick', 'solve ms', 'agents', 'moving', '候选检查', '速度约束', '不可行速度', '接触对', '受阻移动', '残余重叠对 / 最大穿透 m', '停滞'],
        solves.map(row => {
          const span = spans?.[row.spanId], m = row.metrics;
          return [row.tick, span ? ms(span[3] - span[2]) : '—', m.agents, m.moving, m.candidateChecks, m.velocityConstraints, m.infeasibleVelocities,
            m.contactPairs, m.blockedMoves, m.residualOverlapPairs + ' / ' + ms(m.maxPenetrationM), m.stuckAgents];
        })));
      const run = updates[0]?.runId ?? frame.renderRunId;
      const change = crowdDiagnostics.transitions.findLast(row => row.runId === run && row.at <= frame.callbackEnd);
      if (change) out.append(make('p', '本代最近自动模式切换 · tick ' + change.tick + ' · ' + change.method + ' · ' +
        choice(change.arenaAuto) + ' → ' + choice(change.arenaAutoAfter) + ' · 录制时钟 ' + ms(change.at) + ' ms · ' +
        (change.input ? [change.input.type, change.input.code || change.input.pointer].filter(Boolean).join(' ') +
          ' · 受信任事件 ' + choice(change.input.trusted) : '无同步 DOM 事件' + (change.heldMovement.length ? ' · 当时记录的方向键 ' + change.heldMovement.map(key => key.code).join(', ') : ''))));
    }
    out.append(make('p', '¹ 相对各自 rAF 回调开始。指标取自每次已完成 solve，同一 NPC 数量仍可能有不同求解工作。完整更新条件和接管事件见原始记录。', 'hint'));
  }
  function render() {
    const { frames } = current();
    id('frame-index').max = Math.max(0, frames.length - 1); id('frame-index').value = selected;
    id('sections').querySelectorAll('button').forEach((el, i) => el.setAttribute('aria-pressed', i === section ? 'true' : 'false'));
    timeline(frames);
    const f = frames[selected];
    allocationView.update(current(), f);
    const a = frames[comparison.a], b = frames[comparison.b];
    if (id('frame-picker').open) rankings.update(current(), selected, comparison);
    single.update(current(), f, a, b);
    id('frame-jump').value = f?.frameId ?? '';
    id('frame-jump-error').textContent = '';
    id('previous').disabled = selected <= 0;
    id('next').disabled = selected >= frames.length - 1;
    id('set-frame-a').disabled = !f || comparison.a === selected || comparison.b === selected;
    id('set-frame-b').disabled = !f || comparison.b === selected || comparison.a === selected;
    id('exit-frame-compare').hidden = !a && !b;
    const endpoints = id('frame-endpoints');
    endpoints.replaceChildren();
    if (a || b) {
      endpoints.append(a ? button('A #' + a.frameId, () => choose(comparison.a)) : make('small', '选择 A 帧'),
        b ? button('B #' + b.frameId, () => choose(comparison.b)) : make('small', '选择另一帧作为 B'));
    }
    const activity = [];
    if (f?.pendingCast) activity.push('编码时 · ' + pendingSkill(f));
    for (const event of f?.settlements ?? []) activity.push('实际结算 · ' + skillName(event) + ' · tick ' + event.tick +
      ' · ' + settlementPhaseLabel(event.phase));
    id('single-frame-activity').textContent = activity.join('　｜　');
    for (const key of ['frame-details', 'cpu-drilldown', 'range-section', 'gpu-drilldown']) id(key).hidden = !f;
    if (!f) { traceView.update(current(), null, null, hasTrace); return; }
    id('frame-title').textContent = '帧 #' + f.frameId + ' · ' + signal(f);
    id('metrics').replaceChildren(metric('主画布提交间隔 ms', ms(f.submitSpan?.totalMs), 'a'), metric('rAF 时间戳差 ms', ms(f.intervalMs)), metric('CPU 回调墙钟 ms', ms(f.cpuMs), 'b'),
      metric('GPU 主命令编码器已测 Pass 合计 ms', ms(f.gpuMs), 'c'), metric('主线程 CPU 样点', f.cpuSamples),
      metric('编码 tick → 回调结束 tick', (f.renderTick ?? '—') + ' → ' + (f.actualTick ?? '—')), metric('编码时正在施放', pendingSkill(f)),
      metric('编码时最近一次结算', move(f)), metric('画布分辨率', f.raster?.join(' × ') ?? '—'));
    const long = f.submitSpan?.longFrames ?? f.longFrames;
    id('neighbours').replaceChildren(make('p', long.length ? '交叠的浏览器长任务／长动画帧（浏览器观测）' : '没有交叠的浏览器长任务／长动画帧记录。'));
    if (long.length) id('neighbours').append(make('pre', JSON.stringify(long, null, 2)));
    const d = f === b ? a : null;
    submission(f, d); compareOtherSignals(f, d); crowdEvidence(f, d);
    traceView.update(current(), f, d, hasTrace);
    analysis.update(current(), f, d); debuggerView.update(f, current().tracks[0].timing);
  }
  id('previous').onclick = () => choose(selected - 1); id('next').onclick = () => choose(selected + 1);
  id('set-frame-a').onclick = () => { comparison.a = selected; render(); };
  id('set-frame-b').onclick = () => { comparison.b = selected; render(); };
  id('exit-frame-compare').onclick = () => { comparison.a = comparison.b = null; render(); };
  id('frame-picker').ontoggle = () => { if (id('frame-picker').open) rankings.update(current(), selected, comparison); };
  id('frame-jump-form').onsubmit = event => {
    event.preventDefault();
    const target = cachedSections.get(current()).get(id('frame-jump').valueAsNumber);
    if (target === undefined) { id('frame-jump-error').textContent = '本段没有该帧。'; return; }
    choose(target);
  };
  id('frame-index').oninput = event => choose(Number(event.target.value));
  id('cast-filter').onchange = () => timeline(current().frames);
  selectSection(0); render();
}

export function renderFrameProfiler(data, joined, ab, rawLink = './capture.json') {
  const embedded = JSON.stringify({ scene: data.scene, revision: data.revision, recordedAt: data.recordedAt,
    hardware: data.hardware, rawLink, seconds: data.seconds, manual: data.manual, options: data.options, consoleErrors: data.consoleErrors, exceptions: data.exceptions,
    stop: data.stop, closeError: data.closeError, ab,
    sections: joined.map((section, i) => ({
      ...section, frames: section.frames?.map(({ functions, stacks, ...frame }) => ({
        ...frame, functions: functions?.map(({ id, selfMs, totalMs }) => ({ id, selfMs, totalMs })),
      })),
      droppedGpu: data.sections[i].page.droppedGpu,
    })) }).replace(/</g, '\\u003c');
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Aether 帧分析器</title><style>' + styles + '</style><body>' + content + '<script type="application/json" id="capture-data">' + embedded +
    '</script><script>(() => {\n' + [framePairMismatch, compareSubmitSpans, buildCallTree, frameFunctionRanking, frameGpuRanking, gpuPassDifferences,
      lowerBound, profileFunctionKey, profileWindow, rangeStats, rankingDifferences, sampleWindow, timingPath, timingWindow,
      attachFrameRankings, attachRankingSort, orderRankingRows, settlementPhaseLabel, attachSingleFrameRankings,
      attachCpuAnalysis, attachGpuDebugger, attachFrameTraceView, attachAllocationView, selectAllocationWindows].map(fn => fn.toString()).join('\n') +
    '\n(' + frameProfilerViewer.toString() + ')();\n})()</script></body></html>';
}

const styles = `
:root{color-scheme:dark;--bg:#10151f;--card:#192230;--ink:#e7edf6;--muted:#a8b8cc;--edge:#33465d;--cpu:#58d6ff;--gpu:#90eea6;--gap:#f2a160;--cast:#f2a5ff}*{box-sizing:border-box}body{margin:auto;max-width:1580px;padding:25px;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,sans-serif}header{padding-bottom:12px;border-bottom:1px solid var(--edge)}main{display:grid;gap:18px}section{background:var(--card);border:1px solid var(--edge);border-radius:12px;padding:16px;min-width:0}h1,h2,h3,p{margin:0 0 9px}h1{font-size:32px;letter-spacing:.02em}.eyebrow{font-size:12px;letter-spacing:.17em;color:var(--cpu)}p,small{color:var(--muted)}a{color:var(--cpu)}button,input,select,textarea{font:inherit;color:var(--ink);background:#26384c;border:1px solid #536d89;border-radius:6px;padding:4px 8px}button{cursor:pointer}button:hover,button[aria-pressed=true]{background:#385774}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--cpu);outline-offset:1px}.toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0}.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(166px,1fr));gap:8px;margin:12px 0}.metric{padding:9px;background:var(--bg);border-radius:6px}.metric strong,.metric small{display:block;overflow-wrap:anywhere}.metric strong{font-size:19px}.a{color:var(--gap)}.b{color:var(--cpu)}.c{color:var(--gpu)}.warning{color:var(--gap)}.cast{color:var(--cast);fill:var(--cast)}svg{display:block;width:100%;height:164px;background:var(--bg);border-radius:6px;cursor:crosshair}.interval{fill:var(--gap)}.cpu{fill:var(--cpu)}.gpu{fill:var(--gpu)}.cursor,.compare,.reference{stroke:#e7edf6;stroke-width:2}.compare{stroke:var(--cast)}.reference{stroke-dasharray:6 6;stroke:#58718b;stroke-width:1}.hoverarea{fill:transparent}.hoverarea:hover{fill:#ffffff15}.dim{opacity:.21}table{width:100%;border-collapse:collapse;font:13px/1.4 system-ui,sans-serif;overflow-wrap:anywhere}td,th{padding:6px 8px;border-bottom:1px solid var(--edge);text-align:left;vertical-align:top}th{color:var(--muted);position:sticky;top:0;background:var(--card)}td button{font-size:13px;text-align:left;overflow-wrap:anywhere}tr:hover td{background:#ffffff05}.scroll{overflow:auto;max-height:450px}.details-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.details-grid>div{min-width:0}details{border-left:2px solid var(--edge);padding:2px 8px;margin:5px 0}summary{cursor:pointer}ol li{overflow-wrap:anywhere}code,pre,textarea{font-family:ui-monospace,monospace}pre{overflow:auto;max-height:260px;background:var(--bg);padding:9px;border-radius:6px}textarea{display:block;width:100%;margin:6px 0}.hint{font-size:13px}.chain-line{display:inline-flex;align-items:baseline;gap:8px;flex-wrap:wrap;font-size:13px}.chain-line button{font-size:13px}.chain-leaf{padding:2px 8px;margin:3px 0}.sparkline{width:132px;height:31px;cursor:default}.sparkline path{fill:none;stroke:var(--cpu);stroke-width:1.4}.sparkline circle{fill:var(--gap)}input[type=number]{width:78px}input[type=range]{flex:1;min-width:130px} @media(max-width:900px){.details-grid{grid-template-columns:1fr}body{padding:12px}}
.cpu-thread-label{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;white-space:nowrap}
.cpu-thread-label select{min-width:0}
.rank-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}
.frame-jump,.frame-endpoints{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.frame-skill:empty,.frame-endpoints:empty{display:none}
.frame-skill{color:var(--cast)}
.compare-b{stroke:var(--gpu);stroke-dasharray:3 3}
.cpu-ranking-controls{margin:6px 0 7px;font-size:12px}
.cpu-ranking-controls select{padding:2px 5px}
.frame-picker{margin:0;padding:10px 16px;border:1px solid var(--edge);border-radius:8px;background:var(--card)}
.frame-picker summary{font-size:15px;font-weight:650}
.frame-picker[open] summary{margin-bottom:9px}
.rank-panel{min-width:0}
.rank-panel h2{font-size:20px;margin:0}
.rank-note{margin:5px 0 10px;font-size:12px}
.rank-toolbar{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px 12px;margin:0 0 8px}
.rank-tools,.rank-check{display:flex;align-items:center;gap:7px;font-size:12px}
.rank-check input{accent-color:var(--cpu);margin:0}
.rank-tools button{padding:2px 7px}
.rank-tools button:disabled{opacity:.45;cursor:default}
.rank-shell{overflow:auto;border:1px solid var(--edge);border-radius:8px;background:var(--bg)}
.rank-functions{max-height:395px}
.rank-table{font-size:12px;line-height:1.4}
.rank-frame{min-width:704px;table-layout:fixed}
.rank-frame col:nth-child(1){width:7%}.rank-frame col:nth-child(2){width:11%}.rank-frame col:nth-child(3){width:9%}.rank-frame col:nth-child(4){width:8%}
.rank-frame col:nth-child(5){width:22%}.rank-frame col:nth-child(6){width:23%}.rank-frame col:nth-child(n+7){width:10%}
.rank-function,.rank-gpu-table{min-width:320px;table-layout:fixed}
.rank-table th,.rank-table td{padding:5px 7px;vertical-align:middle}
.rank-table tr:last-child td{border-bottom:0}
.rank-table th{background:#202e41;z-index:1}
.rank-table th button{padding:0;font-size:inherit;font-weight:650;background:transparent;border:0;text-align:inherit;white-space:nowrap}
.rank-table th button::after{content:'↕';margin-left:4px;color:var(--muted);font-weight:400}
.rank-table th[aria-sort] button,.rank-table th button:hover{color:var(--cpu)}
.rank-table th[aria-sort=descending] button::after{content:'↓';color:inherit}
.rank-table th[aria-sort=ascending] button::after{content:'↑';color:inherit}
.rank-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.rank-table tbody tr:nth-child(even) td{background:#131c29}
.rank-table tbody tr:hover td{background:#1c2a3d}
.rank-table tbody tr.rank-selected td{background:#1d354a}
.rank-selected td:first-child{box-shadow:inset 2px 0 var(--cpu)}
.rank-frame button[data-frame]{padding:1px 3px;background:transparent;border-color:transparent;font-variant-numeric:tabular-nums;color:var(--cpu);font-weight:700}
.rank-frame button[data-frame]:hover{border-color:var(--edge)}
.rank-pin{display:block;font-size:10px;color:var(--cast);margin-left:3px}
.rank-pin[hidden],.rank-function[hidden],.rank-gpu-table[hidden]{display:none}
.rank-hotspot strong,.rank-context{display:block}
.rank-hotspot small{color:var(--cpu)}
.rank-time-value{display:flex;justify-content:space-between;gap:3px}
.rank-time-value span{color:var(--muted)}
.rank-total{color:#c9d7ec}
.rank-self{color:var(--cpu)}
.rank-gpu{color:var(--gpu)}
.rank-pass-link{padding:0;border:0;background:transparent;color:var(--gpu);font-size:inherit;text-decoration:underline;text-underline-offset:2px}
.rank-meter{margin-top:3px;height:3px;border-radius:3px;background:#304056;overflow:hidden}
.rank-meter span{display:block;height:100%;background:currentColor}
@media(min-width:900px){.rank-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.rank-panel+.rank-panel{border-left:1px solid var(--edge);padding-left:16px}}
@media(max-width:560px){
  .rank-frame{min-width:602px}
  .rank-frame col:nth-child(1){width:43px}.rank-frame col:nth-child(2){width:66px}.rank-frame col:nth-child(3),.rank-frame col:nth-child(4){width:46px}
  .rank-frame col:nth-child(5){width:129px}.rank-frame col:nth-child(6){width:129px}.rank-frame col:nth-child(n+7){width:71px}
  .rank-frame th,.rank-frame td{padding-right:5px;padding-left:5px}
}
`;

const content = `
<header><div class="eyebrow">AETHER / PLAY FRAME CAPTURE</div><h1>Aether 帧分析器</h1><p id="intro"></p><p id="runtime-warning" class="warning"></p><p><a id="raw-capture" href="./capture.json" download>原始录制 capture.json</a></p></header>
<main><section aria-labelledby="timeline-title">
  <h2 id="timeline-title">时间线</h2><div id="sections" class="toolbar"></div>
  <p><span class="a">■ 主画布提交间隔</span>　<span class="b">■ CPU 回调墙钟</span>　<span class="c">■ GPU Pass 合计</span>　<span class="cast">● 实际结算</span></p>
  <svg id="timeline" viewBox="0 0 1200 164" preserveAspectRatio="none" aria-label="帧时间线"></svg>
  <div class="toolbar"><button id="previous">上一帧</button><input id="frame-index" type="range" min="0" aria-label="帧索引"><button id="next">下一帧</button>
    <form id="frame-jump-form" class="frame-jump"><label for="frame-jump">帧号</label><input id="frame-jump" type="number" step="1" required><button>跳转</button><span id="frame-jump-error" class="warning" role="status"></span></form>
    <label for="cast-filter">技能高亮</label><select id="cast-filter"><option value="all">全部</option><option value="first">潮刃</option><option value="second">回潮</option><option value="finisher">碎闸</option><option value="ultimate">雷暴过载</option><option value="no-cast">无当前技能或区间新结算</option></select>
  </div><div id="gc-frames" class="toolbar frame-skill"></div><p id="scale" class="hint"></p><p id="status" class="hint"></p>
</section>
<section aria-labelledby="single-frame-title">
  <h2 id="single-frame-title">当前帧 · 耗时排行</h2>
  <p id="single-frame-activity" class="hint frame-skill"></p>
  <div class="toolbar"><button id="set-frame-a">当前帧设为 A</button><button id="set-frame-b">当前帧设为 B</button>
    <span id="frame-endpoints" class="frame-endpoints" aria-live="polite"></span><button id="exit-frame-compare" hidden>退出对照</button></div>
  <div class="rank-grid">
  <div class="rank-panel"><h3 id="function-title">CPU · 函数耗时</h3>
    <div class="toolbar cpu-ranking-controls"><label class="cpu-thread-label">线程 <select id="cpu-ranking-thread"></select></label>
      <label>证据 <select id="cpu-ranking-source"><option value="auto">自动</option><option value="timing">同步探针</option><option value="sample">CDP 采样</option></select></label></div>
    <p id="function-evidence" class="rank-note" aria-live="polite"></p>
    <div class="rank-shell rank-functions" tabindex="0" role="region" aria-labelledby="function-title">
      <table id="function-ranking" class="rank-table rank-function" aria-labelledby="function-title" aria-describedby="function-evidence" hidden>
        <colgroup><col style="width:32%"><col style="width:11%"><col style="width:28.5%"><col style="width:28.5%"></colgroup>
        <thead><tr><th scope="col"><button data-sort="name">函数／标记</button></th><th scope="col" class="rank-num"><button data-sort="calls" title="回调区间内实际进入次数">调用</button></th>
          <th scope="col"><button data-sort="total" title="总耗时含子调用，比例以 CPU 回调墙钟为分母">总耗时</button><small class="rank-context">ms · 帧占比</small></th>
          <th scope="col"><button data-sort="self" title="自身耗时扣除记录到的直接子调用，比例以 CPU 回调墙钟为分母">自身耗时</button><small class="rank-context">ms · 帧占比</small></th></tr></thead><tbody></tbody>
      </table>
    </div>
  </div>
  <div class="rank-panel"><h3 id="gpu-ranking-title">GPU · Pass 耗时</h3>
    <p id="gpu-ranking-evidence" class="rank-note" aria-live="polite"></p>
    <div class="rank-shell rank-functions" tabindex="0" role="region" aria-labelledby="gpu-ranking-title">
      <table id="gpu-ranking" class="rank-table rank-gpu-table" aria-labelledby="gpu-ranking-title" aria-describedby="gpu-ranking-evidence" hidden>
        <colgroup><col style="width:39%"><col style="width:24%"><col style="width:37%"></colgroup>
        <thead><tr><th scope="col"><button data-sort="name">Pass</button></th>
          <th scope="col" class="rank-num"><button data-sort="commands">绘制／派发</button></th>
          <th scope="col"><button data-sort="ms">GPU 耗时</button><small class="rank-context">ms · 已测占比</small></th></tr></thead><tbody></tbody>
      </table>
    </div>
  </div></div>
</section>
<section id="allocation-section" aria-labelledby="allocation-title">
  <h2 id="allocation-title">GC 与对象分配</h2>
  <p id="allocation-summary" class="hint"></p>
  <label id="allocation-gc-control" hidden>本帧 GC <select id="allocation-gc-select"></select></label>
  <div id="allocation-gc-detail"></div>
  <p class="hint">分配样点只有顺序。窗口占比基于窗口内的分配估算，跨 GC 的窗口无法区分回收前后。GC 的堆变化无法对应到某个具体对象或函数。</p>
  <div id="allocation-rank"></div>
</section>
<section id="frame-compare" aria-labelledby="frame-compare-title" hidden>
  <h2 id="frame-compare-title">帧对照</h2><p id="frame-compare-note" class="hint"></p>
  <div class="rank-grid"><div class="rank-panel"><h3>CPU · 自身耗时差值</h3><div class="scroll" id="cpu-frame-diff"></div></div>
    <div class="rank-panel"><h3>GPU · Pass 耗时差值</h3><div class="scroll" id="gpu-frame-diff"></div></div></div>
</section>
<details class="frame-picker" id="frame-picker"><summary id="frame-ranking-title">选帧器 · 多帧排行</summary>
  <p id="frame-ranking-note" class="rank-note">单位 ms。热点占比基于 CPU 回调墙钟，空档和线程 CPU 来自 Trace。≈ 为采样估算，— 为缺项。</p>
  <div class="rank-toolbar"><label class="rank-check"><input id="cast-only" type="checkbox">仅实际结算</label>
    <div class="rank-tools"><button id="frame-page-prev" aria-label="帧排行上一页">上一页</button><small id="frame-page-status" aria-live="polite"></small><button id="frame-page-next" aria-label="帧排行下一页">下一页</button></div></div>
  <div class="rank-shell" tabindex="0" role="region" aria-labelledby="frame-ranking-title">
    <table id="frame-ranking" class="rank-table rank-frame" aria-labelledby="frame-ranking-title" aria-describedby="frame-ranking-note">
      <colgroup><col><col><col><col><col><col><col><col></colgroup>
      <thead><tr><th scope="col"><button data-sort="frame">帧</button></th><th scope="col" class="rank-num"><button data-sort="interval" title="主画布提交间隔">提交间隔</button></th>
        <th scope="col" class="rank-num"><button data-sort="cpu" title="主线程 CPU 回调墙钟">CPU</button></th><th scope="col" class="rank-num"><button data-sort="gpu" title="GPU 已计时 Pass 合计">GPU</button></th>
        <th scope="col"><button data-sort="hotspot" title="按热点函数的自身耗时占比排序">CPU 自身热点</button></th><th scope="col">技能结算／时序</th>
        <th scope="col" class="rank-num"><button data-sort="gap" title="Trace 回调间空档墙钟">空档</button></th><th scope="col" class="rank-num"><button data-sort="thread" title="Trace 回调内主线程 CPU 时间">线程 CPU</button></th></tr></thead><tbody></tbody>
    </table>
  </div>
</details>
<section id="frame-details"><h2 id="frame-title">帧明细</h2><div id="metrics" class="metrics"></div><div id="submission"></div><div id="difference" class="scroll"></div><div id="crowd-evidence" class="scroll"></div><div id="neighbours"></div></section>
<section id="trace-section" hidden><h2>Chrome Trace · 主线程</h2><p id="trace-status" class="hint"></p><div id="trace-peaks"></div><p class="hint">墙钟和线程 CPU 来自同线程起止标记。差额仅表示两种时钟的差值。空档 RunTask 是相交墙钟并集，未覆盖表示缺少已记录任务证据。Trace 标记与上方 perf.now 六段的边界可能略有差异。</p><div id="trace-frame" class="details-grid"></div></section>
<section id="cpu-drilldown"><h2>CPU · 调用链</h2><p class="hint">CDP 样点按原始节点 ID 和从根开始的路径归类。Total 含子调用，Self 是实际采样栈顶，比例以本线程本区间有效样点为分母。样点数与调用次数分别统计。源码优先还原函数定义位置。同步深度计时覆盖已挂钩函数和自定义标记，Self 只扣除已观测的直接子范围。</p>
<div class="toolbar"><label class="cpu-thread-label">线程 <select id="cpu-thread"></select></label><label>区间 <select id="cpu-scope"><option value="callback">本帧回调</option><option value="submit-span">整个提交区间</option><option value="previousTail">上一帧提交后尾段</option><option value="callbackGap">回调间空档</option><option value="beforeRender">本帧渲染前</option><option value="beforeEncode">渲染内编码前</option><option value="encodeToSubmit">主编码至提交前</option><option value="submit">原生 submit 调用</option></select></label><label>证据 <select id="cpu-mode"><option value="sample">CDP 采样</option><option value="timing">同步计时（Deep）</option></select></label><label>方向 <select id="cpu-direction"><option value="top">自根向下</option><option value="bottom">自叶反查</option></select></label><label>查链 <input id="cpu-filter" placeholder="如 encodeFrame > writeBuffer"></label></div>
<p id="cpu-diagnostics" class="warning"></p><p id="cpu-coverage" class="hint"></p><div id="cpu-tree" class="scroll"></div></section>
<section id="range-section"><h2>连续帧统计</h2><p class="hint">CPU 样点和选中的调用链使用上方时间窗口。GPU Pass 同类型、名称和出现顺序配对。未命中、无样本和缺失时间戳不计入平均。</p><p id="range-chain"></p><div class="toolbar"><label>起始帧 # <input id="range-start" type="number"></label><button id="range-use-frame">用所选帧作起点</button><label>结束帧 # <input id="range-end" type="number"></label><button id="range-use-end">用所选帧作终点</button><button id="range-run">计算统计</button></div><div id="range-report" class="scroll"></div><div id="range-rank" class="scroll"></div></section>
<section id="gpu-drilldown"><h2>GPU · Frame Debugger</h2><p class="hint">按实际记录顺序检查 Pass、管线、绘制和调度。GPU 占比以该帧已计时 Pass 的合计为分母。步进展示编码命令及已捕获参数；间接计数、bundle 内部命令、逐 draw GPU 时钟和中间像素无观测。带 Deep 链的按钮可定位同步 CPU 编码或提交范围。</p><div id="gpu-cpu-submit"></div><div id="passes" class="scroll"></div><div class="toolbar"><button id="gpu-previous">上一步</button><button id="gpu-next">下一步</button><span id="gpu-step" aria-live="polite"></span><label>筛当前 Pass <input id="gpu-filter" placeholder="例如 object: / mesh: / drawIndexed"></label></div><div id="events" class="scroll"></div><div id="target"></div></section>
<section><h2>GPU · 目标绘制 A/B</h2><p class="hint">A 有目标、B 仅跳过目标 GPU 绘制，按 ABBA 交错。表格比较同一 Pass 和目标命令形状的相邻帧；P10/P90 是差值的观测分布，不是置信区间。移除绘制会改变深度、过绘和后续输入，帧间的角色、贴花、技能等仍可能变化；差值表示该场景下跳过绘制的影响，不能按实例均摊，也不等于独立对象或单次 draw 的固有耗时。</p><div id="ab"></div></section></main>
`;
