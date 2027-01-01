'use strict';

async function migrateUserDirectory(pool) {
    const [columns] = await pool.execute(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='has_signed_in'`);
    if (!columns.length) await pool.execute('ALTER TABLE users ADD COLUMN has_signed_in TINYINT(1) NULL DEFAULT NULL');
    await backfillSignIns(pool);
}

// Preserve the unique index, collation and every existing value. Older
// releases can still insert non-null names during a rollback.
async function migrateOptionalUsername(pool) {
    const [[column]] = await pool.execute(`SELECT IS_NULLABLE, CHARACTER_SET_NAME, COLLATION_NAME
        FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users'
        AND COLUMN_NAME='username' AND DATA_TYPE='varchar' AND CHARACTER_MAXIMUM_LENGTH=50`);
    if (!column || ![column.CHARACTER_SET_NAME, column.COLLATION_NAME].every(v => typeof v === 'string' && /^[a-zA-Z0-9_]+$/.test(v)))
        throw new Error('Unexpected username column.');
    if (column.IS_NULLABLE !== 'YES') await pool.execute(`ALTER TABLE users MODIFY COLUMN username
        VARCHAR(50) CHARACTER SET ${column.CHARACTER_SET_NAME} COLLATE ${column.COLLATION_NAME} NULL DEFAULT NULL`);
}

// No version can be inferred for existing profiles. Scope digests let
// matching snapshots fill missing scopes or retry a previously occupied name.
async function migrateIdentitySnapshots(pool) {
    const [columns] = await pool.execute(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users'
        AND COLUMN_NAME IN ('profile_revision','profile_name_digest','profile_email_digest')`);
    const existing = new Set(columns.map(c => c.COLUMN_NAME));
    const add = [];
    if (!existing.has('profile_revision')) add.push('ADD COLUMN profile_revision BIGINT NULL');
    for (const name of ['profile_name_digest', 'profile_email_digest']) {
        if (!existing.has(name)) add.push(`ADD COLUMN ${name} CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL`);
    }
    if (add.length) await pool.execute('ALTER TABLE users ' + add.join(', '));
}

// Creating a session precedes the callback's final checks. Only subsequent
// activity, successful step-up or recorded viewing establishes prior use.
// A legacy writer may have handled the login of a profile seeded with 0.
// Replaying after a flush or rollback never clears a marker or changes timestamps.
async function backfillSignIns(pool) {
    const [result] = await pool.execute(`UPDATE users u SET has_signed_in=1, updated_at=u.updated_at
        WHERE (u.has_signed_in IS NULL OR u.has_signed_in=0) AND (
            EXISTS (SELECT 1 FROM sessions s WHERE s.user_id=u.user_id
                AND (s.stepup_at IS NOT NULL OR s.last_seen>s.last_sign_in))
            OR EXISTS (SELECT 1 FROM watch_progress w WHERE w.user_id=u.user_id)
        )`);
    return result.affectedRows;
}

// Required by login and directory reads on both legacy and PQ installations.
// The ledger cannot prove that the actual column survived a partial restore.
async function assertUserDirectoryReady(pool) {
    const [[ready]] = await pool.execute(`SELECT 1 AS ready FROM schema_migrations
        WHERE migration_id='058_user_directory_sign_in' AND EXISTS (
            SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
            AND TABLE_NAME='users' AND COLUMN_NAME='has_signed_in'
            AND DATA_TYPE='tinyint' AND IS_NULLABLE='YES'
        )`);
    if (!ready) throw new Error('User directory requires migration 058 and a nullable sign-in marker.');
    const [[optional]] = await pool.execute(`SELECT 1 AS ready FROM schema_migrations
        WHERE migration_id='059_optional_username' AND EXISTS (
            SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
            AND TABLE_NAME='users' AND COLUMN_NAME='username'
            AND DATA_TYPE='varchar' AND CHARACTER_MAXIMUM_LENGTH=50 AND IS_NULLABLE='YES'
        )`);
    if (!optional) throw new Error('User directory requires migration 059 and a nullable username.');
    const [[snapshots]] = await pool.execute(`SELECT 1 AS ready FROM schema_migrations
        WHERE migration_id='060_identity_snapshots' AND 3=(
            SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
            AND TABLE_NAME='users' AND IS_NULLABLE='YES' AND (
                (COLUMN_NAME='profile_revision' AND DATA_TYPE='bigint') OR
                (COLUMN_NAME IN ('profile_name_digest','profile_email_digest')
                    AND DATA_TYPE='char' AND CHARACTER_MAXIMUM_LENGTH=64)
            )
        )`);
    if (!snapshots) throw new Error('User directory requires migration 060 and identity version columns.');
    await pool.execute('SELECT has_signed_in,username,profile_revision,profile_name_digest,profile_email_digest FROM users LIMIT 0');
}

async function reconcileUserDirectory(pool) {
    await assertUserDirectoryReady(pool);
    return backfillSignIns(pool);
}

module.exports = { migrateIdentitySnapshots, migrateUserDirectory, migrateOptionalUsername, assertUserDirectoryReady, reconcileUserDirectory };
