'use strict';
const mysql = require('mysql2/promise');
const { createDecipheriv } = require('node:crypto');
const { withVideoAttestation } = require('./authorityAttestation');
/** Separate SELECT-only operator composition, without normal cache/startup. */
async function createVideoAttestationEnvironment(init) {
 const [{ createProofs, need }, { operatorRuntime, operatorTransport }, config, codec] = await Promise.all([
  import('../lib/ops/attestation.js'), import('../lib/ops/attestationRuntime.js'), import('../lib/pqc/runtimeConfig.js'), import('../lib/ssoProtocolV2.js'),
 ]);
 const e = process.env, p = init.participant;
 need(e.SSO_BACKCHANNEL_PROTOCOL === '2' && e.DB_HOST && e.DB_USER && e.DB_NAME && e.SSO_ISSUER && e.OIDC_REDIRECT_URI && /^[a-fA-F0-9]{64}$/.test(e.SETTINGS_SECRET_ENCRYPTION_KEY || ''), 'invalid_request');
 need(p.databaseTarget && !p.databaseTarget.schema && p.peerIssuers.length === 1 && p.peerIssuers[0] === e.SSO_ISSUER, 'scope_mismatch');
 const port = Number(e.DB_PORT || 3306); need(Number.isSafeInteger(port) && port > 0 && port <= 65535, 'invalid_request');
 const pool = mysql.createPool({ host: e.DB_HOST, port, user: e.DB_USER, password: e.DB_PASSWORD, database: e.DB_NAME, connectionLimit: 2, connectTimeout: 5000, multipleStatements: false });
 let transport, pq; const key = Buffer.from(e.SETTINGS_SECRET_ENCRYPTION_KEY, 'hex');
 const close = async () => { let failed = false; for (const fn of [() => pq?.close(), () => transport?.close(), () => pool.end()]) try { await fn(); } catch { failed = true; } key.fill(0); if (failed) throw Error('operator_cleanup_failed'); };
 try {
  const db = await pool.getConnection(); let settings;
  try {
   await db.query('SET SESSION max_statement_time=10'); await db.query('START TRANSACTION READ ONLY');
   const [[actual]] = await db.query('SELECT DATABASE() AS name'); need(actual.name === p.databaseTarget.database, 'scope_mismatch');
   const [rows] = await db.query("SELECT setting_key,setting_value FROM site_settings WHERE setting_key IN ('mtls_enforce','mtls_cert','mtls_private_key','sso_issuer','sso_client_id','site_protocol','site_hostname')");
   settings = Object.fromEntries(rows.map(row => [row.setting_key, row.setting_value])); await db.query('ROLLBACK');
  } finally { db.release(); }
  const pick = (name, fallback) => settings[name] || fallback;
  const issuer = pick('sso_client_id', e.OIDC_CLIENT_ID || 'videosite'), peer = pick('sso_issuer', e.SSO_ISSUER);
  const redirect = settings.site_hostname ? pick('site_protocol', 'https') + '://' + settings.site_hostname + '/auth/callback' : e.OIDC_REDIRECT_URI;
  const parsed = new URL(redirect);
  need(peer === e.SSO_ISSUER && issuer === (e.OIDC_CLIENT_ID || 'videosite') && parsed.origin === new URL(e.OIDC_REDIRECT_URI).origin && parsed.pathname === '/auth/callback' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash, 'scope_mismatch');
  need(settings.mtls_enforce === 'true' && settings.mtls_cert && typeof settings.mtls_private_key === 'string', 'policy_unavailable');
  const encoded = /^enc:v1:([a-f0-9]{32}):([a-f0-9]{32}):([a-f0-9]+)$/.exec(settings.mtls_private_key);
  need(encoded && encoded[3].length <= 32768 && encoded[3].length % 2 === 0, 'policy_unavailable');
  const dec = createDecipheriv('aes-256-gcm', key, Buffer.from(encoded[1], 'hex')); dec.setAuthTag(Buffer.from(encoded[2], 'hex'));
  const secret = Buffer.concat([dec.update(Buffer.from(encoded[3], 'hex')), dec.final()]);
  try { const paths = config.configuredTrustPaths(e); need(paths, 'policy_unavailable'); const pin = config.loadRuntimeTrustConfig(paths.file); transport = operatorTransport(pin.peers.map(row => row.origin), settings.mtls_cert, secret); } finally { secret.fill(0); }
  pq = await operatorRuntime('videosite', init, key, transport.request, { issuer, origin: parsed.origin });
  const proofs = createProofs({ operationId: init.operationId, startedAt: init.startedAt, ssoIssuer: peer, runtime: pq.runtime, codec });
  return { identity: p, proofs, assertLive: pq.assertLive, scope: work => withVideoAttestation(pool, { operationId: init.operationId }, work),
   access: async query => codec.accessTokenFromResponse(await transport.request(peer + '/backchannel/access-state/v2', { method: 'POST', headers: { 'content-type': 'application/jwt', accept: 'application/jwt' }, body: query, redirect: 'error', signal: AbortSignal.timeout(10000) })), close };
 } catch (error) { await close().catch(() => {}); throw error; }
}
module.exports = { createVideoAttestationEnvironment };
