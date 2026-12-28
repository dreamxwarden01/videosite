'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { createOidcFlowStore, OidcFlowUnavailable, TTL_MS } = require('../services/oidcFlowStore');
const { createPqApplicationAdapter } = require('../lib/pqApplicationAdapter');
const enabled = process.env.VS_SSO_ISOLATED_TEST === '1';
const flow = () => ({ verifier: crypto.randomBytes(32).toString('base64url'), state: crypto.randomBytes(16).toString('base64url'), nonce: crypto.randomBytes(16).toString('base64url'), returnTo: '/courses?draft=kept' });
const key = token => 'oidc:flow:{' + crypto.createHash('sha256').update(token).digest('hex') + '}';
test('real Redis opaque OIDC flows resist cookie replay and consume atomically', { skip: !enabled }, async t => {
 const address = new URL(process.env.VS_TEST_REDIS_URI || 'invalid:');
 if (address.hostname !== '127.0.0.1' || address.protocol !== 'redis:') throw Error('Use owned loopback Redis fixture.');
 const Redis = require('ioredis'), redis = new Redis(address.toString(), { keyPrefix: 'oidc-flow-fixture:' + crypto.randomUUID() + ':', maxRetriesPerRequest: 1 });
 const store = createOidcFlowStore({ getRedis: () => redis });
 try {
  await redis.ping();
  await t.test('normal, wrong-state, concurrent duplicate and expiry preserve the one-time boundary', async () => {
   const value = flow(), opaque = await store.saveFlow(value); assert.match(opaque, /^[A-Za-z0-9_-]{43}$/);
   assert.equal(opaque.includes(value.nonce), false); const ttl = await redis.pttl(key(opaque)); assert.ok(ttl > 0 && ttl <= TTL_MS);
   assert.equal(await store.consumeFlow(opaque, crypto.randomBytes(16).toString('base64url')), null); assert.equal(await redis.exists(key(opaque)), 1);
   const results = await Promise.all(Array.from({ length: 8 }, () => store.consumeFlow(opaque, value.state)));
   assert.equal(results.filter(Boolean).length, 1); assert.ok(results.find(Boolean).nonce === value.nonce); assert.equal(await store.consumeFlow(opaque, value.state), null);
   const expired = flow(), id = await store.saveFlow(expired); await redis.pexpire(key(id), 1); await new Promise(resolve => setTimeout(resolve, 5));
   assert.equal(await store.consumeFlow(id, expired.state), null);
  });
  await t.test('server-side step-up binding round-trips without entering the cookie', async () => {
   const value = { ...flow(), purpose: 'stepup', required: ['passkey'], sessionId: crypto.randomBytes(64).toString('base64url'), subjectId: crypto.randomUUID().replaceAll('-', ''), ssoSid: crypto.randomUUID(), startedAt: Date.now() };
   const opaque = await store.saveFlow(value), received = await store.consumeFlow(opaque, value.state);
   assert.ok(['sessionId', 'subjectId', 'ssoSid', 'startedAt', 'nonce', 'verifier'].every(name => received[name] === value[name]));
   assert.deepEqual(received.required, ['passkey']); assert.equal(received.purpose, 'stepup'); assert.equal(opaque.includes(value.subjectId), false);
  });
  await t.test('repeated Redis transport attempt recovers its own receipt without enabling a second HTTP consume', async () => {
   const value = flow(), opaque = await store.saveFlow(value); let repeated = 0;
   const replaying = createOidcFlowStore({ getRedis: () => ({ eval: async (...args) => { await redis.eval(...args); repeated++; return redis.eval(...args); } }) });
   const received = await replaying.consumeFlow(opaque, value.state); assert.ok(received && received.nonce === value.nonce); assert.equal(repeated, 1);
   assert.equal(await store.consumeFlow(opaque, value.state), null); assert.ok(await redis.pttl(key(opaque) + ':consumed') <= TTL_MS);
  });
  await t.test('wrong state does not consume; corrupt or unavailable storage is a fixed retryable error', async () => {
   const value = flow(), opaque = await store.saveFlow(value);
   await redis.set(key(opaque), 'not-json', 'PX', TTL_MS); await assert.rejects(store.consumeFlow(opaque, value.state), error => error instanceof OidcFlowUnavailable);
   assert.equal(await redis.exists(key(opaque)), 1);
   const failing = createOidcFlowStore({ getRedis: () => ({ eval: async () => { throw Error('private-connection-detail'); } }) });
   await assert.rejects(failing.saveFlow(flow()), error => error.code === 'oidc_flow_unavailable' && !error.message.includes('private-connection-detail'));
   await assert.rejects(failing.consumeFlow(opaque, value.state), error => error.code === 'oidc_flow_unavailable');
   assert.equal(await store.consumeFlow(JSON.stringify(value), value.state), null);
  });
  await t.test('actual valid captured ML token plus edited cookie cannot replace the server nonce or create a session', async () => {
   const jose = await import('jose'), { runtimePair } = await import('./fixtures/pqc/runtime-fixtures.js'), pair = await runtimePair(); pair.clock.value.wallTimeMs = Date.now();
   const cryptoApi = createPqApplicationAdapter({ runtime: pair.b.runtime, context: () => ({ issuer: pair.a.issuer, clientId: pair.b.issuer }), legacySigner: async () => { throw Error('not_used'); }, legacyKeys: async () => { throw Error('not_used'); } });
   const routes = new Map(), jar = {}, created = []; let lastFlow, returnedToken, exchanges = 0, unavailable = false;
   const capturedNonce = crypto.randomBytes(16).toString('base64url');
   async function signed(nonce) { const now = Math.floor(Date.now() / 1000); return new jose.SignJWT({ sub: crypto.randomUUID(), sid: crypto.randomUUID(), azp: pair.b.issuer, nonce, sess_persistent: false, sess_exp: now + 3600 })
    .setProtectedHeader({ alg: 'ML-DSA-65', kid: pair.a.keys.operationalPublic.kid, typ: 'JWT' }).setIssuer(pair.a.issuer).setAudience(pair.b.issuer).setIssuedAt(now).setExpirationTime(now + 120).sign(pair.a.keys.operational.privateKey); }
   const captured = await signed(capturedNonce); assert.equal((await cryptoApi.verifyIdTokenWithEvidence(captured, capturedNonce)).evidence.algorithm, 'ML-DSA-65');
   const dependencies = {
    express: { Router: () => ({ get: (name, fn) => routes.set(name, fn), post() {} }) },
    '../lib/oidc': { beginFlow() { lastFlow = flow(); return { ...lastFlow, challenge: 'synthetic-challenge' }; }, authorizeUrl: () => 'https://sso.example.invalid/authorize', exchangeCode: async () => { exchanges++; return { id_token: returnedToken }; }, verifyIdTokenWithEvidence: cryptoApi.verifyIdTokenWithEvidence },
    '../services/oidcFlowStore': { saveFlow: value => store.saveFlow(value), consumeFlow: (opaque, state) => { if (unavailable) throw new OidcFlowUnavailable(); return store.consumeFlow(opaque, state); } },
    '../services/sessionSignature': { checkSessionSignature: async () => true }, '../lib/sessionSignaturePolicy': require('../lib/sessionSignaturePolicy'),
    '../config/session': { createSession: async (...args) => { created.push(args); return 'new-local-session'; }, deleteSessionsBySsoSid: async () => {}, getSessionMaxDays: async () => 3, deleteSession: async () => {} },
    '../middleware/stepup': {}, '../middleware/auth': { SESSION_COOKIE: 'sid', getClientIp: () => '127.0.0.1' },
    '../services/userService': { findOrCreateBySub: async claims => ({ user_id: claims.sub.replaceAll('-', ''), sso_avatar: null }), recordSignIn: async () => {} },
    '../services/ssoRoleAuthority': { service: () => ({ applyLogin: async () => ({ role_id: 2, session_generation: '0' }), read: async () => ({ blocked: false, effects_pending: false, session_generation: '0' }) }) },
    '../lib/ssoRoleProtocol': require('../lib/ssoRoleProtocol'),
   };
   const file = path.join(__dirname, '../routes/auth.js'), module = { exports: {} };
   vm.runInNewContext('(function(require,module,exports){' + fs.readFileSync(file, 'utf8') + '\n})', { Date, process: { env: {} }, console: { error() {}, warn() {} } }, { filename: file })(id => { assert.ok(Object.hasOwn(dependencies, id)); return dependencies[id]; }, module, module.exports);
   async function request(route, query = {}) {
    const changed = [], cleared = [], response = { locals: { user: null }, statusCode: 200, status(code) { this.statusCode = code; return this; }, setHeader() {}, json(value) { this.body = value; return this; }, redirect(value) { this.location = value; return this; },
     cookie(name, value, options) { jar[name] = value; changed.push({ name, value, options }); }, clearCookie(name) { delete jar[name]; cleared.push(name); } };
    await routes.get(route)({ cookies: { ...jar }, query, headers: {} }, response); return { ...response, changed, cleared };
   }
   try {
    const started = await request('/auth/login', { returnTo: '/course/fixture' }), cookie = started.changed[0], originalOpaque = cookie.value;
    assert.match(originalOpaque, /^[A-Za-z0-9_-]{43}$/); assert.equal(cookie.options.httpOnly, true); assert.equal(cookie.options.secure, true); assert.equal(cookie.options.sameSite, 'lax');
    jar[cookie.name] = JSON.stringify({ ...lastFlow, nonce: capturedNonce }); returnedToken = captured;
    const edited = await request('/auth/callback', { state: lastFlow.state, code: 'synthetic-code' }); assert.match(edited.location, /bad_state$/); assert.equal(exchanges, 0); assert.equal(created.length, 0);
    jar[cookie.name] = originalOpaque; const replay = await request('/auth/callback', { state: lastFlow.state, code: 'synthetic-code' });
    assert.match(replay.location, /nonce_mismatch$/); assert.equal(exchanges, 1); assert.equal(created.length, 0);
    const current = await request('/auth/login'); returnedToken = await signed(lastFlow.nonce); const state = lastFlow.state;
    unavailable = true; const failed = await request('/auth/callback', { state, code: 'synthetic-code' }); assert.equal(failed.statusCode, 503); assert.equal(failed.cleared.length, 0); assert.equal(exchanges, 1);
    unavailable = false; const ok = await request('/auth/callback', { state, code: 'synthetic-code' }); assert.equal(ok.location, '/'); assert.equal(created.length, 1); assert.equal(exchanges, 2); assert.equal(created[0][6].algorithm, 'ML-DSA-65');
    const duplicate = await request('/auth/callback', { state, code: 'synthetic-code' }); assert.match(duplicate.location, /bad_state$/); assert.equal(exchanges, 2); assert.equal(created.length, 1);
   } finally { await pair.close(); }
  });
 } finally { await redis.quit(); }
});
