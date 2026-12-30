/** Browser-side view of already joined trace facts. */
export function attachFrameTraceView({ id, make, table, button, ms, choose }) {
  const out = id('trace-frame'), enabled = id('trace-section');
  let current;
  const time = us => ms(Number.isFinite(us) ? us / 1000 : null);
  const text = value => value ?? '—';
  const names = event => [event.name, event.source, event.file && event.file + (event.line ? ':' + event.line : ''), event.reason].filter(Boolean).join(' · ');
  const submitNames = { before: '提交前', after: '提交后', crossing: '归属未确定（与 submit 交叠）',
    unknown: '归属未确定（缺提交或 solve 边界）', gap: '两次回调之间' };
  const values = (label, span) => [label, time(span?.wallUs), time(span?.threadUs), time(span?.deltaUs), span?.reason ?? span?.clockIssue ?? ''];
  function group(out, heading, items, origin) {
    if (!items?.rows.length) return;
    const detail = make('details'), summary = make('summary', heading + ' · ' + items.total + ' 条（最多显示 6 条）');
    detail.append(summary, table(['可观察事件', '距区段起点 ms', '交叠墙钟 ms'],
      items.rows.map(event => [names(event), time(event.startUs - origin), time(event.wallUs)])));
    out.append(detail);
  }
  function panel(frame, label) {
    const box = make('div'), evidence = frame.trace;
    box.append(make('h3', label + ' #' + frame.frameId));
    if (!evidence) { box.append(make('p', '此录制段没有此帧的 Trace。')); return box; }
    const { callback, gap, solves, tailSolves, previousFrameId } = evidence;
    const entries = [values('当前回调', callback), values('回调间空档', gap)];
    const solveRow = (row, label) => values(label + ' tick ' + text(row.tick) + ' · ' + text(row.agents) + ' 个实体' +
      (Number.isFinite(row.previousAgents) && row.previousAgents !== row.agents ? '（上次 ' + row.previousAgents + '）' : '') + ' · ' + submitNames[row.order], row.span);
    if (tailSolves?.length) entries.push(...tailSolves.map(row => solveRow(row, '#' + previousFrameId + ' 尾段候选 solve')));
    if (gap.solves?.length) entries.push(...gap.solves.map(row => solveRow(row, '空档 solve')));
    if (solves.length) entries.push(...solves.map(row => solveRow(row, '本帧 solve')));
    box.append(table(['范围', '墙钟 ms', '线程 CPU ms', '差额 ms', '缺项'], entries));
    if (!tailSolves) box.append(make('small', '缺少可关联的上一帧尾段。'));
    else if (!tailSolves.length) box.append(make('small', '#' + previousFrameId + ' 的已记录求解中无尾段候选。'));
    if (solves.length > 1 && !Number.isFinite(evidence.solveCpuUs)) box.append(make('small', '本帧多次 solve 含缺项或边界重叠，未合计线程 CPU。'));
    if (Number.isFinite(callback.wallUs)) box.append(make('p', 'Chrome 进程 ' + callback.pid + ' · 线程 ' + callback.tid, 'hint'));
    if (!gap.reason) {
      box.append(make('p', '空档 RunTask 裁剪并集 ' + time(gap.coveredUs) + ' ms · 未覆盖 ' + time(gap.uncoveredUs) +
        ' ms · 实际相交记录 ' + gap.taskCount + ' 条。', 'hint'));
      if (gap.coverageIssue) box.append(make('p', gap.coverageIssue, 'warning'));
      if (gap.longest) {
        const task = gap.longest;
        box.append(make('p', '最长相交任务 ' + names(task) + ' · 距空档起点 ' + time(task.startUs - gap.startUs) +
          ' ms · 交叠 ' + time(task.wallUs) + ' ms' + (task.clipped ? '（已裁剪）' : '')));
        if (task.children.length) {
          const detail = make('details');
          detail.append(make('summary', '最长任务内可观察的相交子事件'),
            table(['Chrome 事件', '交叠墙钟 ms'], task.children.map(event => [names(event), time(event.wallUs)])));
          box.append(detail);
        }
      }
      group(box, '空档 GC、JIT 与去优化事件', gap.observed, gap.startUs);
    }
    group(box, '上一帧尾段 GC、JIT 与去优化事件', evidence.tailEvents, evidence.tailStartUs);
    group(box, '当前回调 GC、JIT 与去优化事件', evidence.events, callback.startUs);
    return box;
  }
  function prepare(section) {
    current = section;
    const toolbar = id('trace-peaks');
    toolbar.replaceChildren();
    if (!section.trace) return;
    for (const [label, value] of [['最长 Trace 空档', frame => frame.trace?.gap.wallUs],
      ['最高回调线程 CPU', frame => frame.trace?.callback.threadUs], ['最高 solve 线程 CPU', frame => frame.trace?.solveCpuUs]]) {
      const rows = section.frames.map((frame, index) => ({ frame, index, value: value(frame) }))
        .filter(row => Number.isFinite(row.value)).sort((a, b) => b.value - a.value).slice(0, 5);
      if (!rows.length) continue;
      const line = make('div', null, 'toolbar');
      line.append(make('small', label), ...rows.map(row => button('#' + row.frame.frameId + ' · ' + time(row.value) + ' ms', () => choose(row.index))));
      toolbar.append(line);
    }
  }
  return {
    update(section, selected, pinned, available) {
      enabled.hidden = !available;
      if (!available) return;
      if (current !== section) prepare(section);
      const trace = section.trace, status = id('trace-status');
      if (!trace) status.textContent = 'Trace 仅采集正常基线段。';
      else {
        const state = trace.status === 'captured' ? 'Chrome Trace 已取得' : trace.status === 'loss' ? 'Chrome Trace 报告事件丢失' :
          trace.status === 'partial' ? 'Chrome 未确认 Trace 完整性' : 'Chrome Trace 未取得';
        status.textContent = state + ' · 对齐回调 ' + trace.callbacks + ' / ' + section.frames.length + '，有线程时钟 ' + trace.measuredCallbacks + '。' +
          (trace.markFailures || trace.malformedEvents ? '标记失败 ' + trace.markFailures + '，无效事件 ' + trace.malformedEvents + '。' : '') +
          (trace.unplacedSolves ? '回调外未归属 solve ' + trace.unplacedSolves + ' 次。' : '') +
          (trace.error ? ' ' + trace.error : '');
      }
      out.replaceChildren(...(selected ? [panel(selected, '所选')] : []), ...(pinned ? [panel(pinned, '固定对照')] : []));
    },
  };
}
