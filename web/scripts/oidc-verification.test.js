'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ISSUER = 'https://issuer.example.invalid', CLIENT = 'videosite';
const SUB = '00000000-0000-4000-8000-000000000001';
const SID = '00000000-0000-4000-8000-000000000002';
async function fixture({ customFetchKind = 'symbol' } = {}) {
    const jose = await import('jose');
    const keys = {}, publicKeys = [];
    for (const alg of ['EdDSA', 'ES256', 'RS256']) {
        keys[alg] = await jose.generateKeyPair(alg, { extractable: true });
        publicKeys.push({ ...await jose.exportJWK(keys[alg].publicKey), alg, kid: alg });
    }
    let resolverCreations = 0; const settings = new Map();
    const dependencies = {
        crypto, fs: new Proxy({}, { get() { throw Error('unexpected_file_access'); } }), path,
        jose: { ...jose, customFetch: customFetchKind === 'symbol' ? jose.customFetch : customFetchKind === 'missing' ? undefined : 'wrong-version-hook', createRemoteJWKSet(url, options) {
            resolverCreations++;
            assert.equal(url.href, ISSUER + '/jwks');
            assert.equal(options[jose.customFetch], dependencies['./ssoPublicJwks'].fetchSsoPublicJwks);
            return jose.createLocalJWKSet({ keys: publicKeys });
        } },
        './ssoPublicJwks': require('../lib/ssoPublicJwks'),
        './ssoProtocolPolicy': { BACKCHANNEL_PROTOCOL: 1 },
        './ssoCrypto': require('../lib/ssoCrypto'), './ssoSignaturePolicy': require('../lib/ssoSignaturePolicy'), './pqApplicationAdapter': require('../lib/pqApplicationAdapter'),
        '../services/cache/settingsCache': { getSetting: async key => settings.get(key) ?? null },
        '../services/s2sFetch': { s2sFetch: async () => { throw Error('unexpected_network'); } },
        '../services/clientSigningKeys': {},
    };
    const file = path.join(__dirname, '..', 'lib/oidc.js'), module = { exports: {} };
    const source = fs.readFileSync(file, 'utf8').replace("import('jose')", "Promise.resolve(require('jose'))");
    vm.runInNewContext('(function(require,module,exports){\n' + source + '\n})', {
        process: { env: { SSO_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT, OIDC_POST_LOGOUT_REDIRECT: 'https://video.example.invalid/', OIDC_REDIRECT_URI: 'https://video.example.invalid/auth/callback' } },
        __dirname: '/fixture', URL, URLSearchParams, Date, Buffer, console,
    }, { filename: file })(id => { assert.ok(Object.hasOwn(dependencies, id), id); return dependencies[id]; }, module, module.exports);
    const now = Math.floor(Date.now() / 1000);
    async function sign(typ, payload = {}, alg = 'EdDSA') {
        return new jose.SignJWT({ sub: SUB, sid: SID, ...payload })
            .setProtectedHeader({ alg, kid: alg, ...(typ === undefined ? {} : { typ }) })
            .setIssuer(ISSUER).setAudience(CLIENT).setIssuedAt(now).setExpirationTime(now + 120)
            .sign(keys[alg].privateKey);
    }
    return { oidc: module.exports, sign, settings, get resolverCreations() { return resolverCreations; } };
}

test('ID verifier accepts the current sender JWT type and binds a nonempty expected nonce', async () => {
    const { oidc, sign } = await fixture();
    const token = await sign('JWT', { nonce: 'expected', profile_padding: 'x'.repeat(16000) });
    assert.equal((await oidc.verifyIdToken(token, 'expected')).sub, SUB);
    await assert.rejects(oidc.verifyIdToken(token, 'different'), /nonce_mismatch/);
    for (const nonce of [undefined, null, '']) await assert.rejects(oidc.verifyIdToken(token, nonce), /nonce_mismatch/);
    await assert.rejects(oidc.verifyIdToken(await sign('JWT'), 'expected'), /nonce_mismatch/);
    for (const typ of [undefined, 'at+jwt', 'events+jwt', 'verdict+jwt', 'logout+jwt']) {
        await assert.rejects(oidc.verifyIdToken(await sign(typ, { nonce: 'expected' }), 'expected'));
    }
});

test('valid signatures using other key algorithms are refused for every server token purpose', async () => {
    const { oidc, sign } = await fixture();
    const event = { 'http://schemas.openid.net/event/backchannel-logout': {} };
    for (const alg of ['ES256', 'RS256']) {
        await assert.rejects(oidc.verifyIdToken(await sign('JWT', { nonce: 'n' }, alg), 'n'), { code: 'ERR_JOSE_ALG_NOT_ALLOWED' });
        await assert.rejects(oidc.verifyLogoutToken(await sign('logout+jwt', { events: event }, alg)), { code: 'ERR_JOSE_ALG_NOT_ALLOWED' });
        for (const typ of ['events+jwt', 'verdict+jwt']) {
            await assert.rejects(oidc.verifySsoToken(await sign(typ, {}, alg), typ), { code: 'ERR_JOSE_ALG_NOT_ALLOWED' });
        }
    }
});

test('events and activity verdicts cannot substitute for one another or remove purpose checks', async () => {
    const { oidc, sign } = await fixture();
    const events = await sign('events+jwt', { events: [] }), verdict = await sign('verdict+jwt', { status: 'invalid' });
    assert.equal((await oidc.verifyEventToken(events)).sub, SUB);
    assert.equal((await oidc.verifySsoToken(verdict, 'verdict+jwt')).status, 'invalid');
    await assert.rejects(oidc.verifyEventToken(verdict));
    await assert.rejects(oidc.verifySsoToken(events, 'verdict+jwt'));
    for (const typ of [undefined, '', 'JWT', 'at+jwt', 'logout+jwt']) {
        await assert.rejects(oidc.verifySsoToken(events, typ), /unsupported_sso_token_type/);
    }
});

test('dormant standard logout helper requires its own type and preserves logout claim checks', async () => {
    const { oidc, sign } = await fixture();
    const events = { 'http://schemas.openid.net/event/backchannel-logout': {} };
    assert.equal((await oidc.verifyLogoutToken(await sign('logout+jwt', { events }))).sid, SID);
    for (const typ of [undefined, 'JWT', 'events+jwt', 'verdict+jwt']) {
        await assert.rejects(oidc.verifyLogoutToken(await sign(typ, { events })));
    }
    await assert.rejects(oidc.verifyLogoutToken(await sign('logout+jwt', { events, nonce: 'forbidden' })), /nonce_present/);
    await assert.rejects(oidc.verifyLogoutToken(await sign('logout+jwt')), /not_a_logout_token/);
    await assert.rejects(oidc.verifyLogoutToken(await sign('logout+jwt', { events, sub: undefined, sid: undefined })), /missing_sid_or_sub/);
});

test('logout URL contains only bounded RP routing fields, even if an old caller supplies a token', async () => {
    const { oidc } = await fixture();
    const url = new URL(oidc.endSessionUrl('legacy.' + 'x'.repeat(16000)));
    assert.equal(url.origin, ISSUER); assert.equal(url.pathname, '/logout');
    assert.equal(url.searchParams.get('client_id'), CLIENT);
    assert.equal(url.searchParams.has('id_token_hint'), false);
    assert.ok(url.href.length < 200);
});

test('incompatible jose customFetch hook fails closed before constructing a default resolver', async () => {
    for (const customFetchKind of ['missing', 'string']) {
        const f = await fixture({ customFetchKind });
        await assert.rejects(f.oidc.verifyIdToken(await f.sign('JWT', { nonce: 'n' }), 'n'), { code: 'sso_jwks_transport_unavailable' });
        assert.equal(f.resolverCreations, 0);
    }
});

test('actual OIDC composition seals PQ trust, reads PQ key status and disables legacy initialization', async () => {
    const f = await fixture(), jose = await import('jose'), pair = await jose.generateKeyPair('ML-DSA-65'), calls = [];
    const runtime = { issuer: CLIENT, signer: async (peer, purpose) => { calls.push({ peer, purpose }); return { kind: 'pq', algorithm: 'ML-DSA-65', kid: 'pq', key: pair.privateKey, assertCurrent() {} }; },
        keyStatus: async () => ({ profile: 'pq', revision: '2', keys: [{ kid: 'pq', status: 'active' }], rotation: null }),
        verification: async () => { throw Error('not_used'); } };
    const expected = { issuer: CLIENT, peer: ISSUER, origin: 'https://video.example.invalid' };
    f.oidc.installPqRuntime(runtime, expected); await f.oidc.loadConfig({ strict: true });
    assert.equal(jose.decodeProtectedHeader(await f.oidc.signClientAssertion('/token')).alg, 'ML-DSA-65');
    assert.deepEqual(calls[0], { peer: ISSUER, purpose: 'client-assertion' });
    assert.throws(() => f.oidc.installPqRuntime(runtime, expected), /pqc_identity_mismatch/);
    await assert.rejects(f.oidc.rotateClientKey(), /pqc_operation_invalid/);
    assert.equal((await f.oidc.clientKeyInfo()).profile, 'pq');
    await assert.rejects(f.oidc.ensureClientKey(), /pqc_operator_control_required/);
    for (const [key, value] of [['sso_issuer', 'https://other.invalid'], ['sso_client_id', 'other'], ['site_hostname', 'other.invalid']]) {
        f.settings.set(key, value); await assert.rejects(f.oidc.loadConfig({ strict: true }), /sso_config_unavailable/); f.settings.delete(key);
        await f.oidc.signClientAssertion('/token'); assert.equal(calls.at(-1).peer, ISSUER);
    }
    assert.equal(f.resolverCreations, 0, 'PQ-only signing never opens the legacy resolver or private-key source');
});
