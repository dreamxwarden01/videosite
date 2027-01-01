// Profile pictures mirrored from the SSO. users.sso_avatar holds the FILE NAME
// ({sub}-{16hex}.webp); bytes are cached on local disk and fetched S2S on a
// miss — the container filesystem is ephemeral across rebuilds, so
// fetch-on-miss IS the durability story. Names change with content, so the
// serve route can hand out a year of private+immutable caching.
const fs = require('fs/promises');
const path = require('path');
const { getPool, idBuf } = require('../config/database');
const userCache = require('./cache/userCache');
const { transaction } = require('../lib/sqlTransaction');

const AVATAR_DIR = process.env.AVATAR_DIR || '/app/data/avatars';
const FILE_RE = /^[0-9a-f-]{36}-[0-9a-f]{16}\.webp$/;

async function readOrFetch(file) {
    if (!FILE_RE.test(file)) return null;
    const p = path.join(AVATAR_DIR, file);
    try {
        return await fs.readFile(p);
    } catch { /* miss -> fetch from the SSO */ }
    const oidc = require('../lib/oidc');
    const buf = await oidc.fetchInternalAvatar(file);
    if (!buf || buf.length === 0) return null;
    await fs.mkdir(AVATAR_DIR, { recursive: true }).catch(() => {});
    await fs.writeFile(p, buf).catch(() => {});
    return buf;
}

async function removeLocal(file) {
    if (!file || !FILE_RE.test(file)) return;
    await fs.unlink(path.join(AVATAR_DIR, file)).catch(() => {});
}

// Legacy logins and avatar-only events carry no ordering information. Once
// a versioned snapshot exists they can no longer change the avatar.
async function applyAvatar(hexId, file) {
    const plan = await transaction(getPool(), db => stageAvatar(hexId, file, db));
    if (!plan) return false;
    await finishAvatar(plan);
    return true;
}

// v2 staging stores this plan with the inbox receipt in the caller's SQL tx.
// Replaying pending effects never repeats an old avatar write over a newer one.
async function stageAvatar(hexId, file, connection) {
    if (!connection) throw new Error('event_transaction_required');
    if (file !== null && !FILE_RE.test(file)) throw new Error('invalid_avatar');
    const [[row]] = await connection.execute('SELECT sso_avatar FROM users WHERE user_id = ? AND profile_revision IS NULL FOR UPDATE', [idBuf(hexId)]);
    if (!row) return null;
    if (row.sso_avatar !== file) await connection.execute('UPDATE users SET sso_avatar = ? WHERE user_id = ?', [file, idBuf(hexId)]);
    return { userId: hexId, old: row.sso_avatar || null, file };
}
async function finishAvatar(plan) {
    // Always retry invalidation, including old===new after a prior cache error.
    await userCache.invalidate(plan.userId);
    if (plan.old && plan.old !== plan.file) await removeLocal(plan.old);
    if (plan.file) readOrFetch(plan.file).catch(() => {});
}

module.exports = { applyAvatar, stageAvatar, finishAvatar, readOrFetch, FILE_RE };
