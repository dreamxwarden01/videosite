const { getPool, idBuf } = require('../config/database');
const { ACCESS_JOIN, DIRECTORY_USERS, DIRECTORY_NAME, DIRECTORY_USERNAME, directoryOrder, visibleName, visibleProfile } = require('./userDirectory');
const permCache = require('./cache/permissionCache');
const userCache = require('./cache/userCache');
const { subject, profileText, loginSnapshot } = require('../lib/ssoRoleProtocol');
const { transaction } = require('../lib/sqlTransaction');
const { stageIdentity, finishIdentity } = require('./identityService');

// A subject is the identity. Names and email are mirrors, and a stale mirror
// belonging to another subject must never make us merge or overwrite that row.
// The caller can include this insert in the authority/inbox transaction.
async function createMissingBySub(sub, profile, roleId, { connection = null } = {}) {
    sub = subject(sub);
    const hexId = sub.replace(/-/g, '');
    const db = connection || getPool();
    const id = idBuf(hexId);
    const read = async () => {
        const [[row]] = await db.execute('SELECT * FROM users WHERE user_id=? FOR UPDATE', [id]);
        return row;
    };
    // A nonlocking first read avoids locking an absent PK gap while another
    // first-login transaction is creating the same subject.
    const [[existing]] = await db.execute('SELECT * FROM users WHERE user_id=?', [id]);
    if (existing) return { user: existing, created: false };
    let username = profileText(profile.preferred_username, 50) ? visibleName(profile.preferred_username, hexId) : null;
    const displayName = profileText(profile.name, 100) ? profile.name : '';
    let email = profileText(profile.email, 254) ? profile.email : null;
    const picture = typeof profile.picture === 'string'
        && new RegExp('^' + sub + '-[0-9a-f]{16}\\.webp$').test(profile.picture) ? profile.picture : null;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            await db.execute(`INSERT INTO users(user_id,username,display_name,email,sso_avatar,role_id,has_signed_in)
                VALUES(?,?,?,?,?,?,0)`, [id, username, displayName, email, picture, roleId]);
            return { user: await read(), created: true };
        } catch (error) {
            if (error.code !== 'ER_DUP_ENTRY') throw error;
            // Locking reads see a concurrent winner even under REPEATABLE READ.
            const winner = await read();
            if (winner) return { user: winner, created: false };
            let changed = false;
            if (username !== null) {
                const [[other]] = await db.execute('SELECT user_id FROM users WHERE username=? FOR UPDATE', [username]);
                if (other) { username = null; changed = true; }
            }
            if (email !== null) {
                const [[other]] = await db.execute('SELECT user_id FROM users WHERE email=? FOR UPDATE', [email]);
                if (other) { email = null; changed = true; }
            }
            if (!changed) throw error;
        }
    }
    throw new Error('user_mirror_conflict');
}

// The authority record is the access state; do not maintain another mutable
// active flag on users. Legacy users without a confirmed observation are unknown.
const ACCESS_STATUS = `CASE
    WHEN a.account_status IN ('disabled','locked','deleted') THEN a.account_status
    WHEN a.account_status='not_found' THEN 'deleted'
    WHEN a.refresh_pending=1 OR a.effects_pending=1 THEN 'pending'
    WHEN a.blocked=1 THEN 'no_access'
    WHEN a.authority_epoch IS NOT NULL AND a.role_id IS NOT NULL THEN 'active'
    ELSE 'unknown' END AS access_status`;

async function refreshLoginProfile(pool, hexId, claims, user) {
    // An unversioned login can only refresh a legacy mirror. Each SQL
    // statement repeats the check in case a snapshot won after our read.
    if (user.profile_revision != null) return visibleProfile(user, hexId);
    const displayName = profileText(claims.name, 100) ? claims.name : user.display_name;
    let email = profileText(claims.email, 254) ? claims.email : user.email;
    // Refresh an authenticated name on this subject only. Compare the
    // original bytes so a delayed write cannot replace a concurrent winner.
    // Keep this independent of email and never evict another subject.
    const username = visibleName(claims.preferred_username, hexId);
    if (profileText(username, 50) && username !== user.username) {
        try {
            const [result] = await pool.execute(`UPDATE users SET username=?
                WHERE user_id=? AND profile_revision IS NULL AND CAST(username AS BINARY) <=> CAST(? AS BINARY)`,
                [username, idBuf(hexId), user.username]);
            if (result.affectedRows) {
                user.username = username;
                await userCache.invalidate(hexId).catch(() => console.warn('sso_login_profile_cache_refresh_failed'));
            } else {
                const [[current]] = await pool.execute('SELECT username FROM users WHERE user_id=?', [idBuf(hexId)]);
                if (current) user.username = current.username;
            }
        } catch (error) {
            console.warn(error.code === 'ER_DUP_ENTRY' ? 'sso_login_profile_username_conflict' : 'sso_login_profile_refresh_failed');
        }
    }
    if (displayName === user.display_name && email === user.email) return visibleProfile(user, hexId);
    const write = () => pool.execute('UPDATE users SET display_name = ?, email = ? WHERE user_id = ? AND profile_revision IS NULL',
        [displayName, email, idBuf(hexId)]);
    let result;
    try {
        [result] = await write();
    } catch (error) {
        // This statement updates no other unique field. A stale email mirror
        // on another subject is not an identity link and must never merge rows.
        // Still refresh the name, and leave the conflicting email unclaimed.
        if (error.code !== 'ER_DUP_ENTRY' || email === null) {
            console.warn('sso_login_profile_refresh_failed');
            return visibleProfile(user, hexId);
        }
        email = null;
        try {
            [result] = await write();
        } catch {
            console.warn('sso_login_profile_refresh_failed');
            return visibleProfile(user, hexId);
        }
        console.warn('sso_login_profile_email_conflict');
    }
    if (!result.affectedRows) {
        const [[current]] = await pool.execute('SELECT * FROM users WHERE user_id=?', [idBuf(hexId)]);
        return visibleProfile(current || user, hexId);
    }
    user.display_name = displayName;
    user.email = email;
    await userCache.invalidate(hexId).catch(() => console.warn('sso_login_profile_cache_refresh_failed'));
    return visibleProfile(user, hexId);
}

// Resolve the local user for an OIDC subject, or JIT-create on first login.
// user_id is BINARY(16) holding the UUIDv7 `sub`; the canonical JS form is the
// 32-char hex (sub with dashes stripped). Migrated users already have a row
// (their user_id == this sub), so they resolve on the first SELECT; only genuinely
// new SSO identities hit the INSERT.
async function findOrCreateBySub(claims) {
    const pool = getPool();
    const sub = subject(claims.sub);
    const hexId = sub.replace(/-/g, '').toLowerCase();

    const incoming = Object.hasOwn(claims, 'profile_revision') ? loginSnapshot(claims) : null;
    const [rows] = await pool.execute('SELECT * FROM users WHERE user_id = ?', [idBuf(hexId)]);
    if (rows[0] && !incoming) return refreshLoginProfile(pool, hexId, claims, rows[0]);

    // JIT-create. The placeholder role is immediately overwritten by the
    // app_role claim the callback applies (the SSO refuses sign-in entirely
    // for No-access users, so a JIT user always arrives with a role claim).
    // Absent or conflicting usernames remain NULL. Only sub binds an account.
    let roleId;
    if (!rows[0]) {
        const [[fallbackRole]] = await pool.execute('SELECT role_id FROM roles ORDER BY permission_level DESC LIMIT 1');
        if (!fallbackRole) throw new Error('role_out_of_sync');
        roleId = fallbackRole.role_id;
    }
    if (incoming) {
        const { plan, user } = await transaction(pool, async db => {
            if (!rows[0]) await createMissingBySub(sub, incoming.profile, roleId, { connection: db });
            const plan = await stageIdentity(incoming, db);
            const [[user]] = await db.execute('SELECT * FROM users WHERE user_id=? FOR UPDATE', [idBuf(hexId)]);
            if (!user) throw new Error('user_profile_unavailable');
            return { plan, user };
        });
        await finishIdentity(plan).catch(() => console.warn('sso_login_profile_cache_refresh_failed'));
        return visibleProfile(user, hexId);
    }
    const result = await createMissingBySub(sub, claims, roleId);
    return result.created ? visibleProfile(result.user, hexId) : refreshLoginProfile(pool, hexId, claims, result.user);
}

// The login callback calls this only once its final policy checks pass.
// A provisioning event or a partial callback must never mark a first login.
async function recordSignIn(userId, sessionId) {
    const pool = getPool(), key = [idBuf(userId), sessionId];
    const [result] = await pool.execute(
        `UPDATE users u SET has_signed_in=1, updated_at=u.updated_at
         WHERE u.user_id=? AND (u.has_signed_in IS NULL OR u.has_signed_in=0)
           AND EXISTS (SELECT 1 FROM sessions s WHERE s.user_id=u.user_id AND s.session_id=?)`,
        key
    );
    if (result.affectedRows) return;
    // A concurrent successful login may have marked the same user.
    const [[completed]] = await pool.execute(
        `SELECT 1 FROM users u JOIN sessions s ON s.user_id=u.user_id
         WHERE u.user_id=? AND s.session_id=? AND u.has_signed_in=1`, key
    );
    if (!completed) throw new Error('sign_in_record_unavailable');
}

async function getUserById(userId) {
    const pool = getPool();
    const [rows] = await pool.execute(
        `SELECT u.*, u.sso_avatar AS avatar, r.role_name, r.permission_level, ${ACCESS_STATUS}
         FROM users u JOIN roles r ON u.role_id = r.role_id
         ${ACCESS_JOIN}
         WHERE u.user_id = ?`,
        [idBuf(userId)]
    );
    if (!rows[0]) return null;
    const { has_signed_in, profile_revision, profile_name_digest, profile_email_digest, ...profile } = rows[0];
    return visibleProfile(profile);
}

async function updateUser(userId, updates, { connection = null, invalidate = true } = {}) {
    const pool = connection || getPool();
    const fields = [];
    const values = [];

    if (updates.display_name !== undefined) { fields.push('display_name = ?'); values.push(updates.display_name); }
    if (updates.email !== undefined) { fields.push('email = ?'); values.push(updates.email); }
    if (updates.role_id !== undefined) { fields.push('role_id = ?'); values.push(updates.role_id); }

    if (fields.length === 0) return;

    values.push(idBuf(userId));
    await pool.execute(
        `UPDATE users SET ${fields.join(', ')} WHERE user_id = ?`,
        values
    );

    // Invalidate cached permissions when role_id changes; invalidate user_meta
    // for any field change (callers always read meta on auth, so it must reflect
    // the latest display_name / email / role_id).
    if (!invalidate) return;
    if (updates.role_id !== undefined) {
        await permCache.invalidateUser(userId);
    }
    await userCache.invalidate(userId);
}

async function invalidateUserCaches(userId) {
    await permCache.invalidateUser(userId);
    await userCache.invalidate(userId);
}

async function listUsers(actingUserLevel, page = 1, limit = 10, dir = 'DESC', search = '') {
    const pool = getPool();

    const level = parseInt(actingUserLevel);
    const lim = Math.max(1, parseInt(limit) || 10);
    // Re-whitelist the sort direction to the two literals before it is
    // interpolated into the ORDER BY — the route already does this, but the
    // service must not trust its caller for an interpolated value.
    const orderDir = String(dir).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    // Optional search over name/handle/email. Escape LIKE metacharacters so the
    // term matches literally (a user typing "%" searches for a percent sign,
    // not a wildcard); cap length; empty/whitespace → no filter (endpoint
    // behaves exactly as before). The term ALWAYS rides a ? placeholder — never
    // interpolated — so it can't be an injection vector.
    const term = String(search || '').trim().slice(0, 100);
    const searchSql = term
        ? ` AND (${DIRECTORY_NAME} LIKE ? ESCAPE '\\\\' OR ${DIRECTORY_USERNAME} LIKE ? ESCAPE '\\\\' OR u.email LIKE ? ESCAPE '\\\\')`
        : '';
    const likeParams = term ? (() => { const l = '%' + term.replace(/[\\%_]/g, (c) => '\\' + c) + '%'; return [l, l, l]; })() : [];

    // permission_level >= acting level: same-or-lower privilege, which INCLUDES
    // the acting admin (self) and same-level peers. Higher-priv users
    // (strictly lower level) stay hidden. Apply visibility before paging.
    const directory = `FROM users u JOIN roles r ON u.role_id = r.role_id
        ${ACCESS_JOIN}
        WHERE r.permission_level >= ? AND ${DIRECTORY_USERS}${searchSql}`;
    const [countRows] = await pool.execute(
        `SELECT COUNT(*) as total ${directory}`,
        [level, ...likeParams]
    );
    const total = countRows[0].total;
    const totalPages = Math.max(1, Math.ceil(total / lim));
    // Clamp an out-of-range page to the last page so a stale/oversized page
    // number returns the last page's rows rather than an empty set.
    const effPage = Math.min(Math.max(parseInt(page) || 1, 1), totalPages);
    const off = (effPage - 1) * lim;

    const [rows] = await pool.execute(
        `SELECT u.user_id, u.username, u.display_name, u.email, u.role_id, u.created_at,
                u.sso_avatar AS avatar,
                r.role_name, r.permission_level, ${ACCESS_STATUS}
         ${directory}
         ORDER BY r.permission_level ${orderDir}, ${directoryOrder(orderDir)}
         LIMIT ${lim} OFFSET ${off}`,
        [level, ...likeParams]
    );

    return {
        users: rows.map(row => visibleProfile(row)),
        total,
        page: effPage,
        totalPages
    };
}

async function countDirectoryMembersByRole() {
    const [rows] = await getPool().execute(
        `SELECT u.role_id, COUNT(*) AS n FROM users u
         ${ACCESS_JOIN}
         WHERE ${DIRECTORY_USERS} GROUP BY u.role_id`
    );
    return rows;
}

module.exports = {
    countDirectoryMembersByRole,
    recordSignIn,
    createMissingBySub,
    findOrCreateBySub,
    getUserById,
    updateUser,
    invalidateUserCaches,
    listUsers,
};
