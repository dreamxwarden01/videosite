'use strict';
// Finite cleanup grace cannot revoke a signed PUT already in flight. This
// bounded, resumable sweep catches later writes in the dedicated staging tree.
// It never lists or deletes published attachments or unrelated bucket prefixes.
const backgroundTasks = require('../lib/backgroundTasks');
const { ListObjectsV2Command } = require('@aws-sdk/client-s3');
const { getR2Client,getR2BucketName } = require('../config/r2');
const { getPool } = require('../config/database');
const deletion = require('./deletionService');
const PREFIX='attachment-staging/';
let running=false,started=false;
async function sweep() {
    if(running||backgroundTasks.stopping)return;
    running=true;
    try {
        const pool=getPool(),[[state]]=await pool.execute('SELECT continuation_token FROM attachment_staging_gc WHERE singleton=1');
        const resetCursor=()=>pool.execute('UPDATE attachment_staging_gc SET continuation_token=NULL,updated_at=NOW() WHERE singleton=1 AND continuation_token <=> ?',[state?.continuation_token||null]);
        let page;
        try {
            page=await getR2Client().send(new ListObjectsV2Command({Bucket:getR2BucketName(),Prefix:PREFIX,MaxKeys:200,ContinuationToken:state?.continuation_token||undefined}),{abortSignal:AbortSignal.timeout(30000)});
        } catch(error) {
            // Provider cursors may expire between hourly pages. Restart only our
            // observed cursor so an invalid token cannot wedge cleanup forever.
            if(state?.continuation_token)await resetCursor();
            throw error;
        }
        for(const object of page.Contents||[]) {
            if(backgroundTasks.stopping)return;
            const match=/^attachment-staging\/([1-9][0-9]*)\/([A-Za-z0-9]{12})\/file\.[a-z0-9]{1,20}$/.exec(object.Key||'');
            if(!match||!Number.isFinite(new Date(object.LastModified).getTime())||Date.now()-new Date(object.LastModified).getTime()<86400000)continue;
            const db=await pool.getConnection();
            try {
                await db.beginTransaction();
                await db.execute('SELECT course_id FROM courses WHERE course_id=? FOR UPDATE',[match[1]]);
                const [[session]]=await db.execute("SELECT status,object_key FROM upload_sessions WHERE upload_id=? AND type='attachment' FOR UPDATE",[match[2]]);
                if(!session||(['completed','aborted'].includes(session.status)&&session.object_key===object.Key)) {
                    const [[pending]]=await db.execute("SELECT id FROM pending_deletes WHERE mode='key' AND target=? LIMIT 1",[object.Key]);
                    if(!pending)await deletion.enqueueKey(object.Key,{connection:db,source:'attachment_staging_gc'});
                }
                await db.commit();
            }catch(error){await db.rollback();throw error;}finally{db.release();}
        }
        if(page.IsTruncated && (!page.NextContinuationToken||page.NextContinuationToken===state?.continuation_token)){await resetCursor();throw Error('InvalidStagingCursor');}
        await pool.execute('UPDATE attachment_staging_gc SET continuation_token=?,updated_at=NOW() WHERE singleton=1',[page.IsTruncated?page.NextContinuationToken:null]);
    }catch(error){console.error('Attachment staging sweep deferred:',error.code||error.name);}
    finally{running=false;}
}
function start(){if(started)return;started=true;backgroundTasks.run(sweep);const timer=backgroundTasks.interval(()=>backgroundTasks.run(sweep),3600000);timer?.unref?.();}
module.exports={start,sweep};
