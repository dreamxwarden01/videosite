import test from 'node:test';
import assert from 'node:assert/strict';
import { makeMaterialBatchController } from './materialBatchController.js';
import { createUploadHeartbeat } from './uploadHeartbeatController.js';
import { createMaterialBatchController } from './materialUploadService.js';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate, message = 'fixture did not settle') {
  for (let n = 0; n < 100; n++) { if (predicate()) return; await flush(); }
  assert.ok(predicate(), message);
}
const files = n => Array.from({ length: n }, (_, i) => ({ id: `row-${i}`, index: i,
  file: { name: `${String.fromCharCode(65 + i)}.pdf`, size: 1024, type: 'application/pdf' }, moduleNumber: '1' }));
const ok = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, data });
const fail = (status, code) => ({ ok: false, status, data: { code } });
function harness(count = 3, hooks = {}) {
  let sequence = 0, uploadSequence = 0, materialSequence = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
  const source = hooks.source || files(count), calls = [], puts = [], updates = [], batches = [], heartbeats = [];
  const attempts = new Map(), cancelReceipts = new Set();
  let batch = null, activePuts = 0, maxPuts = 0;
  const snapshot = () => structuredClone(batch);
  const receipt = attempt => ({ state: attempt.state, uploadId: attempt.uploadId, materialId: attempt.materialId, reason: attempt.reason });
  const response = (attempt) => attempt.state === 'active' ? ok({ state: 'active', uploadId: attempt.uploadId,
    uploadUrl: `https://storage.example.invalid/${attempt.uploadId}`, contentType: attempt.contentType,
    expiresAt: '2030-01-01T00:00:00Z' }) : attempt.state === 'completing'
    ? ok({ state: 'completing', uploadId: attempt.uploadId, retryAfterMs: 1000 }, 202) : ok(receipt(attempt));
  async function defaultRequest(url, options) {
    const method = options.method || 'GET', body = options.body;
    if (method === 'POST' && url === '/api/materials/courses/12/batches') {
      if (batch) { if (body.requestId !== batch.requestId) return fail(409, 'BATCH_CONFLICT'); return ok(snapshot()); }
      batch = { batchId: '1', courseId: 12, requestId: body.requestId, cancelVersion: 0, items: body.files.map((f, itemIndex) => ({
        itemIndex, clientId: f.clientId, filename: f.filename, fileSize: f.fileSize, contentType: f.contentType,
        moduleNumber: f.module_number, state: 'queued', uploadId: null, attemptId: null, materialId: null, reason: null,
      })) };
      return ok(snapshot());
    }
    if (url === '/api/materials/batches/1' && method === 'GET') return ok(snapshot());
    const start = /\/batches\/1\/items\/(\d+)\/start$/.exec(url);
    if (start) {
      const item = batch.items[Number(start[1])];
      if (body.cancelVersion !== batch.cancelVersion) return fail(409, 'BATCH_CANCELLED');
      if (item.state === 'completed') return ok(receipt(attempts.get(item.uploadId)));
      if (item.attemptId === body.attemptId) return item.state === 'aborted' ? fail(409, 'ATTEMPT_ABORTED') : response(attempts.get(item.uploadId));
      if (['active', 'completing'].includes(item.state)) return fail(409, 'ATTEMPT_ACTIVE');
      const uploadId = `Upl${String(++uploadSequence).padStart(9, '0')}`;
      const attempt = { ...item, uploadId, attemptId: body.attemptId, state: 'active', materialId: null, reason: null, uploaded: false };
      attempts.set(uploadId, attempt); Object.assign(item, attempt); delete item.uploaded;
      return response(attempt);
    }
    if (url === '/api/materials/batches/1/cancel') {
      if (cancelReceipts.has(body.requestId)) return ok(snapshot());
      if (body.cancelVersion !== batch.cancelVersion) return fail(409, 'BATCH_CANCELLED');
      cancelReceipts.add(body.requestId); batch.cancelVersion++;
      for (const item of batch.items) if (item.state !== 'completed') {
        item.state = 'aborted'; item.reason = 'cancelled';
        if (item.uploadId) Object.assign(attempts.get(item.uploadId), { state: 'aborted', reason: 'cancelled' });
      }
      return ok(snapshot());
    }
    const upload = /\/materials\/(?:uploads\/)?(Upl\d{9})(?:\/(complete|abort))?$/.exec(url);
    if (upload) {
      const a = attempts.get(upload[1]); if (!a) return fail(404, 'UPLOAD_NOT_FOUND');
      if (!upload[2]) return ok(receipt(a));
      if (upload[2] === 'abort') {
        if (a.state !== 'completed') { a.state = 'aborted'; a.reason = 'cancelled'; }
      } else if (a.state !== 'completed') {
        if (a.state === 'aborted') return fail(409, 'UPLOAD_ABORTED');
        if (!a.uploaded) { a.state = 'aborted'; a.reason = 'failed'; }
        else { a.state = 'completed'; a.materialId = ++materialSequence; }
      }
      const item = batch.items[a.itemIndex];
      if (item.uploadId === a.uploadId) Object.assign(item, { state: a.state, materialId: a.materialId, reason: a.reason });
      return ok(receipt(a));
    }
    throw Error(`unexpected fixture request ${method} ${url}`);
  }
  async function request(url, options = {}) {
    const call = { url, method: options.method || 'GET', body: options.body ? structuredClone(options.body) : null };
    calls.push(call);
    const work = () => defaultRequest(url, options);
    return hooks.request ? hooks.request(call, work, state) : work();
  }
  async function put(url, file, type, options) {
    const uploadId = url.split('/').at(-1), a = attempts.get(uploadId);
    const log = { uploadId, itemIndex: a.itemIndex, aborted: false }; puts.push(log);
    activePuts++; maxPuts = Math.max(maxPuts, activePuts);
    const aborted = deferred();
    const onAbort = () => { log.aborted = true; aborted.resolve({ ok: false, status: 0, reason: 'cancelled' }); };
    options.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const operation = hooks.put ? hooks.put({ a, file, type, options, log }, state) : Promise.resolve({ ok: true, status: 200 });
      const result = await Promise.race([operation, aborted.promise]);
      if (result.ok || result.allBytesSent) a.uploaded = true;
      return result;
    } finally { options.signal.removeEventListener('abort', onAbort); activePuts--; }
  }
  const state = { calls, puts, updates, batches, attempts, source, snapshot,
    get batch() { return batch; }, get activePuts() { return activePuts; }, get maxPuts() { return maxPuts; },
    heartbeats, defaultRequest };
  const controller = makeMaterialBatchController(12, source, {
    onUpdate(id, patch) { updates.push({ id, ...patch }); }, onBatch(value) { batches.push(value); },
  }, { request, put, heartbeat(url, options) { const hb = { url, options, stopped: false }; heartbeats.push(hb); const real = hooks.heartbeat?.(url, options, state); return { stop() { hb.stopped = true; real?.stop(); }, resume() { return real?.resume?.(); } }; },
    uuid, now: hooks.now || Date.now, pause: hooks.pause || (async () => {}), apiDelays: [0, 0, 0], putDelays: [0, 0], reconcileRounds: 3, reconcileMs: 1000 });
  state.controller = controller;
  return state;
}

test('one reservation freezes order; no more than five file attempts run, and fast files finish independently', async () => {
  const pending = new Map();
  const f = harness(7, { put({ a }) { const d = deferred(); pending.set(a.itemIndex, d); return d.promise; } });
  const done = f.controller.start(); await until(() => pending.size === 5);
  assert.equal(f.calls.filter(c => c.url.endsWith('/batches') && c.method === 'POST').length, 1);
  assert.equal(f.calls.filter(c => c.url.endsWith('/start')).length, 5);
  pending.get(2).resolve({ ok: true, status: 200 }); await until(() => pending.has(5));
  assert.equal(f.controller.getSnapshot().items[2].status, 'done');
  assert.equal(f.controller.getSnapshot().items[1].status, 'uploading');
  pending.get(0).resolve({ ok: true, status: 200 }); await until(() => pending.has(6));
  for (const d of pending.values()) d.resolve({ ok: true, status: 200 });
  const result = await done;
  assert.equal(result.phase, 'success'); assert.equal(f.maxPuts, 5);
  assert.deepEqual(f.batch.items.map(x => x.clientId), f.source.map(x => x.id));
});

test('a renamed queue item reserves its chosen name while PUT keeps the original File and bytes', async () => {
  const bytes = new Uint8Array([0, 1, 2, 128, 255]);
  const original = new File([bytes], 'original.pdf', { type: 'application/pdf', lastModified: 123456 });
  const source = [{ id: 'row-0', file: original, filename: 'Lecture 3.pdf', moduleNumber: '3' }];
  let transfers = 0;
  const f = harness(1, { source, async put({ file, type }) {
    transfers++;
    assert.equal(file, original); assert.equal(file.name, 'original.pdf');
    assert.equal(file.lastModified, 123456); assert.equal(type, 'application/pdf');
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
    return { ok: true, status: 200 };
  } });
  assert.equal((await f.controller.start()).phase, 'success');
  assert.equal(f.calls[0].body.files[0].filename, 'Lecture 3.pdf');
  assert.equal(f.batch.items[0].filename, 'Lecture 3.pdf'); assert.equal(transfers, 1);
});

test('an explicit invalid filename never falls back to File.name or reaches the network', async t => {
  for (const name of ['', null, 123, 'bad/name.pdf', 'no-extension', 'movie.mp4', '\uD800.pdf']) {
    await t.test(JSON.stringify(name), async () => {
      const source = files(1); source[0].filename = name;
      const f = harness(1, { source });
      const result = await f.controller.start();
      assert.equal(result.phase, 'stage'); assert.equal(result.canEditDraft, true);
      assert.equal(f.calls.length, 0); assert.equal(f.puts.length, 0);
    });
  }
});

test('captured name and File survive later draft mutation and a new upload attempt', async () => {
  const source = files(1), original = source[0].file, originalName = original.name;
  source[0].filename = 'Chosen.pdf';
  let first = true;
  const f = harness(1, { source, put({ file }) {
    assert.equal(file, original);
    if (first) { first = false; return Promise.resolve({ ok: false, status: 400 }); }
    return Promise.resolve({ ok: true, status: 200 });
  } });
  source[0].filename = 'Changed before start.pdf';
  source[0].file = { name: 'Replacement.pdf', size: 20, type: 'application/pdf' };
  const firstResult = await f.controller.start();
  assert.equal(firstResult.items[0].canRetry, true);
  source[0].filename = 'Changed before retry.pdf';
  assert.equal((await f.controller.retry('row-0')).phase, 'success');
  assert.equal(f.batch.items[0].filename, 'Chosen.pdf');
  assert.equal(f.calls.filter(call => call.url.endsWith('/batches')).length, 1);
  assert.equal(f.calls[0].body.files[0].filename, 'Chosen.pdf');
  assert.ok([...f.attempts.values()].every(attempt => attempt.filename === 'Chosen.pdf'));
  assert.equal(original.name, originalName); assert.equal(f.puts.length, 2);
});

test('a reservation echo containing the original name cannot replace the chosen name', async () => {
  const source = files(1); source[0].filename = 'Chosen.pdf';
  const f = harness(1, { source, async request(call, work) {
    const response = await work();
    if (call.url.endsWith('/batches')) response.data.items[0].filename = source[0].file.name;
    return response;
  } });
  const result = await f.controller.start();
  assert.equal(result.uncertain, true); assert.equal(f.puts.length, 0);
  assert.ok(f.calls.every(call => call.body?.files[0].filename === 'Chosen.pdf'));
});

test('a lost reservation or start response replays exact keys without creating another batch/attempt', async () => {
  let reserveDropped = false, startDropped = false;
  const f = harness(1, { async request(call, work) {
    const result = await work();
    if (call.url.endsWith('/batches') && !reserveDropped) { reserveDropped = true; throw Error('lost reserve'); }
    if (call.url.endsWith('/start') && !startDropped) { startDropped = true; throw Error('lost start'); }
    return result;
  } });
  assert.equal((await f.controller.start()).phase, 'success');
  const reserves = f.calls.filter(c => c.url.endsWith('/batches'));
  assert.equal(new Set(reserves.map(c => c.body.requestId)).size, 1);
  const starts = f.calls.filter(c => c.url.endsWith('/start'));
  assert.equal(new Set(starts.map(c => c.body.attemptId)).size, 1);
  assert.equal(f.attempts.size, 1); assert.equal(f.puts.length, 1);
});

test('lost completion is read/replayed without PUT or destructive per-upload abort', async () => {
  let lost = false;
  const f = harness(1, { async request(call, work) {
    const result = await work();
    if (call.url.endsWith('/complete') && !lost) { lost = true; throw Error('lost committed receipt'); }
    return result;
  } });
  const result = await f.controller.start();
  assert.equal(result.items[0].status, 'done'); assert.equal(f.puts.length, 1);
  assert.equal(f.calls.filter(c => c.url.endsWith('/abort')).length, 0);
  assert.equal(f.batch.items[0].materialId, 1);
});

test('unknown full-body PUT asks completion to resolve it instead of sending bytes again', async () => {
  const f = harness(1, { put() { return Promise.resolve({ ok: false, status: 0, allBytesSent: true }); } });
  assert.equal((await f.controller.start()).phase, 'success'); assert.equal(f.puts.length, 1);
  assert.equal(f.calls.filter(c => c.url.endsWith('/complete')).length, 1);
});

test('unknown completion stays checking after bounded reads; Check only resolves the existing receipt', async () => {
  let offline = true;
  const f = harness(1, { request(call, work) {
    if (offline && (call.url.endsWith('/complete') || call.url.includes('/materials/uploads/'))) return Promise.resolve({ ok: false, status: 0 });
    return work();
  } });
  let result = await f.controller.start();
  assert.equal(result.items[0].status, 'checking'); assert.equal(result.items[0].canRetry, false);
  assert.equal(result.canClose, true); assert.equal(result.uncertain, true);
  await f.controller.retry('row-0'); assert.equal(f.attempts.size, 1); assert.equal(f.puts.length, 1);
  offline = false; result = await f.controller.check();
  assert.equal(result.items[0].status, 'done'); assert.equal(f.puts.length, 1); assert.equal(f.attempts.size, 1);
});

test('failed attempt must be acknowledged aborted before Retry creates a new session in the same slot', async () => {
  let first = true;
  const f = harness(1, { put() { if (first) { first = false; return Promise.resolve({ ok: false, status: 400 }); } return Promise.resolve({ ok: true, status: 200 }); } });
  let result = await f.controller.start();
  assert.equal(result.items[0].status, 'error'); assert.equal(result.items[0].canRetry, true);
  const firstId = f.batch.items[0].uploadId;
  result = await f.controller.retry('row-0');
  assert.equal(result.phase, 'success'); assert.notEqual(f.batch.items[0].uploadId, firstId);
  assert.equal(f.batch.items[0].itemIndex, 0); assert.equal(f.batch.items[0].clientId, 'row-0');
  assert.equal(f.calls.filter(c => c.url.endsWith('/batches') && c.method === 'POST').length, 1);
});

test('Cancel stops queued starts synchronously, aborts transfers and retains completed receipts', async () => {
  const hold = new Map();
  const f = harness(8, { put({ a }) { if (a.itemIndex === 0) return Promise.resolve({ ok: true, status: 200 }); const d = deferred(); hold.set(a.itemIndex, d); return d.promise; } });
  const running = f.controller.start(); await until(() => f.controller.getSnapshot().items[0].status === 'done' && f.activePuts === 5);
  const startsBefore = f.calls.filter(c => c.url.endsWith('/start')).length;
  const cancelled = f.controller.cancel();
  await cancelled; await running;
  assert.equal(f.calls.filter(c => c.url.endsWith('/start')).length, startsBefore);
  const result = f.controller.getSnapshot(); assert.equal(result.items[0].status, 'done');
  assert.ok(result.items.slice(1).every(e => e.status === 'cancelled'));
  assert.ok(f.puts.filter(x => x.itemIndex !== 0).every(x => x.aborted));
  assert.equal(f.batch.cancelVersion, 1);
});

test('late active start response after Cancel cannot launch its PUT', async () => {
  const entered = deferred(), release = deferred();
  const f = harness(1, { async request(call, work) {
    const result = await work(); if (call.url.endsWith('/start')) { entered.resolve(); await release.promise; }
    return result;
  } });
  const running = f.controller.start(); await entered.promise;
  const cancel = f.controller.cancel(); await until(() => f.batch.cancelVersion === 1);
  release.resolve(); await cancel; await running;
  assert.equal(f.puts.length, 0); assert.equal(f.controller.getSnapshot().items[0].status, 'cancelled');
});

test('Dispose detaches callbacks immediately and resolves cancellation without touching accepted items', async () => {
  const hold = deferred();
  const f = harness(2, { put({ a }) { return a.itemIndex === 0 ? Promise.resolve({ ok: true, status: 200 }) : hold.promise; } });
  const running = f.controller.start(); await until(() => f.controller.getSnapshot().items[0].status === 'done' && f.activePuts === 1);
  const beforeUpdates = f.updates.length, beforeBatches = f.batches.length;
  await f.controller.dispose(); await running;
  assert.equal(f.updates.length, beforeUpdates); assert.equal(f.batches.length, beforeBatches);
  assert.equal(f.batch.items[0].state, 'completed'); assert.equal(f.batch.items[1].state, 'aborted');
  assert.ok(f.heartbeats.every(h => h.stopped));
});

test('late old-attempt snapshot cannot abort a newly active Retry while another file is working', async () => {
  const failed = new Set(), retryPut = deferred(), otherPut = deferred(), startThird = deferred(), readEntered = deferred(), readRelease = deferred();
  let thirdFailure = true, holdNextRead = false;
  const f = harness(3, {
    async request(call, work) {
      if (call.url.endsWith('/items/2/start') && thirdFailure) {
        thirdFailure = false; await startThird.promise; holdNextRead = true; return fail(503, 'TEMPORARY');
      }
      const result = await work();
      if (call.url === '/api/materials/batches/1' && holdNextRead) {
        holdNextRead = false; readEntered.resolve(); await readRelease.promise;
      }
      return result;
    },
    put({ a }) {
      if (a.itemIndex === 0 && !failed.has(0)) { failed.add(0); return Promise.resolve({ ok: false, status: 400 }); }
      if (a.itemIndex === 0) return retryPut.promise;
      if (a.itemIndex === 1) return otherPut.promise;
      return Promise.resolve({ ok: true, status: 200 });
    },
  });
  const running = f.controller.start(); await until(() => f.controller.getSnapshot().items[0].canRetry);
  startThird.resolve(); await readEntered.promise;
  const retry = f.controller.retry('row-0'); await until(() => f.puts.filter(x => x.itemIndex === 0).length === 2);
  const latest = f.puts.filter(x => x.itemIndex === 0).at(-1);
  readRelease.resolve(); await flush(); await flush();
  assert.equal(latest.aborted, false); assert.equal(f.controller.getSnapshot().items[0].status, 'uploading');
  retryPut.resolve({ ok: true, status: 200 }); otherPut.resolve({ ok: true, status: 200 });
  await retry; await running; assert.equal(f.controller.getSnapshot().phase, 'success'); assert.ok(f.maxPuts <= 5);
});

test('malformed completing reply cannot rebind a known upload to another receipt', async () => {
  let starts = 0;
  const f = harness(1, {
    request(call, work) {
      if (call.url.endsWith('/start') && ++starts > 1) return Promise.resolve(ok({ state: 'completing', uploadId: 'Upl999999999', retryAfterMs: 1000 }, 202));
      return work();
    },
    put() { return Promise.resolve({ ok: false, status: 403 }); },
  });
  const result = await f.controller.start();
  assert.equal(result.items[0].status, 'checking'); assert.equal(result.items[0].canRetry, false);
  assert.ok(!f.calls.some(c => c.url.includes('Upl999999999'))); assert.equal(f.puts.length, 1);
});

test('stale cancel200 is not confirmation; retries retain the original cancel operation ID', async () => {
  const held = deferred(); let staleReplies = 3;
  const f = harness(1, {
    request(call, work, state) {
      if (call.url.endsWith('/cancel') && staleReplies-- > 0) return Promise.resolve(ok(state.snapshot()));
      return work();
    }, put() { return held.promise; },
  });
  const running = f.controller.start(); await until(() => f.activePuts === 1);
  let result = await f.controller.cancel(); await running;
  assert.equal(result.uncertain, true); assert.equal(result.items[0].canRetry, false);
  result = await f.controller.check();
  assert.equal(result.items[0].status, 'cancelled'); assert.equal(result.uncertain, false);
  const calls = f.calls.filter(c => c.url.endsWith('/cancel'));
  assert.equal(new Set(calls.map(c => c.body.requestId)).size, 1);
  assert.equal(new Set(calls.map(c => c.body.cancelVersion)).size, 1);
});

test('closing an all-completed batch sends no gratuitous cancel or abort', async () => {
  const f = harness(2); await f.controller.start(); const before = f.calls.length;
  await f.controller.dispose(); assert.equal(f.calls.length, before);
  assert.ok(f.batch.items.every(e => e.state === 'completed'));
});

test('a cancelled batch can retry one logical slot at the new fence version', async () => {
  let block = true; const held = deferred();
  const f = harness(2, { put() { return block ? held.promise : Promise.resolve({ ok: true, status: 200 }); } });
  const running = f.controller.start(); await until(() => f.activePuts === 2); await f.controller.cancel(); await running;
  block = false; const result = await f.controller.retry('row-1');
  assert.equal(result.items[0].status, 'cancelled'); assert.equal(result.items[1].status, 'done');
  assert.equal(f.calls.filter(c => c.url.endsWith('/start')).at(-1).body.cancelVersion, 1);
  assert.equal(f.batch.items[1].itemIndex, 1); assert.equal(f.batch.items[1].clientId, 'row-1');
});

test('reservation ambiguity freezes metadata and does not create a fresh request ID on Check', async () => {
  let lost = true;
  const f = harness(1, { async request(call, work) {
    const result = await work();
    if (call.url.endsWith('/batches') && lost) throw Error('lost response');
    return result;
  } });
  let result = await f.controller.start(); assert.equal(result.uncertain, true); assert.equal(result.canEditDraft, false); assert.equal(f.puts.length, 0);
  lost = false; result = await f.controller.check(); assert.equal(result.phase, 'success');
  assert.equal(new Set(f.calls.filter(c => c.url.endsWith('/batches')).map(c => c.body.requestId)).size, 1);
});

test('a definitive rejected draft cannot replay on visibility, Check or disposal after the user edits it', async t => {
  const previousDocument = globalThis.document, previousFetch = globalThis.fetch;
  const listeners = new Map(), calls = [];
  globalThis.document = { visibilityState: 'visible',
    addEventListener(type, fn) { listeners.set(type, fn); }, removeEventListener(type) { listeners.delete(type); } };
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: options.body });
    return new Response(JSON.stringify({ code: 'COURSE_FORBIDDEN' }), { status: 403, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = previousFetch; if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });
  const draft = files(2), controller = createMaterialBatchController(12, draft);
  const result = await controller.start();
  assert.equal(result.phase, 'stage'); assert.equal(result.canEditDraft, true); assert.equal(result.reserveUnknown, false);
  draft.splice(0, 1); draft[0].moduleNumber = 'changed';
  globalThis.fetch = async () => { throw Error('a rejected frozen draft must never be sent again'); };
  listeners.get('visibilitychange')(); await flush();
  await controller.check(); await controller.resume(); await controller.dispose();
  assert.equal(calls.length, 1); assert.equal(listeners.size, 0);
  assert.equal(controller.getSnapshot().batchId, null); assert.equal(controller.getSnapshot().uncertain, false);
});

test('an older active batch GET cannot lower a confirmed aborted state for the same attempt', async () => {
  const readEntered = deferred(), readRelease = deferred(), firstPut = deferred(); let dropStart = true, holdRead = false;
  const f = harness(2, {
    async request(call, work) {
      if (call.url.endsWith('/items/1/start') && dropStart) { dropStart = false; holdRead = true; return fail(503, 'TEMPORARY'); }
      const result = await work();
      if (call.url === '/api/materials/batches/1' && holdRead) { holdRead = false; readEntered.resolve(); await readRelease.promise; }
      return result;
    },
    put({ a }) { return a.itemIndex === 0 ? firstPut.promise : Promise.resolve({ ok: true, status: 200 }); },
  });
  const running = f.controller.start(); await readEntered.promise;
  firstPut.resolve({ ok: false, status: 400 }); await until(() => f.controller.getSnapshot().items[0].canRetry);
  readRelease.resolve(); await running;
  assert.equal(f.controller.getSnapshot().items[0].status, 'error');
  assert.equal(f.controller.getSnapshot().items[0].canRetry, true); assert.equal(f.puts.length, 2);
});

test('server transfer-limit conflict retries the same start intent instead of allocating another', async () => {
  let limited = true;
  const f = harness(1, { request(call, work) { if (call.url.endsWith('/start') && limited) { limited = false; return Promise.resolve(fail(409, 'TRANSFER_LIMIT')); } return work(); } });
  assert.equal((await f.controller.start()).phase, 'success');
  const starts = f.calls.filter(c => c.url.endsWith('/start')); assert.equal(starts.length, 2);
  assert.equal(starts[0].body.attemptId, starts[1].body.attemptId); assert.equal(f.puts.length, 1);
});

test('invalid file count fails before any reservation request', async () => {
  const f = harness(51); const result = await f.controller.start();
  assert.equal(result.phase, 'stage'); assert.equal(result.canEditDraft, true); assert.equal(f.calls.length, 0);
});

test('filename and module validation count Unicode characters rather than UTF16 units', async () => {
  let submitted;
  const input = files(1); input[0].file.name = '📎'.repeat(130) + '.pdf'; input[0].moduleNumber = '📚'.repeat(20);
  const controller = makeMaterialBatchController(12, input, {}, { uuid: () => '00000000-0000-4000-8000-000000000001',
    request: async (_url, options) => { submitted = options.body; return fail(403, 'COURSE_FORBIDDEN'); },
    put: async () => { throw Error('not reached'); }, heartbeat: () => ({ stop() {} }) });
  await controller.start(); assert.equal(submitted.files[0].filename, input[0].file.name);
  assert.equal(submitted.files[0].module_number, input[0].moduleNumber);
});

function transferClock() {
  let time = 0, sequence = 0; const timers = new Map();
  const c = { now: () => time, timers, setTimer(fn, ms) { const id = ++sequence; timers.set(id, { fn, at: time + ms }); return id; }, clearTimer(id) { timers.delete(id); },
    delay(ms) { return new Promise(resolve => c.setTimer(resolve, ms)); },
    async advance(ms) {
      const end = time + ms;
      for (let n = 0; n < 2000; n++) {
        const entry = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!entry) break; timers.delete(entry[0]); time = Math.max(time, entry[1].at); entry[1].fn(); await flush();
        if (n === 1999) throw Error('timer loop');
      }
      time = end; await flush();
    } };
  return c;
}

test('controller plus real heartbeat core cannot turn persistent429 into POST/GET reseed spin', async () => {
  const c = transferClock(), pending = deferred(); let beats = 0;
  const f = harness(1, { now: c.now, pause: c.delay, put() { return pending.promise; },
    heartbeat(url, options) { return createUploadHeartbeat(url, { ...options, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
      request: async () => { beats++; return fail(429, 'RATE_LIMITED'); } }); } });
  const running = f.controller.start(); await until(() => f.activePuts === 1);
  await c.advance(180000); await running;
  assert.ok(beats > 1 && beats < 100); assert.equal(f.calls.filter(call => call.url.includes('/materials/uploads/')).length, 0);
  assert.equal(f.controller.getSnapshot().items[0].status, 'error'); assert.equal(f.puts.length, 1); assert.equal(c.timers.size, 0);
});

test('a healthy status GET cannot extend an unconfirmed heartbeat deadline across reseeds', async () => {
  const c = transferClock(), pending = deferred(); let beats = 0;
  const f = harness(1, { now: c.now, pause: c.delay, put() { return pending.promise; },
    heartbeat(url, options) { return createUploadHeartbeat(url, { ...options, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
      request: async () => { beats++; return fail(404, 'UPLOAD_NOT_FOUND'); } }); } });
  const running = f.controller.start(); await until(() => f.activePuts === 1);
  await c.advance(190000); await running;
  assert.ok(beats <= 40, `unexpected reseed rate ${beats}`);
  assert.equal(f.controller.getSnapshot().items[0].status, 'error'); assert.equal(f.puts.length, 1); assert.equal(c.timers.size, 0);
});

test('one failed status read after an untyped heartbeat denial preserves a healthy PUT and backs off', async () => {
  const c = transferClock(), pending = deferred(); let beats = 0, reads = 0;
  const f = harness(1, { now: c.now, pause: c.delay, put() { return pending.promise; },
    request(call, work) { if (call.url.includes('/materials/uploads/') && ++reads === 1) return Promise.resolve(fail(503, 'UNAVAILABLE')); return work(); },
    heartbeat(url, options) { return createUploadHeartbeat(url, { ...options, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
      request: async () => ++beats === 1 ? fail(401, 'AUTH_REQUIRED') : ok(null, 204) }); } });
  const running = f.controller.start(); await until(() => reads === 1);
  assert.equal(f.puts[0].aborted, false); assert.equal(f.controller.getSnapshot().items[0].status, 'uploading');
  await c.advance(4999); assert.equal(beats, 1); assert.equal(f.puts[0].aborted, false);
  await c.advance(1); assert.equal(beats, 2); assert.equal(f.puts[0].aborted, false);
  pending.resolve({ ok: true, status: 200 }); await running;
  assert.equal(f.controller.getSnapshot().phase, 'success'); assert.equal(f.puts.length, 1); assert.equal(c.timers.size, 0);
});

test('persistent untyped401 with failed readback still expires at the original liveness deadline', async () => {
  const c = transferClock(), pending = deferred(); let beats = 0;
  const f = harness(1, { now: c.now, pause: c.delay, put() { return pending.promise; },
    request(call, work) { return call.url.includes('/materials/uploads/') ? Promise.resolve(fail(503, 'UNAVAILABLE')) : work(); },
    heartbeat(url, options) { return createUploadHeartbeat(url, { ...options, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
      request: async () => { beats++; return fail(401, 'AUTH_REQUIRED'); } }); } });
  const running = f.controller.start(); await until(() => f.activePuts === 1);
  await c.advance(190000); await running;
  assert.ok(beats <= 40); assert.equal(f.controller.getSnapshot().items[0].status, 'error');
  assert.equal(f.puts.length, 1); assert.equal(c.timers.size, 0);
});
