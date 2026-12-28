'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../lib/ssoProtocolPolicy.js'), 'utf8');
function load(value) {
    const module = { exports: {} }, env = value === undefined ? {} : { SSO_BACKCHANNEL_PROTOCOL: value };
    vm.runInNewContext('(function(module,exports){' + source + '\n})', { process: { env } })(module, module.exports);
    return { policy: module.exports, env };
}
test('protocol policy defaults to v1 and accepts only explicit exact versions', () => {
    assert.equal(load(undefined).policy.BACKCHANNEL_PROTOCOL, 1);
    assert.equal(load('1').policy.BACKCHANNEL_PROTOCOL, 1);
    assert.equal(load('2').policy.BACKCHANNEL_PROTOCOL, 2);
    for (const value of ['', '0', '3', ' 2', '2 ', 'true', '2,1', 'synthetic-secret']) {
        assert.throws(() => load(value), error => {
            assert.equal(error.message, 'Invalid SSO_BACKCHANNEL_PROTOCOL; use 1 or 2.'); return true;
        });
    }
});
test('the process policy cannot downgrade when environment data changes during a job', () => {
    const f = load('2'); f.env.SSO_BACKCHANNEL_PROTOCOL = '1';
    assert.equal(f.policy.BACKCHANNEL_PROTOCOL, 2);
});
test('actual installed boot asserts v2 schema after lenient migrations and cannot swallow readiness failure', async () => {
    const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    const start = server.indexOf('    if (process.env.DB_HOST && process.env.DB_NAME)', server.indexOf('// Run database migrations'));
    const end = server.indexOf('\n    if (shuttingDown) return;', start);
    assert.ok(start > 0 && end > start);
    const code = '(async()=>{' + server.slice(start, end) + '})()';
    for (const [version, required] of [[1, false], [2, false], [2, true]]) {
        let checked = 0, strict;
        const run = vm.runInNewContext(code, { pqBootstrap: { required }, process: { env: { DB_HOST: 'fixture', DB_NAME: 'fixture' } }, shuttingDown: false, safeError: () => 'synthetic', console: { error() {} },
            require: id => ({ './db/migrations': { runMigrations: async options => { strict = options.strict; throw Error('migration_failed'); } },
                './lib/ssoProtocolPolicy': { BACKCHANNEL_PROTOCOL: version }, './config/database': { getPool: () => ({}) },
                './db/userDirectoryMigration': { reconcileUserDirectory: async () => {} },
                './db/ssoEventV2Migration': { assertSsoEventV2Ready: async () => { checked++; throw Error('schema_missing'); } } })[id] });
        if (required) await assert.rejects(run, /migration_failed/);
        else if (version === 2) await assert.rejects(run, /schema_missing/);
        else await run;
        assert.equal(strict, required);
        assert.equal(checked, !required && version === 2 ? 1 : 0);
    }
});

test('installed startup cannot swallow a missing 058 marker on either backchannel', async () => {
    const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    const start = server.indexOf('    if (process.env.DB_HOST && process.env.DB_NAME)', server.indexOf('// Run database migrations'));
    const end = server.indexOf('\n    if (shuttingDown) return;', start);
    assert.ok(start > 0 && end > start);
    const code = '(async()=>{' + server.slice(start, end) + '})()';
    for (const version of [1, 2]) for (const required of [true, false]) {
        const run = vm.runInNewContext(code, {
            process: { env: { DB_HOST: 'fixture', DB_NAME: 'fixture' } }, pqBootstrap: { required },
            shuttingDown: false, safeError: () => 'synthetic', console: { error() {} },
            require: id => ({
                './db/migrations': { runMigrations: async () => { if (!required) throw Error('legacy migrations failed'); } },
                './lib/ssoProtocolPolicy': { BACKCHANNEL_PROTOCOL: version },
                './config/database': { getPool: () => ({}) },
                './db/ssoEventV2Migration': { assertSsoEventV2Ready: async () => {} },
                './db/userDirectoryMigration': { reconcileUserDirectory: async () => { throw Error('missing 058'); } },
            })[id],
        });
        await assert.rejects(run, /missing 058/);
    }
});
