'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { installationPlan, requirePolicy, prepare } = require('../services/pqInstall');
const { canonicalDigest } = require('../lib/pqc/canonical.js');
const { directoryApp } = require('./pq-install');

const peer = 'https://sso.example.invalid';
const pins = { issuer: 'fixture', storeId: randomUUID(), ownAnchor: {epoch: '1'},
    peers: [{ issuer: peer, origin: peer, anchor: {epoch: '1'} }] };
const env = {
    VIDEOSITE_PQ_INSTALL: '1', PQC_REQUIRED: '1', PQC_MIGRATION_OPERATION: randomUUID(),
    SSO_BACKCHANNEL_PROTOCOL: '2', SSO_ISSUER: peer, OIDC_CLIENT_ID: pins.issuer,
    OIDC_REDIRECT_URI: 'https://video.example.invalid/auth/callback', DB_NAME: 'fixture',
    DB_HOST: 'local', DB_USER: 'fixture', DB_PASSWORD: randomUUID(), REDIS_HOST: 'local',
    R2_ACCESS_KEY_ID: randomUUID(), R2_SECRET_ACCESS_KEY: randomUUID(), R2_BUCKET_NAME: 'fixture',
    R2_ENDPOINT: 'https://media.example.invalid', R2_PUBLIC_DOMAIN: 'media.example.invalid',
    SESSION_SECRET: randomUUID(), MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    SETTINGS_SECRET_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
};
test('operator setup requires opt-in, pinned HTTPS identity, independent secrets, and v2', () => {
    const plan = installationPlan(env, pins);
    assert.equal(plan.settings.site_hostname, 'video.example.invalid');
    for (const patch of [{ VIDEOSITE_PQ_INSTALL: undefined }, { PQC_REQUIRED: undefined },
        { SSO_BACKCHANNEL_PROTOCOL: '1' }, { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
        { SSO_INTERNAL: 'https://different.invalid' }, { OIDC_CLIENT_ID: 'different' },
        { SSO_ISSUER: 'https://different.invalid' }, { OIDC_REDIRECT_URI: 'https://video.example.invalid/wrong' },
        { SETTINGS_SECRET_ENCRYPTION_KEY: env.MFA_ENCRYPTION_KEY }, { SESSION_SECRET: undefined }]) {
        assert.throws(() => installationPlan({ ...env, ...patch }, pins));
    }
    for (const value of [env.DB_PASSWORD, env.SESSION_SECRET, env.SETTINGS_SECRET_ENCRYPTION_KEY]) {
        assert.equal(JSON.stringify(plan).includes(value), false);
    }
    assert.notEqual(installationPlan({ ...env, PQC_MIGRATION_OPERATION: randomUUID() }, pins).binding, plan.binding);
    assert.notEqual(installationPlan(env, { ...pins, storeId: randomUUID() }).binding, plan.binding);
});

test('native enrollment rejects IDs and hosts that DreamSSO cannot register', () => {
    for (const client of ['Case', 'constructor', '_leading', 'trailing-', 'a.b', 'a'.repeat(65)]) {
        assert.throws(() => installationPlan({ ...env, OIDC_CLIENT_ID: client }, { ...pins, issuer: client }));
    }
    for (const host of ['video.example.invalid:8080', '[::1]', 'invalid_.test', 'test..invalid']) {
        assert.throws(() => installationPlan({ ...env, OIDC_REDIRECT_URI: 'https://' + host + '/auth/callback' }, pins));
    }
});

test('a sealed native installation binds both roots, store, origin and identities across operation changes', async () => {
    const { verifyInstalledIdentity } = require('../lib/pqInstallIdentity');
    const plan = installationPlan(env, pins);
    const settings = { ...plan.settings, pq_install_identity: plan.identity };
    const status = { inbound: 'pq_only', outbound: 'pq_only', ready: true };
    const runtime = { issuer: pins.issuer, trustConfigDigest:canonicalDigest(pins), peerStatus: async () => status };
    const later = { ...env, VIDEOSITE_PQ_INSTALL: undefined, PQC_MIGRATION_OPERATION: randomUUID() };
    await verifyInstalledIdentity(later, pins, runtime, { ...settings, site_name: 'Renamed' });
    await assert.rejects(verifyInstalledIdentity(later, pins, { ...runtime, trustConfigDigest:canonicalDigest({ ...pins, storeId:randomUUID() }) }, settings));
    for (const changes of [{ storeId: randomUUID() }, { ownAnchor: { epoch: '2' } },
        { peers: [{ ...pins.peers[0], anchor: { epoch: '2' } }] }]) {
        await assert.rejects(verifyInstalledIdentity(later, { ...pins, ...changes }, runtime, settings));
    }
    for (const changes of [{ sso_issuer: 'https://other.invalid' }, { sso_client_id: 'other' }, { site_hostname: 'other.invalid' },
        { pq_install_identity: undefined }]) {
        await assert.rejects(verifyInstalledIdentity(later, pins, runtime, { ...settings, ...changes }));
    }
    for (const changes of [{ ready: false }, { inbound: 'both' }, { outbound: 'legacy' }]) {
        await assert.rejects(verifyInstalledIdentity(later, pins, { ...runtime, peerStatus: async () => ({ ...status, ...changes }) }, settings));
    }
});

test('a nonempty database cannot be initialized over an existing deployment', async () => {
    const db = { query: async sql => sql === 'SHOW FULL TABLES' ? [[{}]] : [[{ setting_key: 'installed', setting_value: 'true' }]] };
    await assert.rejects(prepare(db, installationPlan(env, pins), assert.fail, assert.fail), /binding_mismatch/);
});

test('an unactivated pure PQ directory can enroll but cannot issue the catalog', async () => {
    const status = { inbound: 'pq_only', outbound: 'pq_only', ready: false };
    const runtime = { peerStatus: async () => status };
    await requirePolicy(runtime, peer, false);
    await assert.rejects(requirePolicy(runtime, peer, true), /not_ready/);
    status.ready = true;
    await requirePolicy(runtime, peer, true);
    for (const key of ['inbound', 'outbound']) {
        for (const value of ['both', 'legacy', null]) {
            status[key] = value;
            await assert.rejects(requirePolicy(runtime, peer, false), /policy_required/);
        }
        status[key] = 'pq_only';
    }
});

test('the first-run directory listener exposes no installer or application, even after release', async t => {
    const { createMigrationAdmission } = require('../lib/pqc/migrationAdmission.js');
    let phase = 'attest';
    const admission = createMigrationAdmission('videosite', { env, read: () => ({ phase }) });
    const bootstrap = { middleware: (_req, res) => res.status(200).end() };
    const server = directoryApp(bootstrap, admission).listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); server.close(); admission.stop(); });
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const status = async (path, method = 'GET') => (await fetch(base + path, { method })).status;
    assert.equal(await status('/healthz'), 200);
    assert.equal(await status('/pq-directory/v1/challenge', 'POST'), 200);
    assert.equal(await status('/pq-directory/v2/jwks'), 200);
    assert.equal(await status('/pq-directory/v2/jwks','POST'), 503);
    for (const path of ['/install', '/api/install/status', '/.well-known/jwks.json', '/auth/login', '/']) {
        assert.equal(await status(path), 503);
    }
    assert.equal(await status('/backchannel/events', 'POST'), 503);
    for (phase of ['released', 'failed', 'drain']) {
        assert.equal(await status('/healthz'), 503);
        assert.equal(await status('/auth/login'), 503);
    }
});
