import { apiFetch } from '../api.js';

// A timeout on a write says nothing about whether the server committed it.
// Callers reconcile using their operation ID; this adapter never invents success.
export function requestUploadApi(url, { method = 'GET', body, signal, timeoutMs = 10000, keepalive = false } = {}) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => { controller.abort(); finish({ ok: false, status: 0, data: null, reason: 'aborted' }); };
    const timer = setTimeout(() => { controller.abort(); finish({ ok: false, status: 0, data: null, reason: 'timeout' }); }, timeoutMs);
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => apiFetch(url, {
      method, body, signal: controller.signal, cache: 'no-store', credentials: 'same-origin', keepalive,
    })).then(finish, () => finish({ ok: false, status: 0, data: null, reason: 'network' }));
  });
}

// The file is immutable for the lifetime of its logical queue item. Retrying
// this transfer is safe only before completion has been requested.
export function putMaterialFile(url, file, contentType, { signal, onProgress, idleMs = 60000, timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let settled = false, idleTimer = null, lastLoaded = -1;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      signal?.removeEventListener('abort', onAbort);
      xhr.onload = xhr.onerror = xhr.onabort = xhr.ontimeout = null;
      xhr.upload.onprogress = xhr.upload.onload = null;
      resolve({ ...result, allBytesSent: lastLoaded >= file.size });
    };
    const terminate = (reason) => { finish({ ok: false, status: 0, reason }); try { xhr.abort(); } catch { /* already settled */ } };
    const onAbort = () => terminate('cancelled');
    const touch = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => terminate('stalled'), idleMs); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    xhr.upload.onprogress = (event) => {
      if (settled) return;
      if (event.loaded > lastLoaded) { lastLoaded = event.loaded; touch(); }
      if (event.lengthComputable) {
        try { onProgress?.(Math.min(100, Math.max(0, Math.floor(event.loaded / Math.max(1, file.size) * 100)))); } catch { /* UI callback */ }
      }
    };
    xhr.upload.onload = () => { if (!settled) { lastLoaded = file.size; touch(); try { onProgress?.(100); } catch {} } };
    xhr.onload = () => finish({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status });
    xhr.onerror = () => finish({ ok: false, status: 0, reason: 'network' });
    xhr.onabort = () => finish({ ok: false, status: 0, reason: 'cancelled' });
    xhr.ontimeout = () => finish({ ok: false, status: 0, reason: 'timeout' });
    try {
      xhr.open('PUT', url);
      xhr.timeout = timeoutMs;
      xhr.setRequestHeader('Content-Type', contentType);
      touch();
      xhr.send(file);
    } catch { finish({ ok: false, status: 0, reason: 'network' }); }
  });
}
