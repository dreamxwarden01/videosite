const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
test('Video uses the frozen shared v2 wire codec',()=>{
 const manifest=require('./fixtures/backchannel-v2-codec.json');
 const source=fs.readFileSync(path.join(__dirname,'../lib/ssoProtocolV2.js'),'utf8').replace(/\r\n/g,'\n');
 assert.equal(createHash('sha256').update(source).digest('hex'),manifest.commonjs_sha256);
});
