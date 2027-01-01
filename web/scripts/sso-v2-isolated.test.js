'use strict';
// Explicit disposable MariaDB/Redis only. Production helpers run against a
// private table namespace with the production UUID typeCast.
const test = require('node:test'), assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const enabled = process.env.VS_SSO_ISOLATED_TEST === '1';
const deferred = () => { let resolve; return { promise: new Promise(r => { resolve = r; }), resolve: () => resolve() }; };
test('Video v2 durable receipts and domain effects on real SQL/Redis', { skip: !enabled }, async t => {
    const dbUrl = new URL(process.env.VS_TEST_DB_URI || 'invalid:'), redisUrl = new URL(process.env.VS_TEST_REDIS_URI || 'invalid:');
    if (dbUrl.protocol !== 'mysql:' || dbUrl.hostname !== '127.0.0.1' || redisUrl.hostname !== '127.0.0.1'
        || !/^\/vs_sso_test_[a-z0-9_]+$/.test(dbUrl.pathname) || redisUrl.protocol !== 'redis:') throw Error('disposable_fixture_required');
    const mysql = require('mysql2/promise'), Redis = require('ioredis');
    let productionOptions;
    const dbModule = { exports: {} };
    vm.runInNewContext('(function(require,module,exports){' + fs.readFileSync(path.join(__dirname, '../config/database.js'), 'utf8') + '\n})', { process: { env: {} }, Buffer })(
        () => ({ createPool(options) { productionOptions = options; return {}; } }), dbModule, dbModule.exports);
    dbModule.exports.getPool();
    const rawPool = mysql.createPool({ ...productionOptions, host: dbUrl.hostname, port: Number(dbUrl.port), user: decodeURIComponent(dbUrl.username),
        password: decodeURIComponent(dbUrl.password), database: dbUrl.pathname.slice(1), connectionLimit: 8 });
    const prefix = 'v2_' + crypto.randomBytes(5).toString('hex') + '_';
    const tables = ['roles', 'users', 'sessions', 'watch_progress', 'site_settings', 'sso_catalog_state', 'sso_pending_events', 'sso_role_authority', 'sso_role_inbox', 'sso_session_state', 'sso_event_inbox_v2', 'schema_migrations'];
    const mapSql = sql => sql.split(/('(?:''|\\.|[^'])*')/g).map((part, index) => {
        if (index % 2) {
            // Schema probes use a literal table name; ordinary values such as
            // the event kind 'roles.sync' are data and must remain unchanged.
            const name = part.slice(1, -1);
            return sql.includes('information_schema') && tables.includes(name) ? "'" + prefix + name + "'" : part;
        }
        return tables.reduce((text, table) => text.replace(new RegExp('\\b' + table + '\\b', 'g'), prefix + table), part);
    }).join('');
    let commitFault = null, commits = 0, destroyed = 0, rollbackFault = false;
    function wrap(db) {
        return {
            execute: (sql, args) => db.execute(mapSql(sql), sql.includes('information_schema') && args ? args.map(value => tables.includes(value) ? prefix + value : value) : args),
            query: (sql, args) => db.query(mapSql(sql), args),
            beginTransaction: () => db.beginTransaction(),
            commit: async () => {
                commits++;
                if (commitFault && commits === commitFault.number) {
                    const fault = commitFault; commitFault = null;
                    if (fault.after) await db.commit();
                    throw Error('synthetic_unknown_commit');
                }
                return db.commit();
            },
            rollback: async () => { if (rollbackFault) { rollbackFault = false; throw Error('synthetic_rollback_failure'); } return db.rollback(); },
            destroy: () => { destroyed++; db.destroy(); }, release: () => db.release(),
        };
    }
    const pool = { ...wrap(rawPool), getConnection: async () => wrap(await rawPool.getConnection()) };
    const redis = new Redis(redisUrl.toString(), { keyPrefix: prefix, maxRetriesPerRequest: 1 });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'video-v2-avatars-'));
    process.env.AVATAR_DIR = directory;
    const binding = events => ({ issuer: 'https://issuer.example.invalid', audience: 'videosite', events });
    const makeEvent = (type = 'org.settings', payload = { site_name: 'Fixture' }) => ({ id: crypto.randomUUID(), type, payload });
    try {
        await redis.ping();
        await pool.execute('CREATE TABLE roles(role_id INT PRIMARY KEY,role_name VARCHAR(100),permission_level INT,is_system TINYINT)');
        await pool.execute('CREATE TABLE site_settings(setting_key VARCHAR(50) PRIMARY KEY,setting_value TEXT)');
        await pool.execute('CREATE TABLE users(user_id BINARY(16) PRIMARY KEY,role_id INT,username VARCHAR(50) UNIQUE,display_name VARCHAR(100),email VARCHAR(255) UNIQUE,sso_avatar VARCHAR(80),updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)');
        await pool.execute('CREATE TABLE watch_progress(user_id BINARY(16) PRIMARY KEY)');
        const schema = fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8');
        const sessionDdl = schema.match(/CREATE TABLE IF NOT EXISTS `sessions` \([\s\S]*?\) ENGINE=[^;]+;/)?.[0];
        assert.ok(sessionDdl);
        // Exact checked-in session columns, indexes, FK and collation. Only
        // table/constraint identifiers are namespaced for the owned fixture.
        await pool.execute(sessionDdl.replace('`sessions_ibfk_1`', '`' + prefix + 'sessions_ibfk_1`'));
        await pool.execute('CREATE TABLE schema_migrations(migration_id VARCHAR(100) PRIMARY KEY)');
        await require('../db/ssoRoleMigration').migrateSsoRoles(pool);
        await require('../db/ssoAccountStatusMigration').migrateSsoAccountStatus(pool);
        await require('../db/ssoSessionMigration').migrateSsoSessions(pool);
        await require('../db/sessionSignatureMigration').migrateSessionSignature(pool);
        await require('../db/userDirectoryMigration').migrateUserDirectory(pool);
        await require('../db/userDirectoryMigration').migrateIdentitySnapshots(pool);
        await require('../db/ssoEventV2Migration').migrateSsoEventV2(pool);
        await require('../db/ssoEventV2Migration').migrateSsoEventV2(pool);
        await pool.execute("INSERT INTO roles VALUES(0,'Root',0,1),(2,'Member',10,1)");
        await pool.execute("INSERT INTO site_settings VALUES('registration_default_role','2'),('site_name','Fixture')");
        require('../config/database').getPool = () => pool;
        require('../services/redis').getClient = () => redis;
        const { createEventInboxV2, productionInbox, EventRejected } = require('../services/ssoEventInboxV2');
        const receipt = async id => (await pool.execute('SELECT state,effect_plan,payload_digest FROM sso_event_inbox_v2 WHERE event_id=?', [id]))[0][0];
        const value = async key => (await pool.execute('SELECT setting_value FROM site_settings WHERE setting_key=?', [key]))[0][0]?.setting_value;
        const addUser = async () => {
            const sub = crypto.randomUUID(), userId = sub.replace(/-/g, '');
            await pool.execute('INSERT INTO users(user_id,role_id) VALUES(?,2)', [Buffer.from(userId, 'hex')]);
            return { sub, userId };
        };
        const addSession = async ({ userId }, sid = crypto.randomUUID()) => {
            const local = 'local-' + crypto.randomUUID();
            await pool.execute('INSERT INTO sessions(session_id,user_id,sso_sid,last_seen,last_sign_in) VALUES(?,?,?,NOW(),NOW())', [local, Buffer.from(userId, 'hex'), sid]);
            return { local, sid };
        };
        function counterInbox(extra = {}) {
            let staged = 0, cleaned = 0;
            const inbox = createEventInboxV2({ pool,
                async stage(event, db) {
                    staged++;
                    await db.execute('INSERT INTO site_settings(setting_key,setting_value) VALUES(?,1) ON DUPLICATE KEY UPDATE setting_value=setting_value+1', [event.id]);
                    return extra.stage ? extra.stage(event, db) : { kind: 'fixture' };
                },
                async effects(plan, db) { cleaned++; if (extra.effects) await extra.effects(plan, db); },
            });
            return { inbox, get staged() { return staged; }, get cleaned() { return cleaned; } };
        }
        await t.test('real session DDL retains indexes/FK and v2 readiness rejects missing marker or damaged schema', async () => {
            const [indexes] = await pool.execute('SHOW INDEX FROM sessions');
            assert.ok(indexes.some(row => row.Key_name === 'idx_sso_sid' && row.Column_name === 'sso_sid'));
            assert.ok(indexes.some(row => row.Key_name === 'user_id' && row.Column_name === 'user_id'));
            await assert.rejects(pool.execute('INSERT INTO sessions(session_id,user_id,last_seen,last_sign_in) VALUES(?,?,NOW(),NOW())', ['orphan', crypto.randomBytes(16)]), { code: 'ER_NO_REFERENCED_ROW_2' });
            const { assertSsoEventV2Ready } = require('../db/ssoEventV2Migration');
            await assert.rejects(assertSsoEventV2Ready(pool), /migration 056/);
            await pool.execute("INSERT INTO schema_migrations VALUES('056_signed_sso_event_receipts')"); await assertSsoEventV2Ready(pool);
            await pool.execute('ALTER TABLE sso_event_inbox_v2 DROP COLUMN completed_at');
            await assert.rejects(assertSsoEventV2Ready(pool), /migration 056/);
            await pool.execute('ALTER TABLE sso_event_inbox_v2 ADD COLUMN completed_at DATETIME(6) NULL'); await assertSsoEventV2Ready(pool);
        });
        await t.test('concurrent duplicates serialize effects and commit one domain mutation', async () => {
            const entered = deferred(), release = deferred(), e = makeEvent();
            const f = counterInbox({ effects: async () => { entered.resolve(); await release.promise; } });
            const first = f.inbox.process(binding([e])); await entered.promise;
            let secondDone = false; const second = f.inbox.process(binding([e])).then(() => { secondDone = true; });
            await new Promise(resolve => setTimeout(resolve, 30));
            assert.equal(secondDone, false); assert.equal(f.staged, 1); assert.equal(f.cleaned, 1);
            release.resolve(); await Promise.all([first, second]);
            assert.equal(await value(e.id), '1'); assert.equal((await receipt(e.id)).state, 'completed');
            assert.equal(f.staged, 1); assert.equal(f.cleaned, 1);
        });
        await t.test('cache failure leaves committed effect plan; later retries do not repeat domain SQL', async () => {
            const e = makeEvent(); let fail = true;
            const f = counterInbox({ effects: async () => { if (fail) throw Error('cache_unavailable'); } });
            await assert.rejects(f.inbox.process(binding([e])), /cache_unavailable/);
            assert.equal(await value(e.id), '1'); assert.equal((await receipt(e.id)).state, 'effects_pending');
            fail = false; await f.inbox.process(binding([e]));
            assert.equal(await value(e.id), '1'); assert.equal(f.staged, 1); assert.equal(f.cleaned, 2);
        });
        for (const [number, after] of [[1, false], [1, true], [2, false], [2, true]]) {
            await t.test(`unknown commit ${number}, applied=${after}, cannot acknowledge or double-apply SQL`, async () => {
                const e = makeEvent(), f = counterInbox(), beforeDestroyed = destroyed;
                commits = 0; commitFault = { number, after };
                await assert.rejects(f.inbox.process(binding([e])), /unknown_commit/);
                assert.equal(destroyed, beforeDestroyed + 1);
                await f.inbox.process(binding([e]));
                assert.equal(await value(e.id), '1'); assert.equal((await receipt(e.id)).state, 'completed');
                assert.equal(f.staged, number === 1 && !after ? 2 : 1);
                assert.equal(f.cleaned, number === 2 && !after ? 2 : 1);
            });
        }
        await t.test('oversized effect plan rolls back business writes and identity reservation together', async () => {
            const e = makeEvent(), f = counterInbox({ stage: async () => ({ padding: 'x'.repeat(262145) }) });
            await assert.rejects(f.inbox.process(binding([e])), /effect_plan/);
            assert.equal(await value(e.id), undefined); assert.equal(await receipt(e.id), undefined);
        });
        await t.test('rollback failure discards its connection and preserves no uncommitted business write', async () => {
            const e = makeEvent(), f = counterInbox({ stage: async () => { throw Error('stage_failed'); } }), before = destroyed;
            rollbackFault = true; await assert.rejects(f.inbox.process(binding([e])), /stage_failed/);
            assert.equal(destroyed, before + 1); assert.equal(await value(e.id), undefined); assert.equal(await receipt(e.id), undefined);
        });
        await t.test('immutable same-ID payload conflict rejects before another effect; unsupported mixed batch has none', async () => {
            const e = makeEvent(), f = counterInbox(); await f.inbox.process(binding([e]));
            await assert.rejects(f.inbox.process(binding([{ ...e, payload: { site_name: 'Changed' } }])), error => error instanceof EventRejected && error.code === 'event_conflict');
            const fresh = makeEvent();
            await assert.rejects(f.inbox.process(binding([fresh, makeEvent('future.unknown', {})])), error => error.code === 'unsupported_event');
            assert.equal(await receipt(fresh.id), undefined); assert.equal(f.staged, 1);
        });
        await t.test('a transient state conflict retains protective SQL and can later become completed', async () => {
            const e = makeEvent(); let retry = true;
            const f = counterInbox({ stage: async () => ({ kind: 'fixture', retry }) });
            await assert.rejects(f.inbox.process(binding([e])), /authority_unavailable/);
            assert.equal((await receipt(e.id)).state, 'retry_pending');
            retry = false; await f.inbox.process(binding([e])); assert.equal((await receipt(e.id)).state, 'completed');
        });
        await t.test('an unavailable role member does not starve a later unrelated logout', async () => {
            const a = await addUser(), b = await addUser(), session = await addSession(b), epoch = crypto.randomUUID();
            const initial = makeEvent('account.roles_change', { sub: a.sub, role_id: 2, authority_epoch: epoch, authority_revision: '1' });
            await productionInbox().process(binding([initial]));
            const retrying = makeEvent('account.roles_change', { ...initial.payload, authority_epoch: crypto.randomUUID(), authority_revision: '2' });
            const logout = makeEvent('logout', { sub: b.sub, sid: session.sid });
            await assert.rejects(productionInbox().process(binding([retrying, logout])), /authority_unavailable/);
            assert.equal((await receipt(retrying.id)).state, 'retry_pending'); assert.equal((await receipt(logout.id)).state, 'completed');
            assert.equal((await pool.execute('SELECT COUNT(*) n FROM sessions WHERE session_id=?', [session.local]))[0][0].n, 0);
        });
        await t.test('damaged receipt stays unavailable while a later logout still completes', async () => {
            const metadata = makeEvent('org.settings', { site_name: 'Recorded' }); await productionInbox().process(binding([metadata]));
            const original = await receipt(metadata.id);
            await pool.execute("UPDATE sso_event_inbox_v2 SET payload_digest='damaged' WHERE event_id=?", [metadata.id]);
            const user = await addUser(), session = await addSession(user), logout = makeEvent('logout', { sub: user.sub, sid: session.sid });
            await assert.rejects(productionInbox().process(binding([metadata, logout])), error => !(error instanceof EventRejected));
            assert.equal((await receipt(logout.id)).state, 'completed');
            assert.equal((await pool.execute('SELECT COUNT(*) n FROM sessions WHERE session_id=?', [session.local]))[0][0].n, 0);
            await pool.execute("UPDATE sso_event_inbox_v2 SET payload_digest=?,state='effects_pending',effect_plan='[]' WHERE event_id=?", [original.payload_digest, metadata.id]);
            const next = await addSession(user), again = makeEvent('logout', { sub: user.sub, sid: next.sid });
            await assert.rejects(productionInbox().process(binding([metadata, again])), error => !(error instanceof EventRejected));
            assert.equal((await receipt(again.id)).state, 'completed');
        });
        await t.test('real logout keeps exact cache cleanup after SQL deletion and detects Redis MULTI errors', async () => {
            const sub = crypto.randomUUID(), uid = sub.replace(/-/g, ''), sid = crypto.randomUUID(), local = 'local-' + crypto.randomUUID();
            await pool.execute('INSERT INTO users(user_id,role_id) VALUES(?,2)', [Buffer.from(uid, 'hex')]);
            await pool.execute('INSERT INTO sessions(session_id,user_id,sso_sid,last_seen,last_sign_in) VALUES(?,?,?,NOW(),NOW())', [local, Buffer.from(uid, 'hex'), sid]);
            await redis.hset('session:user:' + local, 'user_id', uid); await redis.sadd('user:sessions:' + uid, local);
            await redis.set('dirty:session:user', 'wrong-type');
            const e = makeEvent('logout', { sub, sid });
            await assert.rejects(productionInbox().process(binding([e])), /session_cache_cleanup_failed/);
            assert.equal((await pool.execute('SELECT COUNT(*) n FROM sessions WHERE session_id=?', [local]))[0][0].n, 0);
            assert.equal((await receipt(e.id)).state, 'effects_pending');
            assert.equal(JSON.parse((await receipt(e.id)).effect_plan).sessions[0].id, local);
            await redis.del('dirty:session:user'); await productionInbox().process(binding([e]));
            assert.equal((await receipt(e.id)).state, 'completed'); assert.equal(await redis.exists('session:user:' + local), 0);
            assert.equal((await pool.execute('SELECT revoked FROM sso_session_state WHERE sso_sid=?', [sid]))[0][0].revoked, 1);
        });
        await t.test('real avatar replay retries cache work without overwriting a newer SQL filename', async () => {
            const sub = crypto.randomUUID(), uid = sub.replace(/-/g, ''), old = sub + '-1111111111111111.webp', newer = sub + '-2222222222222222.webp';
            await pool.execute('INSERT INTO users(user_id,role_id,sso_avatar) VALUES(?,2,?)', [Buffer.from(uid, 'hex'), old]);
            const cache = require('../services/cache/userCache'), original = cache.invalidate;
            const e = makeEvent('account.profile_change', { sub, avatar: null });
            cache.invalidate = async () => { throw Error('synthetic_cache_failure'); };
            try { await assert.rejects(productionInbox().process(binding([e])), /cache_failure/); }
            finally { cache.invalidate = original; }
            await pool.execute('UPDATE users SET sso_avatar=? WHERE user_id=?', [newer, Buffer.from(uid, 'hex')]);
            await productionInbox().process(binding([e]));
            assert.equal((await pool.execute('SELECT sso_avatar FROM users WHERE user_id=?', [Buffer.from(uid, 'hex')]))[0][0].sso_avatar, newer);
            assert.equal((await receipt(e.id)).state, 'completed');
        });
        await t.test('v2 identity receipts share the profile transaction, retry cache effects and fence old avatar writes', async () => {
            const { sub, userId } = await addUser(), id = Buffer.from(userId,'hex');
            const inbox = productionInbox(), cache = require('../services/cache/userCache');
            const prior = sub + '-1111111111111111.webp', current = sub + '-2222222222222222.webp';
            await pool.execute('UPDATE users SET has_signed_in=1,sso_avatar=? WHERE user_id=?', [prior, id]);
            const notice = (profile_revision, profile) => makeEvent('account.identity_change', { sub, profile_revision, profile });
            const first = notice('9007199254740994', { name:'First', picture:null, preferred_username:'early' });
            const next = notice('9007199254740995', { name:'Latest', picture:current, preferred_username:'latest' });
            const state = async () => (await pool.execute('SELECT display_name,username,sso_avatar,CAST(profile_revision AS CHAR) AS rev,has_signed_in,role_id FROM users WHERE user_id=?', [id]))[0][0];
            const avatar = require('../lib/oidc'), seen = [];
            avatar.fetchInternalAvatar = async file => { seen.push(file); return null; };
            const original = cache.invalidate;
            try {
                const invalid = notice('9007199254740996', { name:'Partial' });
                await assert.rejects(inbox.process(binding([first, invalid])), { code:'invalid_event' });
                assert.equal(await receipt(first.id), undefined);
                await cache.getUserMeta(userId);
                cache.invalidate = async () => { throw Error('synthetic_cache_failure'); };
                await assert.rejects(inbox.process(binding([first])), /synthetic_cache_failure/);
                assert.equal((await receipt(first.id)).state, 'effects_pending');
                assert.equal((await state()).username, 'early');
                cache.invalidate = original;
                await inbox.process(binding([next]));
                await inbox.process(binding([first, next]));
                await inbox.process(binding([makeEvent('account.profile_change', { sub, avatar:prior })]));
                await inbox.process(binding([notice('9007199254740993', { name:'Stale', picture:prior })]));
                await assert.rejects(inbox.process(binding([{ ...next, payload:first.payload }])), { code:'event_conflict' });
                assert.equal((await receipt(first.id)).state, 'completed');
                assert.deepEqual(await state(), { username:'latest', display_name:'Latest', sso_avatar:current,
                    rev:'9007199254740995', has_signed_in:1, role_id:2 });
                assert.equal((await cache.getUserMeta(userId)).username, 'latest');
                assert.equal((await pool.execute('SELECT 1 FROM sso_role_authority WHERE subject_id=?', [sub]))[0].length, 0);
                assert.equal((await pool.execute('SELECT 1 FROM sessions WHERE user_id=?', [id]))[0].length, 0);
                for (let n=0; n<100 && seen.length===0; n++) await new Promise(resolve => setTimeout(resolve, 5));
                assert.deepEqual(seen, [current]);
            } finally {
                cache.invalidate = original;
                // The fixture owns this process. Detached avatar reads must
                // never fall through to a real transport, even after failure.
                avatar.fetchInternalAvatar = async () => null;
            }
        });
        await t.test('v2 role and identity events share profile order and do not revive a revoked membership', async () => {
            const sub = crypto.randomUUID(), id = Buffer.from(sub.replaceAll('-',''), 'hex'), epoch = crypto.randomUUID();
            const inbox = productionInbox(), profile = {name:'Granted',picture:null};
            const notify = (name, rev) => makeEvent('account.identity_change', { sub, profile_revision:rev, profile:{name,picture:null} });
            const grant = (rev, profile_revision, name) => makeEvent('account.roles_change', {sub, role_id:2, account_status:'active',
                authority_epoch:epoch, authority_revision:rev, profile_revision, profile:{ ...profile, name }});
            const read = async () => (await pool.execute('SELECT display_name,has_signed_in FROM users WHERE user_id=?', [id]))[0][0];
            await inbox.process(binding([notify('No user', '1')]));
            assert.equal(await read(), undefined);
            await inbox.process(binding([grant('1','2','Granted'), notify('Updated', '4'), grant('2','3','Old')]));
            assert.deepEqual(await read(), { display_name:'Updated', has_signed_in:0 });
            await inbox.process(binding([grant('3','5','New grant')]));
            assert.equal((await read()).display_name, 'New grant');
            const revoke = makeEvent('account.roles_change', {sub, role_id:null, account_status:'active',
                authority_epoch:epoch, authority_revision:'4'});
            await inbox.process(binding([revoke, notify('Hidden', '6')]));
            assert.deepEqual(await read(), { display_name:'New grant', has_signed_in:0 });
            await pool.execute('UPDATE users SET has_signed_in=1 WHERE user_id=?', [id]);
            const denied = await require('../services/ssoRoleAuthority').service().read(sub);
            assert.equal(denied.blocked, 1);
            await inbox.process(binding([notify('Former user','7')]));
            assert.deepEqual(await read(), { display_name:'Former user', has_signed_in:1 });
            assert.deepEqual(await require('../services/ssoRoleAuthority').service().read(sub), denied);
        });
        await t.test('actual role SQL inbox and generic receipt commit together and epoch conflict remains retryable', async () => {
            const sub = crypto.randomUUID(), uid = sub.replace(/-/g, ''), epoch = crypto.randomUUID();
            await pool.execute('INSERT INTO users(user_id,role_id) VALUES(?,2)', [Buffer.from(uid, 'hex')]);
            const e = makeEvent('account.roles_change', { sub, role_id: 2, account_status: 'active', authority_epoch: epoch, authority_revision: '1' });
            await productionInbox().process(binding([e]));
            assert.equal((await receipt(e.id)).state, 'completed');
            const conflict = makeEvent('account.roles_change', { ...e.payload, authority_epoch: crypto.randomUUID(), authority_revision: '3' });
            await assert.rejects(productionInbox().process(binding([conflict])), /authority_unavailable/);
            await assert.rejects(productionInbox().process(binding([conflict])), /authority_unavailable/);
            assert.equal((await receipt(conflict.id)).state, 'retry_pending');
            const [[state]] = await pool.execute('SELECT blocked,refresh_pending FROM sso_role_authority WHERE subject_id=?', [sub]);
            assert.equal(state.blocked, 1); assert.equal(state.refresh_pending, 1);
        });
        await t.test('true immutable role conflict quarantines before rejection, including generic-inbox early mismatch', async () => {
            const user = await addUser(), epoch = crypto.randomUUID(), original = makeEvent('account.roles_change', {
                sub: user.sub, role_id: 2, account_status: 'active', authority_epoch: epoch, authority_revision: '1' });
            await productionInbox().process(binding([original])); const session = await addSession(user);
            const changed = { ...original, payload: { ...original.payload, role_id: null } };
            const originalReceipt = await receipt(original.id);
            await assert.rejects(productionInbox().process(binding([changed])), error => error instanceof EventRejected && error.code === 'event_conflict');
            const [[state]] = await pool.execute('SELECT blocked,refresh_pending,effects_pending,session_generation FROM sso_role_authority WHERE subject_id=?', [user.sub]);
            assert.equal(state.blocked, 1); assert.equal(state.refresh_pending, 1); assert.equal(state.effects_pending, 0);
            assert.equal((await pool.execute('SELECT COUNT(*) n FROM sessions WHERE session_id=?', [session.local]))[0][0].n, 0);
            assert.deepEqual(await receipt(original.id), originalReceipt);
            await assert.rejects(productionInbox().process(binding([changed])), { code: 'event_conflict' });
            assert.equal((await pool.execute('SELECT session_generation FROM sso_role_authority WHERE subject_id=?', [user.sub]))[0][0].session_generation, state.session_generation);
        });
        await t.test('quarantine cleanup failure is retryable and does not hold a later logout', async () => {
            const user = await addUser(), other = await addUser(), session = await addSession(other);
            const original = makeEvent('account.roles_change', { sub: user.sub, role_id: 2, authority_epoch: crypto.randomUUID(), authority_revision: '1' });
            await productionInbox().process(binding([original]));
            const changed = { ...original, payload: { ...original.payload, role_id: null } }, logout = makeEvent('logout', { sub: other.sub, sid: session.sid });
            const cache = require('../services/cache/userCache'), invalidate = cache.invalidate;
            cache.invalidate = async id => { if (id === user.userId) throw Error('quarantine_cache_unavailable'); return invalidate(id); };
            try { await assert.rejects(productionInbox().process(binding([changed, logout])), /quarantine_cache_unavailable/); }
            finally { cache.invalidate = invalidate; }
            assert.equal((await receipt(logout.id)).state, 'completed');
            const [[state]] = await pool.execute('SELECT blocked,effects_pending FROM sso_role_authority WHERE subject_id=?', [user.sub]);
            assert.equal(state.blocked, 1); assert.equal(state.effects_pending, 1);
            await assert.rejects(productionInbox().process(binding([changed])), { code: 'event_conflict' });
            assert.equal((await pool.execute('SELECT effects_pending FROM sso_role_authority WHERE subject_id=?', [user.sub]))[0][0].effects_pending, 0);
        });
        for (const reverse of [false, true]) await t.test(`mixed unavailable and immutable-conflict members preserve a later logout (reverse=${reverse})`, async () => {
            const unavailableUser = await addUser(), conflictUser = await addUser(), loggedOutUser = await addUser(), session = await addSession(loggedOutUser);
            const initial = makeEvent('account.roles_change', { sub: unavailableUser.sub, role_id: 2, authority_epoch: crypto.randomUUID(), authority_revision: '1' });
            const accepted = makeEvent('account.roles_change', { sub: conflictUser.sub, role_id: 2, authority_epoch: crypto.randomUUID(), authority_revision: '1' });
            await productionInbox().process(binding([initial, accepted]));
            const unavailable = makeEvent('account.roles_change', { ...initial.payload, authority_epoch: crypto.randomUUID(), authority_revision: '2' });
            const conflicting = { ...accepted, payload: { ...accepted.payload, role_id: null } };
            const logout = makeEvent('logout', { sub: loggedOutUser.sub, sid: session.sid });
            const members = reverse ? [conflicting, unavailable, logout] : [unavailable, conflicting, logout];
            await assert.rejects(productionInbox().process(binding(members)), error => error instanceof EventRejected && error.code === 'event_conflict');
            assert.equal((await receipt(unavailable.id)).state, 'retry_pending'); assert.equal((await receipt(logout.id)).state, 'completed');
            assert.equal((await pool.execute('SELECT COUNT(*) n FROM sessions WHERE session_id=?', [session.local]))[0][0].n, 0);
            for (const user of [unavailableUser, conflictUser]) {
                const [[state]] = await pool.execute('SELECT blocked,refresh_pending,effects_pending FROM sso_role_authority WHERE subject_id=?', [user.sub]);
                assert.equal(state.blocked, 1); assert.equal(state.refresh_pending, 1); assert.equal(state.effects_pending, 0);
            }
        });
        await t.test('fresh and duplicate same-version denied observations behind a conflict gate both retry', async () => {
            const user = await addUser(), initial = makeEvent('account.roles_change', { sub: user.sub, role_id: 2,
                account_status: 'disabled', authority_epoch: crypto.randomUUID(), authority_revision: '1' });
            await productionInbox().process(binding([initial]));
            const again = makeEvent('account.roles_change', initial.payload);
            await assert.rejects(productionInbox().process(binding([again])), /authority_unavailable/);
            await assert.rejects(productionInbox().process(binding([again])), /authority_unavailable/);
            assert.equal((await receipt(again.id)).state, 'retry_pending');
        });
        await t.test('a known legacy role receipt still rejects changed content under the same event identity', async () => {
            const sub = crypto.randomUUID(), uid = sub.replace(/-/g, ''), epoch = crypto.randomUUID();
            await pool.execute('INSERT INTO users(user_id,role_id) VALUES(?,2)', [Buffer.from(uid, 'hex')]);
            const e = makeEvent('account.roles_change', { sub, role_id: 2, authority_epoch: epoch, authority_revision: '1' });
            await require('../services/ssoRoleAuthority').service().processEvent(e);
            await assert.rejects(productionInbox().process(binding([{ ...e, payload: { ...e.payload, role_id: null, authority_revision: '0' } }])),
                error => error instanceof EventRejected && error.code === 'event_conflict');
            assert.equal(await receipt(e.id), undefined);
            assert.equal((await pool.execute('SELECT role_id FROM users WHERE user_id=?', [Buffer.from(uid, 'hex')]))[0][0].role_id, 2);
            assert.equal((await pool.execute('SELECT blocked FROM sso_role_authority WHERE subject_id=?', [sub]))[0][0].blocked, 0, 'stale conflict must not undo a newer grant');
        });
        await t.test('SID subject mismatch is unavailable and cannot become an authenticated permanent rejection', async () => {
            const sid = crypto.randomUUID(), owner = crypto.randomUUID(), wrong = crypto.randomUUID();
            await pool.execute('INSERT INTO sso_session_state(sso_sid,subject_id) VALUES(?,?)', [sid, Buffer.from(owner.replace(/-/g, ''), 'hex')]);
            const e = makeEvent('logout', { sub: wrong, sid });
            await assert.rejects(productionInbox().process(binding([e])), error => !(error instanceof EventRejected) && error.message === 'sso_session_binding_mismatch');
            assert.equal(await receipt(e.id), undefined);
            assert.equal((await pool.execute('SELECT revoked FROM sso_session_state WHERE sso_sid=?', [sid]))[0][0].revoked, 0);
        });
        await t.test('signed permanent catalog rejection survives automatic force snapshots while immutable history stays', async () => {
            const store = require('../services/ssoCatalogStore').createCatalogStore(pool);
            const snapshot = await store.snapshot(), job = await store.claim(); assert.equal(job.event.id, snapshot.id);
            await store.finish(job, false, { errorCode: 'peer_rejected_invalid_event' });
            await store.snapshot({ force: true }); assert.equal(await store.claim(), null);
            const [[row]] = await pool.execute('SELECT status,last_error_code,payload FROM sso_pending_events WHERE id=?', [snapshot.id]);
            assert.equal(row.status, 'dead'); assert.equal(row.last_error_code, 'peer_rejected_invalid_event');
            assert.equal(JSON.parse(row.payload).catalog_epoch, snapshot.payload.catalog_epoch);
            const recovery = require('../services/ssoEventRecovery');
            const visible = await recovery.inspectDeadEvents(pool);
            assert.ok(visible.some(item => item.id === snapshot.id)); assert.ok(visible.every(item => !Object.hasOwn(item, 'payload')));
            await assert.rejects(recovery.retryDeadEvent(pool, snapshot.id, 'peer_rejected_event_conflict'), /recovery_state_changed/);
            await recovery.retryDeadEvent(pool, snapshot.id, 'peer_rejected_invalid_event');
            const retry = await store.claim(); assert.equal(retry.event.id, snapshot.id); assert.deepEqual(retry.event.payload, snapshot.payload);
            await store.finish(retry, true);
        });
        await t.test('verified installer completion settles only matching current unleased catalog, including prior NACK', async () => {
            const store = require('../services/ssoCatalogStore').createCatalogStore(pool), snapshot = await store.snapshot({ force: true }), job = await store.claim();
            assert.ok(job); assert.equal(job.event.id, snapshot.id); await store.finish(job, false, { errorCode: 'peer_rejected_invalid_event' });
            assert.equal(await store.settlePublishedCatalog({ ...snapshot, payload: { ...snapshot.payload, site_name: 'Wrong bytes' } }), false);
            assert.equal(await store.settlePublishedCatalog(snapshot), true);
            const [[done]] = await pool.execute('SELECT status,last_error_code FROM sso_pending_events WHERE id=?', [snapshot.id]);
            assert.equal(done.status, 'delivered'); assert.equal(done.last_error_code, null);
            await store.snapshot({ force: true }); const leased = await store.claim(); assert.ok(leased);
            assert.equal(await store.settlePublishedCatalog(snapshot), false);
            await store.finish(leased, false); assert.equal(await store.settlePublishedCatalog(snapshot), true);
        });
        await t.test('superseded peer rejections remain visible, but cannot be retried or settled as current', async () => {
            const store = require('../services/ssoCatalogStore').createCatalogStore(pool), snapshot = await store.snapshot({ force: true }), job = await store.claim();
            assert.ok(job); await store.finish(job, false, { errorCode: 'peer_rejected_invalid_event' });
            await pool.execute("UPDATE site_settings SET setting_value='Newer catalog' WHERE setting_key='site_name'");
            const newer = await store.snapshot(); assert.notEqual(newer.id, snapshot.id);
            const visible = await require('../services/ssoEventRecovery').inspectDeadEvents(pool);
            assert.ok(visible.some(item => item.id === snapshot.id && item.status === 'superseded' && item.last_error_code === 'peer_rejected_invalid_event'));
            assert.equal(await store.settlePublishedCatalog(snapshot), false);
            await assert.rejects(require('../services/ssoEventRecovery').retryDeadEvent(pool, snapshot.id, 'peer_rejected_invalid_event'));
            const next = await store.claim(); assert.ok(next); await store.finish(next, true);
        });
        await t.test('legacy catalog callers discard unknown COMMIT and failed rollback connections too', async () => {
            const store = require('../services/ssoCatalogStore').createCatalogStore(pool);
            await pool.execute("UPDATE site_settings SET setting_value='Commit closure' WHERE setting_key='site_name'");
            const before = destroyed; commits = 0; commitFault = { number: 1, after: true };
            await assert.rejects(store.snapshot(), /unknown_commit/); assert.equal(destroyed, before + 1);
            const [[stored]] = await pool.execute('SELECT event_id FROM sso_catalog_state WHERE singleton=1');
            assert.equal((await store.snapshot()).id, stored.event_id);
            await pool.execute("UPDATE site_settings SET setting_value=? WHERE setting_key='site_name'", ['bad\0name']); rollbackFault = true;
            await assert.rejects(store.snapshot(), /invalid_catalog_name/); assert.equal(destroyed, before + 2);
            await pool.execute("UPDATE site_settings SET setting_value='Commit closure' WHERE setting_key='site_name'");
        });
        await t.test('oversized logout cleanup never rolls back revocation; cached sessions remain unable to authenticate', async () => {
            const user = await addUser(), sid = crypto.randomUUID();
            const ids = Array.from({ length: 3000 }, (_, index) => String(index).padStart(6, '0') + '-' + 'x'.repeat(85));
            for (let offset = 0; offset < ids.length; offset += 250) {
                const chunk = ids.slice(offset, offset + 250), placeholders = chunk.map(() => '(?,?,?,NOW(),NOW())').join(',');
                await pool.execute('INSERT INTO sessions(session_id,user_id,sso_sid,last_seen,last_sign_in) VALUES' + placeholders,
                    chunk.flatMap(id => [id, Buffer.from(user.userId, 'hex'), sid]));
            }
            const cache = require('../services/cache/sessionCache'), sessions = require('../config/session');
            for (const id of ids.slice(0, 3)) await cache.createSession(id, { userId: user.userId, lastSignIn: Date.now(), lastSeen: Date.now(), ssoSid: sid, roleGeneration: '0' }, 3600);
            const e = makeEvent('logout', { sub: user.sub, sid }); await productionInbox().process(binding([e]));
            const plan = JSON.parse((await receipt(e.id)).effect_plan); assert.equal(plan.cache_cleanup, 'sql_authority_only'); assert.deepEqual(plan.sessions, []);
            assert.equal((await pool.execute('SELECT COUNT(*) n FROM sessions WHERE sso_sid=?', [sid]))[0][0].n, 0);
            assert.equal(await redis.exists('session:user:' + ids[0]), 1, 'fixture must leave the old cache behind');
            assert.equal(await sessions.getSessionById(ids[0]), null); assert.equal(await sessions.getSession(ids[0]), null);
            const res = { locals: {}, clearCookie() {} }; let next = false;
            await require('../middleware/auth').loadUser({ cookies: { sid: ids[1] }, headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res, () => { next = true; });
            assert.equal(next, true); assert.equal(res.locals.user, null);
            await redis.sadd('dirty:session:user', ids[2]);
            await require('../services/flusher').flushDirtyUserSessions();
            assert.equal((await pool.execute('SELECT COUNT(*) n FROM sessions WHERE sso_sid=?', [sid]))[0][0].n, 0, 'cache flusher must not recreate deleted membership');
            await assert.rejects(sessions.createSession(user.userId, null, null, sid), /sso_session_revoked/);
        });
        await t.test('real settings and sync request use the inbox transaction and complete durable SQL effects', async () => {
            const settings = makeEvent('org.settings', { site_name: 'Updated organization' });
            const sync = makeEvent('roles.sync_request', {});
            await productionInbox().process(binding([settings, sync]));
            assert.equal(await value('sso_org_name'), 'Updated organization');
            assert.equal((await receipt(settings.id)).state, 'completed'); assert.equal((await receipt(sync.id)).state, 'completed');
        });
        await t.test('unusable optional organization metadata is a no-op and does not block logout', async () => {
            const previous = await value('sso_org_name'), user = await addUser(), session = await addSession(user);
            const metadata = [null, '', ' ', 12, {}].map(site_name => makeEvent('org.settings', { site_name }));
            const logout = makeEvent('logout', { sub: user.sub, sid: session.sid });
            await productionInbox().process(binding([...metadata, logout])); assert.equal(await value('sso_org_name'), previous);
            assert.equal((await receipt(logout.id)).state, 'completed');
        });
    } finally {
        for (const table of tables.toReversed()) await rawPool.execute('DROP TABLE IF EXISTS ' + prefix + table).catch(() => {});
        await rawPool.end(); await redis.quit(); fs.rmSync(directory, { recursive: true, force: true });
    }
});
