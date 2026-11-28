import test from 'node:test';
import assert from 'node:assert/strict';
import { createUploadHeartbeat } from './uploadHeartbeatController.js';
const flush = () => new Promise(resolve => setImmediate(resolve));
function clock() {
  let time = 0, sequence = 0; const timers = new Map();
  return { now: () => time, timers,
    setTimer(fn, ms) { const id = ++sequence; timers.set(id, { fn, at: time + ms, delay: ms }); return id; },
    clearTimer(id) { timers.delete(id); }, jump(ms) { time += ms; },
    async advance(ms) {
      const end = time + ms;
      for (let n = 0; n < 1000; n++) {
        const item = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!item) break;
        timers.delete(item[0]); time = Math.max(time, item[1].at); item[1].fn(); await flush();
        if (n === 999) throw Error('fixture timer loop');
      }
      time = end; await flush();
    },
    async fire(id) { const t = timers.get(id); assert.ok(t); timers.delete(id); t.fn(); await flush(); },
  };
}
const settings = (c, extra = {}) => ({ now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, ...extra });

test('video-compatible hard deadline fires despite hung heartbeat requests and clears owned timers', async () => {
  const c = clock(); let expired = 0; const signals = [];
  const hb = createUploadHeartbeat('/heartbeat', settings(c, { deadlineMs: 60000, requestTimeoutMs: 10000,
    backoffs: [0], request(_url, opts) { signals.push(opts.signal); return new Promise(() => {}); }, onTimeout() { expired++; } }));
  await flush(); await c.advance(60000);
  assert.equal(expired, 1); assert.equal(c.timers.size, 0); assert.ok(signals.every(s => s.aborted));
  hb.stop(); await c.advance(60000); assert.equal(expired, 1);
});

test('408 and 429 retry with backoff rather than definitive-terminal reconciliation or a tight loop', async () => {
  for (const status of [408, 429]) {
    const c = clock(), at = []; let expired = 0, uncertain = 0, success = 0;
    const hb = createUploadHeartbeat('/heartbeat', settings(c, { deadlineMs: 12000, intervalMs: 5000, backoffs: [0, 1000, 2000],
      request: async () => { at.push(c.now()); return { ok: false, status, data: { code: 'RATE_LIMITED' } }; },
      onTimeout() { expired++; }, onUncertain() { uncertain++; }, onSuccess() { success++; } }));
    await flush(); await c.advance(12000);
    assert.deepEqual(at, [0, 1000, 3000, 8000, 9000, 11000]);
    assert.equal(expired, 1); assert.equal(uncertain, 0); assert.equal(success, 0); assert.equal(c.timers.size, 0); hb.stop();
  }
});

test('the existing video caller with only onTimeout keeps retrying429 and stops at its default60second deadline', async () => {
  const c = clock(); let calls = 0, expired = 0;
  createUploadHeartbeat('/api/upload/video/heartbeat', settings(c, {
    request: async () => { calls++; return { ok: false, status: 429 }; }, onTimeout() { expired++; } }));
  await flush(); await c.advance(59000); assert.equal(expired, 0); assert.ok(calls > 1 && calls < 30);
  await c.advance(1000); assert.equal(expired, 1); assert.equal(c.timers.size, 0);
});

test('only typed terminal heartbeat invokes terminal callback; legacy video bare404 stays non-timeout', async () => {
  for (const body of [null, { code: 'UPLOAD_NOT_FOUND' }, { state: 'aborted', code: 'UPLOAD_ABORTED' }, { state: 'completed', code: 'UPLOAD_COMPLETED' }]) {
    const c = clock(); let terminal = 0, uncertain = 0, expired = 0;
    createUploadHeartbeat('/heartbeat', settings(c, { request: async () => ({ ok: false, status: 404, data: body }),
      onTerminal() { terminal++; }, onUncertain() { uncertain++; }, onTimeout() { expired++; } }));
    await flush(); await c.advance(120000);
    assert.equal(terminal, body?.state ? 1 : 0); assert.equal(uncertain, body?.state ? 0 : 1); assert.equal(expired, 0); assert.equal(c.timers.size, 0);
  }
});

test('expected heartbeat completion after stop cannot abort finalization or schedule another tick', async () => {
  const c = clock(); let release, terminal = 0, expired = 0;
  const hb = createUploadHeartbeat('/heartbeat', settings(c, { request: () => new Promise(resolve => { release = resolve; }),
    onTerminal() { terminal++; }, onTimeout() { expired++; } }));
  await flush(); hb.stop(); release({ ok: false, status: 404, data: { state: 'aborted', code: 'UPLOAD_ABORTED' } });
  await flush(); await c.advance(120000);
  assert.equal(terminal, 0); assert.equal(expired, 0); assert.equal(c.timers.size, 0);
});

test('stopping while retry backoff is pending settles that wait and removes every timer', async () => {
  const c = clock(); let calls = 0;
  const hb = createUploadHeartbeat('/heartbeat', settings(c, { request: async () => { calls++; return { ok: false, status: 503 }; } }));
  await flush(); assert.equal(calls, 1); hb.stop(); await flush(); await c.advance(120000);
  assert.equal(calls, 1); assert.equal(c.timers.size, 0);
});

test('attachment resume after3minutes gets a bounded authoritative probe before declaring timeout', async () => {
  const c = clock(); let calls = 0, expired = 0; const successes = [];
  const hb = createUploadHeartbeat('/heartbeat', settings(c, { deadlineMs: 180000, reconcileOnExpiry: true,
    request: async () => { calls++; return { ok: true, status: 204 }; }, onTimeout() { expired++; }, onSuccess(at) { successes.push(at); } }));
  await flush(); c.jump(210000); assert.equal(await hb.resume(), true);
  assert.equal(expired, 0); assert.equal(calls, 2); assert.deepEqual(successes, [0, 210000]);
  hb.stop(); assert.equal(c.timers.size, 0);
});

test('even an overdue deadline delivered before visibility uses one probe and a real10second grace bound', async () => {
  const c = clock(); let calls = 0, expired = 0, healthy = true;
  const hb = createUploadHeartbeat('/heartbeat', settings(c, { deadlineMs: 180000, reconcileOnExpiry: true,
    request: async () => { calls++; return healthy ? { ok: true, status: 204 } : new Promise(() => {}); }, onTimeout() { expired++; } }));
  await flush(); const deadline = [...c.timers].find(([, t]) => t.delay === 180000)[0];
  healthy = false; c.jump(210000); await c.fire(deadline);
  assert.equal(expired, 0); assert.equal(calls, 2);
  await c.advance(9999); assert.equal(expired, 0); await c.advance(1); assert.equal(expired, 1); assert.equal(c.timers.size, 0); hb.stop();
});

test('HTTP200 non-heartbeat content never renews liveness, including the expiry probe', async () => {
  const c = clock(); let expired = 0, accepted = 0;
  createUploadHeartbeat('/heartbeat', settings(c, { deadlineMs: 10000, reconcileOnExpiry: true, backoffs: [0], intervalMs: 5000,
    request: async () => ({ ok: true, status: 200, data: null }), onSuccess() { accepted++; }, onTimeout() { expired++; } }));
  await flush(); await c.advance(10000);
  assert.equal(accepted, 0); assert.equal(expired, 1); assert.equal(c.timers.size, 0);
});
