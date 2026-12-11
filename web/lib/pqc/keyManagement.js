import { requirePqc } from './errors.js';
import { operationId } from './preparedRotation.js';
import { counter, kid, members, principal } from './schema.js';
import { SIGNATURE_PURPOSES } from './types.js';
export function publicRotationStatus(value) {
    members(value, ['operationId', 'kid', 'phase', 'pendingStep', 'peers', 'retryable', 'reason', 'previous'], 'key_status_shape');
    requirePqc(['prepared', 'staged', 'active', 'complete', 'stalled'].includes(String(value.phase))
        && typeof value.retryable === 'boolean' && Array.isArray(value.peers) && value.peers.length <= 8, 'key_status_invalid');
    requirePqc(value.pendingStep === null || ['stage', 'ack-staged', 'activate', 'ack-active', 'switch', 'retire', 'prune'].includes(String(value.pendingStep)), 'key_status_invalid');
    requirePqc(value.reason === null || ['pending', 'reserved_without_key', 'publisher_changed', 'rotation_aborted', 'capacity_wait', 'retryable'].includes(String(value.reason)), 'key_status_invalid');
    const peers = value.peers.map(entry => {
        members(entry, ['issuer', 'staged', 'active', 'switched'], 'key_status_peer_shape');
        requirePqc(typeof entry.staged === 'boolean' && typeof entry.active === 'boolean' && typeof entry.switched === 'boolean', 'key_status_invalid');
        return { issuer: principal(entry.issuer), staged: entry.staged, active: entry.active, switched: entry.switched };
    });
    requirePqc(new Set(peers.map(peer => peer.issuer)).size === peers.length, 'key_status_invalid');
    let previous = null;
    if (value.previous !== null) {
        members(value.previous, ['operationId', 'kid', 'phase'], 'key_status_previous_shape');
        requirePqc(value.previous.phase === 'complete', 'key_status_invalid');
        previous = { operationId: operationId(value.previous.operationId), kid: kid(value.previous.kid), phase: 'complete' };
    }
    return { operationId: operationId(value.operationId), kid: value.kid === null ? null : kid(value.kid),
        phase: value.phase, pendingStep: value.pendingStep, peers,
        retryable: value.retryable, reason: value.reason, previous };
}
/** Exact, manual public DTO used by local admin and signed remote replies. */
export function publicKeyManagementStatus(value) {
    members(value, ['profile', 'issuer', 'anchorEpoch', 'revision', 'keys', 'rotation'], 'key_status_shape');
    requirePqc(value.profile === 'pq' && Array.isArray(value.keys) && value.keys.length <= 4, 'key_status_invalid');
    const keys = value.keys.map(entry => {
        members(entry, ['kid', 'alg', 'status', 'purposes'], 'key_status_key_shape');
        requirePqc(entry.alg === 'ML-DSA-65' && ['staged', 'active', 'retiring'].includes(String(entry.status))
            && Array.isArray(entry.purposes) && entry.purposes.length > 0 && entry.purposes.length <= SIGNATURE_PURPOSES.length
            && entry.purposes.every(item => SIGNATURE_PURPOSES.includes(item))
            && new Set(entry.purposes).size === entry.purposes.length, 'key_status_invalid');
        return { kid: kid(entry.kid), alg: 'ML-DSA-65', status: entry.status,
            purposes: [...entry.purposes] };
    });
    requirePqc(new Set(keys.map(key => key.kid)).size === keys.length, 'key_status_invalid');
    return { profile: 'pq', issuer: principal(value.issuer), anchorEpoch: counter(value.anchorEpoch), revision: counter(value.revision),
        keys, rotation: value.rotation === null ? null : publicRotationStatus(value.rotation) };
}
