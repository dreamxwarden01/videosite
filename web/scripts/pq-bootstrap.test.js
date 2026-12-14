'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), express = require('express');
const { once } = require('node:events');
const { createPqBootstrap } = require('../services/pqRuntime');
const { createPqApplicationAdapter, channelForPurpose } = require('../lib/pqApplicationAdapter');
const env = () => ({ SSO_ISSUER: 'https://sso.example.invalid', OIDC_CLIENT_ID: 'videosite', OIDC_REDIRECT_URI: 'https://video.example.invalid/auth/callback',
    SSO_BACKCHANNEL_PROTOCOL: '2', PQC_REQUIRED: '1', PQC_BUILD_ID: 'a'.repeat(40), SETTINGS_SECRET_ENCRYPTION_KEY: '12'.repeat(32) });
function fixture(options = {}) {
    const events = []; let key, sessionProvider, expected, localFailure = false;
    const runtime = { initializeLocal: async () => { events.push('local-health'); if (localFailure) throw Error('synthetic-private-state-detail'); }, hasPeer: value => options.unknownPeer ? false : value === env().SSO_ISSUER,
        sessionPolicy: async value => { assert.equal(value, env().SSO_ISSUER); return 'synthetic-policy'; },
        close: async () => { events.push('close'); if (options.closeFailure) throw Error('synthetic-close'); } };
    const core = { configuredTrustPaths: value => { events.push('paths'); if (options.pathsFailure) throw Error('synthetic-path-failure'); return options.legacy ? null : { file: '/owned/anchors', stateDirectory: '/owned/state' }; },
        openPqRuntime: async value => { events.push('open'); key = value.privateSealing.key; assert.equal(key.length, 32); assert.equal(key.every(byte => byte === 0x12), true);
            assert.equal(value.serviceProfile, 'videosite'); assert.equal(value.expectedIssuer, 'videosite'); assert.equal(value.origin, 'https://video.example.invalid'); assert.equal(value.channelForPurpose('event-envelope'), 'backchannel-v2');
            if (options.openFailure) throw Error('synthetic-state-failure'); return runtime; },
        createDirectoryHttpHandler: () => async (req, res) => {
            if (req.url !== '/pq-directory/v1/challenge') return false;
            assert.equal(req.body, undefined); events.push('directory'); res.json({ fixture: true }); return true;
        }, stopStateWriters: async () => { events.push('writers'); }, killStateWriters: () => { events.push('kill'); } };
    const controller = createPqBootstrap({ env: { ...env(), ...options.env }, loadCore: async () => core,
        transport: async () => { throw Error('bootstrap_must_not_contact_peer'); },
        installCrypto: (value, context) => { assert.equal(value, runtime); events.push('install'); expected = context; },
        installSession: value => { events.push('session'); sessionProvider = value; },
    });
    return { controller, events, failLocal: () => { localFailure = true; }, get key() { return key; }, get expected() { return expected; }, get sessionProvider() { return sessionProvider; } };
}
function response() {
    return { statusCode: 200, headers: {}, set(name, value) { if (typeof name === 'object') Object.assign(this.headers, name); else this.headers[name] = value; return this; },
        status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
}
test('required local bootstrap installs trusted providers once and serves self-contained health without peers or DB', async () => {
    const f = fixture(); const a = f.controller.start(), b = f.controller.start(); assert.equal(a, b); await a;
    assert.deepEqual(f.events, ['paths', 'open', 'install', 'session']); assert.equal(f.key.every(byte => byte === 0), true);
    assert.equal(await f.sessionProvider(), 'synthetic-policy');
    const res = response(); await f.controller.middleware({ url: '/healthz', method: 'GET' }, res, () => assert.fail('health reached business middleware'));
    assert.equal(res.statusCode, 200); assert.deepEqual(res.body, { status: 'ok', pqc_profile: 'required', sso_backchannel_protocol: 2 });
    await f.controller.close(); assert.deepEqual(f.events.slice(-2), ['close', 'writers']);
});
test('required path/state/key/protocol failures remain503 and never fall back to legacy or setup', async () => {
    for (const options of [{ legacy: true, env: { VIDEOSITE_PQ_INSTALL: '1', PQC_REQUIRED: undefined } },
        { env: { VIDEOSITE_PQ_INSTALL: '0' } }, { pathsFailure: true }, { openFailure: true }, { unknownPeer: true }, { env: { SSO_BACKCHANNEL_PROTOCOL: '1' } },
        { env: { SETTINGS_SECRET_ENCRYPTION_KEY: '' } }, { env: { SETTINGS_SECRET_ENCRYPTION_KEY: 'not-hex' } }, { env: { OIDC_REDIRECT_URI: 'http://video.example.invalid/auth/callback' } }]) {
        const f = fixture(options); await assert.rejects(f.controller.start(), /pqc_runtime_unavailable/); assert.equal(f.controller.state, 'failed');
        const res = response(); await f.controller.middleware({ url: '/install?token=synthetic', method: 'GET' }, res, () => assert.fail('failure reached installer'));
        assert.equal(res.statusCode, 503); assert.equal(f.events.includes('install'), false); if (f.key) assert.equal(f.key.every(byte => byte === 0), true);
        await f.controller.close(); assert.equal(f.events.at(-1), 'writers');
    }
});
test('unconfigured profile explicitly remains legacy and no PQ key/runtime is opened', async () => {
    const f = fixture({ legacy: true, env: { SSO_BACKCHANNEL_PROTOCOL: '1', SETTINGS_SECRET_ENCRYPTION_KEY: undefined } }); await f.controller.start();
    assert.equal(f.controller.required, false); assert.equal(f.controller.state, 'legacy'); assert.deepEqual(f.events, ['paths']);
    let next = false; await f.controller.middleware({ url: '/install', method: 'GET' }, response(), () => { next = true; }); assert.equal(next, true);
    await f.controller.close(); assert.deepEqual(f.events, ['paths', 'writers']);
});
test('directory handler precedes JSON/setup/auth parsers and configured PQ cannot reopen installer', async () => {
    const f = fixture(), app = express(); let business = 0;
    app.use((req, res, next) => f.controller.middleware(req, res, next));
    app.use(express.json()); app.use((_req, res) => { business++; res.status(418).end(); });
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); const base = 'http://127.0.0.1:' + server.address().port;
    try {
        const directory = await fetch(base + '/pq-directory/v1/challenge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad-json' });
        assert.equal(directory.status, 200); assert.equal(business, 0);
        const install = await fetch(base + '/api/install/status'); assert.equal(install.status, 404); assert.equal(business, 0);
        const health = await fetch(base + '/healthz'); assert.equal(health.status, 200); assert.equal(business, 0);
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await f.controller.close(); }
});
test('state writers still drain when runtime close fails', async () => {
    const f = fixture({ closeFailure: true }); await f.controller.start(); await assert.rejects(f.controller.close(), /synthetic-close/);
    assert.deepEqual(f.events.slice(-2), ['close', 'writers']);
});
test('dynamic adapter loads an old key only for explicit legacy selection and preserves currentness and trusted metadata', async () => {
    const jose = await import('jose'), pq = await jose.generateKeyPair('ML-DSA-65'), old = await jose.generateKeyPair('EdDSA');
    const issuer = env().SSO_ISSUER, clientId = 'videosite', calls = []; let selection = 'pq', oldReads = 0, checks = 0;
    const keys = jose.createLocalJWKSet({ keys: [{ ...await jose.exportJWK(pq.publicKey), kid: 'pq' }] });
    const runtime = { signer: async (peer, purpose) => { calls.push({ peer, purpose }); return { kind: selection, algorithm: 'ML-DSA-65', kid: 'pq', key: pq.privateKey, assertCurrent() { checks++; } }; },
        verification: async (peer, purpose, options) => { calls.push({ peer, purpose, channel: options.channel }); return { keys, algorithms: ['ML-DSA-65'], assertCurrent() { checks++; }, metadataFor: async () => ({ revision: '9', policy: 'pq_only' }), verifyArtifact: async () => { throw Error('synthetic_artifact_unavailable'); } }; } };
    const api = createPqApplicationAdapter({ runtime, context: () => ({ issuer, clientId }), legacySigner: async () => { oldReads++; return { kid: 'old', key: old.privateKey }; }, legacyKeys: async () => { throw Error('legacy_not_needed'); } });
    assert.equal(jose.decodeProtectedHeader(await api.signClientAssertion('/token')).alg, 'ML-DSA-65'); assert.equal(oldReads, 0);
    selection = 'invalid'; await assert.rejects(api.signClientAssertion('/token'), /pqc_signer_unavailable/); assert.equal(oldReads, 0);
    selection = 'legacy'; assert.equal(jose.decodeProtectedHeader(await api.signClientAssertion('/token')).alg, 'EdDSA'); assert.equal(oldReads, 1);
    const at = Math.floor(Date.now() / 1000), token = await new jose.SignJWT({ sub: '00000000-0000-4000-8000-000000000001', sid: '00000000-0000-4000-8000-000000000002', azp: clientId, nonce: 'n' })
        .setProtectedHeader({ alg: 'ML-DSA-65', kid: 'pq', typ: 'JWT' }).setIssuer(issuer).setAudience(clientId).setIssuedAt(at).setExpirationTime(at + 60).sign(pq.privateKey);
    await assert.rejects(api.verifyIdTokenWithEvidence(token, 'n'), /synthetic_artifact_unavailable/);
    assert.deepEqual(calls.at(-1), { peer: issuer, purpose: 'oidc-id-token', channel: 'oidc' }); assert.ok(checks >= 2);
    assert.equal(channelForPurpose('key-readiness'), 'readiness'); assert.equal(channelForPurpose('access-state-query'), 'backchannel-v2');
});

test('every health request rechecks current local state; later IO/missing-state failure is503 without peer work', async () => {
    const f = fixture(); await f.controller.start();
    const first = response(); await f.controller.middleware({ url: '/healthz', method: 'GET' }, first, () => assert.fail()); assert.equal(first.statusCode, 200);
    f.failLocal();
    for (let attempt = 0; attempt < 2; attempt++) {
        const failed = response(); await f.controller.middleware({ url: '/healthz', method: 'GET' }, failed, () => assert.fail());
        assert.equal(failed.statusCode, 503); assert.deepEqual(failed.body, { error: 'pqc_runtime_unavailable' });
        assert.equal(JSON.stringify(failed).includes('synthetic-private-state-detail'), false);
    }
    assert.equal(f.events.filter(value => value === 'local-health').length, 3); await f.controller.close();
});
