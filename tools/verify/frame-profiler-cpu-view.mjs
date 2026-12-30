/** Included in the offline HTML along with the model functions it calls. */
export function attachCpuAnalysis({ id, make, table, button, ms, loc, choose }) {
  const thread = id('cpu-thread'), scope = id('cpu-scope'), mode = id('cpu-mode'), direction = id('cpu-direction');
  const filter = id('cpu-filter'), chainLabel = id('range-chain'), out = id('cpu-tree');
  let section, frame, reference, selectedChain = '', shownPath = [], open = new Set(), cache = new Map();
  const track = () => section.tracks.find(row => row.id === thread.value) ?? section.tracks[0];
  const timed = () => mode.value === 'timing';
  const reverse = () => direction.value === 'bottom';
  const percent = (n, d) => d > 0 ? (n / d * 100).toFixed(1) + '%' : '—';
  const signed = n => (n > 0 ? '+' : '') + ms(n);
  const describe = (thread, timed, node) => {
    const value = timed ? thread.timing?.methods[node] : thread.series?.locations[node];
    return { name: value?.name ?? '?', source: timed ? value?.source : loc(value), tag: value?.kind === 'marker' ? '标记' : '#' + node };
  };
  function matches(path, worker, time, query) {
    let at = 0;
    for (const node of path) {
      if (at === query.length) break;
      const meta = describe(worker, time, node);
      if ((meta.name + ' ' + meta.source + ' ' + meta.tag).toLowerCase().includes(query[at])) at++;
    }
    return at === query.length;
  }
  const searchTerms = () => filter.value.toLowerCase().split(/\s*(?:>|→)\s*/).map(value => value.trim()).filter(Boolean);
  function windowData(thread, f, time, bottom) {
    const key = JSON.stringify([thread.id, f.frameId, scope.value, time, bottom]);
    if (!cache.has(key)) {
      const bounds = profileWindow(f, scope.value);
      const report = time ? timingWindow(thread.timing, bounds) : sampleWindow(thread.series, bounds);
      const value = report && { report, ...buildCallTree(report.rows, bottom, time) };
      if (cache.size === 24) cache.delete(cache.keys().next().value);
      cache.set(key, value);
    }
    return cache.get(key);
  }
  function sparkline(stats, start, end) {
    if (!stats.count) return '—';
    const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 132 31'); svg.setAttribute('class', 'sparkline');
    const height = value => stats.min.value === stats.max.value ? 15 : 27 - 23 * (value - stats.min.value) / (stats.max.value - stats.min.value);
    const x = index => 3 + 126 * (index - start) / Math.max(1, end - start);
    let pathData = '', last = -2;
    for (const point of stats.points) {
      pathData += (point.index === last + 1 ? ' L' : ' M') + x(point.index) + ' ' + height(point.value);
      last = point.index;
    }
    const path = document.createElementNS(ns, 'path'); path.setAttribute('d', pathData); svg.append(path);
    for (const point of new Set([stats.min, stats.max])) {
      const dot = document.createElementNS(ns, 'circle');
      dot.setAttribute('cx', x(point.index)); dot.setAttribute('cy', height(point.value)); dot.setAttribute('r', '2.5'); svg.append(dot);
    }
    return svg;
  }
  function summarize() {
    const frames = section?.frames, target = id('range-report');
    if (!frames?.length) { target.replaceChildren(); return; }
    const startId = Number(id('range-start').value), endId = Number(id('range-end').value);
    const start = frames.findIndex(f => f.frameId === startId), end = frames.findIndex(f => f.frameId === endId);
    if (start < 0 || end < start) { target.replaceChildren(make('p', '输入本段内存在的起止帧号，结束帧须等于或晚于开始帧。')); return; }
    const rows = [['主画布提交间隔', 'ms', f => f.submitSpan?.totalMs], ['主线程回调墙钟', 'ms', f => f.cpuMs],
      ['GPU 已计时 Pass 合计', 'ms', f => f.gpuMs]];
    for (const thread of section.tracks) {
      const samples = new Map();
      for (let i = start; i <= end; i++) {
        const f = frames[i], report = sampleWindow(thread.series, profileWindow(f, scope.value));
        if (report?.count) samples.set(f.frameId, { estimate: report.estimateMs, nonIdle: report.count - report.idle,
          share: 100 * (report.count - report.idle) / report.count });
      }
      rows.push([thread.label + ' · 采样估计覆盖（含 idle / GC）', 'ms', f => samples.get(f.frameId)?.estimate],
        [thread.label + ' · 非 idle', '样点', f => samples.get(f.frameId)?.nonIdle],
        [thread.label + ' · 非 idle 比例', '%', f => samples.get(f.frameId)?.share]);
    }
    const passes = new Map();
    for (let i = start; i <= end; i++) {
      const slots = new Map();
      for (const pass of frames[i].passes) {
        const name = pass.kind + ' · ' + pass.label;
        const ordinal = (slots.get(name) ?? 0) + 1; slots.set(name, ordinal);
        const key = name + ' #' + ordinal;
        if (!passes.has(key)) passes.set(key, new Map());
        if (Number.isFinite(pass.ms)) passes.get(key).set(frames[i].frameId, pass.ms);
      }
    }
    for (const [name, values] of passes) rows.push(['GPU Pass · ' + name, 'ms', f => values.get(f.frameId)]);
    const ranked = new Map(), selected = track(), useTiming = timed(), bottom = reverse(), chain = selectedChain, query = searchTerms();
    const results = new Map();
    for (let i = start; i <= end; i++) {
      const f = frames[i], view = windowData(selected, f, useTiming, bottom), node = view?.byChain.get(chain);
      if (node) results.set(f.frameId, { node, denominator: useTiming ? view.report.windowMs : view.report.count });
      for (const row of view?.report.rows ?? []) {
        const path = bottom ? [...row.path].reverse() : row.path;
        if (!matches(path, selected, useTiming, query)) continue;
        const key = path.join('/'), old = ranked.get(key) ?? { path, count: 0, selfMs: 0, frames: 0 };
        old.count += row.count; old.selfMs += row.selfMs; old.frames++; ranked.set(key, old);
      }
    }
    if (selectedChain) {
      const label = shownPath.map(node => describe(selected, useTiming, node).name).join(' → ');
      rows.push([label + ' · Total', useTiming ? '调用' : '样点', f => results.get(f.frameId)?.node.count],
        [label + ' · Total', useTiming ? 'ms' : '约 ms', f => results.get(f.frameId)?.node.totalMs],
        [label + ' · Self', useTiming ? 'ms' : '约 ms', f => results.get(f.frameId)?.node.selfMs],
        [label + ' · Total 比例', '%', f => {
          const hit = results.get(f.frameId);
          return hit?.denominator > 0 ? 100 * (useTiming ? hit.node.totalMs : hit.node.count) / hit.denominator : null;
        }], [label + ' · Self 比例', '%', f => {
          const hit = results.get(f.frameId);
          // In reverse sampling, the first row owns self. The caller rows refine its cohort.
          const self = useTiming ? hit?.node.selfMs : hit?.node.self;
          return hit?.denominator > 0 ? 100 * self / hit.denominator : null;
        }]);
    }
    const at = (point, label) => point ? button(label + ' · #' + point.frameId, () => choose(point.index)) : '—';
    target.replaceChildren(make('p', '#' + startId + '–#' + endId + ' · ' + scope.selectedOptions[0].textContent +
      ' · 均值按有效帧等权，均值旁可跳至最接近该值的帧。非 idle 的分母是本线程有效样点总数，含 GC 和其他非 idle 节点，不表示系统占用率。'),
      table(['指标', '单位', '有效 / 缺项', '趋势', '最小', '平均', '最大'], rows.map(([name, unit, read]) => {
        const stats = rangeStats(frames, start, end, read);
        return [name, unit, stats.count + ' / ' + stats.missing, sparkline(stats, start, end), at(stats.min, ms(stats.min?.value)),
          at(stats.nearest, ms(stats.mean)), at(stats.max, ms(stats.max?.value))];
      })));
    id('range-rank').replaceChildren(make('h3', '该区间的完整调用链'), ...(ranked.size ? [table(['调用链（可选）', '命中帧', useTiming ? 'Calls' : 'Self 样点', useTiming ? 'Self ms 合计' : 'Self ≈ ms 合计'],
      [...ranked.entries()].sort(([, a], [, b]) => b.selfMs - a.selfMs || b.count - a.count).slice(0, 12).map(([key, row]) => {
        const control = button(row.path.map(node => describe(selected, useTiming, node).name + ' #' + node).join(' → '), () => {
          updateChain(row.path, key); summarize();
        });
        control.setAttribute('aria-pressed', String(key === selectedChain));
        return [control, row.frames, row.count, ms(row.selfMs)];
      }))] : [make('p', '本线程与搜索条件下没有可排行的链。')]));
  }
  function updateChain(newPath, chain) {
    shownPath = newPath; selectedChain = chain;
    chainLabel.textContent = newPath.length ? newPath.map(node => describe(track(), timed(), node).name).join(' → ') : '从调用树选择一条链或标记，即可加入统计。';
  }
  function render() {
    if (!frame) return;
    const worker = track(), time = timed(), bottom = reverse();
    const view = windowData(worker, frame, time, bottom), pinned = reference && windowData(worker, reference, time, bottom);
    const stats = view?.report, other = pinned?.report, timing = worker.timing, series = worker.series;
    const diagnostics = [worker.joinedDuring && '录制中接入，接入前无样本', worker.detached && (worker.status === 'detached-before' ? '录制前已断连' : '录制中断连'), worker.error, worker.markerError, worker.nestedError,
      ...(section.workerDiscoveryErrors ?? [])].filter(Boolean);
    if (series?.outOfOrderDeltas) diagnostics.push(`此线程原始 CDP 样点有 ${series.outOfOrderDeltas} 处时间回退，已按累加后的绝对时间稳定排序并重算间距，保留所有原始样点。`);
    const issues = timing?.issues;
    if (issues?.dropped || issues?.unmatched || issues?.unclosed) diagnostics.push(`计时探针本段有 ${issues.dropped} 次因上限舍弃、${issues.unmatched} 次错配或未配对 end、${issues.unclosed} 次丢弃未闭合范围。`);
    if (section.tracks.length === 1) diagnostics.push(section.workerCapture ? '录制窗口内未发现此页面的 DedicatedWorker。' : '此录制没有采集 Worker，使用 --deep 采集。');
    id('cpu-diagnostics').textContent = diagnostics.join(' · ');
    const sampleDescription = report => report.count + ' 样点（idle ' + report.idle + '，GC ' + report.gc + '） · 约 ' + ms(report.estimateMs) +
      ' ms · 未覆盖 ' + ms(report.uncoveredMs) + ' ms · 最长样点间距 ' + ms(report.longestMs) + ' ms' + (report.unknown ? ' · 未识别叶节点 ' + report.unknown + ' 点' : '');
    const captions = [];
    if (!time && series) captions.push('请求间隔 ' + series.intervalUs + ' µs · 本线程实测样点间距 P50 ' + ms(series.spacing?.median) + ' ms，最大 ' + ms(series.spacing?.max) + ' ms。');
    if (!stats) captions.push(!profileWindow(frame, scope.value) ? '当前帧没有此区间的有效边界。' : time ? '此线程没有同步入口／退出计时。' : '此线程没有已对齐的 CDP 样本。');
    else if (time) captions.push('区间墙钟 ' + ms(stats.windowMs) + ' ms。Calls 计区间内进入的次数。Total / Self 以本线程所选区间墙钟为分母，跨边界时仅计交叠部分。');
    else {
      captions.push('所选 #' + frame.frameId + ' · ' + sampleDescription(stats));
      if (other) captions.push('固定 #' + reference.frameId + ' · ' + sampleDescription(other));
      if (!stats.count) captions.push(stats.profileOverlapMs ? 'Profile 覆盖此窗口但没有有效样点，活动情况未知。' : '此窗口不在该线程 Profile 的有效时间范围内。');
      if (stats.count && stats.count === stats.idle) captions.push('此窗口的已知样点全部为 idle。');
    }
    if (time && reference) captions.push(other ? '固定 #' + reference.frameId + ' · 区间墙钟 ' + ms(other.windowMs) + ' ms。' : '固定帧没有此区间的同步计时。');
    id('cpu-coverage').textContent = captions.join(' ');
    out.replaceChildren();
    if (!stats) return;
    const query = searchTerms();
    const build = (container, a, b, ancestors) => {
      const nodes = new Set([...(a?.keys() ?? []), ...(b?.keys() ?? [])]);
      const amount = node => view.byChain.get(node.chain)?.totalMs ?? -1;
      const entries = [...nodes].map(node => a?.get(node) ?? b.get(node)).sort((x, y) => amount(y) - amount(x) || y.totalMs - x.totalMs);
      for (const node of entries) {
        const { id, chain } = node, path = [...ancestors, id];
        const row = a?.get(id), old = b?.get(id), meta = describe(worker, time, id);
        const hasChildren = row?.children.size || old?.children.size;
        const matchesDescendant = branch => matches(branch.chain.split('/').map(Number), worker, time, query) || [...branch.children.values()].some(matchesDescendant);
        if (query.length && !matches(path, worker, time, query) && !(row && matchesDescendant(row) || old && matchesDescendant(old))) continue;
        const line = make('span', null, 'chain-line');
        const title = button(meta.name, () => { updateChain(path, chain); summarize(); });
        title.title = path.map(node => describe(worker, time, node).name + ' #' + node).join(' → ');
        const denominator = time ? stats.windowMs : stats.count;
        const metric = row ? (time ? row.count + ' Calls · Total ' + ms(row.totalMs) + ' ms / ' + percent(row.totalMs, denominator) +
          ' · Self ' + ms(row.selfMs) + ' ms / ' + percent(row.selfMs, denominator) : 'Total ' + row.count + ' / ' + percent(row.count, denominator) +
          ' ≈ ' + ms(row.totalMs) + ' ms · Self ' + row.self + ' / ' + percent(row.self, denominator) + ' ≈ ' + ms(row.selfMs) + ' ms') : '所选帧未命中';
        line.append(title, make('small', meta.tag + ' · ' + meta.source), make('span', metric));
        if (other && (time || stats.count && other.count)) line.append(make('small', 'Δ Total ' + signed((row?.totalMs ?? 0) - (old?.totalMs ?? 0)) +
          ' ms · Δ ' + ((row?.count ?? 0) - (old?.count ?? 0)) + (time ? ' Calls' : ' 样点')));
        if (!hasChildren) { const leaf = make('div', null, 'chain-leaf'); leaf.append(line); container.append(leaf); continue; }
        const details = make('details'), summary = make('summary'), children = make('div');
        summary.append(line); details.append(summary, children); container.append(details);
        details.open = open.has(chain) || query.length > 0 || !bottom && !ancestors.length && meta.name === '(root)';
        const hydrate = () => {
          if (details.open && !children.hasChildNodes()) build(children, row?.children, old?.children, path);
        };
        details.addEventListener('toggle', () => {
          if (!details.isConnected) return;
          if (details.open) open.add(chain); else open.delete(chain);
          hydrate();
        });
        if (details.open) hydrate();
      }
    };
    build(out, view.roots, pinned?.roots, []);
    if (!out.children.length) out.append(make('p', query.length ? '没有匹配的调用链。' : '此窗口没有记录到可显示的调用链。'));
  }
  function setSection(next) {
    if (section === next) return;
    section = next; open.clear(); cache = new Map();
    thread.replaceChildren(...next.tracks.map(row => {
      const option = make('option', row.label); option.value = row.id; return option;
    }));
    mode.value = 'sample'; direction.value = 'top'; scope.value = 'callback'; filter.value = '';
    updateChain([], '');
    id('range-start').value = next.frames[0]?.frameId ?? '';
    id('range-end').value = next.frames.at(-1)?.frameId ?? '';
    id('range-report').replaceChildren();
    id('range-rank').replaceChildren();
  }
  for (const control of [thread, scope, mode, direction]) control.onchange = () => {
    open.clear(); updateChain([], '');
    id('range-report').replaceChildren(); id('range-rank').replaceChildren();
    render();
  };
  filter.oninput = render;
  id('range-run').onclick = summarize;
  id('range-use-frame').onclick = () => { if (frame) id('range-start').value = frame.frameId; };
  id('range-use-end').onclick = () => { if (frame) id('range-end').value = frame.frameId; };
  return {
    update(next, selected, pinned) { setSection(next); frame = selected; reference = pinned; render(); },
    showScope(path) {
      if (!path.length) return;
      thread.value = 'main'; mode.value = 'timing'; direction.value = 'top'; scope.value = 'callback'; filter.value = '';
      let chain = '';
      for (const node of path) { chain += (chain ? '/' : '') + node; open.add(chain); }
      updateChain(path, chain); render(); out.scrollIntoView({ block: 'nearest' });
    },
  };
}
