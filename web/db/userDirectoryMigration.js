'use strict';

async function migrateUserDirectory(pool) {
    const [columns] = await pool.execute(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='has_signed_in'`);
    if (!columns.length) await pool.execute('ALTER TABLE users ADD COLUMN has_signed_in TINYINT(1) NULL DEFAULT NULL');
    await backfillSignIns(pool);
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
    await pool.execute('SELECT has_signed_in FROM users LIMIT 0');
}

async function reconcileUserDirectory(pool) {
    await assertUserDirectoryReady(pool);
    return backfillSignIns(pool);
}

module.exports = { migrateUserDirectory, assertUserDirectoryReady, reconcileUserDirectory };
