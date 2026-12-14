'use strict';

const { createHash } = require('node:crypto');
const { canonicalDigest } = require('../lib/pqc/canonical.js');
const { operatorOrigin, existingOperatorKek } = require('../lib/pqc/operatorApplication.js');
const { nativeIdentity, identityDigest, requirePolicy } = require('../lib/pqInstallIdentity');
const { assertDbBaseline } = require('../lib/dbBaseline');
const { applyBaseline } = require('./installService');
const { createInstallRequest, checkInstallCertificate } = require('./mtlsService');

function check(condition, reason) {
    if (!condition) throw Error('pq_install_' + reason);
}

// No HTTP fields select this path. Only deployment-owned identity and public
// pins enter the persistent binding, never passwords or private material.
function installationPlan(env, pins) {
    check(env.VIDEOSITE_PQ_INSTALL === '1' && env.PQC_REQUIRED === '1' &&
        env.SSO_BACKCHANNEL_PROTOCOL === '2' && env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'profile_required');
    check(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(env.PQC_MIGRATION_OPERATION || ''), 'operation_required');
    const { client, peer, site } = nativeIdentity(env);
    const identity = identityDigest(env, pins);
    check(/^[a-zA-Z0-9_]{1,64}$/.test(env.DB_NAME || '') &&
        ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'REDIS_HOST', 'R2_BUCKET_NAME', 'R2_ACCESS_KEY_ID',
            'R2_SECRET_ACCESS_KEY', 'R2_PUBLIC_DOMAIN'].every(name => env[name]?.trim()) &&
        env.R2_ENDPOINT === operatorOrigin(env.R2_ENDPOINT) &&
        env.SESSION_SECRET?.length >= 32 && /^[a-f0-9]{64}$/i.test(env.MFA_ENCRYPTION_KEY || '') &&
        env.SETTINGS_SECRET_ENCRYPTION_KEY !== env.MFA_ENCRYPTION_KEY, 'configuration_invalid');
    existingOperatorKek(env.SETTINGS_SECRET_ENCRYPTION_KEY).fill(0);
    const settings = {
        site_name: env.VIDEOSITE_SITE_NAME?.trim() || 'VideoSite',
        site_protocol: 'https', site_hostname: new URL(site).host,
        sso_issuer: peer, sso_client_id: client,
    };
    check(settings.site_name.length <= 100, 'name_invalid');
    if (env.SSO_ACCOUNT_PORTAL_URL) {
        operatorOrigin(env.SSO_ACCOUNT_PORTAL_URL);
        settings.sso_account_portal_url = env.SSO_ACCOUNT_PORTAL_URL;
    }
    const binding = canonicalDigest({ version: 1, operationId: env.PQC_MIGRATION_OPERATION,
        database: env.DB_NAME, settings, pins });
    return { settings, binding, identity, peer };
}

async function transaction(db, work) {
    await db.beginTransaction();
    try {
        const result = await work();
        await db.commit();
        return result;
    } catch (error) {
        await db.rollback();
        throw error;
    }
}

async function put(db, settings) {
    for (const [key, value] of Object.entries(settings)) {
        await db.execute('INSERT INTO site_settings (setting_key,setting_value) VALUES (?,?) ' +
            'ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)', [key, value]);
    }
}

async function readPending(db, plan, lock = false) {
    const [rows] = await db.query(`SELECT setting_key,setting_value FROM site_settings
        WHERE setting_key IN ('installed','pq_install_binding','pq_install_identity','pq_install_csr','site_name','site_hostname',
        'site_protocol','sso_issuer','sso_client_id','sso_account_portal_url','mtls_pending_key',
        'mtls_private_key','mtls_cert','mtls_enforce')` + (lock ? ' FOR UPDATE' : ''));
    const state = Object.fromEntries(rows.map(row => [row.setting_key, row.setting_value]));
    check(!Object.hasOwn(state, 'installed') && state.pq_install_binding === plan.binding && state.pq_install_identity === plan.identity &&
        Object.entries(plan.settings).every(([key, value]) => state[key] === value), 'binding_mismatch');
    return state;
}

async function prepare(db, plan, assertHeld, probe) {
    const [tables] = await db.query('SHOW FULL TABLES');
    if (tables.length) {
        // An interrupted DDL pass has no matching marker. Never try to repair
        // that database automatically or generate a new key on lost replies.
        const state = await readPending(db, plan);
        check(/^-----BEGIN CERTIFICATE REQUEST-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE REQUEST-----\s*$/.test(state.pq_install_csr || '') &&
            state.mtls_pending_key && !state.mtls_private_key, 'not_pending');
        return { csr: state.pq_install_csr };
    }
    await probe();
    assertDbBaseline();
    assertHeld();
    await applyBaseline(db);
    await require('../db/migrations').runMigrations({ strict: true });
    await require('../db/ssoEventV2Migration').assertSsoEventV2Ready(require('../config/database').getPool());
    const request = await createInstallRequest();
    await transaction(db, async () => {
        assertHeld();
        await put(db, { ...plan.settings, pq_install_binding: plan.binding, pq_install_identity: plan.identity, pq_install_csr: request.csr,
            mtls_enforce: 'false', mtls_pending_key: request.sealedKey });
        assertHeld();
    });
    return { csr: request.csr };
}

async function certificate(db, plan, assertHeld, pem) {
    return transaction(db, async () => {
        const state = await readPending(db, plan, true);
        check(state.mtls_pending_key && !state.mtls_private_key && !state.mtls_cert, 'not_pending');
        const result = checkInstallCertificate(pem, state.mtls_pending_key);
        await put(db, { mtls_private_key: state.mtls_pending_key, mtls_cert: result.cert,
            mtls_cn: result.cn, mtls_enforce: 'true' });
        await db.execute("DELETE FROM site_settings WHERE setting_key IN ('mtls_pending_key','pq_install_csr')");
        assertHeld();
        return { status: 'certificate_installed' };
    });
}

function checkConfiguredTransport(state) {
    // Older pending installs did not write the default until certificate import.
    if (state.mtls_enforce === 'false' || !Object.hasOwn(state, 'mtls_enforce')) return;
    check(state.mtls_enforce === 'true' && !state.mtls_pending_key && state.mtls_cert && state.mtls_private_key,
        'certificate_required');
    checkInstallCertificate(state.mtls_cert, state.mtls_private_key);
}

async function finish({ db, plan, runtime, assertHeld, publish }) {
    assertHeld();
    checkConfiguredTransport(await readPending(db, plan));
    await requirePolicy(runtime, plan.peer, true);
    assertHeld();
    const receipt = await publish();
    check(receipt.ok === true, 'role_sync_unconfirmed');
    return transaction(db, async () => {
        checkConfiguredTransport(await readPending(db, plan, true));
        await requirePolicy(runtime, plan.peer, true);
        assertHeld();
        // Drop an unused setup CSR and its encrypted key only on a successful seal.
        await db.execute("DELETE FROM site_settings WHERE setting_key IN ('mtls_pending_key','pq_install_csr')");
        // The normal server still needs the independent release admission.
        await db.execute("INSERT INTO site_settings (setting_key, setting_value) VALUES ('installed','true')");
        assertHeld();
        return { status: 'installed' };
    });
}

// Serialize setup and sealing even across parallel operator processes. No
// database creation, selection by URL or calls to the browser installer.
async function withDatabase(env, work) {
    const db = await require('mysql2/promise').createConnection({
        host: env.DB_HOST, port: Number(env.DB_PORT || 3306), user: env.DB_USER, password: env.DB_PASSWORD,
        database: env.DB_NAME, multipleStatements: true, connectTimeout: 5000,
    });
    try {
        const name = createHash('sha256').update('pq-install:' + env.DB_NAME).digest('hex');
        const [[row]] = await db.execute('SELECT DATABASE() AS db, GET_LOCK(?,0) AS locked', [name]);
        check(row.db === env.DB_NAME && row.locked === 1, 'database_unavailable');
        return await work(db);
    } finally {
        // Disconnect also releases the session-scoped advisory lock.
        await db.end();
    }
}

module.exports = { installationPlan, requirePolicy, prepare, certificate, readPending, checkConfiguredTransport, finish, withDatabase };
