'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const {fileDescriptor}=require('../services/attachmentUploadService');
function storageFixture(){
 let response={ContentLength:123,ETag:'"test"'},error=null;const sent=[],signed=[];
 const command=name=>({[name]:class{constructor(input){this.input=input}}})[name];
 const commands=Object.fromEntries(['PutObjectCommand','GetObjectCommand','CopyObjectCommand','HeadObjectCommand'].map(n=>[n,command(n)]));
 const deps={crypto:require('node:crypto'),'@aws-sdk/client-s3':commands,'@aws-sdk/s3-request-presigner':{async getSignedUrl(_client,command,options){signed.push({input:command.input,options});return'https://storage.invalid/signed'}},'../config/r2':{getR2Client:()=>({async send(command,options){sent.push({input:command.input,options});if(error)throw error;return response}}),getR2BucketName:()=> 'fixture'},'../config/database':{},'./cache/courseListCache':{},'./deletionService':{}};
 const module={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../services/materialService.js'),'utf8'),{module,exports:module.exports,AbortSignal,Set,Date,require:id=>{if(!(id in deps))throw Error('unexpected dependency '+id);return deps[id]}});
 return {storage:module.exports,sent,signed,setError:e=>error=e};
}
test('attachment metadata rejects folders, oversized payloads and invalid frozen fields',()=>{
 const good={clientId:'one',filename:'Lecture.pdf',fileSize:123,contentType:'application/pdf',module_number:'1'};
 assert.equal(fileDescriptor(good).moduleNumber,'1');
 for(const override of [{filename:'../file.pdf'},{filename:'folder/file.pdf'},{filename:'x.mp4'},{filename:'.pdf'},{fileSize:0},{fileSize:104857601},{fileSize:'123'},{module_number:'a'.repeat(21)},{clientId:''},{contentType:'text/plain\r\nX: y'}])assert.throws(()=>fileDescriptor({...good,...override}),e=>e.status===400);
});
test('every HEAD failure remains retryable because HEAD has no structured error body',async()=>{
 const f=storageFixture();assert.equal((await f.storage.getObjectMetadata('key')).size,123);
 for(const [name,status] of [['NotFound',404],['NoSuchKey',404],['NoSuchBucket',404],['AccessDenied',403],['ServiceUnavailable',503],['UnknownError',404]]){const e=Object.assign(Error('provider'),{name,$metadata:{httpStatusCode:status}});f.setError(e);await assert.rejects(f.storage.getObjectMetadata('key'),error=>error===e);}
});
test('final copy isolates browser writes and remains bounded before candidate verification',async()=>{
 const f=storageFixture();await f.storage.copyToFinal('attachment-staging/12/Upload000001/file.pdf','attachments/12/Upload000001/lease.pdf','application/pdf','"verified"');
 assert.equal(f.sent[0].input.Key,'attachments/12/Upload000001/lease.pdf');assert.equal(f.sent[0].input.CopySource,'fixture/attachment-staging/12/Upload000001/file.pdf');assert.equal(f.sent[0].input.CopySourceIfMatch,undefined);assert.ok(f.sent[0].options.abortSignal);assert.equal(f.sent[0].input.CacheControl,'public, max-age=31536000, immutable');
 await f.storage.getPresignedUploadUrl('attachment-staging/12/Upload000001/file.pdf','application/pdf',123,600);assert.equal(f.signed[0].options.expiresIn,600);assert.ok(f.signed[0].options.signableHeaders.has('content-length'));assert.equal(f.signed[0].input.ContentLength,123);
});
