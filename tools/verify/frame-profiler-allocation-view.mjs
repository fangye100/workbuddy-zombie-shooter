/** Offline view of GC events and allocation ranges joined to the selected frame. */
export function attachAllocationView({ id, make, button, table, ms, loc, choose }) {
  const panel = id('allocation-section'), list = id('gc-frames'), picker = id('allocation-gc-select');
  const summary = id('allocation-summary'), detail = id('allocation-gc-detail'), ranking = id('allocation-rank');
  let section, frame;
  const collection = event => event.name === 'MajorGC' ? 'Major GC' : 'Minor GC';
  const phase = event => event.area === 'gap' ? '回调前空档' : '回调内';
  const prettyBytes = n => !Number.isFinite(n) ? '—' : n >= 1048576 ? (n / 1048576).toFixed(2) + ' MiB' :
    n >= 1024 ? (n / 1024).toFixed(1) + ' KiB' : n + ' B';
  const relative = time => Number.isFinite(section.allocations?.startMs) ? ms(time - section.allocations.startMs) : ms(time);

  function prepare() {
    const rows = [];
    for (const [index, row] of section.frames.entries()) {
      for (const gc of row.trace?.gc ?? []) rows.push({ index, frameId: row.frameId, gc });
    }
    rows.sort((a, b) => b.gc.wallUs - a.gc.wallUs);
    list.replaceChildren();
    if (!rows.length) return;
    list.append(make('strong', '跳到 GC 帧'));
    for (const name of ['MajorGC', 'MinorGC']) {
      const hits = rows.filter(row => row.gc.name === name), frames = new Set();
      for (const row of hits) {
        if (frames.has(row.index)) continue;
        frames.add(row.index);
        if (frames.size > 4) break;
        const control = button('#' + row.frameId + ' · ' + collection(row.gc) + ' ' + ms(row.gc.wallUs / 1000) + ' ms', () => {
          choose(row.index);
          picker.value = (frame.trace.gc.indexOf(row.gc)).toString(); render();
          panel.scrollIntoView({ block: 'start' });
        });
        control.dataset.frame = row.frameId;
        control.title = phase(row.gc);
        list.append(control);
      }
    }
  }

  function gcDetail(gc) {
    detail.replaceChildren();
    if (!gc) return;
    detail.append(make('h3', collection(gc) + ' · ' + phase(gc)),
      table(['墙钟 ms', '线程 CPU ms', '开始原因', 'GC 前 JS 堆', 'GC 后 JS 堆'],
        [[ms(gc.wallUs / 1000), ms(gc.threadUs == null ? null : gc.threadUs / 1000),
          gc.reason, prettyBytes(gc.heapBefore), prettyBytes(gc.heapAfter)]]));
    if (gc.task) detail.append(make('p', '同线程任务 · ' + [gc.task.source, gc.task.file, gc.task.line].filter(Boolean).join(' · '), 'hint'));
    if (gc.markingStart) {
      const start = gc.markingStart;
      detail.append(make('p', '同线程最近的增量标记开始 · 距 GC ' + ms(start.beforeMs) + ' ms' +
        (start.epoch != null ? ' · epoch ' + start.epoch : '') + (start.reason ? ' · ' + start.reason : '') +
        (start.trigger ? ' · ' + start.trigger : ''), 'hint'));
      detail.append(table(['全局堆占用', '全局堆阈值', '老生代占用', '老生代阈值'],
        [[prettyBytes(start.globalUsed), prettyBytes(start.globalLimit), prettyBytes(start.oldUsed), prettyBytes(start.oldLimit)]]));
    }
    if (gc.marking.length) detail.append(make('small', '同线程邻近标记步 · ' + gc.marking.map(mark =>
      ms(mark.beforeMs) + ' ms 前 ' + mark.name + (mark.epoch == null ? '' : ' · epoch ' + mark.epoch)).join(' ／ ')));
  }

  function showChains(out, row, nodes, total) {
    for (const stack of row.stacks) {
      const chain = [];
      for (let node = nodes[stack.nodeId]; node; node = nodes[node.parent]) chain.push(node);
      const ratio = total > 0 ? (100 * stack.bytes / total).toFixed(1) + '%' : '—';
      out.append(make('small', '≈ ' + prettyBytes(stack.bytes) + ' · ' + ratio + ' 窗口估算 · ' + stack.samples + ' 样点'));
      const ordered = make('ol');
      for (const node of chain.reverse()) ordered.append(make('li', node.name + (node.url ? ' · ' + loc(node) : '')));
      out.append(ordered);
    }
  }

  function allocationRows(rows, window) {
    return table(['分配函数／调用链', '估算分配字节', '窗口占比', '样点'], rows.map(row => {
      const stacks = make('details'), out = make('div');
      stacks.append(make('summary', row.name + (row.url ? ' · ' + loc(row) : '')), out);
      stacks.addEventListener('toggle', () => {
        if (stacks.open && !out.hasChildNodes()) showChains(out, row, section.allocations.nodes, window.bytes);
      });
      return [stacks, '≈ ' + prettyBytes(row.bytes), window.bytes > 0 ? (100 * row.bytes / window.bytes).toFixed(1) + '%' : '—', row.samples];
    }));
  }

  function showWindow(kind, window) {
    const heading = { before: '确定在 GC 开始前 · 最近的完整窗口', crossing: '跨 GC 时间范围 · 样点时序未定', frame: '与所选帧交叠 · 分配采样窗口' };
    ranking.append(make('h3', heading[kind]),
      make('p', '录制起点相对时钟 ' + relative(window.startMs) + '–' + relative(window.endMs) + ' ms · 宽 ' +
        ms(window.endMs - window.startMs) + ' ms · ≈ ' + prettyBytes(window.bytes) + ' · ' + window.samples + ' 样点' +
        (window.missed > 0 ? ' · 中间缺 ' + window.missed + ' 个采样标记' : ''), 'hint'));
    if (!window.rows.length) { ranking.append(make('p', '此有界窗口没有测到分配样点。')); return; }
    const scroll = make('div', null, 'scroll');
    scroll.append(allocationRows(window.rows.slice(0, 16), window));
    if (window.rows.length > 16) {
      const more = make('details');
      more.append(make('summary', '其余 ' + (window.rows.length - 16) + ' 个函数'));
      more.addEventListener('toggle', () => {
        if (more.open && more.children.length === 1) more.append(allocationRows(window.rows.slice(16), window));
      });
      scroll.append(more);
    }
    ranking.append(scroll);
  }

  function render() {
    ranking.replaceChildren();
    const gc = frame?.trace?.gc?.[Number(picker.value || 0)];
    gcDetail(gc);
    const allocations = section.allocations;
    if (!allocations) {
      summary.textContent = '本段没有分配采样。录制时加 --allocations；旧录制中的 GC 可看时序证据。';
      return;
    }
    summary.textContent = (allocations.error ? allocations.error + ' · ' : '') + '主页面 HeapProfiler · 平均间隔 ' +
      prettyBytes(allocations.samplingInterval) + ' · ' + (allocations.markers.length - allocations.missed) + '/' + allocations.markers.length +
      ' 个标记已采到 · ' + allocations.outside + ' 个无界样点未排行' +
      (allocations.invalid ? ' · ' + allocations.invalid + ' 条无效证据' : '') + '。排行只统计标记约束的样本估算。';
    if (!frame || !allocations.windows.length) {
      ranking.append(make('p', '本段缺少可配对的分配时间标记。')); return;
    }
    const windows = selectAllocationWindows(allocations.windows, frame, gc);
    if (!windows.length) ranking.append(make('p', '所选位置附近没有有界分配窗口。'));
    for (const { kind, window } of windows) showWindow(kind, window);
  }

  picker.onchange = render;
  return {
    update(next, selected) {
      if (section === next && frame === selected) return;
      if (section !== next) { section = next; prepare(); }
      frame = selected;
      const records = frame?.trace?.gc ?? [];
      picker.replaceChildren(...records.map((gc, index) => {
        const option = make('option', collection(gc) + ' · ' + phase(gc) + ' · ' + ms(gc.wallUs / 1000) + ' ms');
        option.value = index;
        return option;
      }));
      id('allocation-gc-control').hidden = records.length < 2;
      picker.value = String(records.reduce((best, event, index) => event.wallUs > records[best].wallUs ? index : best, 0));
      id('allocation-title').textContent = frame ? 'GC 与对象分配 · 帧 #' + frame.frameId : 'GC 与对象分配';
      render();
    },
  };
}
