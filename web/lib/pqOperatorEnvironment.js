'use strict';
const mysql = require('mysql2/promise');
const { createDecipheriv } = require('node:crypto');
const { createOperatorApplication, existingOperatorEnv, existingOperatorKek, operatorOrigin } = require('./pqc/operatorApplication.js');
const { lazyOperatorTransport } = require('./pqc/operatorTransport.js');
const { loadRuntimeTrustConfig } = require('./pqc/runtimeConfig.js');
const { requirePqc } = require('./pqc/errors.js');
/** No cache, migrations, web startup or database connections at construction. */
async function createOperatorEnvironment() {
    const env = existingOperatorEnv(['VIDEOSITE_PQ_INSTALL', 'SSO_INTERNAL', 'SETTINGS_SECRET_ENCRYPTION_KEY', 'OIDC_CLIENT_ID', 'SSO_ISSUER', 'OIDC_REDIRECT_URI', 'SSO_BACKCHANNEL_PROTOCOL', 'DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'], process.env, true);
    requirePqc(env.VIDEOSITE_PQ_INSTALL === undefined || env.VIDEOSITE_PQ_INSTALL === '1', 'operator_configuration_unavailable');
    requirePqc(env.SSO_BACKCHANNEL_PROTOCOL === '2' && env.SSO_ISSUER, 'operator_configuration_unavailable');
    if (env.VIDEOSITE_PQ_INSTALL === '1') require('./pqInstallIdentity').nativeIdentity(env);
    const redirect = new URL(env.OIDC_REDIRECT_URI);
    requirePqc(redirect.pathname === '/auth/callback', 'operator_identity_mismatch');
    const key = existingOperatorKek(env.SETTINGS_SECRET_ENCRYPTION_KEY); delete env.SETTINGS_SECRET_ENCRYPTION_KEY;
    let app;
    const transport = lazyOperatorTransport(async () => {
        requirePqc(app && app.sealing.mode === 'aes-256-gcm' && env.DB_HOST && env.DB_USER && env.DB_NAME, 'operator_configuration_unavailable');
        const pins = loadRuntimeTrustConfig(app.paths.file);
        requirePqc(pins.peers.length === 1 && pins.peers[0].issuer === env.SSO_ISSUER, 'operator_identity_mismatch');
        const port = Number(env.DB_PORT || 3306); requirePqc(Number.isSafeInteger(port) && port > 0 && port <= 65535, 'operator_configuration_unavailable');
        const db = await mysql.createConnection({ host: env.DB_HOST, port, user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME, connectTimeout: 5000, multipleStatements: false });
        let settings;
        try {
            await db.query({ sql: 'SET SESSION max_statement_time=5', timeout: 7000 });
            await db.query({ sql: 'START TRANSACTION READ ONLY', timeout: 7000 });
            const [target] = await db.query({ sql: 'SELECT DATABASE() AS database_name', timeout: 7000 });
            requirePqc(target.length === 1 && target[0].database_name === env.DB_NAME, 'operator_database_target');
            const [rows] = await db.query({ sql: "SELECT setting_key,setting_value FROM site_settings WHERE setting_key IN ('mtls_enforce','mtls_cert','mtls_private_key')", timeout: 7000 });
            requirePqc(rows.length === 3, 'operator_mtls_unavailable'); settings = Object.fromEntries(rows.map(row => [row.setting_key, row.setting_value]));
        } finally { try { await db.query({ sql: 'ROLLBACK', timeout: 7000 }); } finally { await db.end(); } }
        const sealed = settings.mtls_private_key;
        requirePqc(settings.mtls_enforce === 'true' && typeof settings.mtls_cert === 'string' && typeof sealed === 'string' && /^enc:v1:[a-f0-9]{32}:[a-f0-9]{32}:[a-f0-9]{2,32768}$/i.test(sealed), 'operator_mtls_unavailable');
        const [, , iv, tag, body] = sealed.split(':'); requirePqc(body.length % 2 === 0, 'operator_mtls_unavailable');
        const decipher = createDecipheriv('aes-256-gcm', app.sealing.key, Buffer.from(iv, 'hex')); decipher.setAuthTag(Buffer.from(tag, 'hex'));
        let head;
        try { head = decipher.update(Buffer.from(body, 'hex')); const secret = Buffer.concat([head, decipher.final()]); return { cert: settings.mtls_cert, key: secret, origins: pins.peers.map(peer => peer.origin), dispose: () => secret.fill(0) }; }
        finally { head?.fill(0); }
    });
    try {
        app = createOperatorApplication({ service: 'videosite', env, requirePqOnly: env.VIDEOSITE_PQ_INSTALL === '1', origin: operatorOrigin(env.OIDC_REDIRECT_URI), expectedIssuer: env.OIDC_CLIENT_ID || 'videosite', sealing: { mode: 'aes-256-gcm', key }, transport: transport.request, close: () => transport.close() }); return app;
    } catch (error) { await transport.close(); throw error; } finally { key.fill(0); }
}
module.exports = { createOperatorEnvironment };
