export function attachRankingSort(table, defaultKey, refresh) {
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

export function orderRankingRows(rows, read, descending) {
  const missing = value => typeof value !== 'string' && !Number.isFinite(value);
  return rows.map(row => ({ row, value: read(row) })).sort((a, b) => {
    if (missing(a.value)) return Number(!missing(b.value));
    if (missing(b.value)) return -1;
    const difference = typeof a.value === 'string' ? a.value.localeCompare(b.value) : a.value - b.value;
    return descending ? -difference : difference;
  }).map(entry => entry.row);
}

export function settlementPhaseLabel(phase, detail = false) {
  switch (phase) {
    case 'afterSubmit': return detail ? '上一帧提交后尾段' : '提交后';
    case 'betweenCallbacks': return detail ? '回调间空档' : '回调间';
    case 'throughSubmit': return detail ? '本帧回调进入至提交返回' : '至提交返回';
    case 'withoutSubmit': return '无主画布提交';
    default: return '时点未知';
  }
}

/** The offline selector renders one page of frames after it opens. */
export function attachFrameRankings({ id, make, button, ms, loc, choose, skillName, pendingSkill, cpuRanking }) {
  const frameTable = id('frame-ranking'), castOnly = id('cast-only');
  const pageSize = 8, sections = new WeakMap();
  let section, index, endpoints, page = 0, visible, positions, shown, shownPage;
  const frameSort = attachRankingSort(frameTable, 'interval', setOrder);
  const share = (n, wall) => wall > 0 ? 100 * n / wall : null;
  const percent = value => Number.isFinite(value) ? value.toFixed(2) + '%' : '—';
  const traceMs = us => Number.isFinite(us) ? us / 1000 : null;
  const frames = () => section.frames;
  const ranking = i => cpuRanking(frames()[i], section.tracks[0], 'auto');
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

  function setOrder() {
    const { indices, orders, views } = sections.get(section), { key, descending } = frameSort();
    const orderKey = key + '/' + descending;
    if (!orders.has(orderKey)) orders.set(orderKey, orderRankingRows(indices, i => frameValue[key](frames()[i], i), descending));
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
    const held = make('span', '', 'rank-pin'); held.hidden = true;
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
    const castLabel = event => skillName(event) + ' · tick ' + event.tick + ' · ' + settlementPhaseLabel(event.phase);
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
      held.textContent = i === endpoints.a ? 'A' : i === endpoints.b ? 'B' : '';
      held.hidden = !held.textContent;
    }
    const first = page * pageSize, last = Math.min(first + pageSize, visible.length);
    const detail = visible.length ? (first + 1) + '–' + last + ' / ' + visible.length + ' 帧' : castOnly.checked ? '此段没有观测到技能结算' : '此段没有帧';
    id('frame-page-status').textContent = castOnly.checked && frames()[index] && !positions.has(index) ?
      detail + ' · 所选 #' + frames()[index].frameId + ' 在筛选之外' : detail;
  }

  id('frame-page-prev').onclick = () => { page--; renderFrames(); };
  id('frame-page-next').onclick = () => { page++; renderFrames(); };
  castOnly.onchange = setOrder;
  return {
    update(next, selected, comparison) {
      const selectionChanged = section !== next || index !== selected;
      index = selected; endpoints = comparison;
      if (section !== next) {
        section = next; castOnly.checked = false;
        if (!sections.has(section)) sections.set(section, { indices: [...frames().keys()], orders: new Map(), views: new Map() });
        setOrder();
      }
      if (selectionChanged && positions.has(index)) page = Math.floor(positions.get(index) / pageSize);
      renderFrames();
    },
  };
}
