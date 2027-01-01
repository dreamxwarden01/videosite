'use strict';

const { getPool, idBuf } = require('../config/database');
const { transaction } = require('../lib/sqlTransaction');
const { digest, identitySnapshot, revision } = require('../lib/ssoRoleProtocol');
const { finishAvatar } = require('./avatarService');
const userCache = require('./cache/userCache');
const { CURRENT_GRANT } = require('./userDirectory');

// Caller supplies a validated snapshot and owns this transaction. This path
// never inserts a user, updates authorization or records sign-in evidence.
async function stageIdentity({ sub, profileRevision, profile }, db, { event = false } = {}) {
    const userId = sub.replaceAll('-', ''), id = idBuf(userId);
    // A standalone notice is for a current member or a former signed-in
    // member. Only login and role transactions may provision a new subject.
    // Lock authority before users, the same order as grant and revocation.
    const params = [id];
    if (event) {
        const [[grant]] = await db.execute(`SELECT a.role_id FROM sso_role_authority a
            WHERE a.subject_id=? AND ${CURRENT_GRANT} FOR UPDATE`, [sub]);
        params.push(grant?.role_id ?? null);
    }
    const [[row]] = await db.execute(`SELECT username,display_name,email,sso_avatar,
        CAST(profile_revision AS CHAR) AS rev,profile_name_digest,profile_email_digest
        FROM users WHERE user_id=? ${event ? 'AND (has_signed_in=1 OR role_id=?)' : ''} FOR UPDATE`, params);
    if (!row) return null;
    if (row.rev !== null && BigInt(profileRevision) < BigInt(revision(row.rev))) return null;

    const same = row.rev === profileRevision;
    let names = same ? row.profile_name_digest : null;
    let email = same ? row.profile_email_digest : null;
    const plan = { userId };
    if (Object.hasOwn(profile, 'name')) {
        const hash = digest({ name: profile.name, picture: profile.picture, preferred_username: profile.preferred_username ?? null });
        // Equal revisions may arrive from different scopes. Never rewrite an
        // already observed group with a contradictory payload.
        if (!names || names === hash) {
            if (profile.preferred_username && profile.preferred_username !== row.username) {
                try {
                    await db.execute('UPDATE users SET username=? WHERE user_id=?', [profile.preferred_username, id]);
                } catch (error) {
                    if (error.code !== 'ER_DUP_ENTRY') throw error;
                    console.warn('sso_profile_username_conflict');
                }
            }
            if (row.display_name !== profile.name || row.sso_avatar !== profile.picture) {
                await db.execute('UPDATE users SET display_name=?,sso_avatar=? WHERE user_id=?', [profile.name, profile.picture, id]);
                if (row.sso_avatar !== profile.picture) plan.avatar = { userId, old: row.sso_avatar, file: profile.picture };
            }
            names = hash;
        }
    }
    if (Object.hasOwn(profile, 'email')) {
        const hash = digest({ email: profile.email, email_verified: profile.email_verified });
        if (!email || email === hash) {
            if (row.email !== profile.email) {
                try {
                    await db.execute('UPDATE users SET email=? WHERE user_id=?', [profile.email, id]);
                } catch (error) {
                    if (error.code !== 'ER_DUP_ENTRY') throw error;
                    // Never show the old address after a verified change.
                    if (row.email !== null) await db.execute('UPDATE users SET email=NULL WHERE user_id=?', [id]);
                    console.warn('sso_profile_email_conflict');
                }
            }
            email = hash;
        }
    }
    if (!same || names !== row.profile_name_digest || email !== row.profile_email_digest) {
        await db.execute(`UPDATE users SET profile_revision=?,profile_name_digest=?,profile_email_digest=?
            WHERE user_id=?`, [profileRevision, names, email, id]);
    }
    return plan;
}

async function finishIdentity(plan) {
    if (!plan) return;
    if (plan.avatar) await finishAvatar(plan.avatar);
    else await userCache.invalidate(plan.userId);
}

async function applyIdentity(payload) {
    const incoming = identitySnapshot(payload);
    const plan = await transaction(getPool(), db => stageIdentity(incoming, db, { event: true }));
    await finishIdentity(plan);
}

module.exports = { stageIdentity, finishIdentity, applyIdentity };
