'use strict';
// One logical item survives retries; each transfer and each finalization lease
// owns different physical keys. SQL decides the winner, never an R2 callback.
const crypto = require('node:crypto');
const { getPool, idBuf } = require('../config/database');
const materialStorage = require('./materialService');
const deletion = require('./deletionService');
const courseListCache = require('./cache/courseListCache');
const heartbeatCache = require('./cache/uploadHeartbeatCache');
const MAX_FILES = 50, MAX_SIZE = 100 * 1024 * 1024;
const URL_SECONDS = 3600, LEASE_SECONDS = 120, ATTACHMENT_STALE_MS = 300000, CANDIDATE_GC_MS = 24 * 3600 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_FIELDS = '*,UNIX_TIMESTAMP(put_expires_at)*1000 put_expires_ms,UNIX_TIMESTAMP(finalization_until)*1000 finalization_until_ms,UNIX_TIMESTAMP(created_at)*1000 created_ms';
const BLOCKED = new Set(['.mp4','.mkv','.avi','.mov','.wmv','.flv','.webm','.ts','.m3u8']);
const fail = (status, code, message) => Object.assign(new Error(message || code), { status, code });
const owner = value => Buffer.isBuffer(value) ? value.toString('hex') : String(value);
const sameOwner = (row, user) => row && owner(row.created_by) === user?.user_id;
const validId = value => /^(?:[1-9][0-9]{0,19})$/.test(String(value));
function checkUser(user) { if (!user || !/^[a-f0-9]{32}$/i.test(user.user_id || '')) throw fail(401,'AUTH_REQUIRED'); }
function uuid(value) { if (typeof value !== 'string' || !UUID.test(value)) throw fail(400,'INVALID_REQUEST_ID'); return value.toLowerCase(); }
function version(value) { if (!Number.isSafeInteger(value) || value < 0 || value > 2147483647) throw fail(400,'INVALID_CANCEL_VERSION'); return value; }
function fileDescriptor(file) {
    if (!file || typeof file !== 'object' || typeof file.clientId !== 'string' || !file.clientId.length || file.clientId.length > 64 || /[\x00-\x1f]/.test(file.clientId)) throw fail(400,'INVALID_CLIENT_ID');
    const { filename } = file;
    if (typeof filename !== 'string' || !filename.trim() || [...filename].length > 255 || /[\x00-\x1f\x7f/\\]/.test(filename)) throw fail(400,'INVALID_FILENAME');
    const ext = filename.slice(filename.lastIndexOf('.')).toLowerCase();
    if (filename.lastIndexOf('.') < 1 || !/^\.[a-z0-9]{1,20}$/.test(ext) || BLOCKED.has(ext)) throw fail(400,'INVALID_FILE_TYPE');
    if (!Number.isSafeInteger(file.fileSize) || file.fileSize < 1 || file.fileSize > MAX_SIZE) throw fail(400,'INVALID_FILE_SIZE');
    const contentType = file.contentType || 'application/octet-stream';
    if (typeof contentType !== 'string' || contentType.length > 100 || !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(contentType)) throw fail(400,'INVALID_CONTENT_TYPE');
    const moduleNumber = file.module_number;
    if (typeof moduleNumber !== 'string' || !moduleNumber.trim() || [...moduleNumber].length > 20 || /[\x00-\x1f\x7f]/.test(moduleNumber)) throw fail(400,'INVALID_MODULE');
    return { clientId:file.clientId, filename, fileSize:file.fileSize, contentType, moduleNumber:moduleNumber.trim() };
}
async function transaction(run) {
    const db = await getPool().getConnection();
    let commitStarted = false, reusable = true;
    try { await db.beginTransaction(); const result = await run(db); commitStarted = true; await db.commit(); return result; }
    catch (error) {
        // A lost COMMIT reply must be resolved on a fresh connection. Reusing
        // this connection could continue inside an unknown transaction.
        if (commitStarted) { reusable = false; db.destroy(); }
        else { try { await db.rollback(); } catch { reusable = false; db.destroy(); } }
        error.commitUnknown = commitStarted; throw error;
    }
    finally { if (reusable) db.release(); }
}
async function courseAccess(db, courseId, user, { system = false } = {}) {
    const [[course]] = await db.execute('SELECT course_id,is_active FROM courses WHERE course_id=? FOR UPDATE',[courseId]);
    if (!course || (!system && course.is_active !== 1)) throw fail(404,'COURSE_NOT_FOUND');
    if (!system) {
        checkUser(user);
        if (!user.permissions?.allCourseAccess) {
            const [rows] = await db.execute('SELECT 1 FROM enrollments WHERE course_id=? AND user_id=? LOCK IN SHARE MODE',[course.course_id,idBuf(user.user_id)]);
            if (!rows.length) throw fail(403,'COURSE_FORBIDDEN');
        }
    }
    return course;
}
async function batchLocked(db, batchId, user) {
    if (!validId(batchId)) throw fail(404,'BATCH_NOT_FOUND');
    const [[hint]] = await db.execute('SELECT course_id FROM attachment_upload_batches WHERE batch_id=?',[batchId]);
    if (!hint) throw fail(404,'BATCH_NOT_FOUND');
    await courseAccess(db,hint.course_id,user);
    const [[batch]] = await db.execute('SELECT *,CAST(batch_id AS CHAR) id FROM attachment_upload_batches WHERE batch_id=? FOR UPDATE',[batchId]);
    if (!sameOwner(batch,user)) throw fail(404,'BATCH_NOT_FOUND');
    return batch;
}
async function snapshot(db, batch) {
    const [items] = await db.execute(`SELECT i.*,u.attachment_attempt_id,u.status upload_status FROM attachment_upload_items i
        LEFT JOIN upload_sessions u ON u.upload_id=i.current_upload_id WHERE i.batch_id=? ORDER BY i.item_index`,[batch.id || String(batch.batch_id)]);
    return { batchId:batch.id || String(batch.batch_id),courseId:batch.course_id,requestId:batch.request_id,cancelVersion:batch.cancel_version,
        items:items.map(i=>({itemIndex:i.item_index,clientId:i.client_id,state:i.state,uploadId:i.current_upload_id,attemptId:i.attachment_attempt_id || null,
            materialId:i.material_id,reason:i.terminal_reason || null,filename:i.filename,fileSize:Number(i.file_size),contentType:i.content_type,moduleNumber:i.module_number})) };
}
async function reserveBatch(courseId, user, body) {
    checkUser(user); if (!validId(courseId)) throw fail(404,'COURSE_NOT_FOUND');
    const requestId = uuid(body?.requestId);
    if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > MAX_FILES) throw fail(400,'INVALID_FILE_COUNT');
    const files = body.files.map((file,itemIndex)=>{
        try { return fileDescriptor(file); } catch(error) { error.itemIndex=itemIndex; throw error; }
    });
    if (new Set(files.map(f=>f.clientId)).size !== files.length) throw fail(400,'DUPLICATE_CLIENT_ID');
    const hash = crypto.createHash('sha256').update(JSON.stringify({courseId:String(courseId),files})).digest('hex');
    const run = () => transaction(async db=>{
        await courseAccess(db,courseId,user);
        let [[batch]] = await db.execute('SELECT *,CAST(batch_id AS CHAR) id FROM attachment_upload_batches WHERE created_by=? AND request_id=? FOR UPDATE',[idBuf(user.user_id),requestId]);
        if (batch) { if (batch.metadata_hash !== hash) throw fail(409,'REQUEST_CONFLICT'); return snapshot(db,batch); }
        await db.execute('INSERT INTO attachment_upload_batches(course_id,created_by,request_id,metadata_hash) VALUES(?,?,?,?)',[courseId,idBuf(user.user_id),requestId,hash]);
        [[batch]] = await db.execute('SELECT *,CAST(batch_id AS CHAR) id FROM attachment_upload_batches WHERE created_by=? AND request_id=?',[idBuf(user.user_id),requestId]);
        for (const [index,file] of files.entries()) await db.execute(`INSERT INTO attachment_upload_items(batch_id,item_index,client_id,filename,file_size,content_type,module_number)
            VALUES(?,?,?,?,?,?,?)`,[batch.id,index,file.clientId,file.filename,file.fileSize,file.contentType,file.moduleNumber]);
        return snapshot(db,batch);
    });
    try { return await run(); } catch(error) { if (error.commitUnknown || error.code === 'ER_DUP_ENTRY') return run(); throw error; }
}
async function getBatch(batchId,user) {
    const result=await transaction(async db=>snapshot(db,await batchLocked(db,batchId,user)));
    // Reconciliation is also the retry path for postcommit cache failures.
    if(result.items.some(item=>item.state==='completed'))await safeCacheEffect(()=>courseListCache.invalidate());
    return result;
}
function receipt(session) {
    if (session.status === 'completed' && !session.attachment_material_id) throw fail(410,'RESULT_UNAVAILABLE');
    return {state:session.status,uploadId:session.upload_id,materialId:session.attachment_material_id || null,reason:session.attachment_terminal_reason || null};
}
async function sessionLocked(db,uploadId,user,{system=false}={}) {
    if (!/^[A-Za-z0-9]{12}$/.test(uploadId)) throw fail(404,'UPLOAD_NOT_FOUND');
    const [[hint]] = await db.execute("SELECT course_id,attachment_batch_id FROM upload_sessions WHERE upload_id=? AND type='attachment'",[uploadId]);
    if (!hint) throw fail(404,'UPLOAD_NOT_FOUND');
    await courseAccess(db,hint.course_id,user,{system});
    let batch=null,item=null;
    if (hint.attachment_batch_id) {
        [[batch]] = await db.execute('SELECT *,CAST(batch_id AS CHAR) id FROM attachment_upload_batches WHERE batch_id=? FOR UPDATE',[hint.attachment_batch_id]);
        if (!batch || (!system && !sameOwner(batch,user))) throw fail(404,'UPLOAD_NOT_FOUND');
        [[item]] = await db.execute('SELECT * FROM attachment_upload_items WHERE batch_id=? AND current_upload_id=? FOR UPDATE',[batch.id,uploadId]);
    }
    const [[session]] = await db.execute(`SELECT ${SESSION_FIELDS} FROM upload_sessions WHERE upload_id=? AND type='attachment' FOR UPDATE`,[uploadId]);
    if (!session || (!system && !sameOwner(session,user))) throw fail(404,'UPLOAD_NOT_FOUND');
    if (session.attachment_batch_id && !item && !['completed','aborted'].includes(session.status)) throw fail(409,'ATTEMPT_SUPERSEDED');
    return {session,batch,item};
}
async function clearLive(uploadId) {
    require('./uploadSessionService').clearStaleUploadTimer(uploadId);
    await heartbeatCache.clearHeartbeat(uploadId);
}
async function postCommit(uploadId,{invalidate=false}={}) {
    const results = await Promise.allSettled([clearLive(uploadId),...(invalidate?[courseListCache.invalidate()]:[])]);
    if (results.some(r=>r.status==='rejected')) console.warn('Attachment accepted state committed; cache repair deferred.');
}
async function safeCacheEffect(run) {
    try { await run(); } catch { console.warn('Attachment accepted state committed; cache repair deferred.'); }
}
async function activateLive(session,user) {
    // Arm recovery before a cache failure can strand a committed active session.
    require('./uploadSessionService').startStaleUploadTimer(session.upload_id,'attachment');
    await heartbeatCache.init(session.upload_id,{userId:user.user_id,type:'attachment'});
}
async function startItem(batchId,itemIndex,user,body,{legacy=false}={}) {
    checkUser(user); const attemptId=uuid(body?.attemptId),cancelVersion=version(body?.cancelVersion);
    if (!Number.isInteger(itemIndex)||itemIndex<0||itemIndex>=MAX_FILES) throw fail(400,'INVALID_ITEM_INDEX');
    const run=()=>transaction(async db=>{
        const batch=await batchLocked(db,batchId,user);
        const [[item]]=await db.execute('SELECT * FROM attachment_upload_items WHERE batch_id=? AND item_index=? FOR UPDATE',[batch.id,itemIndex]);
        if (!item) throw fail(404,'ITEM_NOT_FOUND');
        if (item.state==='completed') return {state:'completed',materialId:item.material_id,uploadId:item.current_upload_id};
        if (batch.cancel_version!==cancelVersion) throw fail(409,'BATCH_CANCELLED');
        const [[prior]]=await db.execute(`SELECT ${SESSION_FIELDS} FROM upload_sessions WHERE attachment_batch_id=? AND attachment_item_index=? AND attachment_attempt_id=? FOR UPDATE`,[batch.id,itemIndex,attemptId]);
        if (prior) {
            if(prior.status==='aborted'||item.current_upload_id!==prior.upload_id) throw fail(409,'ATTEMPT_ABORTED');
            return prior;
        }
        if (item.current_upload_id) {
            const [[active]]=await db.execute('SELECT status FROM upload_sessions WHERE upload_id=? FOR UPDATE',[item.current_upload_id]);
            if (active && ['active','completing'].includes(active.status)) throw fail(409,'ATTEMPT_ACTIVE');
        }
        const [[count]]=await db.execute("SELECT COUNT(*) n FROM upload_sessions WHERE attachment_batch_id=? AND status IN ('active','completing')",[batch.id]);
        if(count.n>=5) throw fail(409,'TRANSFER_LIMIT');
        const uploadId=require('./uploadSessionService').generateUploadId(),ext=item.filename.slice(item.filename.lastIndexOf('.')).toLowerCase();
        const key=`attachment-staging/${batch.course_id}/${uploadId}/file${ext}`;
        await db.execute(`INSERT INTO upload_sessions(upload_id,course_id,module_number,object_key,content_type,original_filename,file_size_bytes,created_by,type,
            attachment_batch_id,attachment_item_index,attachment_attempt_id,attachment_legacy_client,put_expires_at)
            VALUES(?,?,?,?,?,?,?,?,'attachment',?,?,?,?,DATE_ADD(NOW(6),INTERVAL ? SECOND))`,
            [uploadId,batch.course_id,item.module_number,key,item.content_type,item.filename,item.file_size,idBuf(user.user_id),batch.id,itemIndex,attemptId,legacy?1:0,URL_SECONDS]);
        await db.execute("UPDATE attachment_upload_items SET state='active',terminal_reason=NULL,current_upload_id=? WHERE batch_id=? AND item_index=?",[uploadId,batch.id,itemIndex]);
        const [[session]]=await db.execute(`SELECT ${SESSION_FIELDS} FROM upload_sessions WHERE upload_id=?`,[uploadId]);
        return session;
    });
    let result;try{result=await run()}catch(error){if(error.commitUnknown)result=await run();else throw error;}
    if(result.state){if(result.state==='completed')await postCommit(result.uploadId,{invalidate:true});return result;}
    if(result.status==='completing') return {...receipt(result),retryAfterMs:1000};
    if(result.status==='completed') {await postCommit(result.upload_id,{invalidate:true});return receipt(result);}
    const remaining=Math.floor((Number(result.put_expires_ms)-Date.now())/1000);
    if(remaining<=0) {await abortUpload(result.upload_id,user,{source:'attachment_expired'});throw fail(409,'UPLOAD_EXPIRED');}
    await activateLive(result,user);
    const uploadUrl=await materialStorage.getPresignedUploadUrl(result.object_key,result.content_type,Number(result.file_size_bytes),Math.min(remaining,URL_SECONDS));
    // A concurrent cancel may have committed while Redis/presigning ran.
    const current=await getUpload(result.upload_id,user);
    if(current.state!=='active') {await clearLive(result.upload_id);if(current.state==='completed')return current;throw fail(409,'ATTEMPT_ABORTED');}
    return {state:'active',uploadId:result.upload_id,uploadUrl,contentType:result.content_type,expiresAt:new Date(Number(result.put_expires_ms)).toISOString()};
}
async function getUpload(uploadId,user) {
    checkUser(user);
    if(!/^[A-Za-z0-9]{12}$/.test(uploadId))throw fail(404,'UPLOAD_NOT_FOUND');
    // Heartbeats and completion polling need current authority, not write locks.
    // A single autocommit snapshot checks owner, course, enrollment and attempt;
    // every mutating finalizer/abort still rechecks under sessionLocked().
    const [[session]]=await getPool().execute(`SELECT u.upload_id,u.status,u.attachment_material_id,
        u.attachment_terminal_reason,u.attachment_batch_id,c.is_active,b.created_by batch_owner,
        i.current_upload_id,
        EXISTS(SELECT 1 FROM enrollments e WHERE e.course_id=u.course_id AND e.user_id=?) enrolled
        FROM upload_sessions u JOIN courses c ON c.course_id=u.course_id
        LEFT JOIN attachment_upload_batches b ON b.batch_id=u.attachment_batch_id
        LEFT JOIN attachment_upload_items i ON i.batch_id=u.attachment_batch_id AND i.item_index=u.attachment_item_index
        WHERE u.upload_id=? AND u.type='attachment' AND u.created_by=?`,[idBuf(user.user_id),uploadId,idBuf(user.user_id)]);
    if(!session || (session.attachment_batch_id && owner(session.batch_owner)!==user.user_id))throw fail(404,'UPLOAD_NOT_FOUND');
    if(session.is_active!==1)throw fail(404,'COURSE_NOT_FOUND');
    if(!user.permissions?.allCourseAccess && !session.enrolled)throw fail(403,'COURSE_FORBIDDEN');
    if(session.attachment_batch_id && session.current_upload_id!==uploadId && !['completed','aborted'].includes(session.status))throw fail(409,'ATTEMPT_SUPERSEDED');
    const result=receipt(session);
    if(result.state==='completed')await postCommit(uploadId,{invalidate:true});
    return result;
}
async function enqueueStaging(db,session,source) {
    // A signed capability outlives application cancellation. Keep its key separate
    // from accepted data; a later sweep of the dedicated staging namespace also
    // catches an arbitrarily late PUT after this first cleanup.
    const expiry=session.put_expires_ms?Number(session.put_expires_ms):Number(session.created_ms)+URL_SECONDS*1000;
    await deletion.enqueueKey(session.object_key,{connection:db,source,execute_at:new Date(Math.max(Date.now()+120000,expiry+120000))});
}
async function abortLocked(db,session,item,source) {
    if(['completed','aborted'].includes(session.status)) return receipt(session);
    await enqueueStaging(db,session,source);
    const reason=source.includes('stale') || source.includes('expired') ? 'expired' : source==='attachment_invalid' ? 'failed' : 'cancelled';
    // Candidate cleanup was durably registered before any Copy request.
    await db.execute("UPDATE upload_sessions SET status='aborted',attachment_terminal_reason=?,finalization_token=NULL,finalization_until=NULL WHERE upload_id=?",[reason,session.upload_id]);
    if(item) await db.execute("UPDATE attachment_upload_items SET state='aborted',terminal_reason=? WHERE batch_id=? AND item_index=? AND current_upload_id=?",[reason,session.attachment_batch_id,session.attachment_item_index,session.upload_id]);
    return {state:'aborted',uploadId:session.upload_id,materialId:null,reason};
}
async function abortUpload(uploadId,user,{system=false,source='attachment_abort',staleOnly=false}={}) {
    if(!system)checkUser(user);
    if(staleOnly && source==='attachment_abort')source='attachment_stale';
    let result;
    try {result=await transaction(async db=>{
        const {session,item}=await sessionLocked(db,uploadId,user,{system});
        if(staleOnly) {
            if(session.status==='completing' && Number(session.finalization_until_ms)>Date.now()) return receipt(session);
            const live=await Promise.race([heartbeatCache.getLastHeartbeat(uploadId),new Promise((_,reject)=>{const timer=setTimeout(()=>reject(fail(503,'HEARTBEAT_UNAVAILABLE')),1000);timer.unref?.();})]);
            if(live && Date.now()-live<ATTACHMENT_STALE_MS) return receipt(session);
        }
        return abortLocked(db,session,item,source);
    });}catch(error){if(error.commitUnknown)result=system ? await transaction(async db=>receipt((await sessionLocked(db,uploadId,null,{system:true})).session)) : await getUpload(uploadId,user);else throw error;}
    if(['completed','aborted'].includes(result.state))await postCommit(uploadId,{invalidate:result.state==='completed'});
    return result;
}
async function cancelBatch(batchId,user,body) {
    checkUser(user);const requestId=uuid(body?.requestId),cancelVersion=version(body?.cancelVersion);
    let ids=[];
    const run=()=>transaction(async db=>{
        const batch=await batchLocked(db,batchId,user);
        const [[prior]]=await db.execute('SELECT * FROM attachment_batch_cancellations WHERE batch_id=? AND request_id=?',[batch.id,requestId]);
        if(prior){if(prior.expected_version!==cancelVersion)throw fail(409,'REQUEST_CONFLICT');return snapshot(db,batch);}
        if(batch.cancel_version!==cancelVersion)throw fail(409,'BATCH_CANCELLED');
        const [items]=await db.execute('SELECT * FROM attachment_upload_items WHERE batch_id=? ORDER BY item_index FOR UPDATE',[batch.id]);
        for(const item of items){
            if(item.current_upload_id){const [[s]]=await db.execute(`SELECT ${SESSION_FIELDS} FROM upload_sessions WHERE upload_id=? FOR UPDATE`,[item.current_upload_id]);if(s){await abortLocked(db,s,item,'attachment_batch_cancel');ids.push(s.upload_id);}}
            else await db.execute("UPDATE attachment_upload_items SET state='aborted',terminal_reason='cancelled' WHERE batch_id=? AND item_index=? AND state='queued'",[batch.id,item.item_index]);
        }
        await db.execute('UPDATE attachment_upload_batches SET cancel_version=cancel_version+1 WHERE batch_id=?',[batch.id]);
        await db.execute('INSERT INTO attachment_batch_cancellations(batch_id,request_id,expected_version,result_version) VALUES(?,?,?,?)',[batch.id,requestId,cancelVersion,cancelVersion+1]);
        batch.cancel_version++;return snapshot(db,batch);
    });
    let result;try{result=await run()}catch(error){if(error.commitUnknown)result=await run();else throw error;}
    // Replayed cancellation can repair cache cleanup after a lost response.
    ids=[...new Set([...ids,...result.items.filter(i=>['completed','aborted'].includes(i.state)).map(i=>i.uploadId).filter(Boolean)])];
    const effects=await Promise.allSettled(ids.map(id=>postCommit(id)));const failure=effects.find(x=>x.status==='rejected');if(failure)throw failure.reason;
    return result;
}
async function completeUpload(uploadId,user,legacyModule) {
    checkUser(user);
    const claim=await transaction(async db=>{
        const {session,batch,item}=await sessionLocked(db,uploadId,user);
        if(session.status==='completed')return {receipt:receipt(session)};
        if(session.status==='aborted')throw fail(409,'ATTEMPT_ABORTED');
        if(session.status==='completing' && Number(session.finalization_until_ms)>Date.now()) {
            if(!session.attachment_batch_id || session.attachment_legacy_client)throw fail(503,'FINALIZATION_BUSY');
            return {receipt:{...receipt(session),retryAfterMs:1000}};
        }
        if(!session.module_number && !batch){
            const moduleNumber=typeof legacyModule==='string'?legacyModule.trim():'';
            if(!moduleNumber||[...moduleNumber].length>20)throw fail(400,'INVALID_MODULE');
            session.module_number=moduleNumber;
        }
        const token=crypto.randomUUID(),ext=session.original_filename.slice(session.original_filename.lastIndexOf('.')).toLowerCase();
        const finalKey=`attachments/${session.course_id}/${uploadId}/${token}${/^\.[a-z0-9]{1,20}$/.test(ext)?ext:'.bin'}`;
        // Crash/timeout after Copy cannot leak a final candidate. Only the winning
        // commit may remove this exact intent; each lease gets a different key.
        await deletion.enqueueKey(finalKey,{connection:db,source:'attachment_candidate',execute_at:new Date(Date.now()+CANDIDATE_GC_MS)});
        await db.execute("UPDATE upload_sessions SET status='completing',module_number=?,finalization_token=?,finalization_until=DATE_ADD(NOW(6),INTERVAL ? SECOND),final_object_key=? WHERE upload_id=?",[session.module_number,token,LEASE_SECONDS,finalKey,uploadId]);
        if(item)await db.execute("UPDATE attachment_upload_items SET state='completing' WHERE batch_id=? AND item_index=?",[batch.id,item.item_index]);
        return {session,token,finalKey};
    });
    if(claim.receipt){if(claim.receipt.state==='completed')await postCommit(uploadId,{invalidate:true});return claim.receipt;}
    // Heartbeat remains valid while finalizing; startup recovery also sees the
    // expiring SQL lease. No remote HTTP/R2 call holds SQL locks.
    require('./uploadSessionService').startStaleUploadTimer(uploadId,'attachment');
    const {session,token,finalKey}=claim;
    try {
        try { await materialStorage.copyToFinal(session.object_key,finalKey,session.content_type); }
        catch(error) {
            // COPY has a structured error body. HEAD does not, so a HEAD404
            // cannot distinguish an absent key from bucket/configuration failure.
            if([error?.name,error?.Code,error?.code].includes('NoSuchKey'))throw fail(422,'UPLOAD_NOT_FOUND_IN_STORAGE');
            throw error;
        }
        const metadata=await materialStorage.getObjectMetadata(finalKey);
        if(!metadata)throw fail(503,'STORAGE_METADATA_UNAVAILABLE');
        if(!Number.isSafeInteger(metadata.size)||metadata.size!==Number(session.file_size_bytes)||metadata.size>MAX_SIZE)throw fail(413,'FILE_SIZE_MISMATCH');
        let result;
        try {result=await transaction(async db=>{
            const {session:current,batch,item}=await sessionLocked(db,uploadId,user);
            if(current.status==='completed')return receipt(current);
            if(current.status!=='completing'||current.finalization_token!==token||Number(current.finalization_until_ms)<=Date.now())throw fail(409,'FINALIZATION_SUPERSEDED');
            const [insert]=await db.execute(`INSERT INTO course_materials(course_id,object_key,filename,file_size,content_type,module_number,uploaded_by,batch_id,item_index,batch_created_at,created_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,COALESCE(?,NOW()))`,[current.course_id,finalKey,current.original_filename,metadata.size,current.content_type,current.module_number,idBuf(user.user_id),batch?.id||null,item?.item_index??null,batch?.created_at||null,batch?.created_at||null]);
            await db.execute("UPDATE upload_sessions SET status='completed',attachment_material_id=?,completed_at=COALESCE(completed_at,NOW()),finalization_until=NULL WHERE upload_id=?",[insert.insertId,uploadId]);
            if(item)await db.execute("UPDATE attachment_upload_items SET state='completed',material_id=? WHERE batch_id=? AND item_index=?",[insert.insertId,batch.id,item.item_index]);
            const [removed]=await db.execute("DELETE FROM pending_deletes WHERE mode='key' AND target=? AND source='attachment_candidate' AND claimed_at IS NULL",[finalKey]);
            if(removed.affectedRows!==1)throw fail(409,'CANDIDATE_CLEANUP_CLAIMED');
            await enqueueStaging(db,current,'attachment_staging_complete');
            return {state:'completed',uploadId,materialId:insert.insertId};
        });}catch(error){if(error.commitUnknown){const resolved=await getUpload(uploadId,user);if(resolved.state==='completed')result=resolved;else throw error;}else throw error;}
        await postCommit(uploadId,{invalidate:true});return result;
    } catch(error) {
        // Never compensate by deleting accepted data after an unknown COMMIT.
        // Release only our still-owned lease; its candidate cleanup stays durable.
        if(!error.commitUnknown)await transaction(async db=>{
            const {session:current,item}=await sessionLocked(db,uploadId,user);
            if(current.status!=='completing'||current.finalization_token!==token)return;
            if([413,422].includes(error.status)){await abortLocked(db,current,item,'attachment_invalid');return;}
            await db.execute("UPDATE upload_sessions SET status='active',finalization_token=NULL,finalization_until=NULL WHERE upload_id=?",[uploadId]);
            if(item)await db.execute("UPDATE attachment_upload_items SET state='active' WHERE batch_id=? AND item_index=?",[current.attachment_batch_id,current.attachment_item_index]);
        }).catch(()=>{});
        if(!error.status)throw fail(503,'STORAGE_OR_COMMIT_UNAVAILABLE');throw error;
    }
}
async function legacyStart(courseId,user,body) {
    const batch=await reserveBatch(courseId,user,{requestId:crypto.randomUUID(),files:[{...body,clientId:'legacy'}]});
    return startItem(batch.batchId,0,user,{attemptId:crypto.randomUUID(),cancelVersion:0},{legacy:true});
}
module.exports={reserveBatch,getBatch,startItem,cancelBatch,getUpload,completeUpload,abortUpload,legacyStart,
    fileDescriptor,MAX_FILES,MAX_SIZE,URL_SECONDS,LEASE_SECONDS};
