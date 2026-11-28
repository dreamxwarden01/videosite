import test from 'node:test';
import assert from 'node:assert/strict';
import { requestUploadApi, putMaterialFile } from './uploadTransport.js';
import { setAuthFailureHandler } from '../api.js';
function replace(t, key, value) {
  const existed = Object.hasOwn(globalThis, key), old = globalThis[key];
  globalThis[key] = value;
  t.after(() => { if (existed) globalThis[key] = old; else delete globalThis[key]; });
}
function xhrFixture(t) {
  const instances = [];
  class Xhr {
    constructor() { this.upload = {}; this.headers = {}; this.status = 0; this.sent = 0; this.aborts = 0; instances.push(this); }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(key, value) { this.headers[key] = value; }
    send(file) { this.file = file; this.sent++; }
    abort() { this.aborts++; this.onabort?.(); }
  }
  replace(t, 'XMLHttpRequest', Xhr);
  return { instances, file: { name: 'synthetic.pdf', size: 100 } };
}
test('API adapter preserves the operation identity and real HTTP result', async t => {
  let args;
  replace(t, 'fetch', async (...values) => { args = values; return new Response(JSON.stringify({ batchId: '7' }), { status: 200, headers: { 'content-type': 'application/json' } }); });
  const body = { requestId: 'stable-operation', files: [] };
  const result = await requestUploadApi('/api/materials/courses/7/batches', { method: 'POST', body, keepalive: true });
  assert.deepEqual(result, { ok: true, status: 200, data: { batchId: '7' } });
  assert.equal(args[1].body, JSON.stringify(body));
  assert.equal(args[1].keepalive, true);
  assert.equal(args[1].credentials, 'same-origin');
  assert.equal(args[1].cache, 'no-store');
});
test('hung API request resolves as unknown on deadline and aborts its fetch', async t => {
  let signal;
  replace(t, 'fetch', (_url, options) => { signal = options.signal; return new Promise(() => {}); });
  const result = await requestUploadApi('/api/materials/Upload000001/complete', { method: 'POST', body: {}, timeoutMs: 10 });
  assert.equal(result.ok, false); assert.equal(result.status, 0); assert.equal(result.reason, 'timeout');
  assert.equal(signal.aborted, true);
});
test('pre-aborted API call sends nothing, and HTML never invents a JSON receipt', async t => {
  let calls = 0;
  replace(t, 'fetch', async () => { calls++; return new Response('<html>edge page</html>', { status: 200, headers: { 'content-type': 'text/html' } }); });
  const controller = new AbortController(); controller.abort();
  const cancelled = await requestUploadApi('/api/materials/batches/1', { signal: controller.signal });
  assert.equal(cancelled.reason, 'aborted'); assert.equal(calls, 0);
  assert.deepEqual(await requestUploadApi('/api/materials/batches/1'), { ok: true, status: 200, data: null });
});
test('authentication failure still reaches the shared application handler', async t => {
  let calls = 0; setAuthFailureHandler(() => { calls++; }); t.after(() => setAuthFailureHandler(null));
  replace(t, 'fetch', async () => new Response(JSON.stringify({ error: 'Authentication required' }), { status: 401, headers: { 'content-type': 'application/json' } }));
  const result = await requestUploadApi('/api/materials/batches/1');
  assert.equal(result.status, 401); assert.equal(result.ok, false); assert.equal(calls, 1);
});
test('PUT reports exact bytes rather than rounding an incomplete body to100percent', async t => {
  const { instances, file } = xhrFixture(t), percentages = [];
  file.size = 1000;
  const done = putMaterialFile('https://storage.invalid/synthetic', file, 'application/pdf', { onProgress: n => percentages.push(n) });
  const xhr = instances[0];
  xhr.upload.onprogress({ lengthComputable: true, loaded: 996, total: 1000 });
  assert.equal(percentages.at(-1), 99);
  xhr.upload.onload(); xhr.onerror();
  assert.deepEqual(await done, { ok: false, status: 0, reason: 'network', allBytesSent: true });
  assert.equal(percentages.at(-1), 100);
  assert.equal(xhr.headers['Content-Type'], 'application/pdf');
  assert.equal(xhr.timeout, 0, 'steady progress must not be terminated by an arbitrary30-minute cap');
  assert.equal(xhr.upload.onload, null); assert.equal(xhr.upload.onprogress, null);
});
test('partial-body network failure is distinguished from lost full-body acknowledgement', async t => {
  const { instances, file } = xhrFixture(t);
  const done = putMaterialFile('https://storage.invalid/synthetic', file, 'application/pdf');
  instances[0].upload.onprogress({ lengthComputable: true, loaded: 20, total: 100 });
  instances[0].onerror();
  assert.equal((await done).allBytesSent, false);
});
test('stalled PUT is aborted and cleans all callbacks', async t => {
  const { instances, file } = xhrFixture(t);
  const result = await putMaterialFile('https://storage.invalid/synthetic', file, 'application/pdf', { idleMs: 10 });
  assert.equal(result.reason, 'stalled'); assert.equal(result.allBytesSent, false);
  const xhr = instances[0]; assert.equal(xhr.aborts, 1);
  for (const name of ['onload', 'onerror', 'onabort', 'ontimeout']) assert.equal(xhr[name], null);
  assert.equal(xhr.upload.onprogress, null);
});
test('cancelling one PUT settles once and cannot leave progress callbacks behind', async t => {
  const { instances, file } = xhrFixture(t), controller = new AbortController(); let progress = 0;
  const done = putMaterialFile('https://storage.invalid/synthetic', file, 'application/pdf', { signal: controller.signal, onProgress: () => progress++ });
  controller.abort(); const result = await done;
  assert.equal(result.reason, 'cancelled'); assert.equal(instances[0].aborts, 1); assert.equal(progress, 0);
  assert.equal(instances[0].onload, null); assert.equal(instances[0].upload.onprogress, null);
});
test('HTTP rejection and overall XHR timeout preserve status and the sent-body hint', async t => {
  const { instances, file } = xhrFixture(t);
  const forbidden = putMaterialFile('https://storage.invalid/synthetic', file, 'application/pdf');
  instances[0].status = 403; instances[0].onload();
  assert.deepEqual(await forbidden, { ok: false, status: 403, allBytesSent: false });
  const timeout = putMaterialFile('https://storage.invalid/synthetic', file, 'application/pdf');
  instances[1].upload.onload(); instances[1].ontimeout();
  assert.deepEqual(await timeout, { ok: false, status: 0, reason: 'timeout', allBytesSent: true });
});
