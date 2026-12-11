'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const v2 = require('../lib/ssoProtocolV2');
const issuer = 'https://issuer.example.invalid', client = 'videosite';
function load(relative, dependencies, globals = {}) {
    const filename = path.join(__dirname, '..', relative), module = { exports: {} };
    const source = fs.readFileSync(filename, 'utf8').replace("import('jose')", "Promise.resolve(require('jose'))");
    vm.runInNewContext('(function(require,module,exports){' + source + '\n})', {
        process: { env: {} }, Buffer, Date, URL, URLSearchParams, AbortSignal, console: { log() {}, warn() {}, error() {} }, ...globals,
    }, { filename })(id => { assert.ok(Object.hasOwn(dependencies, id), 'unexpected dependency ' + id); return dependencies[id]; }, module, module.exports);
    return module.exports;
}
async function fixture(protocol = 2) {
    const jose = await import('jose');
    const rp = await jose.generateKeyPair('EdDSA', { extractable: true }), sso = await jose.generateKeyPair('EdDSA');
    const rpJwk = { ...await jose.exportJWK(rp.privateKey), kid: 'rp-fixture' };
    const ssoKeys = jose.createLocalJWKSet({ keys: [{ ...await jose.exportJWK(sso.publicKey), kid: 'sso-fixture' }] });
    const rpKeys = jose.createLocalJWKSet({ keys: [{ ...await jose.exportJWK(rp.publicKey), kid: 'rp-fixture' }] });
    const calls = []; let handler = async () => { throw Error('unexpected_transport'); };
    const oidc = load('lib/oidc.js', {
        crypto, fs: new Proxy({}, { get() { throw Error('unexpected_keyfile'); } }), path,
        jose: { ...jose, createRemoteJWKSet: () => ssoKeys },
        './ssoCrypto': require('../lib/ssoCrypto'), './ssoSignaturePolicy': require('../lib/ssoSignaturePolicy'),
        '../services/cache/settingsCache': {}, '../services/s2sFetch': { s2sFetch: async (url, options) => { calls.push({ url, options }); return handler(url, options); } },
        '../services/clientSigningKeys': { ClientSigningKeyStore: class { async read() { return { state: { current: rpJwk } }; } }, ClientSigningKeyError: Error },
        '../config/database': { getPool: () => ({}) }, './ssoPublicJwks': require('../lib/ssoPublicJwks'),
        './ssoProtocolPolicy': { BACKCHANNEL_PROTOCOL: protocol }, './ssoProtocolV2': v2, './ssoRoleProtocol': require('../lib/ssoRoleProtocol'),
    }, { process: { env: { SSO_ISSUER: issuer, SSO_INTERNAL: issuer, OIDC_CLIENT_ID: client, DB_HOST: 'fixture', DB_NAME: 'fixture' } } });
    return { jose, oidc, rpKeys, ssoKeys, calls, ssoSigner: { issuer, kid: 'sso-fixture', key: sso.privateKey, algorithm: 'EdDSA' },
        transport(next) { handler = next; } };
}
const event = () => ({ id: crypto.randomUUID(), type: 'roles.sync', payload: { catalog_epoch: crypto.randomUUID(), catalog_revision: '1', roles: [], default_role: null } });

test('shared public vectors verify in both event directions, access replies and ECMAScript canonical key order', async () => {
    const jose = await import('jose'), vectors = require('./fixtures/sso-protocol-v2.json');
    const ssoKeys = jose.createLocalJWKSet(vectors.ssoJwks), rpKeys = jose.createLocalJWKSet(vectors.rpJwks);
    const ssoToRp = { issuer: vectors.issuer, audience: vectors.client, now: vectors.now, algorithms: ['EdDSA'] };
    const rpToSso = { issuer: vectors.client, audience: vectors.issuer, now: vectors.now, algorithms: ['EdDSA'] };
    assert.deepEqual((await v2.verifyEventsV2(vectors.eventToken, ssoKeys, ssoToRp)).events, vectors.events);
    assert.equal((await v2.verifyReceiptV2(vectors.receipt, vectors.eventToken, rpKeys, rpToSso)).result, 'completed');
    assert.deepEqual((await v2.verifyEventsV2(vectors.catalogToken, rpKeys, rpToSso)).events, vectors.catalog);
    assert.equal((await v2.verifyReceiptV2(vectors.catalogReceipt, vectors.catalogToken, ssoKeys, ssoToRp)).result, 'completed');
    const query = await v2.verifyAccessQueryV2(vectors.query, rpKeys, { ...rpToSso, audience: vectors.issuer + v2.ACCESS_V2_PATH });
    assert.deepEqual(query.subjects, vectors.snapshot.subjects.map(row => row.sub));
    assert.deepEqual(await v2.verifyAccessReplyV2(vectors.reply, vectors.query, ssoKeys, ssoToRp), vectors.snapshot);
    for (const value of vectors.canonical) assert.equal(v2.canonicalJson(value.input), value.expected);
});

test('actual Video v2 request/receipt adapters bind exact attempt and stable events; bare204 is never success', async () => {
    const f = await fixture(), events = [event()];
    const request = await f.oidc.signEventToken(events);
    const binding = await v2.verifyEventsV2(request, f.rpKeys, { issuer: client, audience: issuer, algorithms: ['EdDSA'] });
    const receipt = await v2.signReceiptV2(binding, f.ssoSigner, 'completed');
    const response = () => Response.json({ receipt_token: receipt });
    assert.deepEqual(await f.oidc.verifyEventReceipt(response(), request), { result: 'completed' });
    const retry = await f.oidc.signEventToken(events);
    await assert.rejects(f.oidc.verifyEventReceipt(response(), retry));
    for (const result of [new Response(null, { status: 204 }), Response.json({ ok: true }), new Response('<html>challenge</html>', { status: 403 })]) {
        await assert.rejects(f.oidc.verifyEventReceipt(result, request));
    }
    const rejected = await v2.signReceiptV2(binding, f.ssoSigner, 'rejected', 'unsupported_event');
    assert.deepEqual(await f.oidc.verifyEventReceipt(Response.json({ receipt_token: rejected }), request), { result: 'rejected', errorCode: 'unsupported_event' });
});

test('the configured receiver floor accepts only its exact event version', async () => {
    const f = await fixture(), envelope = [{ id: crypto.randomUUID(), type: 'roles.sync_request', payload: {} }];
    const token = await v2.signEventsV2(envelope, f.ssoSigner, client);
    assert.equal((await f.oidc.verifyEventToken(token)).requestHash, v2.sha256(token));
    const legacy = await new f.jose.SignJWT({ events: envelope }).setProtectedHeader({ alg: 'EdDSA', typ: 'events+jwt', kid: 'sso-fixture' })
        .setIssuer(issuer).setAudience(client).setIssuedAt().setExpirationTime('120s').sign(f.ssoSigner.key);
    await assert.rejects(f.oidc.verifyEventToken(legacy));
    await assert.rejects(f.oidc.verifyEventToken(token, 1));
    assert.equal((await f.oidc.verifyEventToken(legacy, 1)).events.length, 1);
});

test('v2 access state is signed POST body and ignores attacker-supplied authority headers', async () => {
    const f = await fixture(), sub = crypto.randomUUID(), epoch = crypto.randomUUID();
    f.transport(async (url, options) => {
        assert.equal(url, issuer + v2.ACCESS_V2_PATH); assert.equal(options.method, 'POST');
        assert.equal(options.redirect, 'manual');
        assert.equal(options.headers.authorization, undefined); assert.equal(options.headers['content-type'], 'application/jwt');
        const query = await v2.verifyAccessQueryV2(options.body, f.rpKeys, { issuer: client, audience: issuer + v2.ACCESS_V2_PATH, algorithms: ['EdDSA'] });
        const snapshot = { client_id: client, request_id: query.requestJti, checked_at: new Date().toISOString(), complete: true,
            authority: { epoch, revision: '17' }, subjects: [{ sub, account: { status: 'active' },
                rp: { catalog_synced: true, role_id: 2, role_source: 'org', access: 'allowed' }, allowed: true }] };
        const reply = await v2.signAccessReplyV2(query, snapshot, f.ssoSigner);
        return new Response(reply, { headers: { 'content-type': 'application/jwt',
            'X-DreamSSO-Authority-Epoch': crypto.randomUUID(), 'X-DreamSSO-Authority-Revision': '999999' } });
    });
    const state = await f.oidc.fetchAccessState(sub);
    assert.equal(state.allowed, true); assert.equal(state.version.epoch, epoch); assert.equal(state.version.revision, '17');
    assert.equal(f.calls.length, 1);
    f.transport(async () => new Response(null, { status: 204 }));
    await assert.rejects(f.oidc.fetchAccessState(sub)); assert.equal(f.calls.length, 2);
    assert.ok(f.calls.every(call => call.options.method === 'POST'));
});

test('receiver signs success only after effects finish, returns signed immutable rejection and retries transient failures', async t => {
    const f = await fixture(), envelope = [{ id: crypto.randomUUID(), type: 'roles.sync_request', payload: {} }];
    const token = await v2.signEventsV2(envelope, f.ssoSigner, client), binding = await f.oidc.verifyEventToken(token);
    const { EventRejected } = require('../services/ssoEventInboxV2');
    let route, release, entered, failure = null, signCount = 0;
    const reached = new Promise(resolve => { entered = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    const oidc = { backchannelProtocol: () => 2, verifyEventToken: async () => binding,
        signEventReceipt: async (...args) => { signCount++; return f.oidc.signEventReceipt(...args); } };
    load('routes/backchannel.js', { express: { Router: () => ({ post: (_path, _parser, fn) => { route = fn; } }) },
        '../lib/oidc': oidc, '../config/session': {}, '../services/redis': {}, '../services/ssoEvents': {},
        '../lib/ssoRoleProtocol': require('../lib/ssoRoleProtocol'), '../middleware/ssoEventBody': { eventFormParser: () => () => {}, readEventToken: () => token },
        '../services/ssoEventInboxV2': { EventRejected, productionInbox: () => ({ async process() { entered(); await pending; if (failure) throw failure; } }) },
    });
    const call = () => {
        const response = { statusCode: 200, set() {}, status(value) { this.statusCode = value; return this; }, json(body) { this.body = body; return this; } };
        return route({ body: { event_token: token }, is: () => true }, response).then(() => response);
    };
    const first = call(); await reached; assert.equal(signCount, 0); release();
    const good = await first; assert.equal(good.statusCode, 200);
    assert.equal((await v2.verifyReceiptV2(good.body.receipt_token, token, f.rpKeys, { issuer: client, audience: issuer, algorithms: ['EdDSA'] })).result, 'completed');
    failure = Error('unknown_commit'); const transient = await call(); assert.equal(transient.statusCode, 503); assert.equal(signCount, 1);
    failure = new EventRejected('event_conflict'); const rejected = await call(); assert.equal(rejected.statusCode, 200);
    const receipt = await v2.verifyReceiptV2(rejected.body.receipt_token, token, f.rpKeys, { issuer: client, audience: issuer, algorithms: ['EdDSA'] });
    assert.equal(receipt.result, 'rejected'); assert.equal(receipt.errorCode, 'event_conflict');
    failure = null;
    const late = Date.now() + 131000; t.mock.method(Date, 'now', () => late);
    const expired = await call(); assert.equal(expired.statusCode, 503);
    assert.equal(expired.body.error, 'receipt_unavailable'); assert.equal(expired.body.receipt_token, undefined);
});

test('outbox and installer never settle v2 from unsigned status and retain signed rejection reason', async () => {
    const f = await fixture(), item = event(), finished = [];
    let mode = 'unsigned', emitted = false;
    const store = { snapshot: async () => item, importLegacy: async () => {}, claim: async () => emitted ? null : (emitted = true, { token: 'lease', event: item, attempts: 0 }),
        finish: async (...args) => { finished.push(args); return true; } };
    const transport = async (_url, options) => {
        assert.equal(options.redirect, 'manual');
        if (mode === 'unsigned') return new Response(null, { status: 204 });
        const token = options.body.get('event_token');
        const request = await v2.verifyEventsV2(token, f.rpKeys, { issuer: client, audience: issuer, algorithms: ['EdDSA'] });
        return Response.json({ receipt_token: await v2.signReceiptV2(request, f.ssoSigner, mode === 'success' ? 'completed' : 'rejected', mode === 'success' ? undefined : 'invalid_event') });
    };
    const sender = load('services/ssoEvents.js', {
        '../lib/backgroundTasks': { stopping: false, run: work => Promise.resolve().then(work), track: value => value },
        '../lib/oidc': f.oidc, './s2sFetch': { s2sFetch: transport }, './redis': { getClient: () => ({}) },
        '../config/database': { getPool: () => ({}) }, './ssoCatalogStore': { createCatalogStore: () => store },
        '../lib/ssoRoleProtocol': require('../lib/ssoRoleProtocol'),
        '../lib/ssoProtocolV2': v2,
    });
    await sender.drain(); assert.equal(finished.at(-1)[1], false); assert.equal(finished.at(-1)[2].permanent, false);
    mode = 'rejected'; emitted = false; await sender.drain();
    assert.equal(finished.at(-1)[1], false); assert.equal(finished.at(-1)[2].errorCode, 'peer_rejected_invalid_event');
    mode = 'success'; emitted = false; await sender.drain(); assert.equal(finished.at(-1)[1], true);
    let settle = true, settled = 0;
    const installer = load('services/installVerify.js', { '../lib/oidc': f.oidc, '../lib/ssoProtocolV2': v2, './s2sFetch': { s2sFetch: transport },
        './ssoEvents': { reportRoles: async () => item, settlePublishedRoles: async acknowledged => { settled++; assert.deepEqual(acknowledged, item); return settle; } } });
    mode = 'unsigned'; assert.equal((await installer.verifyAndPublish()).reason, 'receipt_unavailable');
    mode = 'success'; assert.equal((await installer.verifyAndPublish()).ok, true);
    assert.equal(settled, 1); settle = false; assert.equal((await installer.verifyAndPublish()).reason, 'catalog_settlement_pending');
    mode = 'rejected'; assert.equal((await installer.verifyAndPublish()).reason, 'peer_rejected_invalid_event');
});

test('only local v2 encoding failures are permanent; key failures and receipt failures still retry', async () => {
    const finished = []; let signError, receiptError;
    const sender = load('services/ssoEvents.js', {
        '../lib/backgroundTasks': { stopping: false, run: work => Promise.resolve().then(work) },
        '../lib/oidc': { backchannelProtocol: () => 2, signEventToken: async () => { if (signError) throw signError; return 'signed'; },
            ssoEventsUrl: () => 'https://example.invalid', verifyEventReceipt: async () => { throw receiptError; } },
        './s2sFetch': { s2sFetch: async () => ({}) }, './redis': { getClient: () => ({}) }, '../config/database': { getPool: () => ({}) },
        './ssoCatalogStore': { createCatalogStore: () => ({ snapshot: async () => {}, importLegacy: async () => {}, claim: async () => ({ event: event() }),
            finish: async (_job, _ok, outcome) => { finished.push(outcome); return true; } }) },
        '../lib/ssoRoleProtocol': require('../lib/ssoRoleProtocol'), '../lib/ssoProtocolV2': v2,
    });
    for (const code of ['payload_bounds', 'invalid_json', 'invalid_events', 'invalid_token']) {
        signError = new v2.ProtocolV2Error(code); await sender.drain();
        assert.equal(finished.at(-1).permanent, true);
    }
    signError = Error('key_unavailable'); await sender.drain(); assert.equal(finished.at(-1).permanent, false);
    signError = null; receiptError = new v2.ProtocolV2Error('invalid_token'); await sender.drain(); assert.equal(finished.at(-1).permanent, false);
});

test('domain prevalidation rejects coerced logout UUIDs and too-deep role payloads before any effects', () => {
    const { validateEvents } = require('../services/ssoEventInboxV2'), sub = crypto.randomUUID();
    assert.throws(() => validateEvents([{ id: crypto.randomUUID(), type: 'logout', payload: { sub: [sub], sid: crypto.randomUUID() } }]), { code: 'invalid_event' });
    let nested = {}; for (let n = 0; n < 24; n++) nested = { nested };
    assert.throws(() => validateEvents([{ id: crypto.randomUUID(), type: 'account.roles_change', payload: { sub, role_id: 2, extra: nested } }]), { code: 'invalid_event' });
    for (const site_name of [null, '', ' ', 17, 'A'.repeat(200)]) assert.doesNotThrow(() => validateEvents([{ id: crypto.randomUUID(), type: 'org.settings', payload: { site_name } }]));
});

test('missing or damaged stored identity is unavailable, not proof for a permanent signed conflict', async () => {
    const { createEventInboxV2, EventRejected } = require('../services/ssoEventInboxV2');
    for (const row of [undefined, { payload_digest: null }, { payload_digest: 'damaged' }]) {
        let staged = 0, commits = 0;
        const db = { query: async () => {}, beginTransaction: async () => {}, commit: async () => { commits++; }, rollback: async () => {}, release() {},
            execute: async sql => sql.startsWith('INSERT') ? [{ affectedRows: 0 }] : [[...(row ? [row] : [])]] };
        const inbox = createEventInboxV2({ pool: { getConnection: async () => db }, stage: async () => { staged++; return {}; }, effects: async () => {} });
        await assert.rejects(inbox.process({ issuer, audience: client, events: [{ id: crypto.randomUUID(), type: 'roles.sync_request', payload: {} }] }),
            error => !(error instanceof EventRejected) && error.message === 'event_receipt_unavailable');
        assert.equal(staged, 0); assert.equal(commits, 0);
    }
});

test('v2 strict cache cleanup requires every MULTI command result, not merely a resolved exec promise', async () => {
    let result = [];
    const tx = { del() { return this; }, srem() { return this; }, exec: async () => result };
    const cache = load('services/cache/sessionCache.js', { '../redis': { getClient: () => ({ multi: () => tx, smembers: async () => ['local'] }) } });
    await assert.rejects(cache.deleteSession('local', 'user', { strict: true }), /cleanup_failed/);
    result = [[null, 1], [null, 1], [null, 1]]; await cache.deleteSession('local', 'user', { strict: true });
    await assert.rejects(cache.deleteAllForUser('user', { strict: true }), /cleanup_failed/);
    result = Array.from({ length: 5 }, () => [null, 1]); await cache.deleteAllForUser('user', { strict: true });
});
