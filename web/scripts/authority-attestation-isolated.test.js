'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { withVideoAttestation } = require('../services/authorityAttestation');
const enabled = process.env.VS_SSO_ISOLATED_TEST === '1';
test('VideoSite full-scope operator attestation never mutates role generations, projections or outbox state', { skip: !enabled }, async t => {
 const address = new URL(process.env.VS_ATTESTATION_DB_URI || 'invalid:');
 if (address.protocol !== 'mysql:' || address.hostname !== '127.0.0.1' || !/^\/vs_sso_test_attestation_[a-f0-9]{32}$/.test(address.pathname)) throw Error('Disposable fixture required.');
 const mysql = require('mysql2/promise'), jose = await import('jose'), codec = require('../lib/ssoProtocolV2'), core = await import('../lib/ops/attestation.js');
 const pool = mysql.createPool({ host: address.hostname, port: Number(address.port), user: decodeURIComponent(address.username), password: decodeURIComponent(address.password), database: address.pathname.slice(1), connectionLimit: 6 });
 const issuer = 'https://sso.example.invalid', client = 'videosite', operationId = crypto.randomUUID(), epoch = crypto.randomUUID(), ids = Array.from({ length: 101 }, () => crypto.randomUUID()).sort(), denied = ids[99];
 const rp = await jose.generateKeyPair('ML-DSA-65'), sso = await jose.generateKeyPair('ML-DSA-65');
 const keys = { [issuer]: jose.createLocalJWKSet({ keys: [{ ...await jose.exportJWK(sso.publicKey), kid: 'sso' }] }), [client]: jose.createLocalJWKSet({ keys: [{ ...await jose.exportJWK(rp.publicKey), kid: 'rp' }] }) };
 const runtime = { issuer: client, async signer() { return { kind: 'pq', algorithm: 'ML-DSA-65', kid: 'rp', key: rp.privateKey, permission: { mode: 'pq_only' }, assertCurrent() {} }; },
  async verification(peer) { return { keys: keys[peer], algorithms: ['ML-DSA-65'], assertCurrent() {}, async metadataFor(h) { return { algorithm: 'ML-DSA-65', kid: h.kid, issuer: peer, revision: '1', policy: 'pq_only' }; } }; } };
 const proofs = core.createProofs({ operationId, startedAt: Date.now(), ssoIssuer: issuer, runtime, codec });
 const hex = id => Buffer.from(id.replaceAll('-', ''), 'hex'), code = wanted => error => error instanceof core.AttestationError && error.code === wanted;
 async function snapshot() {
  const [names] = await pool.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME"); const result = {};
  for (const { name } of names) { assert.match(name, /^[a-z0-9_]+$/); const [rows] = await pool.query('SELECT * FROM `' + name + '`'); result[name] = crypto.createHash('sha256').update(JSON.stringify(rows.map(row => JSON.stringify(row)).sort())).digest('hex'); }
  return result;
 }
 async function signed(page, revision = '9', sourceEpoch = epoch) {
  const query = await proofs.signQuery(page), request = await codec.verifyAccessQueryV2(query, keys[client], { issuer: client, audience: issuer + codec.ACCESS_V2_PATH, algorithms: ['ML-DSA-65'] });
  const response = await codec.signAccessReplyV2(request, { client_id: client, request_id: request.requestJti, checked_at: new Date().toISOString(), complete: true, authority: { epoch: sourceEpoch, revision },
   subjects: page.map(sub => ({ sub, account: { status: sub === denied ? 'disabled' : 'active' }, rp: { catalog_synced: true, role_id: 2, role_source: 'override', access: 'allowed' }, allowed: sub !== denied })) }, { issuer, algorithm: 'ML-DSA-65', kid: 'sso', key: sso.privateKey });
  return proofs.verifyAccess(response, query, page);
 }
 try {
  const [[selected]] = await pool.query('SELECT DATABASE() AS name');
  assert.equal(selected.name, address.pathname.slice(1));
  const [existing] = await pool.query('SHOW TABLES');
  assert.equal(existing.length, 0, 'The attestation fixture must own a fresh schema.');
  await pool.query('CREATE TABLE users(user_id BINARY(16) PRIMARY KEY,role_id INT) ENGINE=InnoDB');
  await pool.query('CREATE TABLE sessions(session_id VARCHAR(128) PRIMARY KEY,user_id BINARY(16),sso_role_generation BIGINT NOT NULL DEFAULT 0) ENGINE=InnoDB');
  await pool.query('CREATE TABLE roles(role_id INT PRIMARY KEY,role_name VARCHAR(100),permission_level INT,is_system TINYINT(1)) ENGINE=InnoDB');
  await pool.query('CREATE TABLE site_settings(setting_key VARCHAR(50) PRIMARY KEY,setting_value TEXT) ENGINE=InnoDB');
  await require('../db/ssoRoleMigration').migrateSsoRoles(pool); await require('../db/ssoAccountStatusMigration').migrateSsoAccountStatus(pool);
  await pool.query("INSERT INTO roles VALUES(2,'Member',10,1)"); await pool.query("INSERT INTO site_settings VALUES('site_name','Synthetic video'),('registration_default_role','2')");
  const catalog = await require('../services/ssoCatalogStore').createCatalogStore(pool).snapshot(); await pool.query("UPDATE sso_pending_events SET status='delivered'");
  for (const [index, sub] of ids.entries()) {
   if (index < 100) await pool.execute('INSERT INTO users(user_id,role_id) VALUES(?,2)', [hex(sub)]);
   await pool.execute('INSERT INTO sso_role_authority(subject_id,authority_epoch,authority_revision,role_id,account_status,generation,session_generation,blocked) VALUES(?,?,7,2,?,11,3,?)', [sub, epoch, sub === denied ? 'disabled' : 'active', sub === denied ? 1 : 0]);
  }
  await t.test('100 users plus one authority-only subject all compare, while updates and phantom inserts are blocked', async () => {
   const before = await snapshot(); const result = await withVideoAttestation(pool, { operationId }, async view => {
    assert.equal(view.inventory.count, 101); assert.deepEqual(await view.catalog(), catalog.payload);
    for (let offset = 0; offset < view.inventory.count; offset += 100) await view.compare(await signed(view.page(offset)));
    const held = await view.seal(); assert.equal(held.count, 101); assert.deepEqual(await view.seal(), held);
    const writer = await pool.getConnection(); try {
     await writer.query('SET SESSION innodb_lock_wait_timeout=1');
     await assert.rejects(writer.execute('UPDATE sso_role_authority SET generation=generation+1 WHERE subject_id=?', [ids[0]]), error => error.code === 'ER_LOCK_WAIT_TIMEOUT');
     await assert.rejects(writer.execute('INSERT INTO users(user_id,role_id) VALUES(?,2)', [hex(crypto.randomUUID())]), error => error.code === 'ER_LOCK_WAIT_TIMEOUT');
    } finally { writer.release(); }
    return view.page(0);
   }); assert.equal(JSON.stringify(result).includes(ids[0]), false); assert.equal(result.receipt.kind, 'attestation'); assert.equal(result.receipt.count, 101); assert.deepEqual(await snapshot(), before);
  });
  await t.test('partial or forged proof has no side effect and cannot produce a completed receipt', async () => {
   const before = await snapshot(); await assert.rejects(withVideoAttestation(pool, { operationId }, async view => { await view.compare(await signed(view.page(0))); }), code('scope_mismatch'));
   await assert.rejects(withVideoAttestation(pool, { operationId }, async view => { await view.compare(JSON.parse(JSON.stringify(await signed(view.page(0))))); }), code('invalid_proof')); assert.deepEqual(await snapshot(), before);
  });
  await t.test('same-count local generation drift is detected without resetting the fence', async () => {
   const old = await withVideoAttestation(pool, { operationId, inventoryOnly: true }, async view => view.inventory);
   await pool.execute('UPDATE sso_role_authority SET generation=generation+1 WHERE subject_id=?', [ids[0]]); const before = await snapshot();
   await assert.rejects(withVideoAttestation(pool, { operationId, expected: { count: old.receipt.count, digest: old.receipt.scopeDigest } }, async () => {}), code('state_drift')); assert.deepEqual(await snapshot(), before);
  });
  await t.test('higher local watermark, foreign epoch and pending effects block scope without changing any row', async () => {
   for (const [rev, sourceEpoch, wanted] of [['6', epoch, 'source_behind'], ['9', crypto.randomUUID(), 'authority_conflict']]) { const before = await snapshot(); await assert.rejects(withVideoAttestation(pool, { operationId }, async view => { await view.compare(await signed(view.page(0), rev, sourceEpoch)); }), code(wanted)); assert.deepEqual(await snapshot(), before); }
   await pool.execute('UPDATE sso_role_authority SET effects_pending=1 WHERE subject_id=?', [ids[0]]); const before = await snapshot();
   await assert.rejects(withVideoAttestation(pool, { operationId }, async view => { await view.compare(await signed(view.page(0))); }), code('unsettled_state')); assert.deepEqual(await snapshot(), before);
   await pool.execute('UPDATE sso_role_authority SET effects_pending=0 WHERE subject_id=?', [ids[0]]);
  });
  await t.test('a NULL status requires the existing unblocked user, identical role and a strictly newer signed grant', async () => {
   const compare = revision => withVideoAttestation(pool, { operationId }, async view => {
    for (let i = 0; i < view.inventory.count; i += 100) await view.compare(await signed(view.page(i), revision));
   });
   await pool.execute('UPDATE sso_role_authority SET account_status=NULL WHERE subject_id=?', [ids[0]]);
   const before = await snapshot();
   assert.equal((await compare('9')).receipt.count, 101);
   await assert.rejects(compare('7'), code('missing_lineage'));
   assert.deepEqual(await snapshot(), before);
   await pool.execute('UPDATE sso_role_authority SET account_status=NULL WHERE subject_id=?', [ids[100]]);
   await assert.rejects(compare('9'), code('missing_lineage'));
   await pool.execute('UPDATE sso_role_authority SET account_status=\'active\' WHERE subject_id=?', [ids[100]]);
   await pool.execute('UPDATE users SET role_id=1 WHERE user_id=?', [hex(ids[0])]);
   await assert.rejects(compare('9'), code('missing_lineage'));
   await pool.execute('UPDATE users SET role_id=2 WHERE user_id=?', [hex(ids[0])]);
   await pool.execute('UPDATE sso_role_authority SET account_status=\'active\' WHERE subject_id=?', [ids[0]]);
  });
  await t.test('a missing local authority row is never recreated', async () => {
   await pool.execute('DELETE FROM sso_role_authority WHERE subject_id=?', [ids[0]]); const before = await snapshot();
   await assert.rejects(withVideoAttestation(pool, { operationId }, async view => { await view.compare(await signed(view.page(0))); }), error => error instanceof core.AttestationError && ['missing_lineage', 'unsettled_state'].includes(error.code)); assert.deepEqual(await snapshot(), before);
  });
 } finally { await pool.end(); }
});
