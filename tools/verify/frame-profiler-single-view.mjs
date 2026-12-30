/** One callback at a time, with an independent, explicitly chosen comparison. */
export function attachSingleFrameRankings({ id, make, button, table, ms, signed, loc, showPass }) {
  const cpuTable = id('function-ranking'), gpuTable = id('gpu-ranking');
  const threadControl = id('cpu-ranking-thread'), evidenceControl = id('cpu-ranking-source');
  const cpuCache = new WeakMap(), gpuCache = new WeakMap();
  let section, current, a, b, lastCompared;
  const cpuSort = attachRankingSort(cpuTable, 'self', renderCpu);
  const gpuSort = attachRankingSort(gpuTable, 'ms', renderGpu);
  const selectedTrack = () => section.tracks.find(track => track.id === threadControl.value) ?? section.tracks[0];
  const sourceLabel = source => source === 'timing' ? '同步探针' : source === 'sample' ? 'CDP 采样估算' : '无函数数据';
  const location = row => row.source || (row.location && loc(row.location)) || '';
  const passLabel = row => row.name + ' · ' + row.kind + ' #' + row.index;
  const asMs = (value, estimated) => (estimated && Number.isFinite(value) ? '≈ ' : '') + ms(value);

  function cpuRanking(frame, track, mode) {
    if (!cpuCache.has(frame)) cpuCache.set(frame, new Map());
    const profiles = cpuCache.get(frame), key = JSON.stringify([track?.id, mode]);
    if (!profiles.has(key)) profiles.set(key, frameFunctionRanking(frame, track, mode));
    return profiles.get(key);
  }
  function gpuRanking(frame) {
    if (!gpuCache.has(frame)) gpuCache.set(frame, frameGpuRanking(frame));
    return gpuCache.get(frame);
  }

  function timeCell(row, value, denominator, estimated, tone) {
    const cell = row.insertCell(), ratio = Number.isFinite(value) && denominator > 0 ? value / denominator * 100 : null;
    cell.className = 'rank-time rank-num ' + tone;
    const valueLine = make('div', null, 'rank-time-value');
    valueLine.append(make('strong', asMs(value, estimated)), make('span', ratio === null ? '—' : (estimated ? '≈ ' : '') + ratio.toFixed(2) + '%'));
    cell.append(valueLine);
    if (ratio !== null) {
      const meter = make('div', null, 'rank-meter'), bar = make('span');
      meter.setAttribute('aria-hidden', 'true');
      bar.style.width = Math.max(0, Math.min(100, ratio)) + '%';
      meter.append(bar); cell.append(meter);
    }
  }

  function renderCpu() {
    const track = selectedTrack(), report = current && cpuRanking(current, track, evidenceControl.value);
    const note = id('function-evidence'), body = cpuTable.tBodies[0];
    body.replaceChildren();
    cpuTable.hidden = !report?.rows.length;
    if (!report) { note.textContent = '此段没有录到帧。'; return; }
    if (!(report.wallMs > 0)) { note.textContent = report.wallMs === 0 ? 'CPU 回调墙钟为 0 ms，无法计算比例。' : 'CPU 回调边界缺失。'; return; }
    const basis = '分母为本帧回调墙钟 ' + ms(report.wallMs) + ' ms。';
    const estimated = report.evidence === 'sample';
    if (!report.evidence) {
      note.textContent = basis + ' 此线程和证据来源在回调窗口内无可排行的函数。未归因 ' + ms(report.unattributedMs) + ' ms。';
      return;
    }
    const unassigned = '未归因 ' + asMs(report.unattributedMs, estimated) + ' ms。';
    note.textContent = basis + ' ' + (estimated ?
      'CDP 采样估算覆盖 ' + ms(report.estimateMs) + ' ms，调用次数缺测。' : '同步探针覆盖已记录函数和标记，总耗时含子调用。') + ' ' + unassigned;
    const { key, descending } = cpuSort(), fields = { name: 'name', calls: 'calls', total: 'totalMs', self: 'selfMs' };
    for (const result of orderRankingRows(report.rows, row => row[fields[key]], descending)) {
      const row = body.insertRow(), name = row.insertCell(), calls = row.insertCell();
      name.append(make('strong', result.name || '未命名'));
      if (result.kind === 'marker') name.append(make('small', '标记', 'rank-context'));
      name.title = location(result);
      calls.className = 'rank-num'; calls.textContent = result.calls ?? '—';
      timeCell(row, result.totalMs, report.wallMs, estimated, 'rank-total');
      timeCell(row, result.selfMs, report.wallMs, estimated, 'rank-self');
    }
  }

  function renderGpu() {
    const report = current && gpuRanking(current), note = id('gpu-ranking-evidence'), body = gpuTable.tBodies[0];
    body.replaceChildren();
    gpuTable.hidden = !report?.rows.length;
    if (!report) { note.textContent = '此段没有录到帧。'; return; }
    if (!report.rows.length) {
      note.textContent = Number.isFinite(current.gpuMs) ? '原录制仅有 GPU 合计 ' + ms(current.gpuMs) + ' ms，无法归到 Pass。' :
        '本帧未记录主画布 GPU Pass。';
      return;
    }
    const unavailable = Number.isFinite(current.gpuMs) ? '原录制合计 ' + ms(current.gpuMs) + ' ms 未分配到 Pass。' : '本帧 GPU Pass 时长均缺测。';
    note.textContent = (report.measuredMs === null ? unavailable : '分母为已读回的 Pass 合计 ' + ms(report.measuredMs) + ' ms。') +
      (report.missing ? ' ' + report.missing + ' 个 Pass 缺测。' : '') +
      (report.measuredMs === 0 ? ' 合计为 0，无法计算比例。' : '') + ' 绘制和派发按已编码的命令计数，bundle 单列。';
    const { key, descending } = gpuSort();
    for (const result of orderRankingRows(report.rows, row => row[key], descending)) {
      const row = body.insertRow(), name = row.insertCell(), count = row.insertCell();
      const control = button(result.name, () => showPass(result.index)); control.dataset.pass = result.index;
      control.className = 'rank-pass-link';
      name.append(control, make('small', result.kind + ' #' + result.index, 'rank-context'));
      count.className = 'rank-num';
      count.textContent = result.kind === 'compute' ? result.dispatches + ' 派发' : result.draws + ' 绘制';
      if (result.bundles) count.append(make('small', '+ ' + result.bundles + ' bundle', 'rank-context'));
      timeCell(row, result.ms, report.measuredMs, false, 'rank-gpu');
    }
  }

  function renderComparison() {
    const panel = id('frame-compare');
    panel.hidden = !a || !b;
    if (panel.hidden) { lastCompared = null; id('cpu-frame-diff').replaceChildren(); id('gpu-frame-diff').replaceChildren(); return; }
    const track = selectedTrack(), mode = evidenceControl.value;
    if (lastCompared?.a === a && lastCompared.b === b && lastCompared.track === track && lastCompared.mode === mode) return;
    lastCompared = { a, b, track, mode };
    const left = cpuRanking(a, track, mode), right = cpuRanking(b, track, mode);
    const estimatedLeft = left.evidence === 'sample', estimatedRight = right.evidence === 'sample';
    const reasons = framePairMismatch(b, a);
    id('frame-compare-title').textContent = '帧对照 · B #' + b.frameId + ' 减 A #' + a.frameId;
    id('frame-compare-note').textContent = reasons.length ? reasons.join(' · ') : '观测到的技能时点和负载满足对照条件。';
    const cpuPairs = rankingDifferences(left.rows, right.rows, row => row.key, row => row.selfMs);
    const rowLabel = pair => {
      const row = pair.b ?? pair.a, label = make('span', row.name || '未命名');
      const source = location(row);
      if (source) label.append(make('small', source, 'rank-context'));
      return label;
    };
    const value = (row, amount, estimated) => row ? asMs(amount, estimated) : '无匹配';
    const change = (delta, estimated) => (estimated && Number.isFinite(delta) ? '≈ ' : '') + signed(delta);
    id('cpu-frame-diff').replaceChildren(make('p', track.label + ' · A ' + sourceLabel(left.evidence) + ' · B ' + sourceLabel(right.evidence) +
      '。按同一线程及录制中的函数身份对齐，缺项保留。', 'rank-note'),
    ...(cpuPairs.length ? [table(['函数／标记', 'A 自身 ms', 'B 自身 ms', 'B−A ms'], cpuPairs.map(pair => [
      rowLabel(pair), value(pair.a, pair.a?.selfMs, estimatedLeft), value(pair.b, pair.b?.selfMs, estimatedRight), change(pair.delta, estimatedLeft && estimatedRight),
    ]))] : []));
    const gpuPairs = gpuPassDifferences(gpuRanking(a).rows, gpuRanking(b).rows);
    id('gpu-frame-diff').replaceChildren(make('p', '按类型和名称对齐。重名或未命名 Pass 需要可唯一对应的管线记录。', 'rank-note'),
    ...(gpuPairs.length ? [table(['GPU Pass', 'A ms', 'B ms', 'B−A ms'], gpuPairs.map(pair => [
      passLabel(pair.b ?? pair.a), value(pair.a, pair.a?.ms, false), value(pair.b, pair.b?.ms, false), change(pair.delta, false),
    ]))] : [make('p', '两帧均无 GPU Pass 记录。', 'rank-note')]));
  }

  const refreshCpu = () => { renderCpu(); renderComparison(); };
  threadControl.onchange = refreshCpu;
  evidenceControl.onchange = refreshCpu;
  return {
    cpuRanking,
    update(next, frame, frameA, frameB) {
      const newSection = section !== next, newFrame = newSection || current !== frame;
      section = next; current = frame; a = frameA; b = frameB;
      if (newSection) {
        threadControl.replaceChildren(...section.tracks.map(track => {
          const option = make('option', track.label); option.value = track.id; return option;
        }));
        threadControl.value = section.tracks[0].id;
      }
      if (newFrame) {
        id('single-frame-title').textContent = frame ? '当前帧 #' + frame.frameId + ' · 耗时排行' : '当前帧 · 耗时排行';
        renderCpu(); renderGpu();
      }
      renderComparison();
    },
  };
}
