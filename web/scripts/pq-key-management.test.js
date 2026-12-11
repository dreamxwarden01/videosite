'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const file=path.join(__dirname,'../lib/oidc.js');
function fixture(){
 let privateReads=0,current=true,operation=null,starts=[];
 const runtime={issuer:'videosite',async signer(peer,purpose){assert.equal(peer,'https://sso.example');assert.equal(purpose,'client-assertion');return{kind:'pq',algorithm:'ML-DSA-65',kid:'ml-current',key:{never:'export'},async assertCurrent(){if(!current)throw Error('changed');}};},
  async keyStatus(){return{profile:'pq',revision:'8',keys:[{kid:'ml-current',status:'active'}],rotation:operation?{operationId:operation,kid:'ml-pending',phase:'staged',retryable:true,reason:'pending'}:null};},
  async startRotation(id){starts.push(id);operation=id;}};
 const deps={crypto:require('node:crypto'),fs:{existsSync(){privateReads++;throw Error('legacy file accessed');}},path,
  '../services/cache/settingsCache':{getSetting:async()=>null},'../services/clientSigningKeys':{ClientSigningKeyStore:class{},ClientSigningKeyError:class extends Error{},legacyState(){privateReads++;throw Error('legacy');},publicJwks(){privateReads++;throw Error('legacy');},status(){privateReads++;throw Error('legacy');}},
  '../services/s2sFetch':{s2sFetch(){throw Error('not used');}},'./ssoCrypto':{createVideoOidcCrypto(){return{};}},'./ssoSignaturePolicy':{LEGACY_ALGORITHMS:['EdDSA'],legacyNoopAssertCurrent(){}},'./pqApplicationAdapter':{createPqApplicationAdapter(){return{};}}};
 const module={exports:{}};vm.runInNewContext('(function(require,module,exports){'+fs.readFileSync(file,'utf8')+'\n})',{process:{env:{SSO_ISSUER:'https://sso.example',OIDC_CLIENT_ID:'videosite',OIDC_REDIRECT_URI:'https://stream.example/auth/callback'}},Buffer,URL,URLSearchParams,__dirname:path.dirname(file),console},{filename:file})(id=>{assert.ok(Object.hasOwn(deps,id),id);return deps[id];},module,module.exports);
 module.exports.installPqRuntime(runtime,{issuer:'videosite',peer:'https://sso.example',origin:'https://stream.example'});
 return{api:module.exports,starts,get privateReads(){return privateReads;},revoke(){current=false;}};
}
test('Video management reads current PQ pointer and emits no private signer object',async()=>{
 const f=fixture(),status=await f.api.clientKeyInfo();assert.equal(status.profile,'pq');assert.equal(status.algorithm,'ML-DSA-65');assert.equal(status.kid,'ml-current');assert.equal(status.rotation,null);assert.equal(f.privateReads,0);assert.equal(JSON.stringify(status).includes('never'),false);
});
test('Video existing rotation delegates only a stable UUID to fixed runtime scope',async()=>{
 const f=fixture(),id='e81caa2e-d5bd-48f5-9d7d-5ab86b8105ee';for(const invalid of [undefined,'new',{},'e81caa2e-d5bd-48f5-9d7d-5ab86b8105ef?'])await assert.rejects(f.api.rotateClientKey(invalid));
 const status=await f.api.rotateClientKey(id);assert.equal(status.rotation.id,id);assert.equal(status.rotation.phase,'staged');assert.deepEqual(f.starts,[id]);assert.equal(f.privateReads,0);
});
test('changed pointer/currentness fails management read without old-key fallback',async()=>{
 const f=fixture();f.revoke();await assert.rejects(f.api.clientKeyInfo());assert.equal(f.privateReads,0);
});
