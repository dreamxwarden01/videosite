'use strict';
async function migrateSessionSignature(pool) {
    const [columns] = await pool.execute(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='sessions' AND COLUMN_NAME='sso_signature_evidence'`);
    if (!columns.length) await pool.execute('ALTER TABLE sessions ADD COLUMN sso_signature_evidence JSON NULL');
}
module.exports = { migrateSessionSignature };
