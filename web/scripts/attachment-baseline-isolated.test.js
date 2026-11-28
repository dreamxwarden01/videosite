'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const enabled=process.env.VS_DELETION_ISOLATED_TEST==='1';
const USER='c'.repeat(32),actor={user_id:USER,permissions:{allCourseAccess:true}};
const file=name=>({clientId:name,filename:name,fileSize:123,contentType:'application/pdf',module_number:'1'});

test('frozen baseline plus055 preserves upload identifier collation across database defaults',{skip:!enabled},async t=>{
 const url=new URL(process.env.VS_TEST_DB_URI||'invalid:');
 if(url.protocol!=='mysql:'||url.hostname!=='127.0.0.1'||!/^\/vs_delete_test_[a-z0-9]+$/.test(url.pathname))throw Error('disposable_fixture_required');
 const config={host:url.hostname,port:Number(url.port),user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),database:url.pathname.slice(1)};
 const env={DB_HOST:config.host,DB_PORT:String(config.port),DB_USER:config.user,DB_PASSWORD:config.password,DB_NAME:config.database};
 const previousEnv=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 const database=require('../config/database'),pool=database.getPool();
 const installer=await require('mysql2/promise').createConnection({...config,multipleStatements:true});
 const clean=async()=>{
  const [tables]=await installer.query('SHOW TABLES');await installer.query('SET FOREIGN_KEY_CHECKS=0');
  for(const row of tables){const name=Object.values(row)[0];if(!/^[a-z0-9_]+$/i.test(name))throw Error('unexpected fixture table');await installer.query('DROP TABLE `'+name+'`');}
  await installer.query('SET FOREIGN_KEY_CHECKS=1');
 };
 const heartbeat=require('../services/cache/uploadHeartbeatCache'),oldHeartbeat={...heartbeat};
 heartbeat.init=async()=>{};heartbeat.clearHeartbeat=async()=>{};
 const sessions=require('../services/uploadSessionService'),oldStart=sessions.startStaleUploadTimer,oldClear=sessions.clearStaleUploadTimer;
 sessions.startStaleUploadTimer=()=>{};sessions.clearStaleUploadTimer=()=>{};
 const cache=require('../services/cache/courseListCache'),oldInvalidate=cache.invalidate;cache.invalidate=async()=>{};
 const storage=require('../services/materialService'),oldStorage={...storage};
 storage.getObjectMetadata=async()=>({size:123});storage.copyToFinal=async()=>{};
 storage.getPresignedUploadUrl=async key=>'https://storage.invalid/'+key;
 const {migrateAttachmentBatches}=require('../db/attachmentBatchMigration');
 const service=require('../services/attachmentUploadService');
 const encoding=async(table,column)=>(await pool.execute(`SELECT CHARACTER_SET_NAME charset_name,COLLATION_NAME collation_name
  FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?`,[table,column]))[0][0];
 let batch,completedId,cancelId;
 try{
  await clean();
  await installer.query('ALTER DATABASE `'+config.database+'` CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_ai_ci');
  // Use the exact frozen DDL, including its explicit0900legacy table collations.
  await installer.query(fs.readFileSync(path.join(__dirname,'../db/schema.sql'),'utf8'));
  const [[server]]=await pool.query('SELECT VERSION() version,@@collation_database database_collation');
  t.diagnostic('Fixture database: '+server.version+'; default '+server.database_collation);
  const legacy=await encoding('upload_sessions','upload_id');
  assert.notEqual(legacy.collation_name,server.database_collation,'fixture must reproduce mixed database/table defaults');
  await t.test('055 reads actual legacy encoding and is restart-idempotent',async()=>{
   await migrateAttachmentBatches(pool);assert.deepEqual(await encoding('attachment_upload_items','current_upload_id'),legacy);
   await migrateAttachmentBatches(pool);assert.deepEqual(await encoding('attachment_upload_items','current_upload_id'),legacy);
  });
  await pool.execute("INSERT INTO roles(role_id,role_name,permission_level) VALUES(2,'fixture',10)");
  await pool.execute("INSERT INTO users(user_id,username,display_name,role_id) VALUES(?,'fixture','Fixture',2)",[database.idBuf(USER)]);
  await pool.execute("INSERT INTO courses(course_id,course_code,course_name,is_active) VALUES(12,'FIXTURE','Fixture',1)");
  await t.test('actual application pool reserves, starts, snapshots, completes and cancels on frozen schema',async()=>{
   batch=await service.reserveBatch(12,actor,{requestId:crypto.randomUUID(),files:[file('first.pdf'),file('second.pdf')]});
   const first=await service.startItem(batch.batchId,0,actor,{attemptId:crypto.randomUUID(),cancelVersion:0});
   const second=await service.startItem(batch.batchId,1,actor,{attemptId:crypto.randomUUID(),cancelVersion:0});
   const before=await service.getBatch(batch.batchId,actor);assert.equal(before.items[0].uploadId,first.uploadId);assert.equal(before.items[1].uploadId,second.uploadId);assert.equal(before.items[1].state,'active');
   const done=await service.completeUpload(first.uploadId,actor);completedId=done.materialId;cancelId=crypto.randomUUID();
   const cancelled=await service.cancelBatch(batch.batchId,actor,{requestId:cancelId,cancelVersion:0});assert.equal(cancelled.items[0].state,'completed');assert.equal(cancelled.items[0].materialId,completedId);assert.equal(cancelled.items[1].state,'aborted');
   const [[owner]]=await pool.execute('SELECT created_by FROM upload_sessions WHERE upload_id=?',[first.uploadId]);assert.equal(owner.created_by,USER);
  });
  await t.test('mixed populated current-upload collation reproduces1267 and rerun055 repairs it without changing receipts',async()=>{
   await pool.execute('ALTER TABLE attachment_upload_items MODIFY current_upload_id VARCHAR(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL');
   assert.notEqual((await encoding('attachment_upload_items','current_upload_id')).collation_name,legacy.collation_name);
   await assert.rejects(service.getBatch(batch.batchId,actor),error=>error.errno===1267);
   await migrateAttachmentBatches(pool);assert.deepEqual(await encoding('attachment_upload_items','current_upload_id'),legacy);
   const repaired=await service.getBatch(batch.batchId,actor);assert.equal(repaired.items[0].materialId,completedId);assert.equal(repaired.items[0].state,'completed');assert.equal(repaired.items[1].state,'aborted');assert.equal(repaired.cancelVersion,1);
   const replay=await service.cancelBatch(batch.batchId,actor,{requestId:cancelId,cancelVersion:0});assert.equal(replay.cancelVersion,1);assert.equal(replay.items[0].materialId,completedId);
   await migrateAttachmentBatches(pool);assert.deepEqual(await encoding('attachment_upload_items','current_upload_id'),legacy);
  });
 }finally{
  Object.assign(heartbeat,oldHeartbeat);sessions.startStaleUploadTimer=oldStart;sessions.clearStaleUploadTimer=oldClear;cache.invalidate=oldInvalidate;Object.assign(storage,oldStorage);
  await clean();await installer.end();await database.closePool();
  for(const [key,value] of Object.entries(previousEnv)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
});
