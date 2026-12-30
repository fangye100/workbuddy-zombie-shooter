import { locateProfileNodes } from './frame-profiler-model.mjs';
import { installDeepProfiler } from './frame-profiler-probes.mjs';

/** Flat child sessions on this page; do not discover or attach through browser scope. */
export function deepWorkers(cdp, ws, interval) {
  const pageId = cdp.sessionId, children = new Map(), discoveryErrors = [], ended = [];
  let current = null;
  const send = (worker, method, params) => cdp.send(method, params, worker.sessionId);
  const evalIn = async (worker, expression) => {
    const response = await send(worker, 'Runtime.evaluate', { expression, returnByValue: true });
    if (response.exceptionDetails) throw Error(response.exceptionDetails.text);
    return response.result.value;
  };
  const clock = worker => evalIn(worker, '[performance.now(),performance.timeOrigin]');
  const attach = sessionId => cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false,
    flatten: true, filter: [{ type: 'worker' }, { exclude: true }] }, sessionId);

  function record(worker, joinedDuring) {
    const row = { targetId: worker.targetId, url: worker.url, joinedDuring, detached: false, status: 'starting' };
    const ticket = { worker, row, running: false, marked: false };
    current.set(worker.sessionId, ticket);
    ticket.started = (async () => {
      try {
        await worker.ready;
        if (worker.detached) { row.detached = true; row.status = 'detached'; return; }
        row.url = worker.url;
        row.startClock = [await clock(worker)];
        await send(worker, 'Profiler.start');
        ticket.running = true;
        row.startClock.push(await clock(worker));
        row.status = 'recording';
        try {
          await evalIn(worker, '__frameDeep.begin()');
          ticket.marked = true;
        } catch (error) { row.markerError = error.message; }
      } catch (error) {
        row.status = worker.detached ? 'detached' : 'error';
        row.error = error.message;
      }
    })();
    return ticket.started;
  }

  function monitor(event) {
    const { method, params, sessionId } = JSON.parse(event.data);
    const owner = children.get(sessionId);
    if (owner && method === 'Debugger.scriptParsed') {
      const { scriptId, url, sourceMapURL } = params;
      owner.scripts[scriptId] = { url, sourceMapURL };
      if (!owner.url && url) owner.url = url;
    }
    if (sessionId !== pageId && !owner) return;
    if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'worker' && !children.has(params.sessionId)) {
      const worker = { sessionId: params.sessionId, targetId: params.targetInfo.targetId,
        url: params.targetInfo.url, scripts: Object.create(null), detached: false };
      children.set(worker.sessionId, worker);
      worker.ready = (async () => {
        await Promise.all([send(worker, 'Debugger.enable'), send(worker, 'Profiler.enable'),
          evalIn(worker, '(' + installDeepProfiler + ')()')]);
        await send(worker, 'Profiler.setSamplingInterval', { interval });
      })();
      worker.ready.catch(error => { worker.error = error.message; });
      attach(worker.sessionId).catch(error => { if (!worker.detached) worker.nestedError = error.message; });
      if (current) record(worker, true);
    }
    if (method === 'Target.detachedFromTarget') {
      const child = children.get(params.sessionId);
      if (!child) return;
      child.detached = true;
      const ticket = current?.get(params.sessionId);
      if (ticket) ticket.row.detached = true;
      ended.push({ targetId: child.targetId, url: child.url, status: 'detached-before', detached: true });
      children.delete(params.sessionId);
    }
  }
  ws.addEventListener('message', monitor);
  return {
    async discover() {
      try { await attach(pageId); } catch (error) { discoveryErrors.push(error.message); }
    },
    async begin() {
      current = new Map();
      await Promise.all([...children.values()].map(worker => record(worker, false)));
    },
    async end() {
      const tickets = [...(current?.values() ?? [])];
      const previous = ended.filter(row => !tickets.some(ticket => ticket.row.targetId === row.targetId));
      current = null;
      const rows = await Promise.all(tickets.map(async ticket => {
        const { worker, row } = ticket;
        await ticket.started;
        if (ticket.running) try {
          row.stopClock = [await clock(worker)];
          ({ profile: row.profile } = await send(worker, 'Profiler.stop'));
          row.stopClock.push(await clock(worker));
          row.status = 'captured';
        } catch (error) {
          row.status = worker.detached ? 'detached' : 'error';
          row.error = error.message;
        }
        if (ticket.marked) try { row.timing = await evalIn(worker, '__frameDeep.end()'); }
        catch (error) { row.markerError = error.message; }
        row.detached ||= worker.detached;
        row.url = worker.url || row.url;
        row.nestedError = worker.nestedError;
        if (row.profile) row.locations = locateProfileNodes(row.profile.nodes, worker.scripts);
        return row;
      }));
      return { rows: [...rows, ...previous], discoveryErrors: [...discoveryErrors] };
    },
  };
}
