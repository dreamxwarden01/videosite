'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const {fileDescriptor}=require('../services/attachmentUploadService');
const filenameRules=require('../lib/materialFilename.mjs');
function storageFixture(){
 let response={ContentLength:123,ETag:'"test"'},error=null;const sent=[],signed=[];
 const command=name=>({[name]:class{constructor(input){this.input=input}}})[name];
 const commands=Object.fromEntries(['PutObjectCommand','GetObjectCommand','CopyObjectCommand','HeadObjectCommand'].map(n=>[n,command(n)]));
 const deps={crypto:require('node:crypto'),'@aws-sdk/client-s3':commands,'@aws-sdk/s3-request-presigner':{async getSignedUrl(_client,command,options){signed.push({input:command.input,options});return'https://storage.invalid/signed'}},'../config/r2':{getR2Client:()=>({async send(command,options){sent.push({input:command.input,options});if(error)throw error;return response}}),getR2BucketName:()=> 'fixture'},'../lib/materialFilename.mjs':filenameRules,'../config/database':{},'./cache/courseListCache':{},'./deletionService':{}};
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

test('one filename policy preserves Unicode but rejects unsafe or unsupported names at every writer',async()=>{
 const {materialFilenameIssue,assertMaterialFilename}=filenameRules;
 const good={clientId:'one',filename:'Lecture.pdf',fileSize:123,contentType:'application/pdf',module_number:'1'};
 for(const name of ['课堂 资料.pdf','🧪 résumé (final).docx',`Quote "' version.pdf`,'a'.repeat(251)+'.pdf','😀'.repeat(251)+'.pdf']) {
  assert.equal(materialFilenameIssue(name),null);assert.equal(assertMaterialFilename(name),name);assert.equal(fileDescriptor({...good,filename:name}).filename,name);
 }
 const invalid=[null,{},42,'','   ','../a.pdf','x\\y.pdf','x\r\nInjected.pdf','x\u0085.pdf','bad\ud800.pdf','a'.repeat(252)+'.pdf','no extension','name.K','name.İ','.pdf','name.','film.MP4','a.verylongextensionover20'];
 const f=storageFixture();
 for(const name of invalid) {
  assert.ok(materialFilenameIssue(name));assert.throws(()=>fileDescriptor({...good,filename:name}),e=>e.status===400);
  await assert.rejects(f.storage.createMaterialRecord(12,'unchanged-key',name,123,'application/pdf','1','a'.repeat(32)),e=>e.status===400);
  await assert.rejects(f.storage.updateMaterial(1,{filename:name}),e=>e.status===400);
 }
});
test('legacy download names cannot inject content-disposition while Unicode round-trips',async()=>{
 const f=storageFixture();
 const name='資料 "quoted"\r\nX: injected/unsafe\\file.pdf';
 await f.storage.getPresignedDownloadUrl('immutable-key',name);
 const header=f.signed[0].input.ResponseContentDisposition;
 assert.equal(f.signed[0].input.Key,'immutable-key');assert.doesNotMatch(header,/[\r\n]/);
 assert.match(header,/^attachment; filename="[^"\\]*"; filename\*=UTF-8''/);
 assert.equal(decodeURIComponent(header.split("filename*=UTF-8''")[1]),'資料 "quoted"__X: injected_unsafe_file.pdf');
 await f.storage.getPresignedDownloadUrl('key','🧪 notes.pdf',{inline:true});
 assert.ok(f.signed[1].input.ResponseContentDisposition.startsWith('inline; '));
 assert.ok(f.signed[1].input.ResponseContentDisposition.includes(encodeURIComponent('🧪 notes.pdf')));
 await f.storage.getPresignedDownloadUrl('key','bad\ud800.pdf');
 assert.ok(f.signed[2].input.ResponseContentDisposition.includes('%EF%BF%BD'));
});
