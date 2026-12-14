'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { once } = require('node:events');
const express = require('express');
const root = path.join(__dirname, '..');
function load(relative, dependencies, globals = {}) {
 const module = { exports: {} }, filename = path.join(root, relative);
 vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports, Buffer, URL, URLSearchParams, console,
  __dirname: path.dirname(filename), require(name) { assert.ok(Object.hasOwn(dependencies, name), 'Explicit fixture dependency: ' + name); return dependencies[name]; }, ...globals }, { filename });
 return module.exports;
}
async function fixture({ legacy = false, native = false } = {}) {
 const { runtimePair } = await import('./fixtures/pqc/runtime-fixtures.js');
 const pair = await runtimePair(), issuer = pair.a.issuer, client = pair.b.issuer, origin = pair.b.issuer;
 const settings = new Map([['sso_issuer', issuer], ['sso_client_id', client], ['sso_account_portal_url', 'https://portal.example'], ['site_protocol', 'https'], ['site_hostname', new URL(origin).host]]);
 const writes = [], guards = [], rotations = [], wire = []; let rejectRotation = false;
 const cache = { getSetting: async (key, fallback) => settings.has(key) ? settings.get(key) : fallback, invalidate: async () => {} };
 const oidc = load('lib/oidc.js', { crypto: require('node:crypto'), fs: { existsSync() { assert.fail('No legacy key read'); } }, path,
  '../services/cache/settingsCache': cache, '../services/clientSigningKeys': require('../services/clientSigningKeys'), '../services/s2sFetch': { s2sFetch() { assert.fail('No configuration network I/O'); } },
  './pqc/scopedChallenge.js': require('../lib/pqc/scopedChallenge.js'), './ssoProtocolPolicy': { BACKCHANNEL_PROTOCOL: 2 }, './ssoCrypto': require('../lib/ssoCrypto'), './ssoSignaturePolicy': require('../lib/ssoSignaturePolicy'), './pqApplicationAdapter': require('../lib/pqApplicationAdapter') },
  { process: { env: { SSO_ISSUER: issuer, OIDC_CLIENT_ID: client, OIDC_REDIRECT_URI: origin + '/auth/callback' } } });
 if (!legacy) oidc.installPqRuntime(pair.b.runtime, { issuer: client, peer: issuer, origin });
 const authorized = (req, res, next) => { guards.push('auth'); res.locals.user = { permission_level: 0 }; next(); };
 const permission = name => { assert.equal(name, 'manageSite'); return (_req, _res, next) => { guards.push('manageSite'); next(); }; };
 const stepup = name => { assert.equal(name, 'settings'); return (_req, _res, next) => { guards.push('settings'); next(); }; };
 const token = { setSetting: async (key, value) => { writes.push([key, value]); settings.set(key, value); } };
 // Rotation is a transport-boundary observation only: no real key mutation.
 const api = { ...oidc, rotateClientKey: async operationId => { assert.match(operationId, /^[a-f0-9-]{36}$/); rotations.push(operationId); if (rejectRotation) { rejectRotation = false; throw Error('Synthetic uncertain request'); } return { profile: 'pq', state: 'pending', rotation: { id: operationId, phase: 'staged' } }; } };
 const ssoRouter = load('routes/api/sso.js', { express,
  '../../middleware/installer': { isNativePq: () => native }, '../../lib/pqc/runtime.js': require('../lib/pqc/runtime.js'), '../../middleware/auth': { requireAuth: authorized }, '../../middleware/permissions': { checkPermission: permission },
  '../../middleware/stepup': { requireStepup: stepup }, '../../services/cache/settingsCache': cache, '../../services/tokenService': token, '../../services/mtlsService': {}, '../../lib/oidc': api,
  '../../services/hostValidation': require('../services/hostValidation') });
 const pool = { async execute(sql, values) { assert.match(sql, /^INSERT INTO site_settings/); writes.push(values); settings.set(values[0], values[1]); return []; } };
 // Compile the exact selected route, not a handwritten copy of its handler.
 const adminSource = fs.readFileSync(path.join(root, 'routes/api/admin.js'), 'utf8');
 const start = adminSource.indexOf("router.put('/admin/settings',"), end = adminSource.indexOf('\n});', start) + 4;
 assert.ok(start > 0 && end > start);
 const adminRouter = express.Router();
 vm.runInNewContext(adminSource.slice(start, end), { router: adminRouter, requireAuth: authorized, checkPermission: permission, requireStepup: stepup, getPool: () => pool,
  ...require('../services/hostValidation'), console, require(name) { if (name === '../../lib/oidc') return api; if (name === '../../services/cache/settingsCache') return cache; if (name === '../../services/ssoEvents') return { reportRoles: async () => {} }; assert.fail(name); } });
 const app = express(); app.use((req, _res, next) => { req.on('data', data => { if (req.url.includes('rotate-client-key')) wire.push({ body: data.toString(), type: req.headers['content-type'] }); }); next(); }); app.use(express.json()); app.use('/api', ssoRouter, adminRouter);
 app.use((_error, _req, res, _next) => res.status(500).json({ error: 'fixture_failure' }));
 const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); const base = 'http://127.0.0.1:' + server.address().port;
 return { pair, oidc, settings, writes, guards, rotations, wire, issuer, client, origin, base, rejectOnce() { rejectRotation = true; },
  async put(route, body) { return fetch(base + route, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); },
  async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await pair.close(); } };
}
test('normalized SSO identity changes reject before every write; unchanged identity allows portal edits', async () => {
 const f = await fixture(); try {
  const body = { issuer: f.issuer, client_id: f.client, account_portal: 'https://new-portal.example' };
  for (const change of [{ issuer: 'https://other.example' }, { client_id: 'other-client' }, { issuer: 'http://a.example' }]) {
   const response = await f.put('/api/sso/config', { ...body, ...change }); assert.equal(response.status, 422); assert.equal(f.writes.length, 0);
  }
  const response = await f.put('/api/sso/config', body); assert.equal(response.status, 204); assert.equal(f.settings.get('sso_account_portal_url'), body.account_portal);
  assert.equal(f.settings.get('sso_issuer'), f.issuer); assert.equal(f.settings.get('sso_client_id'), f.client); await f.oidc.loadConfig({ strict: true });
  assert.deepEqual(f.guards.slice(0, 3), ['auth', 'manageSite', 'settings']);
 } finally { await f.close(); }
});
test('site origin fields reject before SQL writes, including partial updates and redirect-string drift', async () => {
 const f = await fixture(); try {
  for (const change of [{ site_hostname: 'other.example' }, { site_protocol: 'http' }, { site_hostname: 'B.EXAMPLE' }, { site_hostname: 'b.example:443' }, { site_protocol: 'javascript', site_name: 'Must not persist' }]) {
   const response = await f.put('/api/admin/settings', change); assert.equal(response.status, 422); assert.equal(f.writes.length, 0);
  }
  assert.equal((await f.put('/api/admin/settings', { site_protocol: 'https', site_hostname: 'https://b.example/ignored', site_name: 'Updated name' })).status, 204);
  assert.equal(f.settings.get('site_hostname'), 'b.example'); assert.equal(f.settings.get('site_name'), 'Updated name'); await f.oidc.loadConfig({ strict: true });
  assert.deepEqual(f.guards.slice(0, 3), ['auth', 'manageSite', 'settings']);
 } finally { await f.close(); }
});
test('actual rotate handler and apiFetch send one JSON object and reuse uncertain operation UUID', async () => {
 const f = await fixture(); try {
  const { apiFetch } = await import('../client/src/api.js');
  const source = fs.readFileSync(path.join(root, 'client/src/components/SsoSettings.jsx'), 'utf8'), start = source.indexOf('  const rotateKey = async () => {'), end = source.indexOf('\n  // --- mTLS ---', start);
  assert.ok(start > 0 && end > start); let generated = 0;
  const id = 'c2f4edb8-193f-4825-b960-444a258e1631', operation = { current: null };
  const rotate = vm.runInNewContext(source.slice(start, end) + '\nrotateKey;', { isDirty: false, pqKey: true, config: { client_key: { kid: 'old' } },
   rotationOperation: operation, unresolvedRotation: { current: null }, keyReadGeneration: { current: 0 }, crypto: { randomUUID() { generated++; return id; } },
   apiFetch: (url, options) => apiFetch(f.base + url, options), setRotating() {}, setKeyChecked() {}, loadKey: async () => null, showToast() {}, validKeyStatus: value => value?.profile === 'pq', setConfig() {}, setOrig() {} });
  f.rejectOnce(); await rotate(); assert.equal(operation.current, id); await rotate(); assert.equal(operation.current, null);
  assert.equal(generated, 1); assert.deepEqual(f.rotations, [id, id]); assert.equal(f.wire.length, 2);
  for (const sent of f.wire) { assert.equal(sent.type, 'application/json'); assert.deepEqual(JSON.parse(sent.body), { operationId: id }); }
 } finally { await f.close(); }
});

test('explicit unconfigured legacy settings remain editable', async () => {
 const f = await fixture({ legacy: true }); try {
  assert.equal((await f.put('/api/sso/config', { issuer: 'https://other.example', client_id: 'other-client', account_portal: 'https://portal.example' })).status, 204);
  assert.equal((await f.put('/api/admin/settings', { site_protocol: 'http', site_hostname: 'legacy.example' })).status, 204);
  assert.equal(f.settings.get('sso_client_id'), 'other-client'); assert.equal(f.settings.get('site_protocol'), 'http');
 } finally { await f.close(); }
});

test('SSO config keeps the business URL distinct from the public trust anchor on native and migrated clients', async () => {
 for (const [native,legacy] of [[true,false],[false,false],[false,true]]) {
  const f = await fixture({ native,legacy });
  try {
   const response = await fetch(f.base + '/api/sso/config');
   assert.equal(response.status, 200);
   const config = await response.json();
   assert.equal(config.jwks, f.origin + (native ? '/pq-directory/v1/jwks' : '/.well-known/jwks.json'));
   if (legacy) { assert.equal(config.directory,null); continue; }
   assert.equal(config.directory.jwks_uri, f.origin + '/pq-directory/v2/jwks');
   assert.equal(config.directory.jwks.issuer, config.client_id);
   assert.equal(config.directory.jwks.keys.length, 1);
   assert.equal(config.directory.jwks.keys[0].alg, 'ML-DSA-87');
   assert.deepEqual(Object.keys(config.directory.jwks.keys[0]).sort(), ['alg','kid','kty','pub','use']);
  } finally { await f.close(); }
 }
});
