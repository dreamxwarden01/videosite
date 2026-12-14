'use strict';
// Only the runner's own initially empty schema is accepted. All keys are ephemeral.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID, webcrypto } = require('node:crypto');
const { canonicalDigest } = require('../lib/pqc/canonical.js');
const { prepare, certificate, readPending, finish, withDatabase, installationPlan, checkConfiguredTransport } = require('../services/pqInstall');
const x509 = require('@peculiar/x509');

const mtls = process.env.VS_PQ_HTTPS_ONLY !== '1';
test((mtls ? 'mTLS' : 'HTTPS') + ' fresh PQ installation applies migrations once, keeps its CSR and seals only on a matching signed v2 receipt',
    { skip: process.env.VS_SSO_ISOLATED_TEST !== '1' }, async t => {
    const url = new URL(process.env.VS_PQ_INSTALL_DB_URI || 'invalid:');
    if (url.protocol !== 'mysql:' || url.hostname !== '127.0.0.1' || !/^\/vs_sso_test_pq_[a-f0-9]{32}$/.test(url.pathname))
        throw Error('disposable_fixture_required');
    const issuer = 'https://sso.example.invalid', client = 'synthetic-video';
    const env = Object.assign(process.env, {
        DB_HOST: url.hostname, DB_PORT: url.port, DB_USER: decodeURIComponent(url.username),
        DB_PASSWORD: decodeURIComponent(url.password), DB_NAME: url.pathname.slice(1),
        VIDEOSITE_PQ_INSTALL: '1', PQC_REQUIRED: '1', PQC_MIGRATION_OPERATION: randomUUID(),
        SSO_BACKCHANNEL_PROTOCOL: '2', SSO_ISSUER: issuer, SSO_INTERNAL: issuer, OIDC_CLIENT_ID: client,
        OIDC_REDIRECT_URI: 'https://video.example.invalid/auth/callback', REDIS_HOST: 'fixture.invalid',
        R2_ACCESS_KEY_ID: randomUUID(), R2_SECRET_ACCESS_KEY: randomUUID(), R2_BUCKET_NAME: 'fixture',
        R2_ENDPOINT: 'https://media.example.invalid', R2_PUBLIC_DOMAIN: 'media.example.invalid',
        SESSION_SECRET: randomUUID(), MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
        SETTINGS_SECRET_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    });
    const pins = { issuer: client, storeId: randomUUID(), ownAnchor: { epoch: '1' },
        peers: [{ issuer, origin: issuer, anchor: { epoch: '1' } }] };
    const plan = installationPlan(env, pins);
    t.after(() => require('../config/database').closePool());
    const assertHeld = () => {};
    await withDatabase(env, async db => {
        await assert.rejects(withDatabase(env, assert.fail), /database_unavailable/);
        const { csr } = await prepare(db, plan, assertHeld, async () => {});
        assert.equal((await prepare(db, plan, assertHeld, assert.fail)).csr, csr);
        await assert.rejects(prepare(db, { ...plan, binding: 'different' }, assertHeld, assert.fail), /binding_mismatch/);
        const prepared = await readPending(db, plan);
        assert.equal(prepared.mtls_enforce, 'false');
        checkConfiguredTransport(prepared);
        assert.throws(() => checkConfiguredTransport({ ...prepared, mtls_enforce: 'true' }), /certificate_required/);
        if (mtls) {
            const request = new x509.Pkcs10CertificateRequest(csr);
            assert.equal(await request.verify(), true);
            const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, false, ['sign', 'verify']);
            const issue = async publicKey => (await x509.X509CertificateGenerator.create({
                subject: 'CN=Test', issuer: 'CN=Test issuer', publicKey, signingKey: keys.privateKey,
                signingAlgorithm: { name: 'ECDSA', hash: 'SHA-384' },
                notBefore: new Date(Date.now() - 60000), notAfter: new Date(Date.now() + 86400000),
            })).toString('pem');
            await assert.rejects(certificate(db, plan, assertHeld, await issue(keys.publicKey)), /certificate_invalid/);
            const issued = await issue(request.publicKey);
            await certificate(db, plan, assertHeld, issued);
            await assert.rejects(certificate(db, plan, assertHeld, issued), /not_pending/);
            const state = await readPending(db, plan);
            assert.ok(!state.mtls_pending_key && state.mtls_private_key.startsWith('enc:v1:'));
            assert.equal(state.mtls_enforce, 'true');
            checkConfiguredTransport(state);
        }
        const [[legacy]] = await db.execute('SELECT encrypted_state IS NULL AS absent FROM oidc_client_signing_state WHERE singleton=1');
        assert.equal(legacy.absent, 1);

        const jose = await import('jose'), algorithm = 'ML-DSA-65';
        const rp = await jose.generateKeyPair(algorithm), sso = await jose.generateKeyPair(algorithm);
        const status = { inbound: 'pq_only', outbound: 'pq_only', ready: false };
        const runtime = {
            issuer: client, trustConfigDigest: canonicalDigest(pins), peerStatus: async () => status,
            signer: async () => ({ kind: 'pq', key: rp.privateKey, kid: 'rp', algorithm, assertCurrent() {} }),
            verification: async () => ({ algorithms: [algorithm], keys: async () => sso.publicKey,
                assertCurrent() {}, verifyArtifact: assert.fail }),
        };
        const oidc = require('../lib/oidc');
        oidc.installPqRuntime(runtime, { issuer: client, peer: issuer, origin: 'https://video.example.invalid' });
        await assert.rejects(oidc.ensureClientKey(), /operator_control_required/);
        const codec = require('../lib/ssoProtocolV2');
        let unsigned = true, attempts = 0;
        const events = new Set();
        require('../services/s2sFetch').s2sFetch = async (_url, init, requireIdentity) => {
            attempts++;
            assert.equal(requireIdentity, undefined);
            const signed = init.body.get('event_token');
            const request = await codec.verifyEventsV2(signed, async () => rp.publicKey,
                { issuer: client, audience: issuer, algorithms: [algorithm] });
            assert.equal(request.events[0].type, 'roles.sync');
            events.add(request.events[0].id);
            if (unsigned) return new Response(null, { status: 204 });
            return Response.json({ receipt_token: await codec.signReceiptV2(request, {
                issuer, key: sso.privateKey, kid: 'sso', algorithm,
            }, 'completed') });
        };
        const publish = () => require('../services/installVerify').verifyAndPublish({ pqInstall: true });
        const seal = () => finish({ db, plan, runtime, assertHeld, publish });
        await assert.rejects(seal(), /not_ready/);
        assert.equal(attempts, 0);
        status.ready = true;
        await assert.rejects(seal(), /role_sync_unconfirmed/);
        const retry = await readPending(db, plan);
        if (!mtls) assert.ok(retry.mtls_pending_key && retry.pq_install_csr === csr);
        unsigned = false;
        assert.equal((await seal()).status, 'installed');
        const [tls] = await db.execute("SELECT setting_key FROM site_settings WHERE setting_key IN ('mtls_pending_key','pq_install_csr','mtls_private_key','mtls_cert') ORDER BY setting_key");
        assert.deepEqual(tls.map(row => row.setting_key), mtls ? ['mtls_cert','mtls_private_key'] : []);
        assert.equal(attempts, 2);
        assert.equal(events.size, 1);
        await assert.rejects(seal(), /binding_mismatch/);
        await assert.rejects(prepare(db, plan, assertHeld, assert.fail), /binding_mismatch/);
        const installer = require('../middleware/installer');
        const { verifyInstalledIdentity } = require('../lib/pqInstallIdentity');
        const bootstrap = { required: true, verifyInstalledIdentity: settings => verifyInstalledIdentity(env, pins, runtime, settings) };
        delete env.VIDEOSITE_PQ_INSTALL;
        env.PQC_MIGRATION_OPERATION = randomUUID();
        await db.execute("UPDATE site_settings SET setting_value='Renamed' WHERE setting_key='site_name'");
        status.ready = false;
        await assert.rejects(installer.resolveInstallState(bootstrap), /not_ready/);
        assert.equal(installer.isInstalled(), false);
        status.ready = true;
        assert.equal(await installer.resolveInstallState(bootstrap), true);
        assert.equal(installer.isNativePq(), true);
        installer.resetInstallCache();
        await db.execute("UPDATE site_settings SET setting_value='changed' WHERE setting_key='pq_install_identity'");
        await assert.rejects(installer.resolveInstallState(bootstrap), /identity_mismatch/);
        assert.equal(installer.isInstalled(), false);
        delete env.PQC_REQUIRED;
        await assert.rejects(installer.resolveInstallState(bootstrap), /profile_required/);
    });
});
