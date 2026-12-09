import { materialFilenameIssue } from '../../../lib/materialFilename.mjs';

const STATES = new Set(['queued', 'active', 'completing', 'completed', 'aborted']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPLOAD = /^[A-Za-z0-9]{12}$/;
const MAX_BYTES = 100 * 1024 * 1024;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const materialId = value => Number.isSafeInteger(value) && value > 0;
const pauseDefault = ms => new Promise(resolve => setTimeout(resolve, ms));
const UNKNOWN = 'Some uploads are still awaiting confirmation. You can check again or close this window.';
const safeResponse = result => isRecord(result) ? result : { ok: false, status: 0, data: null };

function itemReason(item, cancelled) {
  if (cancelled) return 'Upload cancelled.';
  const code = item.reason || item.terminalReason || item.code;
  if (code === 'UPLOAD_EXPIRED' || code === 'expired') return 'The upload link expired. Retry this file.';
  if (code === 'UPLOAD_MISSING' || code === 'missing') return 'The file was not received. Retry this file.';
  if (code === 'failed') return 'The file could not be accepted. Retry this file.';
  if (code === 'SIZE_MISMATCH' || code === 'size_mismatch') return 'The uploaded size did not match. Retry this file.';
  return 'This upload ended before completion. Retry this file.';
}

// No API, storage or browser globals are used here. The adapter supplies bounded
// authenticated requests, cancellable PUTs and heartbeats; tests drive real state
// transitions with the same coordinator and deferred responses.
export function makeMaterialBatchController(courseId, input, { onUpdate, onBatch } = {}, dependencies) {
  const { request, put, heartbeat, uuid, now = Date.now, pause = pauseDefault,
    requestTimeoutMs = 10000, reconcileMs = 90000, reconcileRounds = 60,
    apiDelays = [0, 500, 1500], putDelays = [0, 1000, 2000, 4000] } = dependencies;
  const course = Number(courseId);
  let validation = null, requestId;
  try { requestId = uuid(); } catch { validation = 'Unable to prepare this batch. Reload and try again.'; }
  if (!UUID.test(requestId || '') || !Number.isSafeInteger(course) || course < 1
    || !Array.isArray(input) || input.length < 1 || input.length > 50) validation ||= 'Select between 1 and 50 valid files.';
  const entries = (Array.isArray(input) ? input : []).map((item, index) => ({
    id: item.id, index, file: item.file, moduleNumber: String(item.moduleNumber ?? '').trim(),
    // The queue's display name may change without replacing the File or its
    // bytes. Capture that name once; retries and echoed reservations use it.
    filename: item.filename === undefined ? item.file?.name : item.filename,
    fileSize: item.file?.size, contentType: item.file?.type || 'application/octet-stream',
    status: 'queued', pct: 0, error: null, materialId: null, serverState: 'queued',
    attemptId: null, uploadId: null, startVersion: null, pendingStart: false,
    putSucceeded: false, putUncertain: false, completionRequested: false,
    problem: null, failureReason: null, running: false, queued: false, transfer: null, beat: null,
    epoch: 0, needsRefresh: false, heartbeatCheck: null, heartbeatLastSuccess: null,
  }));
  const ids = new Set();
  for (const e of entries) {
    if (typeof e.id !== 'string' || !e.id || e.id.length > 64 || ids.has(e.id)
      || materialFilenameIssue(e.filename)
      || !Number.isSafeInteger(e.fileSize) || e.fileSize < 1 || e.fileSize > MAX_BYTES
      || !e.moduleNumber || Array.from(e.moduleNumber).length > 20) validation ||= 'Check the selected files and their module values.';
    ids.add(e.id);
  }
  const body = Object.freeze({ requestId, files: Object.freeze(entries.map(e => Object.freeze({
    clientId: e.id, filename: e.filename, fileSize: e.fileSize, contentType: e.contentType, module_number: e.moduleNumber,
  }))) });
  let batchId = null, cancelVersion = 0, started = false, reservationSent = false;
  let reserveFlight = null, reserveUnknown = false, cancelFlight = null, cancelUnknown = false, cancelIntent = null;
  let cancelWanted = false, active = 0, checkFlight = null, disposed = false, detached = false, disposeFlight = null;
  let batchError = null, queue = [], waiters = [];
  const apiControllers = new Set();
  const uncertain = () => reserveUnknown || cancelUnknown || entries.some(e => e.status === 'checking');
  const busy = () => !!reserveFlight || !!cancelFlight || !!checkFlight || active > 0;
  const row = e => ({ id: e.id, index: e.index, status: e.status, pct: e.pct, error: e.error,
    materialId: e.materialId, canRetry: ['error', 'cancelled'].includes(e.status) && e.serverState === 'aborted'
      && !e.running && !cancelFlight && !cancelUnknown && !reserveUnknown && !uncertain() });
  function snapshot() {
    const allDone = entries.length > 0 && entries.every(e => e.status === 'done');
    let phase = !started ? 'stage' : 'upload';
    if (reserveFlight || (!batchId && reserveUnknown)) phase = 'preparing';
    else if (cancelFlight || cancelUnknown) phase = 'cancelling';
    else if (allDone) phase = 'success';
    else if (!busy() && (!queue.length || uncertain())) phase = 'settled';
    if (validation || (!batchId && batchError && !reserveUnknown && !reserveFlight)) phase = 'stage';
    return { phase, busy: busy(), reservationPending: !!reserveFlight || reserveUnknown, uncertain: uncertain(),
      prepared: reservationSent || !!batchId, canClose: !busy(), canEditDraft: !batchId && !reserveUnknown && !busy(),
      batchId, requestId, cancelVersion, reserveUnknown, error: batchError, notice: uncertain() ? UNKNOWN : null,
      completed: entries.filter(e => e.status === 'done').length, total: entries.length, items: entries.map(row) };
  }
  const emitRow = e => { if (!detached) { try { onUpdate?.(e.id, row(e)); } catch { /* UI callback */ } } };
  function emit() {
    if (!detached) { try { onBatch?.(snapshot()); } catch { /* UI callback */ } }
    if (!busy()) { const pending = waiters; waiters = []; for (const resolve of pending) resolve(snapshot()); }
  }
  const idle = () => !busy() ? Promise.resolve(snapshot()) : new Promise(resolve => waiters.push(resolve));
  const patch = (e, data) => { Object.assign(e, data); emitRow(e); emit(); };
  const unknown = (e, problem, message = 'Awaiting upload confirmation.') => {
    if (e.status !== 'done' && (e.serverState !== 'aborted' || e.pendingStart)) patch(e, { status: 'checking', problem, error: message });
  };
  const stopBeat = e => { e.beat?.stop(); e.beat = null; };
  const terminalAbort = (e, data = {}) => {
    if (e.status === 'done') return;
    stopBeat(e); e.transfer?.abort();
    e.pendingStart = false;
    const cancelled = !e.failureReason && (cancelWanted || data.reason === 'cancelled' || data.terminalReason === 'cancelled');
    patch(e, { serverState: 'aborted', status: cancelled ? 'cancelled' : 'error',
      problem: null, error: e.failureReason || itemReason(data, cancelled), pct: 0 });
  };
  function receipt(e, data) {
    if (!isRecord(data) || data.state !== 'completed' || !materialId(data.materialId)
      || !UPLOAD.test(data.uploadId || '') || e.uploadId && e.uploadId !== data.uploadId) return false;
    if (e.status === 'done') return e.materialId === data.materialId;
    stopBeat(e); e.transfer?.abort();
    patch(e, { status: 'done', serverState: 'completed', uploadId: data.uploadId, materialId: data.materialId,
      pct: 100, error: null, problem: null, pendingStart: false });
    return true;
  }
  function validateSnapshot(data) {
    if (!isRecord(data) || typeof data.batchId !== 'string' || !/^[1-9][0-9]*$/.test(data.batchId)
      || batchId && data.batchId !== batchId || data.courseId !== course || data.requestId !== requestId
      || !Number.isSafeInteger(data.cancelVersion) || data.cancelVersion < 0 || !Array.isArray(data.items)
      || data.items.length !== entries.length) return false;
    return data.items.every((item, index) => isRecord(item) && item.itemIndex === index
      && item.clientId === entries[index].id && item.filename === entries[index].filename
      && item.fileSize === entries[index].fileSize && item.contentType === entries[index].contentType
      && item.moduleNumber === entries[index].moduleNumber && STATES.has(item.state)
      && (item.uploadId === null || UPLOAD.test(item.uploadId || ''))
      && (item.attemptId === null || UUID.test(item.attemptId || ''))
      && (item.state !== 'completed' || materialId(item.materialId) && UPLOAD.test(item.uploadId || '')));
  }
  function applySnapshot(data) {
    if (!validateSnapshot(data) || data.cancelVersion < cancelVersion) return false;
    batchId = data.batchId; cancelVersion = data.cancelVersion; reserveUnknown = false; batchError = null;
    for (const item of data.items) {
      const e = entries[item.itemIndex];
      if (e.status === 'done') continue;
      if (item.state === 'completed') {
        // The logical item receipt also resolves a different/superseded attempt.
        e.uploadId = item.uploadId; receipt(e, item); continue;
      }
      const fenced = item.state === 'aborted' && (e.startVersion !== null && data.cancelVersion > e.startVersion
        || cancelWanted && cancelIntent && data.cancelVersion > cancelIntent.version);
      // A delayed snapshot for an older physical attempt cannot abort or
      // replace a newer active one, even after its start response arrived.
      if (e.attemptId && item.attemptId !== e.attemptId && !fenced) continue;
      if (item.state === 'aborted') { terminalAbort(e, item); continue; }
      if (e.serverState === 'aborted' && !e.pendingStart) continue;
      if (item.attemptId === e.attemptId && item.uploadId) e.uploadId = item.uploadId;
      e.serverState = item.state;
      if (item.state === 'completing' && !e.running) unknown(e, 'complete');
      else if (item.state === 'active' && !e.running && e.status !== 'queued') unknown(e,
        item.attemptId === e.attemptId ? e.problem || (e.completionRequested ? 'complete' : 'start') : 'observe');
    }
    emit(); return true;
  }
  async function call(url, options = {}, cleanup = false) {
    if (disposed && !cleanup) return { ok: false, status: 0, data: null, reason: 'disposed' };
    const controller = new AbortController(); apiControllers.add(controller);
    try { return safeResponse(await request(url, { ...options, signal: controller.signal,
      timeoutMs: options.timeoutMs ?? requestTimeoutMs, keepalive: cleanup })); }
    catch { return { ok: false, status: 0, data: null, reason: 'network' }; }
    finally { apiControllers.delete(controller); }
  }
  const jsonError = response => isRecord(response?.data) && typeof response.data.code === 'string';
  const denied = response => response.status === 401 || response.status === 403;
  async function readBatch(cleanup = false) {
    if (!batchId) return false;
    const r = await call(`/api/materials/batches/${encodeURIComponent(batchId)}`, {}, cleanup);
    return r.ok && r.status === 200 && applySnapshot(r.data);
  }
  async function ensureReserved(cleanup = false) {
    if (batchId) return true;
    if (reserveFlight) return reserveFlight;
    if (validation) { batchError = validation; emit(); return false; }
    let ambiguous = reserveUnknown;
    reserveFlight = (async () => {
      for (let i = 0; i < apiDelays.length; i++) {
        if (disposed && !cleanup) break;
        if (i) await pause(apiDelays[i]);
        reservationSent = true; emit();
        const r = await call(`/api/materials/courses/${course}/batches`, { method: 'POST', body }, cleanup);
        if (r.ok && [200, 201].includes(r.status) && applySnapshot(r.data)) { batchError = null; return true; }
        if (!ambiguous && jsonError(r) && [400, 401, 403, 413, 422].includes(r.status)) {
          batchError = denied(r) ? 'Your access changed. Verify your access and try again.' : 'This batch could not be prepared. Check the selected files.';
          reserveUnknown = false; return false;
        }
        ambiguous = true; reserveUnknown = true; batchError = UNKNOWN;
        if (denied(r) || r.status === 409) break;
      }
      return false;
    })();
    emit();
    try { return await reserveFlight; }
    finally { reserveFlight = null; emit(); }
  }
  async function recoverReservation(cleanup = false) {
    // Automatic recovery may replay an uncertain write, never a rejected draft
    // that the user can already edit. A pending first response decides which.
    if (reserveFlight) await reserveFlight;
    if (!batchId && reserveUnknown) await ensureReserved(cleanup);
    return !!batchId;
  }
  function current(e, epoch) { return !disposed && !cancelWanted && e.epoch === epoch; }
  function parseStatus(e, data) {
    if (!isRecord(data) || !STATES.has(data.state) || data.uploadId !== e.uploadId) return null;
    if (e.status === 'done') return 'completed';
    if (e.serverState === 'aborted' && !e.pendingStart && data.state !== 'completed') return 'aborted';
    if (data.state === 'completed') return receipt(e, data) ? 'completed' : null;
    if (data.state === 'aborted') { terminalAbort(e, data); return 'aborted'; }
    e.serverState = data.state; return data.state;
  }
  async function readUpload(e, cleanup = false) {
    if (!e.uploadId) return null;
    const r = await call(`/api/materials/uploads/${encodeURIComponent(e.uploadId)}`, {}, cleanup);
    return r.ok && r.status === 200 ? parseStatus(e, r.data) : null;
  }
  function activeReply(e, data) {
    if (!isRecord(data) || data.state !== 'active' || !UPLOAD.test(data.uploadId || '')
      || e.uploadId && e.uploadId !== data.uploadId || data.contentType !== e.contentType
      || typeof data.expiresAt !== 'string' || !Number.isFinite(Date.parse(data.expiresAt))) return null;
    try { const u = new URL(data.uploadUrl); if (u.protocol !== 'https:' || u.username || u.password) return null; }
    catch { return null; }
    if (e.serverState === 'aborted' && !e.pendingStart || e.status === 'done') return null;
    e.uploadId = data.uploadId; e.serverState = 'active'; e.pendingStart = false;
    return data;
  }
  async function ensureAttempt(e, epoch) {
    e.attemptId ||= uuid(); e.startVersion ??= cancelVersion; e.pendingStart = true;
    const startBody = Object.freeze({ attemptId: e.attemptId, cancelVersion: e.startVersion });
    for (let i = 0; i < apiDelays.length; i++) {
      if (!current(e, epoch)) return null;
      if (i) await pause(apiDelays[i]);
      if (!current(e, epoch)) return null;
      const r = await call(`/api/materials/batches/${encodeURIComponent(batchId)}/items/${e.index}/start`, { method: 'POST', body: startBody });
      if (!current(e, epoch)) return null;
      if (r.ok && r.status === 200 && receipt(e, r.data)) return null;
      const spec = r.ok && r.status === 200 ? activeReply(e, r.data) : null;
      if (spec) return spec;
      if (r.status === 202 && isRecord(r.data) && r.data.state === 'completing'
        && UPLOAD.test(r.data.uploadId || '') && (!e.uploadId || e.uploadId === r.data.uploadId)) {
        e.uploadId = r.data.uploadId; e.pendingStart = false; e.completionRequested = true;
        unknown(e, 'observe'); return null;
      }
      await readBatch();
      if (['done', 'error', 'cancelled'].includes(e.status) || !current(e, epoch)) return null;
      if (r.status === 409 && r.data?.code === 'TRANSFER_LIMIT' && i + 1 < apiDelays.length) continue;
      if (r.status === 409 || denied(r)) break;
    }
    unknown(e, 'start'); return null;
  }
  async function finishUpload(e, cleanup = false, observeOnly = false) {
    const deadline = now() + reconcileMs;
    for (let round = 0; round < reconcileRounds && now() < deadline; round++) {
      if ((disposed && !cleanup) || cancelWanted && !cleanup || e.status === 'done' || e.serverState === 'aborted') return;
      const canComplete = !observeOnly && (e.putSucceeded || e.putUncertain);
      const post = canComplete && (round % 3 === 0 || e.serverState === 'active');
      if (post) e.completionRequested = true;
      const r = await call(post ? `/api/materials/${encodeURIComponent(e.uploadId)}/complete`
        : `/api/materials/uploads/${encodeURIComponent(e.uploadId)}`, {
        method: post ? 'POST' : 'GET', body: post ? {} : undefined,
        timeoutMs: Math.max(1, Math.min(requestTimeoutMs, deadline - now())),
      }, cleanup);
      if (r.ok && r.status === 200 && parseStatus(e, r.data) && ['done', 'error', 'cancelled'].includes(e.status)) return;
      if (r.status === 202 && r.data?.uploadId === e.uploadId && r.data?.state === 'completing') e.serverState = 'completing';
      unknown(e, 'complete');
      if (denied(r)) return;
      if (r.status === 409 || r.status === 422 || r.status === 413) {
        await readUpload(e, cleanup);
        if (['done', 'error', 'cancelled'].includes(e.status)) return;
      }
      await pause(Math.min(1000, Math.max(0, deadline - now())));
    }
    unknown(e, observeOnly ? 'observe' : 'complete');
  }
  async function retireAttempt(e) {
    // Only a transfer that never entered completion is compensated this way.
    // Ambiguous completion always goes through receipt reconciliation instead.
    if (e.completionRequested || e.putSucceeded || e.putUncertain) { await finishUpload(e); return; }
    for (let i = 0; i < apiDelays.length; i++) {
      if (disposed || cancelWanted) return;
      if (i) await pause(apiDelays[i]);
      const r = await call(`/api/materials/${encodeURIComponent(e.uploadId)}/abort`, { method: 'POST', body: {} });
      if (r.ok && r.status === 200 && parseStatus(e, r.data) && ['done', 'error', 'cancelled'].includes(e.status)) return;
      await readUpload(e);
      if (['done', 'error', 'cancelled'].includes(e.status) || denied(r)) return;
    }
    unknown(e, 'abort');
  }
  function beginHeartbeat(e, epoch) {
    stopBeat(e);
    e.heartbeatLastSuccess ??= now();
    e.beat = heartbeat(`/api/materials/${encodeURIComponent(e.uploadId)}/heartbeat`, {
      deadlineMs: 180000, reconcileOnExpiry: true, initialLastSuccess: e.heartbeatLastSuccess ?? now(),
      onSuccess: time => { if (current(e, epoch)) e.heartbeatLastSuccess = time; },
      onTimeout: () => { if (current(e, epoch)) { e.failureReason = 'The upload connection was interrupted.'; e.transfer?.abort(); } },
      onTerminal: (result) => {
        if (!current(e, epoch)) return;
        if (result?.state === 'aborted') terminalAbort(e, result);
        else if (result?.state === 'completed') {
          unknown(e, 'observe'); e.transfer?.abort(); reconcileHeartbeat(e, epoch);
        }
      },
      onUncertain: () => { if (current(e, epoch)) reconcileHeartbeat(e, epoch); },
    });
  }
  function reconcileHeartbeat(e, epoch) {
    if (e.heartbeatCheck) return;
    e.heartbeatCheck = (async () => {
      const state = await readUpload(e);
      if (!current(e, epoch) || !e.running) return;
      if ((state === 'active' || state === null) && !e.putSucceeded && !e.putUncertain && !e.completionRequested
        && e.transfer && !e.transfer.signal.aborted) {
        if (now() - e.heartbeatLastSuccess >= 180000) {
          e.failureReason = 'The upload connection could not be verified.'; e.transfer?.abort(); return;
        }
        // A failed read is not proof that the active transfer ended. Retry the
        // heartbeat after backoff, retaining the last real success deadline.
        await pause(5000);
        if (current(e, epoch) && e.running && e.transfer && !e.transfer.signal.aborted
          && !e.putSucceeded && !e.putUncertain && !e.completionRequested) beginHeartbeat(e, epoch);
      }
      else if (!['done', 'error', 'cancelled'].includes(e.status)) {
        unknown(e, 'observe'); e.transfer?.abort();
      }
    })().finally(() => { e.heartbeatCheck = null; });
  }
  async function runEntry(e, action) {
    e.running = true; e.queued = false; active++; emitRow(e); emit();
    const epoch = e.epoch;
    try {
      if (!current(e, epoch)) return;
      if (e.needsRefresh) {
        if (!await readBatch()) { unknown(e, 'start'); return; }
        if (e.status === 'done') return;
        e.needsRefresh = false;
        if (!['queued', 'aborted'].includes(e.serverState)) { unknown(e, 'observe'); return; }
        e.startVersion = cancelVersion;
      }
      if (action === 'reconcile') {
        if (e.problem === 'abort') await retireAttempt(e);
        else if (e.problem === 'start') {
          const spec = await ensureAttempt(e, epoch);
          if (spec && current(e, epoch)) await transfer(e, spec, epoch);
          else if (e.problem === 'observe') await finishUpload(e, false, true);
        } else if (e.uploadId) await finishUpload(e, false, e.problem === 'observe' && !e.putSucceeded && !e.putUncertain);
        return;
      }
      if (!current(e, epoch)) return;
      patch(e, { status: 'preparing', error: null });
      const spec = await ensureAttempt(e, epoch);
      if (spec && current(e, epoch)) await transfer(e, spec, epoch);
      else if (e.problem === 'observe' && current(e, epoch)) await finishUpload(e, false, true);
    } catch {
      if (e.status !== 'done' && e.serverState !== 'aborted') unknown(e, e.completionRequested ? 'complete' : e.uploadId ? 'observe' : 'start');
    } finally {
      stopBeat(e); e.transfer = null; e.running = false; active--; emitRow(e);
      pump(); emit();
    }
  }
  async function transfer(e, firstSpec, epoch) {
    let spec = firstSpec, refreshed = false;
    e.transfer = new AbortController(); beginHeartbeat(e, epoch);
    try {
      for (let i = 0; i < putDelays.length; i++) {
        if (!current(e, epoch) || e.transfer.signal.aborted) break;
        if (i) await pause(putDelays[i]);
        if (!current(e, epoch) || e.transfer.signal.aborted) break;
        patch(e, { status: 'uploading', pct: 0, error: null, problem: null });
        const result = await put(spec.uploadUrl, e.file, spec.contentType, { signal: e.transfer.signal,
          onProgress: pct => { if (current(e, epoch) && e.running && pct !== e.pct) patch(e, { pct, status: pct === 100 ? 'finishing' : 'uploading' }); } });
        if (e.status === 'done' || e.serverState === 'aborted') return;
        if (!current(e, epoch)) return;
        if (result.ok) { e.putSucceeded = true; break; }
        // Full-body transmission with an unknown result is reconciled by the
        // finalizer, never followed by another PUT or a fresh physical attempt.
        if (result.allBytesSent && (result.status === 0 || result.status === 408 || result.status >= 500)) {
          e.putUncertain = true; break;
        }
        if (e.problem === 'observe') return;
        if (result.status === 403 && !refreshed) {
          refreshed = true; spec = await ensureAttempt(e, epoch);
          if (!spec) return;
          continue;
        }
        if (e.transfer.signal.aborted || !(result.status === 0 || result.status === 408 || result.status === 429 || result.status >= 500)) break;
      }
    } finally { stopBeat(e); if (e.heartbeatCheck) await e.heartbeatCheck; }
    if (!current(e, epoch) || e.status === 'done' || e.serverState === 'aborted') return;
    if (e.putSucceeded || e.putUncertain) {
      patch(e, { status: e.putUncertain ? 'checking' : 'finishing', pct: 100, problem: 'complete' });
      await finishUpload(e);
    } else {
      e.failureReason ||= 'The file could not be uploaded. Retry this file.';
      await retireAttempt(e);
    }
  }
  function enqueue(e, action) {
    if (e.running || e.queued || e.status === 'done') return;
    e.queued = true; queue.push({ e, action });
  }
  function pump() {
    if (disposed || cancelWanted || reserveFlight || cancelFlight || checkFlight || !batchId) return;
    while (active < 5) {
      const index = queue.findIndex(item => item.action === 'reconcile' || !uncertain());
      if (index < 0) break;
      const [{ e, action }] = queue.splice(index, 1);
      void runEntry(e, action);
    }
  }
  async function performCancel(cleanup = false) {
    if (!batchId) await recoverReservation(cleanup);
    if (!batchId) { cancelUnknown = reserveUnknown; return; }
    cancelIntent ||= { id: uuid(), version: cancelVersion };
    const cancelBody = Object.freeze({ requestId: cancelIntent.id, cancelVersion: cancelIntent.version });
    for (let i = 0; i < apiDelays.length; i++) {
      if (disposed && !cleanup) break;
      if (i) await pause(apiDelays[i]);
      const r = await call(`/api/materials/batches/${encodeURIComponent(batchId)}/cancel`, { method: 'POST', body: cancelBody }, cleanup);
      if (r.ok && r.status === 200 && applySnapshot(r.data) && cancelVersion > cancelIntent.version
        && entries.every(e => e.status === 'done' || e.serverState === 'aborted')) {
        cancelUnknown = false; cancelIntent.confirmed = true; return;
      }
      if (await readBatch(cleanup) && cancelVersion > cancelIntent.version
        && entries.every(e => e.status === 'done' || e.serverState === 'aborted')) { cancelUnknown = false; cancelIntent.confirmed = true; return; }
      if (denied(r) || r.status === 409) break;
    }
    cancelUnknown = true;
    for (const e of entries) if (e.status !== 'done' && e.serverState !== 'aborted') unknown(e, e.completionRequested ? 'complete' : e.uploadId ? 'observe' : 'start');
  }
  function stopRemaining() {
    cancelWanted = true;
    queue = [];
    const mayExist = !!batchId || reserveUnknown || !!reserveFlight;
    for (const e of entries) {
      e.queued = false; e.epoch++; stopBeat(e); e.transfer?.abort();
      if (e.status !== 'done' && e.serverState !== 'aborted') patch(e, { status: mayExist ? 'checking' : 'cancelled',
        serverState: mayExist ? e.serverState : 'aborted', problem: mayExist ? e.problem || 'observe' : null,
        error: mayExist ? 'Confirming cancellation.' : 'Upload cancelled.' });
    }
  }
  async function start() {
    if (disposed) return snapshot();
    started = true;
    if (validation) { batchError = validation; emit(); return snapshot(); }
    if (await ensureReserved()) {
      if (cancelWanted) { if (!cancelIntent?.confirmed || cancelUnknown) await cancel(); }
      else { for (const e of entries) if (e.status === 'queued') enqueue(e, 'new'); pump(); }
    }
    emit(); return idle();
  }
  async function retry(id) {
    if (disposed || reserveUnknown || cancelUnknown || cancelFlight || uncertain()) return snapshot();
    const e = entries.find(item => item.id === id);
    if (!e || !row(e).canRetry) return snapshot();
    cancelWanted = false; cancelIntent = null;
    e.epoch++; e.attemptId = uuid(); e.uploadId = null; e.startVersion = null; e.pendingStart = true;
    e.putSucceeded = false; e.putUncertain = false; e.completionRequested = false; e.failureReason = null;
    e.problem = null; e.needsRefresh = true; e.serverState = 'queued'; e.heartbeatLastSuccess = null;
    patch(e, { status: 'queued', pct: 0, error: null }); enqueue(e, 'new'); pump(); emit(); return idle();
  }
  async function cancel() {
    if (entries.every(e => e.status === 'done')) return snapshot();
    if (cancelFlight) { await cancelFlight; return idle(); }
    if (!cancelWanted) stopRemaining();
    if (cancelIntent?.confirmed) cancelIntent = null;
    cancelFlight = performCancel(false); emit();
    try { await cancelFlight; }
    catch { cancelUnknown = true; }
    finally { cancelFlight = null; for (const e of entries) emitRow(e); emit(); }
    return idle();
  }
  async function check() {
    if (disposed || !batchId && !reserveUnknown && !reserveFlight) return snapshot();
    if (checkFlight) { await checkFlight; return idle(); }
    checkFlight = (async () => {
      if (!batchId) await recoverReservation();
      if (cancelWanted && (cancelUnknown || !cancelIntent?.confirmed)) await performCancel();
      else if (batchId) await readBatch();
    })(); emit();
    try { await checkFlight; } catch { batchError = UNKNOWN; }
    finally { checkFlight = null; }
    if (!cancelWanted && batchId) {
      for (const e of entries) {
        if (e.status === 'checking') enqueue(e, 'reconcile');
        else if (e.status === 'queued') enqueue(e, 'new');
      }
      pump();
    }
    emit(); return idle();
  }
  async function dispose() {
    if (disposeFlight) return disposeFlight;
    detached = true; disposed = true; stopRemaining();
    for (const controller of apiControllers) controller.abort();
    disposeFlight = (async () => {
      if (cancelFlight) await cancelFlight.catch(() => {});
      if ((batchId || reserveUnknown || reserveFlight) && !cancelIntent?.confirmed && entries.some(e => e.status !== 'done')) { try { await performCancel(true); } catch { /* uncertain, never fabricate cancellation */ } }
      await idle();
      for (const e of entries) { stopBeat(e); e.transfer?.abort(); }
      return snapshot();
    })();
    return disposeFlight;
  }
  async function resume() {
    if (disposed) return snapshot();
    const pulses = entries.filter(e => e.running && e.transfer && !e.transfer.signal.aborted).map(e => e.beat?.resume?.());
    await Promise.allSettled(pulses);
    return check();
  }
  // Methods resolve even if adapters fail; the row/batch explicitly keeps an
  // uncertain outcome. No caller is asked to catch an unhandled write failure.
  const publicMethod = fn => (...args) => Promise.resolve().then(() => fn(...args)).catch(() => {
    batchError = UNKNOWN; emit(); return snapshot();
  });
  return { start: publicMethod(start), retry: publicMethod(retry), cancel: (...args) => {
    // The stop boundary is synchronous, before callers can enqueue more work.
    if (!cancelWanted && entries.some(e => e.status !== 'done')) stopRemaining();
    return publicMethod(cancel)(...args);
  }, check: publicMethod(check), resume: publicMethod(resume), dispose: (...args) => {
    detached = true; disposed = true; stopRemaining();
    return publicMethod(dispose)(...args);
  }, getSnapshot: snapshot };
}
