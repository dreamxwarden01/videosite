'use strict';
async function migrateSsoEventV2(pool) {
    await pool.execute(`CREATE TABLE IF NOT EXISTS sso_event_inbox_v2 (
        peer_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        event_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        payload_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        event_type VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        state VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        effect_plan LONGTEXT NOT NULL,
        created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        completed_at DATETIME(6) NULL,
        PRIMARY KEY (peer_hash, event_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
async function assertSsoEventV2Ready(pool) {
    try {
        const [[applied]] = await pool.execute("SELECT 1 AS ready FROM schema_migrations WHERE migration_id='056_signed_sso_event_receipts'");
        const [[table]] = await pool.execute("SELECT ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='sso_event_inbox_v2'");
        if (!applied || String(table?.engine).toLowerCase() !== 'innodb') throw new Error();
        await pool.execute('SELECT peer_hash,event_id,payload_digest,event_type,state,effect_plan,created_at,completed_at FROM sso_event_inbox_v2 LIMIT 0');
    } catch { throw new Error('Signed backchannel v2 schema is unavailable; migration 056 is required.'); }
}
module.exports = { migrateSsoEventV2, assertSsoEventV2Ready };
