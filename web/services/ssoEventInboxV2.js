'use strict';
const { canonicalJson, sha256 } = require('../lib/ssoProtocolV2');
const roleProtocol = require('../lib/ssoRoleProtocol');
const { transaction: inTransaction } = require('../lib/sqlTransaction');
const MAX_EFFECT_PLAN_BYTES = 262144;
const TYPES = new Set(['logout', 'account.roles_change', 'roles.sync_request', 'org.settings', 'account.profile_change', 'account.identity_change']);
class EventRejected extends Error {
    constructor(code) { super('Signed event was rejected.'); this.name = 'EventRejected'; this.code = code; }
}
const reject = code => { throw new EventRejected(code); };
function validateEvents(events) {
    // Complete domain validation precedes the first member's mutation. A later
    // runtime failure still permits partial completion; the batch is not atomic.
    for (const event of events) {
        if (!TYPES.has(event.type)) reject('unsupported_event');
        const payload = event.payload;
        try {
            if (event.type === 'logout') {
                if (typeof payload.sid !== 'string' || typeof payload.sub !== 'string'
                    || !roleProtocol.UUID.test(payload.sid) || !roleProtocol.UUID.test(payload.sub)) throw Error();
            } else if (event.type === 'account.roles_change') {
                roleProtocol.observation(payload);
                roleProtocol.digest({ type: event.type, payload });
            } else if (event.type === 'account.identity_change') {
                roleProtocol.identitySnapshot(payload);
            } else if (event.type === 'account.profile_change') {
                const sub = roleProtocol.subject(payload.sub);
                if (payload.avatar !== null && (typeof payload.avatar !== 'string'
                    || !new RegExp('^' + sub + '-[0-9a-f]{16}\\.webp$').test(payload.avatar))) throw Error();
            }
        } catch { reject('invalid_event'); }
    }
}
function serializePlan(plan) {
    const text = JSON.stringify(plan);
    if (!text || Buffer.byteLength(text) > MAX_EFFECT_PLAN_BYTES) throw new Error('event_effect_plan_unavailable');
    return text;
}
function parsePlan(value) {
    if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_EFFECT_PLAN_BYTES) throw new Error('event_effect_plan_unavailable');
    const plan = JSON.parse(value);
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('event_effect_plan_unavailable');
    return plan;
}

function createEventInboxV2({ pool, stage, effects, quarantineConflict }) {
    async function processOne(peerHash, event) {
        const id = event.id.toLowerCase(), hash = sha256(canonicalJson(event));
        const state = await inTransaction(pool, async db => {
            await db.execute(`INSERT IGNORE INTO sso_event_inbox_v2
                (peer_hash,event_id,payload_digest,event_type,state,effect_plan) VALUES(?,?,?,?,'new','{}')`,
            [peerHash, id, hash, event.type]);
            const [[receipt]] = await db.execute(`SELECT payload_digest,state,effect_plan FROM sso_event_inbox_v2
                WHERE peer_hash=? AND event_id=? FOR UPDATE`, [peerHash, id]);
            if (!receipt || typeof receipt.payload_digest !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.payload_digest)) throw new Error('event_receipt_unavailable');
            if (receipt.payload_digest !== hash) reject('event_conflict');
            if (receipt.state === 'completed') return 'completed';
            if (receipt.state === 'effects_pending') return 'pending';
            if (receipt.state !== 'new' && receipt.state !== 'retry_pending') throw new Error('event_receipt_unavailable');
            const plan = serializePlan(await stage(event, db));
            const [staged] = await db.execute(`UPDATE sso_event_inbox_v2 SET state='effects_pending',effect_plan=?
                WHERE peer_hash=? AND event_id=? AND payload_digest=?`, [plan, peerHash, id, hash]);
            if (staged.affectedRows !== 1) throw new Error('event_receipt_unavailable');
            return 'pending';
        });
        if (state === 'completed') return;
        if (state !== 'pending') throw new Error('event_receipt_unavailable');
        const retry = await inTransaction(pool, async db => {
            const [[receipt]] = await db.execute(`SELECT payload_digest,state,effect_plan FROM sso_event_inbox_v2
                WHERE peer_hash=? AND event_id=? FOR UPDATE`, [peerHash, id]);
            if (!receipt || typeof receipt.payload_digest !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.payload_digest)) throw new Error('event_receipt_unavailable');
            if (receipt.payload_digest !== hash) reject('event_conflict');
            if (receipt.state === 'completed') return false;
            if (receipt.state === 'retry_pending') return true;
            if (receipt.state !== 'effects_pending') throw new Error('event_receipt_unavailable');
            // Only replay-safe cache work and SQL using THIS connection may
            // run here. This lock serializes duplicate cleanup and receipts.
            const plan = parsePlan(receipt.effect_plan);
            if (plan.retry !== undefined && typeof plan.retry !== 'boolean') throw new Error('event_effect_plan_unavailable');
            await effects(plan, db);
            const [finished] = await db.execute(`UPDATE sso_event_inbox_v2 SET state=?,completed_at=IF(?=1,NOW(6),NULL)
                WHERE peer_hash=? AND event_id=? AND payload_digest=?`, [plan.retry ? 'retry_pending' : 'completed', plan.retry ? 0 : 1, peerHash, id, hash]);
            if (finished.affectedRows !== 1) throw new Error('event_receipt_unavailable');
            return plan.retry === true;
        });
        if (retry) throw new Error('event_authority_unavailable');
    }
    async function process(binding) {
        validateEvents(binding.events);
        const peerHash = sha256(canonicalJson({ issuer: binding.issuer, audience: binding.audience }));
        let unavailable, rejected;
        for (const event of binding.events) {
            try { await processOne(peerHash, event); }
            catch (error) {
                if (error instanceof EventRejected) {
                    if (error.code === 'event_conflict' && event.type === 'account.roles_change') {
                        try {
                            if (!quarantineConflict) throw new Error('event_quarantine_unavailable');
                            await quarantineConflict(event);
                        } catch (failure) { unavailable ||= failure; continue; }
                    }
                    rejected ||= error;
                    continue;
                }
                // A retrying authority/cache operation must not starve a later
                // logout. The whole batch remains unacknowledged until all work
                // succeeds; completed members have durable dedup on redelivery.
                unavailable ||= error;
            }
        }
        // Rejected means at least one authenticated immutable/domain failure;
        // it never claims that neighbouring members had no effects. Complete
        // every prevalidated member before the sender isolates that rejection.
        if (rejected) throw rejected;
        if (unavailable) throw unavailable;
    }
    return { process };
}

function productionInbox() {
    const pool = require('../config/database').getPool();
    const authority = require('./ssoRoleAuthority').service();
    return createEventInboxV2({ pool,
        async stage(event, connection) {
            const payload = event.payload;
            if (event.type === 'account.roles_change') {
                let result;
                try { result = await authority.stageEvent(event, connection); }
                catch (error) { if (error.code === 'sso_event_identity_conflict') reject('event_conflict'); throw error; }
                return { kind: 'role', sub: roleProtocol.subject(payload.sub),
                    ...(result.identity?.avatar ? { avatar: result.identity.avatar } : {}),
                    ...(['conflict', 'epoch'].includes(result.outcome) ? { retry: true } : {}) };
            }
            if (event.type === 'logout') {
                const rows = await require('../config/session').stageSsoSessionRevocation(connection, payload.sid, payload.sub);
                const plan = { kind: 'logout', sessions: rows.map(row => ({ id: row.session_id, userId: row.user_id })) };
                // SQL membership and the terminal SSO-SID fence own every
                // browser authentication read. Cache cleanup is optional for a
                // huge group; it must never roll back the actual revocation.
                return Buffer.byteLength(JSON.stringify(plan)) <= MAX_EFFECT_PLAN_BYTES ? plan
                    : { kind: 'logout', sessions: [], cache_cleanup: 'sql_authority_only' };
            }
            if (event.type === 'roles.sync_request') {
                await require('./ssoCatalogStore').createCatalogStore(pool).snapshot({ force: true, connection });
                return { kind: 'catalog' };
            }
            if (event.type === 'org.settings') {
                const name = typeof payload.site_name === 'string' ? payload.site_name.trim() : '';
                // Optional display metadata follows the legacy no-op semantics.
                // Also avoid retrying a value that cannot fit the TEXT column.
                if (!name || Buffer.byteLength(name) > 65535) return { kind: 'none' };
                await require('./tokenService').setSetting('sso_org_name', name, { connection, invalidate: false });
                return { kind: 'settings' };
            }
            if (event.type === 'account.identity_change') {
                const plan = await require('./identityService').stageIdentity(
                    roleProtocol.identitySnapshot(payload), connection, { event: true });
                return plan ? { kind: 'identity', ...plan } : { kind: 'none' };
            }
            if (event.type === 'account.profile_change') {
                const plan = await require('./avatarService').stageAvatar(roleProtocol.subject(payload.sub).replace(/-/g, ''), payload.avatar, connection);
                return plan ? { kind: 'avatar', ...plan } : { kind: 'none' };
            }
            reject('unsupported_event');
        },
        async effects(plan, connection) {
            if (plan.kind === 'role') {
                await authority.completeEffects(plan.sub, { connection });
                if (plan.avatar) await require('./avatarService').finishAvatar(plan.avatar);
            } else if (plan.kind === 'identity') await require('./identityService').finishIdentity(plan);
            else if (plan.kind === 'logout') {
                if (!Array.isArray(plan.sessions)) throw new Error('event_effect_plan_unavailable');
                if (plan.cache_cleanup !== undefined && (plan.cache_cleanup !== 'sql_authority_only' || plan.sessions.length !== 0)) throw new Error('event_effect_plan_unavailable');
                for (const session of plan.sessions) {
                    if (typeof session.id !== 'string' || typeof session.userId !== 'string') throw new Error('event_effect_plan_unavailable');
                    await require('./cache/sessionCache').deleteSession(session.id, session.userId, { strict: true });
                }
            } else if (plan.kind === 'settings') await require('./cache/settingsCache').invalidate();
            else if (plan.kind === 'avatar') await require('./avatarService').finishAvatar(plan);
            else if (plan.kind !== 'catalog' && plan.kind !== 'none') throw new Error('event_effect_plan_unavailable');
        },
        async quarantineConflict(event) {
            // The failed staging transaction has already rolled back. Keep the
            // original receipt/digest; commit conservative domain denial and
            // cleanup before issuing a permanent identity-conflict response.
            await inTransaction(pool, db => authority.stageIdentityConflict(event, db));
            await inTransaction(pool, db => authority.completeEffects(roleProtocol.subject(event.payload.sub), { connection: db }));
        },
    });
}

module.exports = { createEventInboxV2, productionInbox, validateEvents, EventRejected, inTransaction };
