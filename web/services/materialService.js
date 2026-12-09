const crypto = require('crypto');
const { assertMaterialFilename, materialContentDisposition } = require('../lib/materialFilename.mjs');
const { PutObjectCommand, GetObjectCommand, CopyObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { getR2Client, getR2BucketName } = require('../config/r2');
const { getPool, idBuf } = require('../config/database');
const courseListCache = require('./cache/courseListCache');
const deletionService = require('./deletionService');

// --- Base62 ID generation (same pattern as uploadSessionService.js) ---
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function toBase62(buffer, length) {
    let result = '';
    for (let i = 0; i < buffer.length && result.length < length; i++) {
        result += BASE62[buffer[i] % 62];
    }
    return result;
}

function generateMaterialId() {
    return toBase62(crypto.randomBytes(16), 16);
}

// --- R2 presigned URLs ---

// contentLength is SIGNED into the URL (not merely declared), so R2 rejects a
// body of any other size with SignatureDoesNotMatch before accepting any bytes.
// Without it only `host` is signed and the URL is a blank cheque — one issued for
// a 1 KB file will happily store gigabytes, and the size we record in the DB
// becomes fiction. The client already PUTs exactly the file.size it declared, so
// this costs nothing at the caller.
async function getPresignedUploadUrl(objectKey, contentType, contentLength, expiresIn = 3600) {
    const r2 = getR2Client();
    const bucket = getR2BucketName();
    const command = new PutObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        ContentType: contentType || 'application/octet-stream',
        ContentLength: contentLength,
    });
    return getSignedUrl(r2, command, {
        expiresIn,
        signableHeaders: new Set(['content-length']),
    });
}

// Actual stored size straight from R2 — the only number we didn't take on trust.
// null when the object is missing.
async function getObjectMetadata(objectKey) {
    const r = await getR2Client().send(new HeadObjectCommand({
        Bucket: getR2BucketName(), Key: objectKey,
    }), { abortSignal: AbortSignal.timeout(30000) });
    return { size: r.ContentLength, etag: r.ETag };
}
async function getObjectSize(objectKey) { return (await getObjectMetadata(objectKey))?.size ?? null; }

// Only server-side Copy can write a final generation. The browser capability
// always points at staging. Size is verified on the immutable copy, not on
// a source that can still be changed by a live browser capability.
async function copyToFinal(sourceKey, finalKey, contentType) {
    const bucket = getR2BucketName();
    await getR2Client().send(new CopyObjectCommand({ Bucket: bucket, Key: finalKey,
        CopySource: `${bucket}/${sourceKey.split('/').map(encodeURIComponent).join('/')}`,
        ContentType: contentType || 'application/octet-stream',
        CacheControl: 'public, max-age=31536000, immutable', MetadataDirective: 'REPLACE',
    }), { abortSignal: AbortSignal.timeout(30000) });
}

async function getPresignedDownloadUrl(objectKey, filename, { inline = false } = {}) {
    const r2 = getR2Client();
    const bucket = getR2BucketName();

    const disposition = materialContentDisposition(filename, inline);

    const command = new GetObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        ResponseContentDisposition: disposition,
    });
    return getSignedUrl(r2, command, { expiresIn: 3600 });
}

/**
 * Re-stamp the uploaded object's Content-Type + Cache-Control headers
 * via CopyObject-to-self. Called at /complete time so the headers
 * reflect the client-declared type rather than whatever R2 inferred
 * during the presigned PUT.
 */
async function applyHeaders(objectKey, contentType) {
    const r2 = getR2Client();
    const bucket = getR2BucketName();
    await r2.send(new CopyObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        CopySource: `${bucket}/${objectKey}`,
        ContentType: contentType || 'application/octet-stream',
        CacheControl: 'public, max-age=31536000, immutable',
        MetadataDirective: 'REPLACE',
    }));
}

// --- DB operations ---

/**
 * Insert a row for a confirmed attachment. Called from the /complete
 * handler after the PUT has landed and headers have been re-stamped.
 */
async function createMaterialRecord(courseId, objectKey, filename, fileSize, contentType, module_number, uploadedBy) {
    assertMaterialFilename(filename);
    const pool = getPool();
    const [result] = await pool.execute(
        `INSERT INTO course_materials (course_id, object_key, filename, file_size, content_type, module_number, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [courseId, objectKey, filename, fileSize, contentType || 'application/octet-stream', module_number || null, idBuf(uploadedBy)]
    );
    // Course list base caches material_count / last_material_at per course.
    await courseListCache.invalidate();
    return result.insertId;
}

async function getMaterialsByCourse(courseId) {
    const pool = getPool();
    const [rows] = await pool.execute(
        `SELECT material_id, course_id, filename, file_size, content_type, module_number, uploaded_by, created_at, updated_at,
            CAST(batch_id AS CHAR) AS batch_id, item_index, batch_created_at
         FROM course_materials WHERE course_id = ?
         ORDER BY CAST(module_number AS UNSIGNED) DESC, COALESCE(batch_created_at, created_at) DESC,
            batch_id DESC, item_index ASC, material_id DESC`,
        [courseId]
    );
    return rows;
}

// Both course views expose the same ordering fields. No storage key or signed
// download capability belongs in these list responses.
function materialListItem(material) {
    return {
        material_id: material.material_id,
        filename: material.filename,
        file_size: material.file_size,
        content_type: material.content_type,
        module_number: material.module_number,
        uploaded_by: material.uploaded_by,
        created_at: material.created_at,
        batch_id: material.batch_id == null ? null : String(material.batch_id),
        item_index: material.item_index ?? null,
        batch_created_at: material.batch_created_at ?? null,
    };
}

async function getMaterialById(materialId) {
    const pool = getPool();
    const [rows] = await pool.execute(
        'SELECT * FROM course_materials WHERE material_id = ?',
        [materialId]
    );
    return rows[0] || null;
}

async function updateMaterial(materialId, { filename, module_number }) {
    if (filename !== undefined) assertMaterialFilename(filename);
    const pool = getPool();
    const fields = [];
    const values = [];

    if (filename !== undefined) { fields.push('filename = ?'); values.push(filename); }
    if (module_number !== undefined) { fields.push('module_number = ?'); values.push(module_number || null); }

    if (fields.length === 0) return;
    values.push(materialId);

    await pool.execute(
        `UPDATE course_materials SET ${fields.join(', ')} WHERE material_id = ?`,
        values
    );
}

async function deleteMaterial(materialId) {
    const pool = getPool();
    const connection = await pool.getConnection();
    let key = null;
    try {
        await connection.beginTransaction();
        const [rows] = await connection.execute('SELECT object_key FROM course_materials WHERE material_id=? FOR UPDATE', [materialId]);
        if (rows.length) {
            key = rows[0].object_key;
            await connection.execute('DELETE FROM course_materials WHERE material_id=?', [materialId]);
            const [[remaining]]=await connection.execute('SELECT material_id FROM course_materials WHERE object_key=? LIMIT 1 FOR UPDATE',[key]);
            if(!remaining)await deletionService.enqueueKey(key, { source: 'material_delete', connection });
        }
        await connection.commit();
    } catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
    try { await courseListCache.invalidate(); } catch { console.warn('Material deletion committed; cache repair deferred.'); }
    return key;
}

async function getCoursesWithMaterialCount(userId, hasAllCourseAccess) {
    const pool = getPool();

    if (hasAllCourseAccess) {
        const [rows] = await pool.execute(
            `SELECT c.course_id, c.course_code, c.course_name,
                (SELECT COUNT(*) FROM course_materials m WHERE m.course_id = c.course_id) as material_count,
                (SELECT MAX(m.created_at) FROM course_materials m WHERE m.course_id = c.course_id) as last_material_at
             FROM courses c WHERE c.is_active = 1
             ORDER BY c.course_code ASC`
        );
        return rows;
    }

    const [rows] = await pool.execute(
        `SELECT c.course_id, c.course_code, c.course_name,
            (SELECT COUNT(*) FROM course_materials m WHERE m.course_id = c.course_id) as material_count,
            (SELECT MAX(m.created_at) FROM course_materials m WHERE m.course_id = c.course_id) as last_material_at
         FROM courses c
         JOIN enrollments e ON c.course_id = e.course_id
         WHERE e.user_id = ? AND c.is_active = 1
         ORDER BY c.course_code ASC`,
        [idBuf(userId)]
    );
    return rows;
}

module.exports = {
    generateMaterialId,
    getPresignedUploadUrl,
    getObjectSize,
    getObjectMetadata,
    copyToFinal,
    getPresignedDownloadUrl,
    applyHeaders,
    createMaterialRecord,
    getMaterialsByCourse,
    materialListItem,
    getMaterialById,
    updateMaterial,
    deleteMaterial,
    getCoursesWithMaterialCount,
};
