'use strict';
// Exercise the complete production auth router with synthetic session/authority
// dependencies. No server boot, external request, token store or key file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const roleProtocol = require('../lib/ssoRoleProtocol');

const SUB = '00000000-0000-4000-8000-000000000001';
const SID = '00000000-0000-4000-8000-000000000002';
const TOKEN = 'synthetic.' + 'x'.repeat(16000) + '.signature';
function fixture({ persistent = false, secure = true } = {}) {
    const routes = new Map(), deleted = [], created = [], logs = [], jar = { oidc_idt: TOKEN };
    const user = { user_id: SUB.replaceAll('-', ''), sso_avatar: null };
    const claims = { sub: SUB, sid: SID, sess_persistent: persistent, sess_exp: Math.floor(Date.now() / 1000) + 3600 };
    const authority = { role_id: 'member', session_generation: '7', blocked: false, effects_pending: false };
    let current = null, sequence = 0, verified = 0, verifyFailure = false;
    const dependencies = {
        express: { Router: () => ({
            get: (route, handler) => routes.set('GET ' + route, handler),
            post: (route, handler) => routes.set('POST ' + route, handler),
        }) },
        '../lib/oidc': {
            beginFlow: () => ({ verifier: 'synthetic-verifier', challenge: 'synthetic-challenge', state: 'flowstate' + (++sequence), nonce: 'synthetic-nonce' }),
            authorizeUrl: input => {
                assert.equal(input.extra?.id_token_hint, undefined);
                return 'https://issuer.example.invalid/authorize?state=' + input.state;
            },
            exchangeCode: async (code, verifier) => {
                assert.equal(code, 'synthetic-code'); assert.equal(verifier, 'synthetic-verifier'); return { id_token: TOKEN };
            },
            verifyIdToken: async (token, nonce) => {
                assert.equal(token, TOKEN); assert.equal(nonce, 'synthetic-nonce'); verified++;
                if (verifyFailure) throw Error('synthetic_invalid_signature');
                return claims;
            },
            endSessionUrl: (...args) => { assert.equal(args.length, 0); return 'https://issuer.example.invalid/logout?client_id=videosite'; },
        },
        '../config/session': {
            createSession: async (...args) => { created.push(args); return 'new-local-session'; },
            deleteSession: async sid => { deleted.push(sid); },
            deleteSessionsBySsoSid: async sid => { assert.equal(sid, SID); },
            getSessionMaxDays: async () => 30,
        },
        '../middleware/stepup': {},
        '../middleware/auth': { SESSION_COOKIE: 'sid', getClientIp: () => '192.0.2.1' },
        '../services/userService': { findOrCreateBySub: async value => { assert.equal(value, claims); return user; } },
        '../services/ssoRoleAuthority': { service: () => ({ applyLogin: async () => authority, read: async () => authority }) },
        '../lib/ssoRoleProtocol': roleProtocol,
    };
    const file = path.join(__dirname, '..', 'routes/auth.js'), module = { exports: {} };
    vm.runInNewContext('(function(require,module,exports){\n' + fs.readFileSync(file, 'utf8') + '\n})', {
        Date, process: { env: { OIDC_COOKIE_SECURE: String(secure) } },
        console: { error: (...args) => logs.push(args), warn: (...args) => logs.push(args) },
    }, { filename: file })(id => { assert.ok(Object.hasOwn(dependencies, id), id); return dependencies[id]; }, module, module.exports);
    async function request(method, route, query = {}) {
        const changed = [], cleared = [];
        const res = {
            locals: { user: current }, redirect(value) { this.location = value; return this; },
            cookie(name, value, options) { changed.push({ name, value, options }); jar[name] = value; },
            clearCookie(name, options) { cleared.push({ name, options }); delete jar[name]; },
            json(value) { this.body = value; return this; },
        };
        await routes.get(method + ' ' + route)({ query, cookies: { ...jar }, headers: { host: 'video.example.invalid' } }, res);
        return { ...res, changed, cleared };
    }
    return { jar, created, deleted, logs, get verified() { return verified; },
        setCurrent(value) { current = value; }, failVerification() { verifyFailure = true; }, request,
        async begin() {
            const response = await request('GET', '/auth/login', { returnTo: '/courses/12?tab=materials' });
            const cookie = response.changed.find(item => item.name.startsWith('oidc_flow_'));
            return { response, cookie, flow: JSON.parse(cookie.value) };
        },
    };
}

for (const persistent of [false, true]) {
    test(`large ID token remains on the server during ${persistent ? 'persistent' : 'transient'} login`, async () => {
        const f = fixture({ persistent }), start = await f.begin();
        assert.equal(f.jar.oidc_idt, undefined);
        assert.equal(start.response.cleared[0].name, 'oidc_idt');
        assert.equal(start.response.cleared[0].options.path, '/');
        assert.equal(start.response.cleared[0].options.secure, true);
        // A callback already in flight across an upgrade can still carry the old
        // token. Only it and this flow's cookie are retired, not parallel flows.
        f.jar.oidc_idt = TOKEN; f.jar.oidc_flow_other1234 = 'unrelated-flow';
        const result = await f.request('GET', '/auth/callback', { state: start.flow.state, code: 'synthetic-code' });
        assert.equal(result.location, '/courses/12?tab=materials');
        assert.equal(f.verified, 1); assert.equal(f.created.length, 1);
        assert.equal(f.created[0][3], SID); assert.equal(f.jar.sid, 'new-local-session');
        assert.equal(f.jar.oidc_idt, undefined); assert.equal(f.jar.oidc_flow_other1234, 'unrelated-flow');
        assert.deepEqual(result.changed.map(item => item.name), ['sid']);
        assert.equal(Boolean(result.changed[0].options.expires), persistent);
        assert.ok(JSON.stringify(result.changed).length < 500);
        assert.ok(!JSON.stringify([result.changed, result.cleared, result.location, f.logs]).includes(TOKEN));
    });
}

test('local logout clears only owned cookies and never sends the old token to the logout URL', async () => {
    const f = fixture({ secure: false }); f.jar.sid = 'old-local'; f.jar.oidc_flow_other1234 = 'unrelated-flow';
    const response = await f.request('POST', '/auth/logout');
    assert.deepEqual(f.deleted, ['old-local']); assert.equal(f.jar.sid, undefined); assert.equal(f.jar.oidc_idt, undefined);
    assert.equal(f.jar.oidc_flow_other1234, 'unrelated-flow');
    assert.equal(response.cleared.find(item => item.name === 'oidc_idt').options.path, '/');
    assert.equal(response.cleared.find(item => item.name === 'oidc_idt').options.secure, false);
    assert.ok(response.body.logoutUrl.length < 100); assert.ok(!response.body.logoutUrl.includes('id_token_hint'));
});

test('already signed-in login removes the old token without starting or changing a session', async () => {
    const f = fixture(); f.jar.sid = 'current-local'; f.setCurrent({ user_id: SUB });
    const response = await f.request('GET', '/auth/login', { returnTo: '/courses' });
    assert.equal(response.location, '/courses'); assert.equal(f.jar.sid, 'current-local');
    assert.equal(f.jar.oidc_idt, undefined); assert.equal(response.changed.length, 0); assert.equal(f.created.length, 0);
});

test('failed token verification retires legacy cookie but never establishes a local session', async () => {
    const f = fixture(), start = await f.begin(); f.jar.oidc_idt = TOKEN; f.failVerification();
    const response = await f.request('GET', '/auth/callback', { state: start.flow.state, code: 'synthetic-code' });
    assert.match(response.location, /code=synthetic_invalid_signature$/);
    assert.equal(f.jar.oidc_idt, undefined); assert.equal(f.created.length, 0); assert.equal(response.changed.length, 0);
    assert.ok(!JSON.stringify([response.location, response.cleared, f.logs]).includes(TOKEN));
});
