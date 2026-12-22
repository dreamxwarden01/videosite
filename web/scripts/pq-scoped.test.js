'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { createPqBootstrap } = require('../services/pqRuntime');
const { createMigrationAdmission } = require('../lib/pqc/migrationAdmission.js');
const { createDirectoryHttpHandler } = require('../lib/pqc/http.js');
const { advancePublisherFloor } = require('../lib/pqc/policy.js');
const { rootJwks, viewFor, RequestVerifier, signRequest } = require('../lib/pqc/scopedChallenge.js');
const { ChallengeBook } = require('../lib/pqc/challenge.js');
const { signDirectoryReply, verifyDirectoryReply } = require('../lib/pqc/directory.js');
const { MAX_SIGNED_CHALLENGE_BYTES } = require('../lib/pqc/schema.js');
const { directoryApp } = require('./pq-install');

const issuer = 'https://sso.example.invalid', client = 'test-video';
const challenge = '/pq-directory/v1/challenge';
const post = (body, type) => ({method:'POST', headers:{'Content-Type': type}, body});

test('slow directory failure delays the next attempt without extending the original lease', async t => {
  const { runtimePair } = await import('./fixtures/pqc/runtime-fixtures.js');
  const f = await runtimePair(); t.after(f.close);
  const read = () => f.b.runtime.sessionPolicy(f.a.issuer);
  await read();
  f.b.transportOverride = async () => { f.clock.advance(10_000); throw new Error('synthetic outage'); };
  f.clock.advance(120_000);
  assert.equal((await read()).metadata.leaseRemainingMs, 470_000);
  assert.equal((await read()).metadata.leaseRemainingMs, 470_000);
  assert.equal(f.b.transports, 2);
  f.clock.advance(5_000);
  await read();
  assert.equal(f.b.transports, 3);
});

test('only initial publication accepts an approved pins digest', async () => {
  const { parseOperatorRequest, safeOperatorError } = await import('../lib/pqc/operatorCli.js');
  const { canonicalJson } = await import('../lib/pqc/canonical.js');
  const { instanceIdentifier } = await import('../lib/pqc/servingInstance.js');
  const service = 'videosite';
  const request = { version:1, operationId:randomUUID(), service, command:'provision-publish',
    bootstrapAssurance:'classical-integrity-at-bootstrap', expectedPinsDigest:'b'.repeat(64) };
  assert.equal(parseOperatorRequest(canonicalJson(request), service).expectedPinsDigest, request.expectedPinsDigest);
  assert.throws(() => parseOperatorRequest(canonicalJson({...request, expectedPinsDigest:'invalid'}),service));
  assert.throws(() => parseOperatorRequest(canonicalJson({version:1, operationId:request.operationId, service,
    command:'local-status', expectedPinsDigest:request.expectedPinsDigest}),service));
  assert.equal(safeOperatorError({code:'trust_config_unavailable'}),'trust_config_unavailable');
  assert.match(instanceIdentifier({hostname:'fixture',bootId:randomUUID(),processOneStartTicks:'0'}),/^[a-f0-9]{64}$/);
});

test('session policy reports the original directory lease through cache hits and failed refresh', async t => {
  const { runtimePair } = await import('./fixtures/pqc/runtime-fixtures.js');
  const f = await runtimePair(); t.after(f.close);
  const read = () => f.b.runtime.sessionPolicy(f.a.issuer);
  const first = await read();
  assert.equal(first.metadata.directoryAgeMs, 0);
  assert.equal(first.metadata.leaseRemainingMs, 600_000);
  assert.ok(Object.isFrozen(first.metadata));
  f.clock.advance(15_000);
  const cached = await read();
  assert.equal(f.b.transports, 1);
  assert.equal(cached.metadata.directoryAgeMs, 15_000);
  assert.equal(cached.metadata.leaseRemainingMs, 585_000);

  f.b.transportOverride = async () => { throw Error('Synthetic offline issuer'); };
  f.clock.advance(575_000);
  const fallback = await read();
  assert.equal(f.b.transports, 2);
  assert.equal(fallback.metadata.revision, first.metadata.revision);
  assert.equal(fallback.metadata.directoryAgeMs, 590_000);
  assert.equal(fallback.metadata.leaseRemainingMs, 10_000);
  f.clock.advance(10_000);
  await assert.rejects(read());
  await assert.rejects(fallback.assertCurrent());
});

test('the held installer serves a single public root, business keys and both challenge formats without serving business', async t => {
    const { material, FixtureClock } = await import('./fixtures/pqc/fixtures.js');
    const sso = await material(), video = await material(), clock = new FixtureClock();
    const local = { issuer:client, epoch:'1', publicKey:video.directoryPublic };
    const remote = { issuer, epoch:'1', publicKey:sso.directoryPublic };
    const full = {version:1, issuer:client, anchorEpoch:'1', revision:'3',
        keys:[{publicKey:video.operationalPublic, state:'active', purposes:['key-readiness','client-assertion']}],
        peers:{[issuer]:{policy:'pq_only'}}, revokedKids:[]};
    const verifier = new RequestVerifier();
    const reply = (snapshot, request) => signDirectoryReply(snapshot, request, {
        issuer:client, anchorEpoch:'1', publicKey:video.directoryPublic, key:video.directory.privateKey,
        serving:{build:'synthetic',instance:'test'} }, advancePublisherFloor(null,snapshot), Math.floor(clock.read().wallTimeMs/1000));
    const runtime = {
        issuer:client, hasPeer:id=>id===issuer, close:async()=>{},
        publicRootJwks:()=>rootJwks(local), publicJwks:async()=>({keys:[video.operationalPublic]}),
        answerChallenge:request=>reply(full,request),
        answerScopedChallenge:async (token,admit)=>{
            const request=await verifier.verify(token,remote,client,()=>clock.read());
            admit(request.requester);
            return reply(viewFor(full,issuer),request);
        },
    };
    const env={VIDEOSITE_PQ_INSTALL:'1',PQC_REQUIRED:'1',PQC_MIGRATION_OPERATION:randomUUID(),SSO_BACKCHANNEL_PROTOCOL:'2',
        SSO_ISSUER:issuer, OIDC_CLIENT_ID:client, OIDC_REDIRECT_URI:'https://video.example.invalid/auth/callback',
        SETTINGS_SECRET_ENCRYPTION_KEY:'34'.repeat(32)};
    const bootstrap=createPqBootstrap({env,loadCore:async()=>({configuredTrustPaths:()=>({}),openPqRuntime:async()=>runtime,
        createDirectoryHttpHandler,stopStateWriters:async()=>{}}),installSession(){},installCrypto(){}});
    const admission=createMigrationAdmission('videosite',{env,read:()=>({phase:'attest'})});
    const server=directoryApp(bootstrap,admission).listen(0,'127.0.0.1');
    t.after(async()=>{server.closeAllConnections();server.close();admission.stop();await bootstrap.close();});
    await once(server,'listening');
    const origin='http://127.0.0.1:'+server.address().port;
    const root=await fetch(origin+'/pq-directory/v2/jwks');
    assert.equal(root.status,200);
    assert.equal(root.headers.get('cache-control'),'no-store');
    assert.deepEqual(await root.json(),rootJwks(local));
    const keys=await fetch(origin+'/pq-directory/v1/jwks');
    assert.deepEqual(await keys.json(),{keys:[video.operationalPublic]});
    for (const version of [1,2]) {
        const challenges=new ChallengeBook();
        const pending=challenges.issue(client,issuer,clock.read(),version);
        const body=version===1?JSON.stringify(pending.request):await signRequest(pending.request,remote,sso.directory.privateKey,clock.read());
        const request=post(body,version===1?'application/json':'application/jose');
        const result=await fetch(origin+challenge,request);
        assert.equal(result.status,200);
        assert.equal(result.headers.get('content-type'),'application/jose');
        const verified=await verifyDirectoryReply(await result.text(),{anchor:local,pending,challenges,clock});
        assert.equal(verified.snapshot.version,version);
        assert.deepEqual(Object.keys(verified.snapshot.peers),[issuer]);
        if(version===2)assert.notEqual((await fetch(origin+challenge,request)).status,200);
    }
    assert.equal((await fetch(origin+challenge,post('invalid','text/html'))).status,415);
    assert.notEqual((await fetch(origin+challenge,post('x'.repeat(MAX_SIGNED_CHALLENGE_BYTES+1),'application/jose'))).status,200);
    assert.equal((await fetch(origin+'/api/install/status')).status,503);
});

test('attestation accepts bounded signed challenges while keeping the pinned route and header allowlist',async()=>{
    // Isolate the actual adapter from the network and any operational identity.
    const source=readFileSync(require.resolve('../lib/ops/attestationRuntime.js'),'utf8');
    const implementation=source.slice(source.indexOf('export function operatorTransport'),source.indexOf('export async function operatorRuntime'));
    const sent=[];
    const transport=runInNewContext(implementation.replace('export function ','function ')+'\noperatorTransport;',{
        process:{env:{}},Buffer, Date, URL, Headers, AbortSignal, MAX_SIGNED_CHALLENGE_BYTES,
        Agent:class { async close(){} }, X509Certificate:class {
            validFrom='2000-01-01';validTo='2100-01-01';checkPrivateKey(){return true;}
        },createPrivateKey:()=>({}),need:condition=>{if(!condition)throw Error('invalid_request');},
        undiciFetch:async(url,options)=>sent.push({url,options}),
    })([issuer],'synthetic-certificate','synthetic-key');
    try {
        for (const type of ['application/json','application/jose'])
            await transport.request(issuer+challenge,post('test',type));
        await assert.rejects(transport.request(issuer+challenge,post('x'.repeat(MAX_SIGNED_CHALLENGE_BYTES+1),'application/jose')));
        await assert.rejects(transport.request('https://other.invalid'+challenge,post('test','application/jose')));
        await assert.rejects(transport.request(issuer+'/backchannel/access-state/v2',post('test','application/jose')));
        await assert.rejects(transport.request(issuer+challenge,{...post('test','application/jose'),headers:{'content-type':'application/jose','x-extra':'1'}}));
        assert.deepEqual(sent.map(x=>x.options.headers['content-type']),['application/json','application/jose']);
        assert.ok(sent.every(x=>x.options.redirect==='error'&&x.options.credentials==='omit'));
    } finally {await transport.close();}
});

test('directory calls preserve signed challenges in both modes and never retry broken mTLS without a certificate', async () => {
    const calls=[];
    let identity=null,closed=0;
    const process={env:{}};
    const module={exports:{}};
    const source=readFileSync(require.resolve('../services/s2sFetch.js'),'utf8');
    runInNewContext(source,{
        require(name) {
            if (name==='./mtlsService') return {outboundIdentity:async()=>{if(identity instanceof Error)throw identity;return identity;}};
            if (name==='undici') return {
                Agent:class { async close(){closed++;} },
                fetch:async(url,init)=>{calls.push({url,init});return new Response('reply');},
            };
            assert.fail('Unexpected dependency');
        },
        module, process, Response, fetch:async(url,init)=>{calls.push({url,init});return new Response('reply');},
    });
    const send=body=>module.exports.s2sFetch(issuer+challenge,{...post(body,'application/jose'),redirect:'manual',credentials:'omit'});
    identity={cert:'synthetic',key:'synthetic'};
    const signed='header.payload.signature';
    const response=await send(signed);
    assert.equal(await response.text(),'reply');
    identity=Error('client_identity_unavailable');
    await assert.rejects(send(signed),/client_identity_unavailable/);
    assert.equal(calls.length,1);
    assert.equal(calls[0].init.headers['Content-Type'],'application/jose');
    assert.equal(calls[0].init.body,signed);
    assert.equal(calls[0].init.redirect,'manual');
    assert.equal(calls[0].init.credentials,'omit');
    assert.ok(calls[0].init.dispatcher);
    identity=null;
    await send(signed);
    assert.equal(calls[1].init.dispatcher,undefined);
    assert.equal(calls[1].init.body,signed);
    assert.equal(closed,1);
    process.env.NODE_TLS_REJECT_UNAUTHORIZED='0';
    await assert.rejects(send(signed),/trusted_tls_required/);
    assert.equal(calls.length,2);
});
