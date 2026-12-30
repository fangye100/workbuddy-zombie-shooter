/** The offline report renders only one page of frame rows at a time. */
export function attachFrameRankings({ id, make, button, ms, loc, choose, skillName, pendingSkill }) {
  const frameTable = id('frame-ranking'), functionTable = id('function-ranking'), castOnly = id('cast-only');
  const pageSize = 8;
  const sections = new WeakMap();
  let section, index, pinned, page = 0, visible, positions, shown, shownPage, displayedFunctions;

  function sortControl(table, defaultKey, refresh) {
    let key = defaultKey, descending = true;
    const buttons = [...table.tHead.querySelectorAll('button[data-sort]')];
    const update = () => {
      for (const control of buttons) {
        if (control.dataset.sort === key) control.parentElement.setAttribute('aria-sort', descending ? 'descending' : 'ascending');
        else control.parentElement.removeAttribute('aria-sort');
      }
    };
    for (const control of buttons) control.onclick = () => {
      descending = control.dataset.sort === key ? !descending : control.dataset.sort !== 'name';
      key = control.dataset.sort;
      update(); refresh();
    };
    update();
    return () => ({ key, descending });
  }
  const frameSort = sortControl(frameTable, 'interval', setOrder);
  const functionSort = sortControl(functionTable, 'self', renderFunctions);
  const missing = value => typeof value !== 'string' && !Number.isFinite(value);
  function ordered(rows, read, descending) {
    return rows.map(row => ({ row, value: read(row) })).sort((a, b) => {
      if (missing(a.value)) return Number(!missing(b.value));
      if (missing(b.value)) return -1;
      const difference = typeof a.value === 'string' ? a.value.localeCompare(b.value) : a.value - b.value;
      return descending ? -difference : difference;
    }).map(entry => entry.row);
  }
  const share = (n, wall) => wall > 0 ? 100 * n / wall : null;
  const percent = value => Number.isFinite(value) ? value.toFixed(2) + '%' : '—';
  const traceMs = us => Number.isFinite(us) ? us / 1000 : null;
  const frames = () => section.frames;
  const ranking = i => {
    const { profiles } = sections.get(section);
    if (!profiles.has(i)) profiles.set(i, frameFunctionRanking(frames()[i], section.tracks[0]));
    return profiles.get(i);
  };
  const frameValue = {
    frame: f => f.frameId,
    interval: f => f.submitSpan?.totalMs,
    cpu: f => f.cpuMs,
    gpu: f => f.gpuMs,
    hotspot: (f, i) => {
      const { hotspot, wallMs } = ranking(i);
      return hotspot ? share(hotspot.selfMs, wallMs) : null;
    },
    gap: f => traceMs(f.trace?.gap?.wallUs),
    thread: f => traceMs(f.trace?.callback?.threadUs),
  };
  const location = row => row.source || (row.location && loc(row.location)) || '';
  const settlementNote = { afterSubmit: '提交后', betweenCallbacks: '回调间', throughSubmit: '至提交返回' };

  function setOrder() {
    const { indices, orders, views } = sections.get(section), { key, descending } = frameSort();
    const orderKey = key + '/' + descending;
    if (!orders.has(orderKey)) orders.set(orderKey, ordered(indices, i => frameValue[key](frames()[i], i), descending));
    const viewKey = orderKey + '/' + castOnly.checked;
    if (!views.has(viewKey)) {
      const sorted = orders.get(orderKey), rows = castOnly.checked ? sorted.filter(i => frames()[i].settlements?.length) : sorted;
      views.set(viewKey, { rows, positions: new Map(rows.map((i, position) => [i, position])) });
    }
    ({ rows: visible, positions } = views.get(viewKey));
    page = 0; shown = null;
    renderFrames();
  }

  function showFrame(i) {
    const f = frames()[i], row = make('tr');
    const control = button('#' + f.frameId, () => choose(i)); control.dataset.frame = f.frameId;
    const held = make('span', '固定', 'rank-pin'); held.hidden = true;
    row.insertCell().append(control, held);
    const numberCell = (key, tone) => {
      const cell = row.insertCell();
      cell.className = 'rank-num ' + tone;
      cell.textContent = ms(frameValue[key](f));
      return cell;
    };
    const interval = numberCell('interval', 'a'); interval.title = f.submitSpan?.reason ?? '';
    numberCell('cpu', 'b'); numberCell('gpu', 'c');
    const { hotspot, wallMs, evidence } = ranking(i), hot = row.insertCell();
    hot.className = 'rank-hotspot';
    if (hotspot) {
      const estimated = evidence === 'sample';
      hot.append(make('strong', hotspot.name), make('small', (estimated ? '≈ ' : '') + ms(hotspot.selfMs) + ' ms · ' + percent(share(hotspot.selfMs, wallMs)), 'rank-num'));
      hot.title = [hotspot.name, location(hotspot), (estimated ? 'CDP 采样估算' : '同步计时') + ' · 自身 ' + ms(hotspot.selfMs) + ' ms'].filter(Boolean).join(' · ');
    } else hot.textContent = '—';
    const skill = row.insertCell();
    const castLabel = event => skillName(event) + ' · tick ' + event.tick + (settlementNote[event.phase] ? ' · ' + settlementNote[event.phase] : '');
    for (const event of f.settlements ?? []) skill.append(make('div', castLabel(event), 'cast'));
    for (const event of f.submitSpan?.settlements ?? []) {
      if (event.phase === 'afterSubmit') skill.append(make('small', '上帧 ' + castLabel(event), 'rank-context'));
    }
    if (f.pendingCast) skill.append(make('small', '编码时 · ' + pendingSkill(f), 'rank-context'));
    if (!skill.childNodes.length) skill.textContent = '—';
    const gap = numberCell('gap', ''), thread = numberCell('thread', '');
    gap.title = f.trace?.gap?.reason ?? '';
    thread.title = f.trace?.callback?.reason ?? f.trace?.callback?.clockIssue ?? '';
    return { row, i, control, held };
  }

  function renderFrames() {
    if (!shown || shownPage !== page) {
      const first = page * pageSize, last = Math.min(first + pageSize, visible.length);
      shown = visible.slice(first, last).map(showFrame); shownPage = page;
      frameTable.tBodies[0].replaceChildren(...shown.map(entry => entry.row));
      id('frame-page-prev').disabled = page === 0;
      id('frame-page-next').disabled = last === visible.length;
    }
    for (const { row, i, control, held } of shown) {
      row.classList.toggle('rank-selected', i === index);
      control.setAttribute('aria-current', String(i === index));
      held.hidden = i !== pinned;
    }
    const first = page * pageSize, last = Math.min(first + pageSize, visible.length);
    const detail = visible.length ? (first + 1) + '–' + last + ' / ' + visible.length + ' 帧' : castOnly.checked ? '此段没有观测到技能结算' : '此段没有帧';
    id('frame-page-status').textContent = castOnly.checked && frames()[index] && !positions.has(index) ?
      detail + ' · 所选 #' + frames()[index].frameId + ' 在筛选之外' : detail;
  }

  function timeCell(row, value, wallMs, estimated, tone) {
    const cell = row.insertCell(), ratio = share(value, wallMs);
    cell.className = 'rank-time rank-num ' + tone;
    const valueLine = make('div', null, 'rank-time-value');
    valueLine.append(make('strong', (estimated ? '≈ ' : '') + ms(value)), make('span', (estimated ? '≈ ' : '') + percent(ratio)));
    const meter = make('div', null, 'rank-meter'), bar = make('span');
    meter.setAttribute('aria-hidden', 'true');
    bar.style.width = Math.max(0, Math.min(100, ratio ?? 0)) + '%';
    meter.append(bar); cell.append(valueLine, meter);
  }

  function renderFunctions() {
    displayedFunctions = frames()[index];
    const report = displayedFunctions && ranking(index);
    id('function-title').textContent = report ? '帧 #' + displayedFunctions.frameId + ' · 函数耗时' : '函数耗时';
    const note = id('function-evidence');
    if (!report || report.wallMs === null) note.textContent = report ? 'CPU 回调边界缺失，帧占比不可用。' : '选择一帧查看函数排名。';
    else if (!report.wallMs) note.textContent = 'CPU 回调墙钟为 0 ms，帧占比不可用。';
    else {
      const basis = '帧占比基于 CPU 回调墙钟 ' + ms(report.wallMs) + ' ms。';
      const coverage = report.evidence === 'timing' ? '同步探针 · 已记录的函数和标记。总耗时含子调用。' : report.evidence === 'sample' ?
        'CDP 采样估算 · 覆盖 ' + ms(displayedFunctions.cpuEstimateMs) + ' ms，调用次数不可用。' : '没有可排行的同步计时或函数样点。';
      note.textContent = basis + ' ' + coverage;
    }
    const { key, descending } = functionSort(), estimated = report?.evidence === 'sample';
    const fields = { name: 'name', calls: 'calls', total: 'totalMs', self: 'selfMs' };
    const rows = ordered(report?.rows ?? [], row => row[fields[key]], descending);
    const body = functionTable.tBodies[0];
    body.replaceChildren();
    for (const result of rows) {
      const row = body.insertRow(), name = row.insertCell(), calls = row.insertCell();
      name.append(make('strong', result.name || '未命名'), ...(result.kind === 'marker' ? [make('small', '标记', 'rank-context')] : []));
      name.title = location(result);
      calls.className = 'rank-num'; calls.textContent = result.calls ?? '—';
      timeCell(row, result.totalMs, report.wallMs, estimated, 'rank-total');
      timeCell(row, result.selfMs, report.wallMs, estimated, 'rank-self');
    }
    functionTable.hidden = !rows.length;
  }

  id('frame-page-prev').onclick = () => { page--; renderFrames(); };
  id('frame-page-next').onclick = () => { page++; renderFrames(); };
  castOnly.onchange = setOrder;
  return {
    update(next, selected, referenceIndex) {
      const selectionChanged = section !== next || index !== selected;
      index = selected; pinned = referenceIndex;
      if (section !== next) {
        section = next; castOnly.checked = false;
        if (!sections.has(section)) sections.set(section, { indices: [...frames().keys()], orders: new Map(), views: new Map(), profiles: new Map() });
        setOrder();
      }
      if (selectionChanged && positions.has(index)) page = Math.floor(positions.get(index) / pageSize);
      renderFrames();
      if (selectionChanged || displayedFunctions !== frames()[index]) renderFunctions();
    },
  };
}
