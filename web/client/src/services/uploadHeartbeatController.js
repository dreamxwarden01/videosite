// Shared scheduling core. Deadlines run independently of a hung request. The
// attachment caller may make one bounded authority probe on expiry/resume;
// only an accepted heartbeat moves its last-success clock.
export function createUploadHeartbeat(url, { onTimeout, onTerminal, onUncertain, onSuccess, request,
  now = Date.now, initialLastSuccess, setTimer = setTimeout, clearTimer = clearTimeout,
  intervalMs = 5000, deadlineMs = 60000, requestTimeoutMs = 10000,
  backoffs = [0, 1000, 2000, 3000, 4000], reconcileOnExpiry = false } = {}) {
  let stopped = false, tickTimer = null, deadlineTimer = null, delayed = null, activeRequest = null;
  let generation = 0, probing = null;
  let lastSuccess = Number.isFinite(initialLastSuccess) ? initialLastSuccess : now();
  const safe = (fn, value) => { try { fn?.(value); } catch { /* UI callback */ } };
  const interrupt = () => {
    clearTimer(tickTimer);
    activeRequest?.cancel();
    if (delayed) { clearTimer(delayed.timer); delayed.resolve(false); delayed = null; }
  };
  const stop = () => { if (!stopped) { stopped = true; generation++; interrupt(); clearTimer(deadlineTimer); } };
  const expire = () => { if (!stopped) { stop(); safe(onTimeout); } };
  const terminal = response => {
    if (!(response?.status >= 400 && response.status < 500) || [408, 429].includes(response.status)) return false;
    stop();
    const data = response.data;
    if (data?.state === 'aborted' && data.code === 'UPLOAD_ABORTED'
      || data?.state === 'completed' && data.code === 'UPLOAD_COMPLETED') safe(onTerminal, data);
    else safe(onUncertain, response);
    return true;
  };
  const attempt = () => new Promise(resolve => {
    const controller = new AbortController(); let settled = false;
    const finish = value => {
      if (settled) return; settled = true; clearTimer(timer);
      if (activeRequest === operation) activeRequest = null;
      resolve(value);
    };
    const operation = { cancel() { controller.abort(); finish({ ok: false, status: 0 }); } };
    const timer = setTimer(operation.cancel, requestTimeoutMs);
    activeRequest = operation;
    Promise.resolve().then(() => request(url, { method: 'POST', signal: controller.signal, timeoutMs: requestTimeoutMs }))
      .then(finish, () => finish({ ok: false, status: 0 }));
  });
  const delay = ms => {
    if (stopped) return Promise.resolve(false);
    if (!ms) return Promise.resolve(true);
    return new Promise(resolve => { const timer = setTimer(() => { delayed = null; resolve(!stopped); }, ms); delayed = { timer, resolve }; });
  };
  const armDeadline = () => {
    clearTimer(deadlineTimer);
    deadlineTimer = setTimer(() => { if (reconcileOnExpiry) void resume(); else expire(); }, Math.max(0, deadlineMs - (now() - lastSuccess)));
  };
  const accepted = () => { lastSuccess = now(); armDeadline(); safe(onSuccess, lastSuccess); };
  const tick = async () => {
    if (stopped) return;
    const own = generation;
    for (const backoff of backoffs) {
      if (!await delay(backoff) || stopped || own !== generation) return;
      const response = await attempt();
      if (stopped || own !== generation) return;
      if (response?.ok && response.status === 204) { accepted(); break; }
      if (terminal(response)) return;
    }
    if (!stopped && own === generation) tickTimer = setTimer(tick, intervalMs);
  };
  function resume() {
    if (stopped) return Promise.resolve(false);
    if (probing) return probing;
    generation++; interrupt(); clearTimer(deadlineTimer);
    const own = generation;
    probing = (async () => {
      const response = await attempt();
      if (stopped || own !== generation) return false;
      if (response?.ok && response.status === 204) { accepted(); tickTimer = setTimer(tick, intervalMs); return true; }
      if (terminal(response)) return false;
      if (now() - lastSuccess >= deadlineMs) { expire(); return false; }
      armDeadline(); tickTimer = setTimer(tick, intervalMs); return false;
    })().finally(() => { probing = null; });
    return probing;
  }
  if (reconcileOnExpiry && now() - lastSuccess >= deadlineMs) void resume();
  else { armDeadline(); void tick(); }
  return { stop, resume };
}
