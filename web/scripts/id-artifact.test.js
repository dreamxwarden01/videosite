'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { createPqApplicationAdapter } = require('../lib/pqApplicationAdapter');
const { verificationPolicy } = require('../lib/ssoSignaturePolicy');
async function fixture() {
 const { runtimePair } = await import('./fixtures/pqc/runtime-fixtures.js'), jose = await import('jose');
 const f = await runtimePair(); f.clock.value.wallTimeMs = Date.now();
 const counts = { artifact: 0, claims: 0, rawKeys: 0, metadata: 0 }; let mode = 'valid';
 async function token(nonce, extra = {}) {
  const at = Math.floor(Date.now() / 1000);
  return new jose.SignJWT({ sub: crypto.randomUUID(), sid: crypto.randomUUID(), azp: f.b.issuer, nonce, ...extra })
   .setProtectedHeader({ alg: 'ML-DSA-65', kid: f.a.keys.operationalPublic.kid, typ: 'JWT' })
   .setIssuer(f.a.issuer).setAudience(f.b.issuer).setIssuedAt(at).setExpirationTime(at + 120).sign(f.a.keys.operational.privateKey);
 }
 const runtime = { issuer: f.b.issuer, signer: (...args) => f.b.runtime.signer(...args), async verification(...args) {
  const policy = await f.b.runtime.verification(...args);
  return { ...policy, keys: async () => { counts.rawKeys++; throw Error('No raw verification fallback'); }, metadataFor: async () => { counts.metadata++; throw Error('Metadata alone is not evidence'); },
   verifyArtifact: async (value, options, validate) => {
    counts.artifact++; if (mode === 'failed') throw Error('synthetic_verifier_unavailable');
    const chosen = mode === 'wrong-token' ? await token('n', { extra: 'other' }) : value;
    const artifact = await policy.verifyArtifact(chosen, options, (payload, header) => { counts.claims++; assert.equal(Object.isFrozen(payload), true); validate(payload, header); });
    return mode === 'clone' ? JSON.parse(JSON.stringify(artifact)) : artifact;
   } };
 } };
 const api = createPqApplicationAdapter({ runtime, context: () => ({ issuer: f.a.issuer, clientId: f.b.issuer }),
  legacySigner: async () => { throw Error('No old signer needed'); }, legacyKeys: async () => { throw Error('No old resolver needed'); } });
 return { f, api, runtime, token, counts, setMode(value) { mode = value; } };
}
test('Video ID evidence comes from a real branded core artifact and its pure callback runs twice', async () => {
 const f = await fixture(); try {
  const result = await f.api.verifyIdTokenWithEvidence(await f.token('n'), 'n');
  assert.equal(result.evidence.algorithm, 'ML-DSA-65'); assert.equal(result.evidence.issuer, f.f.a.issuer); assert.equal(result.evidence.kid, f.f.a.keys.operationalPublic.kid);
  assert.deepEqual(f.counts, { artifact: 1, claims: 2, rawKeys: 0, metadata: 0 });
 } finally { await f.f.close(); }
});
test('cloned/wrong-token artifacts and failed installed verifiers cannot produce provenance or trigger fallback', async () => {
 const f = await fixture(); try {
  for (const mode of ['clone', 'wrong-token', 'failed']) { f.setMode(mode); await assert.rejects(f.api.verifyIdTokenWithEvidence(await f.token('n'), 'n')); }
  assert.equal(f.counts.rawKeys, 0); assert.equal(f.counts.metadata, 0);
 } finally { await f.f.close(); }
});
test('actual artifact callbacks reject wrong nonce and malformed owned ML claims', async () => {
 const f = await fixture(); try {
  for (const [nonce, extra] of [['wrong', {}], ['n', { sid: 'legacy-sid' }], ['n', { azp: 'other' }]]) await assert.rejects(f.api.verifyIdTokenWithEvidence(await f.token(nonce, extra), 'n'));
  assert.equal(f.counts.rawKeys, 0); assert.equal(f.counts.metadata, 0);
 } finally { await f.f.close(); }
});
test('required PQ adaptation rejects a stripped artifact method rather than selecting the compatibility path', async () => {
 const keys = async () => {}, current = () => {};
 assert.throws(() => verificationPolicy({ keys, algorithms: ['ML-DSA-65'], assertCurrent: current, artifactRequired: true }), /invalid_algorithm_policy/);
 const api = createPqApplicationAdapter({ runtime: { signer() {}, verification: async () => ({ keys, algorithms: ['ML-DSA-65'], assertCurrent: current }) },
  context: () => ({ issuer: 'https://issuer.invalid', clientId: 'video' }), legacySigner: async () => { throw Error('not_used'); }, legacyKeys: keys });
 await assert.rejects(api.verifyIdTokenWithEvidence('unused-token', 'n'), /pqc_artifact_verifier_unavailable/);
});
