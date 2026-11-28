'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const enabled=process.env.VS_DELETION_ISOLATED_TEST==='1';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve}};
function load(client){
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../services/cache/uploadHeartbeatCache.js'),'utf8'),{module,exports:module.exports,Date,Number,String,require:id=>{assert.equal(id,'../redis');return{getClient:()=>client}}});
 return module.exports;
}
test('upload heartbeat owner/state Lua is atomic on a real isolated Redis server',{skip:!enabled},async t=>{
 const address=new URL(process.env.VS_TEST_REDIS_URI||'invalid:');if(address.protocol!=='redis:'||address.hostname!=='127.0.0.1'||!/^\d+$/.test(address.port)||address.pathname!=='')throw Error('isolated_local_redis_required');
 const Redis=require('ioredis'),a=new Redis(address.href,{lazyConnect:true,maxRetriesPerRequest:0}),b=new Redis(address.href,{lazyConnect:true,maxRetriesPerRequest:0});
 const cacheA=load(a),cacheB=load(b),ids=[];
 const create=async()=>{const id=crypto.randomBytes(6).toString('hex');ids.push(id);await cacheA.init(id,{userId:'owner',type:'attachment'});return id};
 const key=id=>'heartbeat:upload:'+id;
 try{
  await Promise.all([a.connect(),b.connect()]);
  await t.test('correct owner refreshes the complete hash; foreign owner never refreshes it',async()=>{
   const id=await create();await a.hset(key(id),'last_heartbeat','1');assert.equal(await cacheB.recordHeartbeat(id,'foreign'),false);assert.equal(await a.hget(key(id),'last_heartbeat'),'1');assert.equal(await cacheB.recordHeartbeat(id,'owner'),true);assert.ok(Number(await a.hget(key(id),'last_heartbeat'))>1);assert.equal(await a.sismember('dirty:upload_heartbeat',id),1);
  });
  await t.test('missing and partial hashes fail closed without recreating any identity field',async()=>{
   for(const partial of [{last_heartbeat:'1'},{user_id:'owner'},{user_id:'owner',type:'attachment'},{user_id:'owner',type:'attachment',last_heartbeat:'invalid'}]){
    const id=await create();await a.del(key(id));await a.hset(key(id),partial);const before=await a.hgetall(key(id));assert.equal(await cacheB.recordHeartbeat(id,'owner'),false);assert.deepEqual(await a.hgetall(key(id)),before);
   }
   const id=await create();await cacheA.clearHeartbeat(id);assert.equal(await cacheB.recordHeartbeat(id,'owner'),false);assert.equal(await a.exists(key(id)),0);
  });
  await t.test('a heartbeat delayed until after terminal DEL cannot recreate the hash',async()=>{
   const id=await create(),entered=deferred(),release=deferred();const delayed=load({eval:async(...args)=>{entered.resolve();await release.promise;return b.eval(...args)}});const pending=delayed.recordHeartbeat(id,'owner');await entered.promise;await cacheA.clearHeartbeat(id);release.resolve();assert.equal(await pending,false);assert.equal(await a.exists(key(id)),0);assert.equal(await a.sismember('dirty:upload_heartbeat',id),0);
  });
  await t.test('concurrent EVAL and terminal MULTI serialize without resurrection in either order',async()=>{
   for(let n=0;n<40;n++){
    const id=await create();if(n%2)await Promise.all([cacheB.recordHeartbeat(id,'owner'),cacheA.clearHeartbeat(id)]);else await Promise.all([cacheA.clearHeartbeat(id),cacheB.recordHeartbeat(id,'owner')]);
    assert.equal(await a.exists(key(id)),0);assert.equal(await a.sismember('dirty:upload_heartbeat',id),0);
   }
  });
 }finally{
  for(const id of ids)await cacheA.clearHeartbeat(id).catch(()=>{});await Promise.all([a.quit().catch(()=>a.disconnect()),b.quit().catch(()=>b.disconnect())]);
 }
});
