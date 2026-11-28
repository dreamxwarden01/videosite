'use strict';

async function addColumn(pool, table, column, definition) {
    const [rows] = await pool.execute(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?`, [table, column]);
    if (!rows.length) await pool.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

async function migrateAttachmentBatches(pool) {
    // A database default can differ from the frozen legacy table collation.
    // snapshot() compares these two columns directly, so inherit the actual
    // identifier column's charset AND collation, not the database defaults.
    const [[uploadIdEncoding]] = await pool.execute(`SELECT CHARACTER_SET_NAME charset_name,COLLATION_NAME collation_name
        FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
        AND TABLE_NAME='upload_sessions' AND COLUMN_NAME='upload_id'`);
    if (!uploadIdEncoding || !/^[A-Za-z][A-Za-z0-9_]*$/.test(uploadIdEncoding.charset_name || '')
        || !/^[A-Za-z][A-Za-z0-9_]*$/.test(uploadIdEncoding.collation_name || '')) {
        throw new Error('Invalid legacy upload identifier encoding');
    }
    const uploadIdType = `VARCHAR(12) CHARACTER SET ${uploadIdEncoding.charset_name} COLLATE ${uploadIdEncoding.collation_name} DEFAULT NULL`;
    await pool.execute(`CREATE TABLE IF NOT EXISTS attachment_upload_batches (
        batch_id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        course_id INT UNSIGNED NOT NULL, created_by BINARY(16) NOT NULL,
        request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        metadata_hash CHAR(64) CHARACTER SET ascii NOT NULL,
        cancel_version INT UNSIGNED NOT NULL DEFAULT 0,
        created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        UNIQUE KEY uq_attachment_batch_request(created_by,request_id),
        FOREIGN KEY(course_id) REFERENCES courses(course_id) ON DELETE CASCADE,
        FOREIGN KEY(created_by) REFERENCES users(user_id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await pool.execute(`CREATE TABLE IF NOT EXISTS attachment_upload_items (
        batch_id INT UNSIGNED NOT NULL, item_index TINYINT UNSIGNED NOT NULL,
        client_id VARCHAR(64) COLLATE utf8mb4_bin NOT NULL,
        filename VARCHAR(255) NOT NULL, file_size BIGINT UNSIGNED NOT NULL,
        content_type VARCHAR(100) NOT NULL, module_number VARCHAR(20) NOT NULL,
        state ENUM('queued','active','completing','completed','aborted') NOT NULL DEFAULT 'queued',
        current_upload_id ${uploadIdType}, material_id INT UNSIGNED DEFAULT NULL,
        PRIMARY KEY(batch_id,item_index), UNIQUE KEY uq_attachment_client(batch_id,client_id),
        FOREIGN KEY(batch_id) REFERENCES attachment_upload_batches(batch_id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    // Repair a partially applied older 055 as well as handling fresh installs.
    const [[currentEncoding]] = await pool.execute(`SELECT CHARACTER_SET_NAME charset_name,COLLATION_NAME collation_name
        FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
        AND TABLE_NAME='attachment_upload_items' AND COLUMN_NAME='current_upload_id'`);
    if (!currentEncoding || currentEncoding.charset_name !== uploadIdEncoding.charset_name
        || currentEncoding.collation_name !== uploadIdEncoding.collation_name) {
        await pool.execute(`ALTER TABLE attachment_upload_items MODIFY COLUMN current_upload_id ${uploadIdType}`);
    }
    await pool.execute(`CREATE TABLE IF NOT EXISTS attachment_batch_cancellations (
        batch_id INT UNSIGNED NOT NULL, request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        expected_version INT UNSIGNED NOT NULL, result_version INT UNSIGNED NOT NULL,
        PRIMARY KEY(batch_id,request_id),
        FOREIGN KEY(batch_id) REFERENCES attachment_upload_batches(batch_id) ON DELETE CASCADE
    ) ENGINE=InnoDB`);
    await pool.execute(`CREATE TABLE IF NOT EXISTS attachment_staging_gc (
        singleton TINYINT PRIMARY KEY, continuation_token TEXT DEFAULT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    await pool.execute('INSERT IGNORE INTO attachment_staging_gc(singleton) VALUES(1)');
    for (const [name, definition] of Object.entries({
        attachment_batch_id: 'INT UNSIGNED DEFAULT NULL',
        attachment_legacy_client: 'TINYINT(1) NOT NULL DEFAULT 0',
        attachment_terminal_reason: 'VARCHAR(16) DEFAULT NULL',
        attachment_item_index: 'TINYINT UNSIGNED DEFAULT NULL',
        attachment_attempt_id: 'CHAR(36) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL',
        attachment_material_id: 'INT UNSIGNED DEFAULT NULL',
        finalization_token: 'CHAR(36) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL',
        finalization_until: 'DATETIME(6) DEFAULT NULL',
        final_object_key: 'VARCHAR(255) DEFAULT NULL',
        put_expires_at: 'DATETIME(6) DEFAULT NULL',
    })) await addColumn(pool, 'upload_sessions', name, definition);
    for (const [name, definition] of Object.entries({batch_id:'INT UNSIGNED DEFAULT NULL',item_index:'TINYINT UNSIGNED DEFAULT NULL',batch_created_at:'DATETIME(6) DEFAULT NULL'})) {
        await addColumn(pool, 'course_materials', name, definition);
    }
    const [indexes] = await pool.execute(`SELECT INDEX_NAME FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='upload_sessions' AND INDEX_NAME='uq_attachment_attempt'`);
    if (!indexes.length) await pool.execute(`ALTER TABLE upload_sessions ADD UNIQUE KEY uq_attachment_attempt
        (attachment_batch_id,attachment_item_index,attachment_attempt_id)`);
    const [materialIndex] = await pool.execute(`SELECT INDEX_NAME FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='course_materials' AND INDEX_NAME='uq_material_batch_item'`);
    if (!materialIndex.length) await pool.execute('ALTER TABLE course_materials ADD UNIQUE KEY uq_material_batch_item(batch_id,item_index)');
    await addColumn(pool, 'attachment_upload_items', 'terminal_reason', 'VARCHAR(16) DEFAULT NULL');
    await addColumn(pool, 'pending_deletes', 'claimed_at', 'DATETIME(6) DEFAULT NULL');
    const [targetIndex] = await pool.execute(`SELECT INDEX_NAME FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='pending_deletes' AND COLUMN_NAME='target' AND SEQ_IN_INDEX=1`);
    if (!targetIndex.length) await pool.execute('ALTER TABLE pending_deletes ADD INDEX idx_pending_deletes_target(target)');
    // Preserve a receipt only when the historical key identifies exactly one row.
    // Ambiguous or deleted historical results remain terminal without resurrection.
    await pool.execute(`UPDATE upload_sessions u JOIN
        (SELECT object_key,MIN(material_id) material_id FROM course_materials GROUP BY object_key HAVING COUNT(*)=1) m
        ON m.object_key=u.object_key SET u.attachment_material_id=m.material_id
        WHERE u.type='attachment' AND u.status='completed' AND u.attachment_material_id IS NULL`);
}

module.exports = { migrateAttachmentBatches };
