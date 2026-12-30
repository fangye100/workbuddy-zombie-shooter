export function attachGpuDebugger({ id, make, table, button, ms, targetCommand, showScope }) {
  const cached = new WeakMap(), filter = id('gpu-filter');
  let frame, timing, step = 0;
  function sequence() {
    if (!cached.has(frame)) {
      const entries = [], passStarts = new Map();
      for (const pass of frame.passes) {
        passStarts.set(pass, entries.length);
        entries.push({ pass, event: null });
        for (const event of pass.events) entries.push({ pass, event });
      }
      cached.set(frame, { entries, passStarts });
    }
    return cached.get(frame);
  }
  function chain(span) {
    const path = timing ? timingPath(timing, span) : [];
    if (!path.length) return make('small', '此处没有关联的同步探针范围。', 'hint');
    const names = path.map(node => timing.methods[node].name).join(' → ');
    return button(names, () => showScope(path));
  }
  function render() {
    const { entries, passStarts } = sequence(), row = entries[step];
    const passes = id('passes'), events = id('events'), details = id('target');
    const submit = id('gpu-cpu-submit');
    submit.replaceChildren();
    for (const window of frame.canvasSubmitWindows ?? []) {
      const block = make('p', '主画布提交 CPU 同步边界 · ' + ms(window.end - window.start) + ' ms ');
      block.append(chain(window.cpuSpan)); submit.append(block);
    }
    id('gpu-previous').disabled = step === 0;
    id('gpu-next').disabled = step >= entries.length - 1;
    id('gpu-step').textContent = entries.length ? (step + 1) + ' / ' + entries.length : '—';
    passes.replaceChildren(); events.replaceChildren(); details.replaceChildren();
    if (!row) { passes.append(make('p', '此回调没有主画布 GPU Pass 记录。')); return; }
    const pct = n => Number.isFinite(n) && Number.isFinite(frame.gpuMs) && frame.gpuMs > 0 ? (n / frame.gpuMs * 100).toFixed(1) + '%' : '—';
    const pick = value => { step = value; render(); };
    passes.append(table(['序号', '类型', 'Pass', 'GPU ms', '占已计时 Pass 合计', '已记录事件'], frame.passes.map(pass => {
      const control = button(pass.label, () => pick(passStarts.get(pass)));
      control.setAttribute('aria-pressed', String(row.pass === pass));
      return [pass.passIndex, pass.kind, control, ms(pass.ms), pct(pass.ms), pass.events.length];
    })));
    const { pass, event } = row, first = passStarts.get(pass), query = filter.value.toLowerCase().trim();
    const visible = pass.events.map((event, index) => ({ event, index: first + index + 1 }))
      .filter(item => !query || item.index === step || JSON.stringify(item.event).toLowerCase().includes(query));
    const selected = visible.findIndex(item => item.index === step), start = Math.max(0, selected - 30);
    events.append(make('p', pass.label + ' · ' + visible.length + ' 条匹配记录' + (visible.length > 100 ? ' · 显示当前记录附近最多 100 条' : '')));
    events.append(table(['步', '操作', '管线', '对象／批次', '顶点／索引', '实例', '状态'], visible.slice(start, start + 100).map(({ event, index }) => {
      const control = button(String(index + 1), () => pick(index));
      control.setAttribute('aria-pressed', String(index === step));
      return [control, event.op, event.pipeline, event.target && button(event.target.name, () => pick(index)),
        event.count, event.instances, event.skipped ? 'B 跳过' : '已编码'];
    })));
    if (event) {
      details.append(make('h3', event.op + ' · ' + (event.target?.name ?? event.pipeline ?? pass.label)),
        chain(event.cpuSpan ?? pass.cpuSpan), make('pre', JSON.stringify(event, null, 2)));
      if (event.target?.key) details.append(targetCommand(event.target.key));
    } else {
      details.append(make('h3', pass.kind + ' · ' + pass.label), chain(pass.cpuSpan));
    }
  }
  id('gpu-previous').onclick = () => { if (step > 0) { step--; render(); } };
  id('gpu-next').onclick = () => { if (frame && step < sequence().entries.length - 1) { step++; render(); } };
  filter.oninput = () => { if (frame) render(); };
  return {
    update(next, trace) { if (frame !== next) step = 0; frame = next; timing = trace; render(); },
    showPass(index) {
      const pass = frame?.passes.find(row => row.passIndex === index);
      if (!pass) return;
      step = sequence().passStarts.get(pass); render();
      id('passes').scrollIntoView({ block: 'start' });
    },
  };
}
