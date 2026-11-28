import { requestUploadApi } from './uploadTransport.js';
import { createUploadHeartbeat } from './uploadHeartbeatController.js';

// Preserve the video caller's {stop,onTimeout} contract. Attachment transfers
// additionally opt into a definitive terminal-state callback, and stop this
// ticker before requesting completion so expected finalization is not an error.
export function startUploadHeartbeat(url, { onTimeout, onTerminal, onUncertain, onSuccess, initialLastSuccess, reconcileOnExpiry = false, deadlineMs = 60000 } = {}) {
  return createUploadHeartbeat(url, { onTimeout, onTerminal, onUncertain, onSuccess, initialLastSuccess, reconcileOnExpiry, deadlineMs, request: requestUploadApi });
}
