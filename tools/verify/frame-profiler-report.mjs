import { compareSubmitSpans, framePairMismatch, suggestFrameComparison } from './frame-profiler-model.mjs';

/** Entire viewer is plain local HTML: no server, dependencies, uploads, or fetch. */
function frameProfilerViewer() {
  const data = JSON.parse(document.querySelector('#capture-data').textContent);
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
  let section = 0, selected = 0, comparison = null, gpuSelection = null, cpuSelection = null;
  let autoComparison = false;
  const current = () => data.sections[section];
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
  id('intro').textContent = data.scene + ' · ' + data.revision.slice(0, 12) + ' · ' + data.recordedAt + ' · ' + (data.hardware?.info.description || data.hardware?.info.vendor || 'GPU 未知');
  const warnings = [];
  const runtimeErrors = (data.consoleErrors?.length ?? 0) + (data.exceptions?.length ?? 0);
  if (runtimeErrors) warnings.push('浏览器报告 ' + runtimeErrors + ' 条错误或异常。');
  if (!data.hardware?.timestampQuery) warnings.push('实际 GPU 没有开启 timestamp-query；GPU 时长不可用。');
  if (data.stop?.state !== 'stopped' || data.stop?.pending !== 0 || data.closeError) warnings.push('测试 Play 或窗口清理回执缺失。');
  id('runtime-warning').textContent = warnings.length ? warnings.join(' ') + ' 详见原始记录。' : '';
  function selectSection(index) {
    section = index; comparison = gpuSelection = cpuSelection = null; autoComparison = false;
    const { frames, submitCadenceMs } = current();
    selected = frames.reduce((best, frame, i) =>
      (frame.submitSpan?.totalMs ?? -1) > (frames[best]?.submitSpan?.totalMs ?? -1) ? i : best, 0);
    const suggestion = frames[selected] && suggestFrameComparison(frames, frames[selected], submitCadenceMs);
    if (suggestion) { comparison = frames.findIndex(row => row.frameId === suggestion.frameId); autoComparison = true; }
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
    gpuSelection = cpuSelection = null; render();
  }
  function timeline(frames) {
    graph.replaceChildren();
    if (!frames.length) return;
    const size = width => Math.max(1, width), width = 1200, height = 164;
    const max = Math.max(17, ...frames.map(f => Math.max(f.submitSpan?.totalMs ?? 0, f.cpuMs ?? 0, f.gpuMs ?? 0)));
    const filter = id('cast-filter').value;
    const append = (name, attrs, title) => {
      const node = document.createElementNS(ns, name);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      if (title) { const t = document.createElementNS(ns, 'title'); t.textContent = title; node.append(t); }
      graph.append(node);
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
    if (comparison !== null) append('line', { x1: xAt(comparison), x2: xAt(comparison), y1: 0, y2: height, class: 'compare', 'pointer-events': 'none' });
    append('line', { x1: xAt(selected), x2: xAt(selected), y1: 0, y2: height, class: 'cursor', 'pointer-events': 'none' });
    graph.onclick = event => { const r = graph.getBoundingClientRect(); choose(Math.floor(frames.length * (event.clientX - r.left) / r.width)); };
    id('scale').textContent = '时间轴从左到右按帧编号；虚线是 16.667 ms 参考线。纵轴上限 ' + ms(max) + ' ms。';
  }
  const showGpuTarget = (event, pass) => {
    const out = id('target'); out.replaceChildren(make('h3', event.target?.name ?? event.op));
    const description = event.target?.key ? event.target.key : '当前采集边界没有稳定可复用的目标键';
    out.append(make('p', description + ' · ' + event.op + ' · ' + pass.label + ' · ' + (event.skipped ? 'B 帧跳过' : '已编码')));
    const pre = make('pre', JSON.stringify(event, null, 2)); out.append(pre);
    if (event.target?.key) {
      const q = text => "'" + String(text).replaceAll("'", "''") + "'";
      const opts = data.options ?? {};
      const sameEnvironment = [opts.url && ' --url ' + q(opts.url), opts.port && ' --port ' + opts.port,
        opts.chrome && ' --chrome ' + q(opts.chrome), opts.position !== '1920,80' && opts.position && ' --window-position ' + q(opts.position)].filter(Boolean).join('');
      const command = 'pnpm run verify:frame-profiler -- --scene ' + q(data.scene) + ' --seconds ' + data.seconds +
        (data.manual ? ' --manual' : '') + sameEnvironment + ' --target ' + q(event.target.key);
      const field = make('textarea'); field.readOnly = true; field.rows = 2; field.value = command;
      out.append(make('p', '复制以下 PowerShell 命令，运行一次真实 A/B。目标键按场景节点、网格批次、材质纹理或管线解析；瞬态网格再次出现前可能未命中。'), field,
        button('选中命令', () => { field.focus(); field.select(); }));
    }
  };
  function gpu(f) {
    const passes = id('passes');
    const passShare = n => Number.isFinite(n) && Number.isFinite(f.gpuMs) && f.gpuMs > 0 ? (n / f.gpuMs * 100).toFixed(1) + '%' : '—';
    passes.replaceChildren(f.passes.length ? table(['序号', '类型', 'Pass', 'GPU ms', '占已计时 Pass 合计', '操作数'], f.passes.map(p => [p.passIndex, p.kind, button(p.label, () => {
      gpuSelection = [p.passIndex, null]; gpu(f);
    }), ms(p.ms), passShare(p.ms), p.events.length])) : make('p', '此回调没有主画布 GPU Pass 记录。'));
    const active = f.passes.find(p => p.passIndex === gpuSelection?.[0]) ?? f.passes[0];
    id('events').replaceChildren(); id('target').replaceChildren();
    if (!active) return;
    const ops = active.events.filter(e => e.count !== undefined), stages = active.events.filter(e => e.op === 'setPipeline');
    const targetKey = id('gpu-filter').value.trim().toLowerCase();
    const rows = active.events.map((event, index) => ({ event, index })).filter(({ event }) => !targetKey || JSON.stringify(event).toLowerCase().includes(targetKey));
    id('events').append(make('p', active.label + ' · ' + ms(active.ms) + ' ms · ' + ops.length + ' 条绘制／调度 · ' + stages.length + ' 次管线绑定'));
    id('events').append(table(['事件', '操作', '管线', '对象／批次', '顶点／索引', '实例', '状态'], rows.map(({ event, index }) => [index, event.op,
      event.pipeline, event.target ? button(event.target.name, () => { gpuSelection = [active.passIndex, index]; showGpuTarget(event, active); }) : '—',
      event.count, event.instances, event.skipped ? 'B 跳过' : '已编码'])));
    const picked = active.events[gpuSelection?.[1]];
    if (picked?.target) showGpuTarget(picked, active);
  }
  function cpu(f) {
    const { locations, stackLocations } = current();
    const filter = id('cpu-filter').value.trim().toLowerCase();
    const percent = x => f.cpuSamples ? (x / f.cpuSamples * 100).toFixed(1) + '%' : '—';
    const key = row => (locations[row.id]?.name ?? '') + ' ' + loc(locations[row.id]);
    const pinned = comparison === null ? null : current().frames[comparison];
    const alternate = new Map(pinned?.functions.map(row => [key(row), row]));
    const rows = f.functions.filter(row => !filter || key(row).toLowerCase().includes(filter));
    const columns = ['函数', '源码位置', 'Self 样点 / 占比', 'Total 样点 / 占比', 'Self ≈ ms', 'Total ≈ ms'];
    if (pinned) columns.push('Δ Self 样点', 'Δ Total 样点');
    id('functions').replaceChildren(!f.cpuSamples ? make('p', '此回调窗口内没有 CPU 样本，不能据此判断函数没有运行。') : table(
      columns, rows.map(r => {
        const meta = locations[r.id];
        const values = [button(meta?.name ?? '?', () => { cpuSelection = r.id; cpu(f); }), loc(meta), r.selfSamples + ' / ' + percent(r.selfSamples),
          r.totalSamples + ' / ' + percent(r.totalSamples), ms(r.selfMs), ms(r.totalMs)];
        if (pinned) {
          const old = alternate.get(key(r));
          values.push(pinned.cpuSamples ? r.selfSamples - (old?.selfSamples ?? 0) : '—', pinned.cpuSamples ? r.totalSamples - (old?.totalSamples ?? 0) : '—');
        }
        return values;
      })));
    const selectedLocation = locations[cpuSelection];
    const stacks = f.stacks.filter(r => !selectedLocation || stackLocations[r.leaf].some(node => {
      const candidate = locations[node];
      return candidate.name === selectedLocation.name && loc(candidate) === loc(selectedLocation);
    }));
    id('stacks').replaceChildren(make('h3', selectedLocation ? '含 ' + selectedLocation.name + ' 的实际采样栈' : '实际采样栈'));
    for (const row of stacks) {
      const detail = make('details');
      detail.append(make('summary', row.samples + ' 样点 · 约 ' + ms(row.estimateMs) + ' ms · ' + (locations[row.leaf]?.name ?? '?')));
      const list = make('ol'); for (const node of stackLocations[row.leaf]) list.append(make('li', locations[node]?.name + ' · ' + loc(locations[node])));
      detail.append(list); id('stacks').append(detail);
    }
  }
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
  const phaseNames = { afterSubmit: '上一帧提交后尾段', betweenCallbacks: '回调间空档', throughSubmit: '本帧回调进入至提交返回' };
  function settlementEvidence(frame) {
    const events = frame.submitSpan?.settlements ?? [];
    if (!events.length) return '区间内没有观察到新结算';
    return events.map(cast => phaseNames[cast.phase] + ' · ' + skillName(cast) + ' · tick ' + cast.tick +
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
    result.append(make('p', '回调间空档包含浏览器调度等未知因素。每个栈最多估计样点前 1 ms，空洞表示未分配到样点的时间。GPU Pass 为异步证据，单独显示。', 'hint'));
  }
  function compareOtherSignals(f, d) {
    const out = id('difference');
    out.replaceChildren();
    if (!d) return;
    const delta = (x, y) => Number.isFinite(x) && Number.isFinite(y) ? signed(x - y) : '—';
    const passMap = frame => {
      const slots = new Map();
      return new Map(frame.passes.map(p => {
        const key = p.kind + ':' + p.label, ordinal = (slots.get(key) ?? 0) + 1; slots.set(key, ordinal);
        return [key + ' #' + ordinal, p];
      }));
    };
    const a = passMap(f), b = passMap(d);
    const passDelta = key => Number.isFinite(a.get(key)?.ms) && Number.isFinite(b.get(key)?.ms) ?
      a.get(key).ms - b.get(key).ms : -Number.MAX_VALUE;
    const keys = [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => passDelta(y) - passDelta(x));
    out.append(make('h3', '异步 GPU Pass 与回调观测'), make('p',
      '所选和固定帧分别按 Pass 类型、名称、出现次序配对；缺 Pass 或时间戳保留为空。“GPU 已测合计”可能覆盖不同 Pass。以下数值独立于提交间隔分段。', 'hint'),
      table(['所选帧 − 固定帧', '所选', '固定', '差值'], [
        ['rAF 时间戳差 ms', ms(f.intervalMs), ms(d.intervalMs), delta(f.intervalMs, d.intervalMs)],
        ['CPU 回调墙钟 ms', ms(f.cpuMs), ms(d.cpuMs), delta(f.cpuMs, d.cpuMs)],
        ['CPU 回调样点', f.cpuSamples, d.cpuSamples, f.cpuSamples - d.cpuSamples],
        ['GPU 已测合计 ms', ms(f.gpuMs), ms(d.gpuMs), '按下方可比 Pass 读差值'],
        ['GPU 绘制／调度条数', count(f), count(d), count(f) - count(d)],
        ...keys.map(key => {
          const x = a.get(key), y = b.get(key);
          return [key, x ? ms(x.ms) : '无此 Pass', y ? ms(y.ms) : '无此 Pass', delta(x?.ms, y?.ms)];
        }),
      ]));
  }
  function render() {
    const { frames, droppedGpu, submitCadenceMs } = current();
    id('frame-index').max = Math.max(0, frames.length - 1); id('frame-index').value = selected;
    id('sections').querySelectorAll('button').forEach((el, i) => el.setAttribute('aria-pressed', i === section ? 'true' : 'false'));
    timeline(frames);
    const f = frames[selected];
    if (!f) { id('frame-title').textContent = '本段没有录到帧'; return; }
    id('frame-title').textContent = '帧 #' + f.frameId + ' · ' + signal(f);
    id('metrics').replaceChildren(metric('主画布提交间隔 ms', ms(f.submitSpan?.totalMs), 'a'), metric('rAF 时间戳差 ms', ms(f.intervalMs)), metric('CPU 回调墙钟 ms', ms(f.cpuMs), 'b'),
      metric('GPU 主命令编码器已测 Pass 合计 ms', ms(f.gpuMs), 'c'), metric('主线程 CPU 样点', f.cpuSamples),
      metric('编码 tick → 回调结束 tick', (f.renderTick ?? '—') + ' → ' + (f.actualTick ?? '—')), metric('编码时正在施放', pendingSkill(f)),
      metric('编码时最近一次结算', move(f)), metric('画布分辨率', f.raster?.join(' × ') ?? '—'));
    id('status').textContent = frames.length + ' 个回调 · ' + frames.filter(frame => frame.canvasGpuSubmissions).length + ' 个主画布提交帧 · ' +
      frames.filter(frame => frame.submitSpan?.segments).length + ' 个可分解的提交间隔 · ' + frames.filter(frame => Number.isFinite(frame.gpuMs)).length +
      ' 个有 GPU 时间的帧 · ' + droppedGpu + ' 次缺少空闲／可用 GPU 查询槽。';
    const long = f.submitSpan?.longFrames ?? f.longFrames;
    id('neighbours').replaceChildren(make('p', long.length ? '交叠的浏览器长任务／长动画帧（浏览器观测）' : '没有交叠的浏览器长任务／长动画帧记录。'));
    if (long.length) id('neighbours').append(make('pre', JSON.stringify(long, null, 2)));
    const topFrames = (container, value) => {
      const slow = [...frames.keys()].filter(i => Number.isFinite(value(frames[i]))).sort((a, b) => value(frames[b]) - value(frames[a])).slice(0, 8);
      id(container).replaceChildren(...slow.map(i => button('#' + frames[i].frameId + ' · ' + ms(value(frames[i])) + ' ms', () => choose(i))));
    };
    topFrames('slow-frames', frame => frame.submitSpan?.totalMs);
    topFrames('cpu-peaks', frame => frame.cpuMs);
    id('cast-frames').replaceChildren(...frames.flatMap((frame, i) => (frame.settlements ?? []).map(event =>
      button('#' + frame.frameId + ' · ' + skillName(event) + ' · tick ' + event.tick + (event.phase === 'afterSubmit' ? '（提交后）' : ''), () => choose(i)))));
    const d = comparison === null ? null : frames[comparison];
    id('pinned').textContent = d ? (autoComparison ? '已选建议对照 #' : '已固定比较帧 #') + d.frameId : '未固定比较帧';
    const suggestion = suggestFrameComparison(frames, f, submitCadenceMs);
    const suggested = id('suggested');
    suggested.replaceChildren();
    if (suggestion) {
      const index = frames.findIndex(row => row.frameId === suggestion.frameId);
      suggested.append(button('使用较快对照 #' + suggestion.frameId, () => { comparison = index; autoComparison = true; render(); }),
        make('small', suggestion.candidates + ' 个较快样本符合技能、负载及常态节奏，采用最接近录制段提交中位 ' + ms(submitCadenceMs) + ' ms 的一帧。'));
    } else if (f.submitSpan?.segments) {
      suggested.append(make('small', '没有更快且同时满足技能、负载及常态节奏的推荐帧，可手动固定比较帧。'));
    }
    submission(f, d); compareOtherSignals(f, d);
    cpu(f); gpu(f);
  }
  id('previous').onclick = () => choose(selected - 1); id('next').onclick = () => choose(selected + 1);
  id('pin').onclick = () => { comparison = comparison === selected ? null : selected; autoComparison = false; render(); };
  id('frame-index').oninput = event => choose(Number(event.target.value));
  id('cast-filter').onchange = () => timeline(current().frames);
  id('cpu-filter').oninput = () => { const frame = current().frames[selected]; if (frame) cpu(frame); };
  id('gpu-filter').oninput = () => { const frame = current().frames[selected]; if (frame) gpu(frame); };
  selectSection(0); render();
}

export function renderFrameProfiler(data, joined, ab) {
  const embedded = JSON.stringify({ scene: data.scene, revision: data.revision, recordedAt: data.recordedAt,
    hardware: data.hardware, seconds: data.seconds, manual: data.manual, options: data.options, consoleErrors: data.consoleErrors, exceptions: data.exceptions,
    stop: data.stop, closeError: data.closeError, ab,
    sections: joined.map((section, i) => ({ ...section, droppedGpu: data.sections[i].page.droppedGpu })) }).replace(/</g, '\\u003c');
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Aether 帧分析器</title><style>' + styles + '</style><body>' + content + '<script type="application/json" id="capture-data">' + embedded +
    '</script><script>(() => {\n' + [framePairMismatch, suggestFrameComparison, compareSubmitSpans].map(fn => fn.toString()).join('\n') +
    '\n(' + frameProfilerViewer.toString() + ')();\n})()</script></body></html>';
}

const styles = `
:root{color-scheme:dark;--bg:#10151f;--card:#192230;--ink:#e7edf6;--muted:#a8b8cc;--edge:#33465d;--cpu:#58d6ff;--gpu:#90eea6;--gap:#f2a160;--cast:#f2a5ff}*{box-sizing:border-box}body{margin:auto;max-width:1580px;padding:25px;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,sans-serif}header{padding-bottom:12px;border-bottom:1px solid var(--edge)}main{display:grid;gap:18px}section{background:var(--card);border:1px solid var(--edge);border-radius:12px;padding:16px;min-width:0}h1,h2,h3,p{margin:0 0 9px}h1{font-size:32px;letter-spacing:.02em}.eyebrow{font-size:12px;letter-spacing:.17em;color:var(--cpu)}p,small{color:var(--muted)}a{color:var(--cpu)}button,input,select,textarea{font:inherit;color:var(--ink);background:#26384c;border:1px solid #536d89;border-radius:6px;padding:4px 8px}button{cursor:pointer}button:hover,button[aria-pressed=true]{background:#385774}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--cpu);outline-offset:1px}.toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0}.chips button{margin:3px}.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(166px,1fr));gap:8px;margin:12px 0}.metric{padding:9px;background:var(--bg);border-radius:6px}.metric strong,.metric small{display:block;overflow-wrap:anywhere}.metric strong{font-size:19px}.a{color:var(--gap)}.b{color:var(--cpu)}.c{color:var(--gpu)}.warning{color:var(--gap)}.cast{color:var(--cast);fill:var(--cast)}svg{display:block;width:100%;height:164px;background:var(--bg);border-radius:6px;cursor:crosshair}.interval{fill:var(--gap)}.cpu{fill:var(--cpu)}.gpu{fill:var(--gpu)}.cursor,.compare,.reference{stroke:#e7edf6;stroke-width:2}.compare{stroke:var(--cast)}.reference{stroke-dasharray:6 6;stroke:#58718b;stroke-width:1}.hoverarea{fill:transparent}.hoverarea:hover{fill:#ffffff15}.dim{opacity:.21}table{width:100%;border-collapse:collapse;font:13px/1.4 system-ui,sans-serif;overflow-wrap:anywhere}td,th{padding:6px 8px;border-bottom:1px solid var(--edge);text-align:left;vertical-align:top}th{color:var(--muted);position:sticky;top:0;background:var(--card)}td button{font-size:13px;text-align:left;overflow-wrap:anywhere}tr:hover td{background:#ffffff05}.scroll{overflow:auto;max-height:450px}.details-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.details-grid>div{min-width:0}details{border-left:2px solid var(--edge);padding:2px 8px;margin:5px 0}summary{cursor:pointer}ol li{overflow-wrap:anywhere}code,pre,textarea{font-family:ui-monospace,monospace}pre{overflow:auto;max-height:260px;background:var(--bg);padding:9px;border-radius:6px}textarea{display:block;width:100%;margin:6px 0}.hint{font-size:13px}input[type=range]{flex:1;min-width:130px} @media(max-width:900px){.details-grid{grid-template-columns:1fr}body{padding:12px}}
`;

const content = `
<header><div class="eyebrow">AETHER / PLAY FRAME CAPTURE</div><h1>Aether 帧分析器</h1><p id="intro"></p><p id="runtime-warning" class="warning"></p><p><a href="./capture.json" download>原始录制 capture.json</a></p></header>
<main><section><h2>抓帧与读数</h2><p>在项目目录执行 <code>pnpm run verify:frame-profiler</code>，打开输出的 <code>index.html</code>。自己操作游戏时加 <code>--manual</code>，在测试窗口用 F8 开始／结束。点击最慢提交间隔，查看与较快帧相比增加的时间。</p><p class="hint">正常段保留原画质和游戏负载。探针本身有开销。主线程 CPU 样点仅覆盖 CDP 实际采集的栈，GPU Pass 时间来自异步时间戳读回。</p><div id="sections" class="toolbar"></div></section>
<section><h2>时间线</h2><p><span class="a">■ 主画布提交间隔</span>　<span class="b">■ CPU 回调墙钟</span>　<span class="c">■ GPU Pass 合计</span>　<span class="cast">● 回调期间观察到新结算</span></p><svg id="timeline" viewBox="0 0 1200 164" preserveAspectRatio="none" aria-label="帧时间线"></svg><p id="scale" class="hint"></p><div class="toolbar"><button id="previous">上一帧</button><input id="frame-index" type="range" min="0" aria-label="帧索引"><button id="next">下一帧</button><button id="pin">固定／取消比较帧</button><span id="pinned"></span></div><div id="suggested" class="toolbar"></div><div class="toolbar"><label for="cast-filter">技能高亮</label><select id="cast-filter"><option value="all">全部</option><option value="first">潮刃</option><option value="second">回潮</option><option value="finisher">碎闸</option><option value="ultimate">雷暴过载</option><option value="no-cast">无当前技能或区间新结算</option></select></div><div><strong>最慢主画布提交间隔</strong><div class="chips" id="slow-frames"></div></div><div><strong>CPU 峰值帧（按回调墙钟耗时）</strong><div class="chips" id="cpu-peaks"></div></div><div><strong>实际观察到的技能结算</strong><div class="chips" id="cast-frames"></div></div><p id="status" class="hint"></p></section>
<section><h2 id="frame-title">帧明细</h2><div id="metrics" class="metrics"></div><div id="submission"></div><div id="difference" class="scroll"></div><div id="neighbours"></div></section>
<section><h2>CPU · 主线程调用栈</h2><p class="hint">Self 是栈顶，Total 含子调用。一个函数在同个递归栈上只计一次 Total。占比以本回调有效样点为分母。约 ms 取样点前最多 1 ms 与回调窗口的交集，回调墙钟另列。源码行是函数定义位置，有内联源映射时会还原。</p><label class="toolbar">筛函数或源码 <input id="cpu-filter" placeholder="例如 update / renderer.ts"></label><div class="details-grid"><div class="scroll" id="functions"></div><div class="scroll" id="stacks"></div></div></section>
<section><h2>GPU · Pass 与命令序列</h2><p class="hint">GPU 占比以所选帧已计时的 GPU Pass 耗时合计为分母；缺少时间戳或合计为零时显示 —。</p><p class="hint">选择 Pass，再点绘制对象或批次。直接绘制报告索引／顶点和实例数；间接和预载 bundle 使用 GPU 缓冲中的数量，界面以 — 表示未知。GPU 没有给每条 draw 的原生时钟，测目标请用下方生成的对照命令。</p><div id="passes" class="scroll"></div><label class="toolbar">筛当前 Pass 事件 <input id="gpu-filter" placeholder="例如 object: / mesh: / drawIndexed"></label><div class="scroll" id="events"></div><div id="target"></div></section>
<section><h2>GPU · 目标绘制 A/B</h2><p class="hint">A 有目标、B 仅跳过目标 GPU 绘制，按 ABBA 交错。表格比较同一 Pass 和目标命令形状的相邻帧；P10/P90 是差值的观测分布，不是置信区间。移除绘制会改变深度、过绘和后续输入，帧间的角色、贴花、技能等仍可能变化；差值表示该场景下跳过绘制的影响，不能按实例均摊，也不等于独立对象或单次 draw 的固有耗时。</p><div id="ab"></div></section></main>
`;
