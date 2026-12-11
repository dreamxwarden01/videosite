'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { createVideoOidcCrypto } = require('../lib/ssoCrypto');
const { verificationPolicy } = require('../lib/ssoSignaturePolicy');
const v2 = require('../lib/ssoProtocolV2');
const issuer = 'https://issuer.example.invalid', clientId = 'synthetic-video';
async function fixture() {
    const jose = await import('jose'), rp = {}, sso = {}, rpPublic = [], ssoPublic = [];
    for (const alg of ['EdDSA', 'ML-DSA-65']) {
        rp[alg] = await jose.generateKeyPair(alg); sso[alg] = await jose.generateKeyPair(alg);
        rpPublic.push({ ...await jose.exportJWK(rp[alg].publicKey), kid: 'rp-' + alg, alg, use: 'sig' });
        ssoPublic.push({ ...await jose.exportJWK(sso[alg].publicKey), kid: 'sso-' + alg, alg, use: 'sig' });
    }
    const rpKeys = jose.createLocalJWKSet({ keys: rpPublic }), ssoKeys = jose.createLocalJWKSet({ keys: ssoPublic });
    const state = { algorithm: 'EdDSA', algorithms: ['EdDSA'], revision: '1', clock: Date.now(), signerStale: false, verifierStale: false,
        signing: [], verifying: [], headers: [], keyCalls: 0, metadata: { revision: '7', policy: 'required' } };
    const deps = {
        context: () => ({ issuer, clientId }), now: () => state.clock,
        selectSigner: purpose => {
            state.signing.push(purpose); const revision = state.revision, algorithm = state.algorithm;
            return { kid: 'rp-' + algorithm, key: rp[algorithm].privateKey, algorithm, revision,
                assertCurrent() { assert.equal(this.revision, revision); if (state.signerStale || state.revision !== revision) throw Error('signer_not_current'); } };
        },
        verification: purpose => {
            state.verifying.push(purpose); const revision = state.revision;
            return { keys: async (...args) => { state.keyCalls++; return ssoKeys(...args); }, algorithms: state.algorithms, metadata: state.metadata,
                assertCurrent(header) { state.headers.push(header); if (state.verifierStale || state.revision !== revision) throw Error('policy_not_current'); } };
        },
    };
    const api = createVideoOidcCrypto(deps);
    const signer = (algorithm = 'ML-DSA-65') => ({ issuer, kid: 'sso-' + algorithm, key: sso[algorithm].privateKey, algorithm });
    async function token(algorithm, typ, payload = {}, options = {}) {
        const at = Math.floor(state.clock / 1000);
        const jwt = new jose.SignJWT({ sub: crypto.randomUUID(), sid: crypto.randomUUID(), azp: clientId, ...payload })
            .setProtectedHeader({ alg: algorithm, kid: 'sso-' + algorithm, typ }).setIssuer(options.issuer || issuer)
            .setAudience(options.audience || clientId);
        if (!options.omitIat) jwt.setIssuedAt(options.iat ?? at);
        if (!options.omitExp) jwt.setExpirationTime(options.exp ?? at + 120);
        return jwt.sign(sso[algorithm].privateKey);
    }
    return { api, deps, state, jose, rpKeys, ssoKeys, rp, sso, signer, token };
}
const events = () => [{ id: crypto.randomUUID(), type: 'roles.sync_request', payload: {} }];

test('generic crypto requires explicit dependencies and complete trusted policy snapshots', async () => {
    for (const deps of [undefined, {}, { context() {}, selectSigner() {} }]) assert.throws(() => createVideoOidcCrypto(deps), /invalid_signature_dependencies/);
    const keys = async () => {}, current = () => {};
    for (const algorithms of [undefined, [], ['EdDSA', 'EdDSA'], ['ML-DSA-87'], ['RS256'], new Array(1)]) {
        assert.throws(() => verificationPolicy({ keys, algorithms, assertCurrent: current }), /invalid_algorithm_policy/);
    }
    for (const metadata of [null, [], {}, { revision: '1', policy: '' }]) assert.throws(() => verificationPolicy({ keys, algorithms: ['EdDSA'], assertCurrent: current, metadata }), /invalid_algorithm_policy/);
    const f = await fixture(); f.deps.selectSigner = () => ({ kid: 'bad', key: f.rp.EdDSA.privateKey, assertCurrent: current });
    await assert.rejects(f.api.signClientAssertion('/token'), /invalid_algorithm_policy/);
    f.deps.selectSigner = () => ({ kid: 'bad', key: f.rp.EdDSA.privateKey, algorithm: 'EdDSA' });
    await assert.rejects(f.api.signClientAssertion('/token'), /invalid_signature_dependencies/);
});

test('all client assertions use the dedicated type and dynamically selected signer', async () => {
    const f = await fixture(); const first = await f.api.signClientAssertion('/token');
    assert.equal(f.jose.decodeProtectedHeader(first).alg, 'EdDSA');
    f.state.algorithm = 'ML-DSA-65'; f.state.revision = '2';
    const ids = new Set();
    for (const path of ['/token', '/internal/avatar', '/internal/session-activity']) {
        const token = await f.api.signClientAssertion(path), { payload, protectedHeader } = await f.jose.jwtVerify(token, f.rpKeys,
            { algorithms: ['ML-DSA-65'], issuer: clientId, audience: issuer, typ: 'client-assertion+jwt', currentDate: new Date(f.state.clock) });
        assert.equal(protectedHeader.kid, 'rp-ML-DSA-65'); assert.equal(payload.sub, clientId); assert.equal(payload.method, 'POST'); assert.equal(payload.path, path);
        assert.equal(payload.exp - payload.iat, 60); assert.ok(!ids.has(payload.jti)); ids.add(payload.jti);
    }
    assert.deepEqual(f.state.signing, ['oidc-token', 'oidc-token', 'avatar', 'session-activity']);
    f.state.signerStale = true; await assert.rejects(f.api.signClientAssertion('/token'), /signer_not_current/);
});

test('verified ID-token evidence comes only from trusted policy after claims, nonce and current checks', async () => {
    const f = await fixture(); f.state.algorithms = ['ML-DSA-65'];
    const token = await f.token('ML-DSA-65', 'JWT', { nonce: 'owned-nonce', policy: 'payload-lie', revision: '0' });
    const verified = await f.api.verifyIdTokenWithEvidence(token, 'owned-nonce');
    assert.deepEqual(verified.evidence, { algorithm: 'ML-DSA-65', kid: 'sso-ML-DSA-65', issuer, revision: '7', policy: 'required' });
    assert.equal(f.state.headers.at(-1).kid, 'sso-ML-DSA-65'); assert.equal(f.state.headers.at(-1).alg, 'ML-DSA-65');
    await assert.rejects(f.api.verifyIdTokenWithEvidence(token, 'wrong'), /nonce_mismatch/);
    for (const [typ, opts] of [['events-v2+jwt', {}], ['JWT', { issuer: 'https://other.invalid' }], ['JWT', { audience: 'other' }], ['JWT', { exp: Math.floor(f.state.clock / 1000) - 1 }]]) {
        await assert.rejects(f.api.verifyIdToken(await f.token('ML-DSA-65', typ, { nonce: 'owned-nonce' }, opts), 'owned-nonce'));
    }
    f.state.verifierStale = true; await assert.rejects(f.api.verifyIdTokenWithEvidence(token, 'owned-nonce'), /policy_not_current/);
    f.state.verifierStale = false; f.state.metadata = undefined; assert.equal((await f.api.verifyIdTokenWithEvidence(token, 'owned-nonce')).evidence, null);
});

test('policy changes during verification are rechecked and payload metadata cannot replace a snapshot', async () => {
    const f = await fixture(); f.state.algorithms = ['ML-DSA-65']; const token = await f.token('ML-DSA-65', 'JWT', { nonce: 'n' });
    f.deps.verification = () => {
        const revision = f.state.revision;
        return { algorithms: ['ML-DSA-65'], keys: async (...args) => { const key = await f.ssoKeys(...args); f.state.revision = 'changed'; return key; },
            assertCurrent(header) { assert.equal(header.kid, 'sso-ML-DSA-65'); if (f.state.revision !== revision) throw Error('policy_not_current'); }, metadata: { revision, policy: 'required' } };
    };
    await assert.rejects(f.api.verifyIdTokenWithEvidence(token, 'n'), /policy_not_current/);
});

test('v1 events and access queries stay Ed-only even during mixed policy, with no PQ-only legacy fallback', async () => {
    const f = await fixture(); f.state.algorithms = ['EdDSA', 'ML-DSA-65']; f.state.algorithm = 'ML-DSA-65';
    await assert.rejects(f.api.signEventToken(events(), 1), /legacy_signature_required/);
    await assert.rejects(f.api.signAccessQuery([crypto.randomUUID()], 1), /legacy_signature_required/);
    const pq = await f.token('ML-DSA-65', 'events+jwt', { events: events() }); const before = f.state.keyCalls;
    await assert.rejects(f.api.verifyEventToken(pq, 1), { code: 'ERR_JOSE_ALG_NOT_ALLOWED' }); assert.equal(f.state.keyCalls, before);
    const ed = await f.token('EdDSA', 'events+jwt', { events: events() }); assert.equal((await f.api.verifyEventToken(ed, 1)).events.length, 1);
    f.state.algorithms = ['ML-DSA-65']; const calls = f.state.keyCalls;
    await assert.rejects(f.api.verifyEventToken(ed, 1), /legacy_signature_required/); assert.equal(f.state.keyCalls, calls);
});

test('reserved unused standard logout helper cannot accept Ed under PQ-only policy', async () => {
    const f = await fixture(), claim = { events: { 'http://schemas.openid.net/event/backchannel-logout': {} } };
    const token = await f.token('EdDSA', 'logout+jwt', claim);
    f.state.algorithms = ['ML-DSA-65']; await assert.rejects(f.api.verifyLogoutToken(token), /legacy_signature_required/); assert.equal(f.state.keyCalls, 0);
    f.state.algorithms = ['EdDSA', 'ML-DSA-65']; await assert.rejects(f.api.verifyLogoutToken(await f.token('ML-DSA-65', 'logout+jwt', claim)), { code: 'ERR_JOSE_ALG_NOT_ALLOWED' });
});

test('v2 events and receipts use both explicit policies and reject stale or replayed completions', async () => {
    const f = await fixture(); f.state.algorithm = 'ML-DSA-65'; f.state.algorithms = ['ML-DSA-65'];
    const request = await f.api.signEventToken(events(), 2), binding = await v2.verifyEventsV2(request, f.rpKeys,
        { issuer: clientId, audience: issuer, algorithms: ['ML-DSA-65'], now: f.state.clock });
    const receipt = await v2.signReceiptV2(binding, f.signer(), 'completed', undefined, f.state.clock);
    assert.equal((await f.api.verifyEventReceipt(Response.json({ receipt_token: receipt }), request)).result, 'completed');
    assert.equal(f.state.headers.at(-1).typ, 'events-receipt+jwt');
    const retry = await f.api.signEventToken(binding.events, 2); await assert.rejects(f.api.verifyEventReceipt(Response.json({ receipt_token: receipt }), retry));
    for (const response of [new Response(null, { status: 204 }), new Response('<html>challenge</html>', { status: 403 })]) await assert.rejects(f.api.verifyEventReceipt(response, request));
    const incoming = await v2.signEventsV2(events(), f.signer(), clientId, f.state.clock), verified = await f.api.verifyEventToken(incoming, 2);
    assert.equal(f.state.headers.at(-1).typ, 'events-v2+jwt');
    const ack = await f.api.signEventReceipt(verified, 'completed');
    assert.equal((await v2.verifyReceiptV2(ack, incoming, f.rpKeys, { issuer: clientId, audience: issuer, algorithms: ['ML-DSA-65'], now: f.state.clock })).result, 'completed');
    f.state.signerStale = true; await assert.rejects(f.api.signEventReceipt(verified, 'completed'), /signer_not_current/);
    f.state.signerStale = false; f.state.verifierStale = true; await assert.rejects(f.api.verifyEventToken(incoming, 2), /policy_not_current/);
    f.state.verifierStale = false; f.state.clock += 131000; await assert.rejects(f.api.signEventReceipt(verified, 'completed'));
});

test('v2 permission query/reply remains request-bound and checked against the current trusted header', async () => {
    const f = await fixture(); f.state.algorithm = 'ML-DSA-65'; f.state.algorithms = ['ML-DSA-65'];
    const subjects = [crypto.randomUUID()], { token } = await f.api.signAccessQuery(subjects, 2);
    const query = await v2.verifyAccessQueryV2(token, f.rpKeys, { issuer: clientId, audience: issuer + v2.ACCESS_V2_PATH, algorithms: ['ML-DSA-65'], now: f.state.clock });
    const snapshot = { client_id: clientId, request_id: query.requestJti, checked_at: new Date(f.state.clock).toISOString(), complete: true,
        authority: null, subjects: subjects.map(sub => ({ sub, account: { status: 'not_found' }, rp: { catalog_synced: false, role_id: null, role_source: 'none', access: 'no_access' }, allowed: false })) };
    const reply = await v2.signAccessReplyV2(query, snapshot, f.signer(), f.state.clock);
    assert.deepEqual(await f.api.verifyAccessReply(reply, token), snapshot); assert.equal(f.state.headers.at(-1).typ, 'backchannel-state-v2+jwt');
    const retry = await f.api.signAccessQuery(subjects, 2); await assert.rejects(f.api.verifyAccessReply(reply, retry.token));
    f.state.verifierStale = true; await assert.rejects(f.api.verifyAccessReply(reply, token), /policy_not_current/);
});

test('activity verdicts use their own trusted purpose and cannot masquerade as event envelopes', async () => {
    const f = await fixture(); f.state.algorithms = ['ML-DSA-65'];
    const verdict = await f.token('ML-DSA-65', 'verdict+jwt', { status: 'invalid' });
    assert.equal((await f.api.verifySsoToken(verdict, 'verdict+jwt')).status, 'invalid'); assert.equal(f.state.verifying.at(-1), 'activity-verdict');
    await assert.rejects(f.api.verifySsoToken(verdict, 'events+jwt'), /legacy_signature_required/);
    await assert.rejects(f.api.verifySsoToken(verdict, 'JWT'), /unsupported_sso_token_type/);
});

test('asynchronous current-policy checks finish before any signed or verified result is returned', async () => {
    const f = await fixture(); f.state.algorithm = 'ML-DSA-65'; f.state.algorithms = ['ML-DSA-65'];
    let entered, release; let reached = new Promise(r => { entered = r; }); let pending = new Promise(r => { release = r; });
    f.deps.selectSigner = () => ({ kid: 'rp-ML-DSA-65', key: f.rp['ML-DSA-65'].privateKey, algorithm: 'ML-DSA-65',
        async assertCurrent() { entered(); await pending; } });
    let settled = false; const sign = f.api.signClientAssertion('/token').then(value => { settled = true; return value; });
    await reached; assert.equal(settled, false); release(); await sign;
    reached = new Promise(r => { entered = r; }); pending = new Promise(r => { release = r; });
    f.deps.verification = () => ({ keys: f.ssoKeys, algorithms: ['ML-DSA-65'], async assertCurrent(header) {
        assert.equal(header.alg, 'ML-DSA-65'); assert.equal(header.kid, 'sso-ML-DSA-65'); entered(); await pending;
    } });
    const token = await f.token('ML-DSA-65', 'JWT', { nonce: 'n' }); settled = false;
    const verify = f.api.verifyIdToken(token, 'n').then(value => { settled = true; return value; });
    await reached; assert.equal(settled, false); release(); await verify;
});

test('ID-token provenance resolves from the verified header after nonce/current checks and rechecks asynchronous metadata freshness', async () => {
    const f = await fixture(); f.state.algorithms = ['ML-DSA-65'];
    const token = await f.token('ML-DSA-65', 'JWT', { nonce: 'n', revision: 'untrusted', policy: 'untrusted' }), order = [];
    f.deps.verification = () => ({ algorithms: ['ML-DSA-65'], keys: f.ssoKeys, metadata: { revision: 'obsolete-static', policy: 'compat' },
        assertCurrent(header) { assert.equal(header.kid, 'sso-ML-DSA-65'); order.push('current'); },
        async metadataFor(header) { assert.equal(header.alg, 'ML-DSA-65'); order.push('metadata'); return { revision: 'fresh-12', policy: 'required' }; } });
    await assert.rejects(f.api.verifyIdTokenWithEvidence(token, 'wrong'), /nonce_mismatch/); assert.deepEqual(order, ['current']); order.length = 0;
    const verified = await f.api.verifyIdTokenWithEvidence(token, 'n');
    assert.equal(verified.evidence.revision, 'fresh-12'); assert.equal(verified.evidence.policy, 'required');
    assert.deepEqual(order, ['current', 'metadata', 'current']);
    let changed = false; f.deps.verification = () => ({ algorithms: ['ML-DSA-65'], keys: f.ssoKeys,
        assertCurrent() { if (changed) throw Error('policy_not_current'); },
        async metadataFor() { changed = true; return { revision: 'stale', policy: 'required' }; } });
    await assert.rejects(f.api.verifyIdTokenWithEvidence(token, 'n'), /policy_not_current/);
});

test('owned ML ID-token profile requires bounded integer time, scalar audience, azp and UUID identity without changing Ed compatibility', async () => {
    const f = await fixture(); f.state.algorithms = ['ML-DSA-65']; const at = Math.floor(f.state.clock / 1000);
    for (const [payload, options] of [
        [{ azp: undefined }, {}], [{ azp: 'other' }, {}], [{ sub: 'not-uuid' }, {}], [{ sid: undefined }, {}],
        [{}, { audience: [clientId] }], [{}, { omitIat: true }], [{}, { omitExp: true }],
        [{}, { iat: at + 11 }], [{}, { iat: at + 0.5 }], [{}, { exp: at + 601 }], [{}, { iat: at - 611, exp: at + 1 }],
    ]) {
        const token = await f.token('ML-DSA-65', 'JWT', { nonce: 'n', ...payload }, options);
        await assert.rejects(f.api.verifyIdTokenWithEvidence(token, 'n'));
    }
    const good = await f.token('ML-DSA-65', 'JWT', { nonce: 'n' }, { exp: at + 600 });
    assert.equal((await f.api.verifyIdTokenWithEvidence(good, 'n')).evidence.algorithm, 'ML-DSA-65');
    f.state.algorithms = ['EdDSA'];
    const legacy = await f.token('EdDSA', 'JWT', { nonce: 'n', sub: 'legacy-sub', sid: undefined, azp: undefined }, { audience: [clientId], omitIat: true });
    assert.equal((await f.api.verifyIdToken(legacy, 'n')).sub, 'legacy-sub');
});
