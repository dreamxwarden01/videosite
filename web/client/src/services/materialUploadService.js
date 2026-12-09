import { BLOCKED_MATERIAL_EXTENSIONS } from '../../../lib/materialFilename.mjs';
import { makeMaterialBatchController } from './materialBatchController.js';
import { requestUploadApi, putMaterialFile } from './uploadTransport.js';
import { startUploadHeartbeat } from './uploadHeartbeat.js';

export const MATERIAL_MAX_BYTES = 100 * 1024 * 1024;
export const MATERIAL_BATCH_LIMIT = 50;
export const MATERIAL_PARALLEL_LIMIT = 5;
export const BLOCKED_EXTENSIONS = BLOCKED_MATERIAL_EXTENSIONS;
export function isBlockedFile(name) {
  const dot = (name || '').lastIndexOf('.');
  return BLOCKED_EXTENSIONS.includes(dot >= 0 ? name.substring(dot).toLowerCase() : '');
}

// One controller owns the frozen order, the single five-file pool, and every
// attempt's idempotency keys until the modal is closed. It never starts another
// PUT after completion becomes uncertain; Check status reuses that receipt.
export function createMaterialBatchController(courseId, frozenItems, callbacks = {}) {
  const controller = makeMaterialBatchController(courseId, frozenItems, callbacks, {
    request: requestUploadApi, put: putMaterialFile, heartbeat: startUploadHeartbeat,
    uuid: () => crypto.randomUUID(),
  });
  let closed = false;
  const resume = () => {
    const state = controller.getSnapshot();
    if (!closed && document.visibilityState === 'visible' && (state.batchId || state.reserveUnknown)) void controller.resume();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', resume);
  const dispose = controller.dispose;
  controller.dispose = () => {
    closed = true;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', resume);
    return dispose();
  };
  return controller;
}
