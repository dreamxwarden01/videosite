const backgroundTasks = require('../lib/backgroundTasks');
const crypto = require('crypto');
const { getPool, idBuf } = require('../config/database');
const { abortMultipartUpload } = require('./uploadService');
const uploadHeartbeatCache = require('./cache/uploadHeartbeatCache');
const deletionService = require('./deletionService');

// --- Base62 encoding ---
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function toBase62(buffer, length) {
    let result = '';
    for (let i = 0; i < buffer.length && result.length < length; i++) {
        result += BASE62[buffer[i] % 62];
    }
    return result;
}

/** Generate a 12-character base62 upload ID. */
function generateUploadId() {
    return toBase62(crypto.randomBytes(12), 12);
}

// --- Stale upload timers ---
//
// Video sessions have a 60 s timer; attachments get 5 min to tolerate
// browser background-tab throttling. Each timer fires after inactivity
// after the last heartbeat. The "last heartbeat" is the live value in
// Redis (`uploadHeartbeatCache`); the DB column is a flushed view that
// lags by up to one flush cycle and is only consulted on startup or
// when the cache misses (cold Redis, etc.).
//
// On fire: `handleStaleUpload` confirms staleness via cache, then
// branches on session.type — multipart abort for video, R2 key
// expiry-aware staging retirement for attachments. Attachment terminal
// decisions and cleanup intents commit through their transactional arbiter.
const staleTimers = new Map(); // uploadId -> timeoutId
const staleTypes = new Map();
const ATTACHMENT_STALE_TIMEOUT_MS = 5 * 60 * 1000;
const STALE_TIMEOUT_MS = 60 * 1000; // 60 seconds
// Buffer between server-side "stale" decision and R2 key removal for
// attachments. Lets an in-flight PUT either land (and be deleted) or
// fail (no-op delete) before the reaper touches the prefix.
const ATTACHMENT_DELETE_BUFFER_MS = 60 * 1000;

function startStaleUploadTimer(uploadId, type = staleTypes.get(uploadId) || 'video') {
    clearStaleUploadTimer(uploadId);
    staleTypes.set(uploadId,type);
    const timeoutMs=type==='attachment'?ATTACHMENT_STALE_TIMEOUT_MS:STALE_TIMEOUT_MS;
    const timerId = backgroundTasks.timeout(async () => {
        staleTimers.delete(uploadId);
        try {
            await handleStaleUpload(uploadId,timeoutMs);
        } catch (err) {
            console.error(`Stale upload timer failed for ${uploadId}:`, err.code || err.name);
            startStaleUploadTimer(uploadId);
        }
    }, timeoutMs);
    timerId?.unref?.();
    staleTimers.set(uploadId, timerId);
}

function clearStaleUploadTimer(uploadId) {
    staleTypes.delete(uploadId);
    const existing = staleTimers.get(uploadId);
    if (existing) {
        backgroundTasks.cancel(existing);
        staleTimers.delete(uploadId);
    }
}

/**
 * Re-check live heartbeat (Redis), then abort if truly stale.
 *
 * Branches on session.type: 'video' → multipart abort, 'attachment' →
 * enqueue R2 key for deletion with a 60 s buffer.
 */
async function handleStaleUpload(uploadId, timeoutMs = STALE_TIMEOUT_MS) {
    // Re-read live heartbeat from Redis. A late heartbeat could have
    // landed between the timer being scheduled and now — in which case
    // the session is not actually stale.
    const lastHeartbeatMs = await uploadHeartbeatCache.getLastHeartbeat(uploadId);
    if (lastHeartbeatMs && Date.now() - lastHeartbeatMs < timeoutMs) {
        if (!staleTimers.has(uploadId)) startStaleUploadTimer(uploadId);
        return; // Fresh heartbeat — not stale.
    }

    const pool = getPool();
    const [rows] = await pool.execute(
        `SELECT type, r2_upload_id, object_key FROM upload_sessions
         WHERE upload_id = ? AND (status = 'active' OR (type='attachment' AND status='completing'))`,
        [uploadId]
    );
    if (rows.length === 0) { clearStaleUploadTimer(uploadId); return; } // Already terminal.

    const session = rows[0];
    if (session.type === 'attachment') {
        const result = await require('./attachmentUploadService').abortUpload(uploadId,null,{system:true,staleOnly:true,source:'attachment_stale'});
        if (['active','completing'].includes(result.state)) startStaleUploadTimer(uploadId,'attachment');
        return;
    }
    console.log(`Stale upload timer: aborting ${session.type} session ${uploadId}`);

    await markAborted(uploadId);

    if (session.type === 'video') {
        // Fire-and-forget multipart abort. R2's 24h bucket lifecycle
        // covers anything that fails here.
        abortMultipartUpload(session.object_key, session.r2_upload_id).catch(err => {
            console.error(`R2 multipart abort failed for stale upload ${uploadId}:`, err.message);
        });
    } else {
        // Single-PUT attachment: enqueue R2 key for deletion. The 60 s
        // buffer narrows the race where the client's PUT lands after
        // the server decided to give up.
        await deletionService.enqueueKey(session.object_key, {
            source: 'attachment_stale',
            execute_at: new Date(Date.now() + ATTACHMENT_DELETE_BUFFER_MS),
        });
    }
}

/**
 * Startup sweep: abort sessions that went stale while the server was down.
 *
 * The DB `last_heartbeat` alone is NOT a safe signal. Live heartbeats land in
 * Redis every 5s and only reach the DB when the flusher drains, every 15 min — so
 * on any ungraceful exit (SIGKILL, OOM, host reboot) the shutdown flushAll() never
 * runs and that column can be a quarter of an hour stale while the upload is
 * perfectly healthy. Measured against a 60-SECOND threshold, that aborted LIVE
 * uploads on the way back up, destroying in-progress multipart work whose client
 * would have resumed heartbeating seconds later.
 *
 * So the query only nominates CANDIDATES; each is confirmed against Redis, which
 * holds the real last-heartbeat. Redis having no record (its own cold start, or an
 * evicted key) leaves the DB as the only evidence and the candidate is aborted —
 * the original behaviour, now the fallback rather than the rule.
 */
async function resetStaleUploads() {
    const pool = getPool();
    const STALE_MS = 60 * 1000;
    const [candidates] = await pool.execute(
        `SELECT upload_id, type, r2_upload_id, object_key FROM upload_sessions
         WHERE status = 'active'
         AND ((type='video' AND last_heartbeat < DATE_SUB(NOW(), INTERVAL 60 SECOND))
           OR (type='attachment' AND last_heartbeat < DATE_SUB(NOW(), INTERVAL 300 SECOND)))`
    );

    const stale = [];
    for (const session of candidates) {
        let live = null;
        try {
            live = await uploadHeartbeatCache.getLastHeartbeat(session.upload_id);
        } catch {
            // Redis unreachable — fall back to the DB's verdict.
        }
        if ((session.type==='attachment' && live===null) || (live !== null && Date.now() - live < (session.type==='attachment'?ATTACHMENT_STALE_TIMEOUT_MS:STALE_MS))) {
            console.log(`Startup: keeping ${session.type} upload ${session.upload_id} — ${live===null?'cache recovery grace':'cache heartbeat is live'}`);
            continue;
        }
        stale.push(session);
    }

    for (const session of stale) {
        if (session.type === 'attachment') {
            try { await require('./attachmentUploadService').abortUpload(session.upload_id,null,{system:true,staleOnly:true,source:'attachment_stale_boot'}); }
            catch { startStaleUploadTimer(session.upload_id,'attachment'); }
            continue;
        }
        console.log(`Startup: aborting stale ${session.type} upload ${session.upload_id}`);
        await pool.execute(
            `UPDATE upload_sessions SET status = 'aborted' WHERE upload_id = ? AND status = 'active'`,
            [session.upload_id]
        );
        await uploadHeartbeatCache.clearHeartbeat(session.upload_id);

        if (session.type === 'video') {
            abortMultipartUpload(session.object_key, session.r2_upload_id).catch(err => {
                console.error(`R2 multipart abort failed for stale upload ${session.upload_id}:`, err.message);
            });
        } else {
            await deletionService.enqueueKey(session.object_key, {
                source: 'attachment_stale_boot',
                execute_at: new Date(Date.now() + ATTACHMENT_DELETE_BUFFER_MS),
            });
        }
    }

    // Restart timers for still-active sessions (so the in-process
    // stale detector takes over from here).
    const [active] = await pool.execute(
        `SELECT upload_id, type, created_by FROM upload_sessions WHERE status = 'active' OR (type='attachment' AND status='completing')`
    );
    require('./attachmentStagingGC').start();
    for (const session of active) {
        // Re-seed the Redis cache so live-heartbeat reads work even
        // after a Redis-cold boot. Use DB-stored last_heartbeat as
        // best-effort starting timestamp via init().
        await uploadHeartbeatCache.init(session.upload_id, {
            userId: session.created_by,
            type: session.type,
        });
        startStaleUploadTimer(session.upload_id,session.type);
    }
}

// --- Session CRUD ---

/**
 * Create an upload session. The `type` discriminator picks the flow:
 * 'video' (multipart) requires `r2UploadId` + `totalParts`; 'attachment'
 * (single PUT) requires `contentType` and leaves multipart fields null.
 * Caller is responsible for passing the right combination.
 */
async function createSession({ type, uploadId, videoId, courseId, title, module_number, lectureDate, description,
                                r2UploadId, objectKey, contentType, originalFilename, fileSizeBytes, totalParts, createdBy }) {
    if (type !== 'video' && type !== 'attachment') {
        throw new Error(`createSession: type must be 'video' or 'attachment', got ${type}`);
    }
    const pool = getPool();
    await pool.execute(
        `INSERT INTO upload_sessions
         (upload_id, video_id, course_id, title, module_number, lecture_date, description,
          r2_upload_id, object_key, content_type, original_filename, file_size_bytes, total_parts, created_by, type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [uploadId, videoId || null, courseId, title || null, module_number || null, lectureDate || null,
         description || null, r2UploadId || null, objectKey, contentType || null,
         originalFilename, fileSizeBytes, totalParts || null, idBuf(createdBy), type]
    );
    // Seed Redis so subsequent heartbeats never touch DB.
    startStaleUploadTimer(uploadId,type);
    await uploadHeartbeatCache.init(uploadId, { userId: createdBy, type });
}

async function getSession(uploadId) {
    const pool = getPool();
    const [rows] = await pool.execute(
        'SELECT * FROM upload_sessions WHERE upload_id = ?',
        [uploadId]
    );
    return rows[0] || null;
}

/**
 * Record a heartbeat. Goes through the Redis cache (no DB write per
 * tick) and returns whether the session is still alive. Restarts the
 * in-process stale timer on success.
 */
async function heartbeat(uploadId, userId, type) {
    let timerType=type || staleTypes.get(uploadId) || 'video';
    let accepted = await uploadHeartbeatCache.recordHeartbeat(uploadId, userId);
    if (!accepted) {
        // Redis eviction/restart is not a terminal upload decision. SQL retains
        // the owner and state; reseed only a still-live upload for that owner.
        const session = await getSession(uploadId);
        const owner = session && (Buffer.isBuffer(session.created_by) ? session.created_by.toString('hex') : String(session.created_by));
        if (!session || owner !== String(userId) || !['active','completing'].includes(session.status)) return false;
        timerType=session.type;
        startStaleUploadTimer(uploadId,timerType);
        await uploadHeartbeatCache.init(uploadId, { userId, type: session.type });
        const current = await getSession(uploadId);
        if (!current || !['active','completing'].includes(current.status)) {
            await uploadHeartbeatCache.clearHeartbeat(uploadId);
            return false;
        }
        accepted = true;
    }
    if (accepted) startStaleUploadTimer(uploadId,timerType);
    return accepted;
}

/**
 * Check for metadata conflict (new video uploads): same course + title
 * + module_number + lecture_date. Attachments are excluded because they don't
 * use title/module_number metadata for uniqueness.
 */
async function checkMetadataConflict(courseId, title, module_number, lectureDate) {
    const pool = getPool();

    // Check existing videos
    const [videoRows] = await pool.execute(
        `SELECT video_id, title FROM videos
         WHERE course_id = ? AND title <=> ? AND module_number <=> ? AND lecture_date <=> ?`,
        [courseId, title, module_number || null, lectureDate || null]
    );
    if (videoRows.length > 0) {
        return { type: 'video', videoId: videoRows[0].video_id };
    }

    // Check active upload sessions — videos only
    const [sessionRows] = await pool.execute(
        `SELECT upload_id, created_by FROM upload_sessions
         WHERE course_id = ? AND title <=> ? AND module_number <=> ? AND lecture_date <=> ?
           AND status IN ('active', 'completing')
           AND type = 'video'`,
        [courseId, title, module_number || null, lectureDate || null]
    );
    if (sessionRows.length > 0) {
        return { type: 'upload', uploadId: sessionRows[0].upload_id };
    }

    return null;
}

/**
 * Check for replace conflict: another active video upload targeting the
 * same video_id. Attachments don't replace, so no type filter needed
 * (video_id is null for attachment sessions and the JOIN naturally
 * filters them out).
 */
async function checkReplaceConflict(videoId) {
    const pool = getPool();
    const [rows] = await pool.execute(
        `SELECT upload_id, created_by FROM upload_sessions
         WHERE video_id = ? AND status IN ('active', 'completing')
           AND type = 'video'`,
        [videoId]
    );
    return rows.length > 0 ? rows[0] : null;
}

async function markCompleting(uploadId) {
    const pool = getPool();
    await pool.execute(
        `UPDATE upload_sessions SET status = 'completing' WHERE upload_id = ? AND status = 'active'`,
        [uploadId]
    );
    clearStaleUploadTimer(uploadId);
    await uploadHeartbeatCache.clearHeartbeat(uploadId);
}

async function markCompleted(uploadId, videoId) {
    const pool = getPool();
    const fields = [`status = 'completed'`, `completed_at = COALESCE(completed_at,NOW())`];
    const values = [];
    if (videoId != null) {
        fields.push('video_id = ?');
        values.push(videoId);
    }
    values.push(uploadId);
    await pool.execute(
        `UPDATE upload_sessions SET ${fields.join(', ')} WHERE upload_id = ?`,
        values
    );
    clearStaleUploadTimer(uploadId);
    await uploadHeartbeatCache.clearHeartbeat(uploadId);
}

async function markAborted(uploadId) {
    const pool = getPool();
    await pool.execute(
        `UPDATE upload_sessions SET status = 'aborted' WHERE upload_id = ? AND status IN ('active', 'completing')`,
        [uploadId]
    );
    clearStaleUploadTimer(uploadId);
    await uploadHeartbeatCache.clearHeartbeat(uploadId);
}

/**
 * Abort an attachment session: mark aborted in DB, clear cache, enqueue
 * the R2 object key for deletion with the 60 s "wait for in-flight PUT
 * to settle" buffer. Idempotent — safe to call on already-terminal
 * sessions (no-op except for any stray cache state).
 *
 * Used by the user-initiated abort endpoint, the stale-detection path,
 * and `courseService.deleteCourse`. Video sessions have their own
 * multipart-abort handling.
 */
async function abortAttachmentSession(uploadId) {
    return require('./attachmentUploadService').abortUpload(uploadId,null,{system:true});
}

module.exports = {
    generateUploadId,
    toBase62,
    createSession,
    getSession,
    heartbeat,
    checkMetadataConflict,
    checkReplaceConflict,
    markCompleting,
    markCompleted,
    markAborted,
    abortAttachmentSession,
    resetStaleUploads,
    startStaleUploadTimer,
    clearStaleUploadTimer,
};
