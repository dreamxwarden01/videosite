'use strict';
const { inTransaction } = require('./ssoEventInboxV2');
const { UUID } = require('../lib/ssoRoleProtocol');
const REASONS = new Set(['peer_rejected_unsupported_event', 'peer_rejected_invalid_event', 'peer_rejected_event_conflict']);
async function inspectDeadEvents(pool) {
    const [rows] = await pool.execute(`SELECT id,kind,status,attempts,last_error_code,created_at,next_attempt_at
        FROM sso_pending_events WHERE status='dead' OR last_error_code IN
        ('peer_rejected_unsupported_event','peer_rejected_invalid_event','peer_rejected_event_conflict')
        ORDER BY sequence DESC LIMIT 100`);
    return rows;
}
async function retryDeadEvent(pool, id, expectedReason) {
    if (typeof id !== 'string' || !UUID.test(id) || !REASONS.has(expectedReason)) throw new Error('invalid_recovery_request');
    id = id.toLowerCase();
    return inTransaction(pool, async db => {
        // Same lock order as the pump; never clear or replace an active lease.
        const [[state]] = await db.execute('SELECT event_id,lease_token,lease_event_id,lease_until FROM sso_catalog_state WHERE singleton=1 FOR UPDATE');
        const [[event]] = await db.execute('SELECT id,kind,status,last_error_code FROM sso_pending_events WHERE id=? FOR UPDATE', [id]);
        if (!state || !event || event.status !== 'dead' || event.last_error_code !== expectedReason
            || (event.kind === 'roles.sync' && state.event_id !== id) || state.lease_event_id === id) throw new Error('recovery_state_changed');
        const [result] = await db.execute("UPDATE sso_pending_events SET status='pending',next_attempt_at=NOW(6) WHERE id=? AND status='dead' AND last_error_code=?", [id, expectedReason]);
        if (result.affectedRows !== 1) throw new Error('recovery_state_changed');
        await db.execute('UPDATE sso_catalog_state SET next_attempt_at=NOW(6) WHERE singleton=1');
        return { id, status: 'pending', previous_error: expectedReason };
    });
}
module.exports = { inspectDeadEvents, retryDeadEvent };
