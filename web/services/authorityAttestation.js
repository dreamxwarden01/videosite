'use strict';
const { readCatalog } = require('./ssoCatalogStore');
const core = () => import('../lib/ops/attestation.js');
const SCOPE_SQL = `SELECT scope.subject_id,sso_role_authority.authority_epoch,
 CAST(sso_role_authority.authority_revision AS CHAR) AS authority_revision,sso_role_authority.role_id,
 sso_role_authority.account_status,CAST(sso_role_authority.generation AS CHAR) AS generation,
 CAST(sso_role_authority.session_generation AS CHAR) AS session_generation,
 sso_role_authority.blocked,sso_role_authority.effects_pending,sso_role_authority.refresh_pending,
 users.user_id IS NOT NULL AS has_user,users.role_id AS projection_role,
 EXISTS(SELECT 1 FROM roles WHERE roles.role_id=sso_role_authority.role_id) AS role_exists
 FROM (SELECT subject_id FROM sso_role_authority UNION
 SELECT CONVERT(LOWER(CONCAT(SUBSTR(HEX(user_id),1,8),'-',SUBSTR(HEX(user_id),9,4),'-',SUBSTR(HEX(user_id),13,4),'-',SUBSTR(HEX(user_id),17,4),'-',SUBSTR(HEX(user_id),21,12))) USING ascii) COLLATE ascii_bin FROM users) AS scope
 LEFT JOIN sso_role_authority ON sso_role_authority.subject_id=scope.subject_id
 LEFT JOIN users ON users.user_id=UNHEX(REPLACE(scope.subject_id,'-','')) ORDER BY scope.subject_id LIMIT 10001`;
async function inventory(db, c) {
 const [rows] = await db.query(SCOPE_SQL);
 const bit = value => { c.need(value === null || value === 0 || value === 1, 'storage_unavailable'); return value === 1; };
 return c.makeInventory(rows.map(row => {
  const blocked = bit(row.blocked), known = bit(row.role_exists), role = row.role_id;
  return { subject: row.subject_id, epoch: row.authority_epoch, revision: row.authority_revision, role, status: row.account_status,
   allowed: !blocked && role !== null && known,
   unsettled: bit(row.effects_pending) || bit(row.refresh_pending) || (role !== null && !known) || (role === null && !blocked),
   projectionRole: row.projection_role, projectionRequired: bit(row.has_user),
   fence: { generation: row.generation, sessionGeneration: row.session_generation, blocked, projection: row.projection_role,
    userPresent: bit(row.has_user), effectsPending: row.effects_pending, refreshPending: row.refresh_pending } };
 }));
}
async function catalog(db, c) {
 const [[state]] = await db.execute('SELECT catalog_epoch,CAST(catalog_revision AS CHAR) AS catalog_revision,catalog_digest,snapshot FROM sso_catalog_state WHERE singleton=1');
 c.need(state && c.uuid(state.catalog_epoch) && state.snapshot, 'missing_lineage'); c.revision(state.catalog_revision);
 const current = await readCatalog(db), payload = { ...current, catalog_epoch: state.catalog_epoch, catalog_revision: state.catalog_revision };
 let stored; try { stored = JSON.parse(state.snapshot); } catch { throw new c.AttestationError('catalog_mismatch'); }
 c.need(c.hash(current) === state.catalog_digest && c.canonical(stored) === c.canonical(payload), 'catalog_mismatch'); return payload;
}
/** Dedicated operator connection only. Read locks cover every table referenced
 * by the snapshot; normal refresh, cache and domain mutation methods are unused. */
async function withVideoAttestation(pool, options, work) {
 const c = await core(); c.need(options && c.uuid(options.operationId), 'invalid_request');
 let db; try { db = await pool.getConnection(); } catch { throw new c.AttestationError('storage_unavailable'); }
 let transaction = false, reusable = true, active = true;
 try {
  const [[mode]] = await db.query('SELECT @@session.in_transaction AS active,@@session.autocommit AS autocommit');
  if (mode.active !== 0 || mode.autocommit !== 1) { reusable = false; throw new c.AttestationError('storage_unavailable'); }
  const [[engines]] = await db.query(`SELECT COUNT(*) AS present,SUM(CASE WHEN ENGINE='InnoDB' AND TABLE_TYPE='BASE TABLE' THEN 0 ELSE 1 END) AS unsafe
   FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('users','sso_role_authority','roles','site_settings','sso_catalog_state')`);
  c.need(Number(engines.present) === 5 && Number(engines.unsafe) === 0, 'storage_unavailable');
  await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await db.query('START TRANSACTION'); transaction = true;
  // InnoDB repeatable-read shared range locks also fence phantom insertions.
  const [userLocks] = await db.query('SELECT user_id FROM users ORDER BY user_id LIMIT 10001 LOCK IN SHARE MODE WAIT 3');
  const [authorityLocks] = await db.query('SELECT subject_id FROM sso_role_authority ORDER BY subject_id LIMIT 10001 LOCK IN SHARE MODE WAIT 3');
  c.need(userLocks.length <= 10000 && authorityLocks.length <= 10000, 'scope_limit');
  c.need(authorityLocks.every(row => c.uuid(row.subject_id)), 'scope_mismatch');
  const [roleLocks] = await db.query('SELECT role_id FROM roles ORDER BY role_id LIMIT 501 LOCK IN SHARE MODE WAIT 3');
  c.need(roleLocks.length <= 500, 'scope_limit');
  await db.query("SELECT setting_key FROM site_settings WHERE setting_key IN ('site_name','registration_default_role') LOCK IN SHARE MODE WAIT 3");
  await db.query('SELECT singleton FROM sso_catalog_state WHERE singleton=1 LOCK IN SHARE MODE WAIT 3');
  const before = await inventory(db, c); if (options.expected) c.sameInventory(before, options.expected);
  const coverage = c.createCoverage(before, options.operationId, 'videosite');
  const guard = () => c.need(active && transaction, 'storage_unavailable');
  const seal = async () => {
   guard(); const [[open]] = await db.query('SELECT @@session.in_transaction AS active'); c.need(open.active === 1, 'storage_unavailable');
   const after = await inventory(db, c); c.sameInventory(after, before);
   const receipt = options.inventoryOnly ? { kind: 'inventory', count: before.count, scopeDigest: before.digest } : { kind: 'attestation', ...await coverage.finish(after) };
   guard(); return receipt;
  };
  await work({ seal, inventory: before, page: offset => { guard(); return c.inventoryPage(before, offset); },
   catalog: async () => { guard(); const result = await catalog(db, c); guard(); return result; },
   compare: async proof => { guard(); const result = await coverage.compare(proof); guard(); return result; } });
  const receipt = await seal();
  await db.query('COMMIT'); transaction = false; return { receipt };
 } catch (error) {
  if (error instanceof c.AttestationError) throw error; throw new c.AttestationError('storage_unavailable');
 } finally {
  active = false;
  if (transaction) { try { await db.query('ROLLBACK'); } catch { reusable = false; } }
  if (reusable) db.release(); else db.destroy();
 }
}
module.exports = { withVideoAttestation };
