'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { evidence, createSessionSignatureGate, createSessionPolicyController } = require('../lib/sessionSignaturePolicy');
const proof = { algorithm: 'ML-DSA-65', kid: 'previously-published', issuer: 'https://issuer.example.invalid', revision: '8', policy: 'required' };
const policy = () => ({ issuer: proof.issuer, algorithms: ['ML-DSA-65'], revokedKids: [], assertCurrent() {} });
test('evidence is an exact bounded SQL record; null is legacy and malformed non-null never becomes legacy', () => {
    assert.equal(evidence(null), null); assert.equal(evidence(undefined), null); assert.deepEqual(evidence(JSON.stringify(proof)), proof);
    for (const value of ['null', '', '{}', '[]', false, { ...proof, secret: 'extra' }, { ...proof, kid: '' }, { ...proof, policy: '\n' }, { ...proof, algorithm: 'ML-DSA-87' }]) assert.throws(() => evidence(value), /session_policy_unavailable/);
});
test('explicit session policy accepts legacy only with Ed, retains retired PQ keys, and honors revocation', async () => {
    const selected = policy(), gate = createSessionSignatureGate({ sessionPolicy: async () => selected });
    assert.equal(await gate.check(null), false); assert.equal(await gate.check(proof), true);
    selected.revokedKids = [proof.kid]; assert.equal(await gate.check(proof), false); selected.revokedKids = [];
    assert.equal(await gate.check({ ...proof, issuer: 'https://other.example.invalid' }), false);
    selected.algorithms = ['EdDSA', 'ML-DSA-65']; assert.equal(await gate.check(null), true); assert.equal(await gate.check(proof), true);
    assert.equal(await gate.check({ ...proof, algorithm: 'EdDSA' }), true);
});
test('unknown and malformed trusted inputs fail retryably without manufacturing Ed fallback', async () => {
    assert.throws(() => createSessionSignatureGate(), /session_policy_unavailable/);
    for (const selected of [undefined, null, {}, { ...policy(), algorithms: [] }, { ...policy(), algorithms: new Array(1) }, { ...policy(), algorithms: ['EdDSA', 'EdDSA'] }, { ...policy(), algorithms: ['RS256'] }, { ...policy(), revokedKids: undefined }, { ...policy(), revokedKids: new Array(1) }, { ...policy(), revokedKids: ['same', 'same'] }, { ...policy(), assertCurrent: undefined }]) {
        await assert.rejects(createSessionSignatureGate({ sessionPolicy: async () => selected }).check(proof), { code: 'session_policy_unavailable' });
    }
});
test('currentness barrier is awaited before either allow or fresh-login result can be consumed', async () => {
    for (const value of [null, proof]) {
        let release, entered, done = false;
        const arrived = new Promise(r => { entered = r; }), wait = new Promise(r => { release = r; });
        const gate = createSessionSignatureGate({ sessionPolicy: async () => ({ ...policy(), async assertCurrent() { entered(); await wait; throw Error('stale'); } }) });
        const pending = gate.check(value).then(() => { done = true; }); const rejected = assert.rejects(pending, { code: 'session_policy_unavailable' });
        await arrived; assert.equal(done, false); release(); await rejected;
    }
});
test('runtime provider installation is explicit, single-use and sealed on first request even after failure', async () => {
    const controller = createSessionPolicyController({ sessionPolicy: async () => ({ ...policy(), algorithms: ['EdDSA'] }) });
    controller.install(async () => policy()); assert.throws(() => controller.install(async () => policy()), /session_policy_unavailable/);
    assert.equal(await controller.check(null), false);
    const consumed = createSessionPolicyController({ sessionPolicy: async () => { throw Error('offline'); } });
    await assert.rejects(consumed.check(proof), /session_policy_unavailable/); assert.throws(() => consumed.install(async () => policy()), /session_policy_unavailable/);
});
