'use strict';

const { createHash } = require('node:crypto');
const ALGORITHMS = new Set(['EdDSA', 'ML-DSA-65']);
const LEGACY_ALGORITHMS = Object.freeze(['EdDSA']);
const legacyNoopAssertCurrent = () => {};
function selectedAlgorithm(value) {
    if (!ALGORITHMS.has(value)) throw new Error('invalid_algorithm_policy');
    return value;
}
function signer(value) {
    const current = value?.assertCurrent;
    if (!value || typeof value.kid !== 'string' || !value.kid || value.kid.length > 200
        || typeof current !== 'function') throw new Error('invalid_signature_dependencies');
    return { kid: value.kid, key: value.key, algorithm: selectedAlgorithm(value.algorithm),
        assertCurrent: () => current.call(value) };
}
function metadataSnapshot(value) {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_algorithm_policy');
    const metadata = { revision: value.revision, policy: value.policy };
    if (Object.values(metadata).some(v => typeof v !== 'string' || !v || v.length > 200 || /[\x00-\x1f\x7f]/.test(v))) throw new Error('invalid_algorithm_policy');
    return metadata;
}
function verificationPolicy(value, legacyOnly = false) {
    const keys = value?.keys, input = value?.algorithms, current = value?.assertCurrent;
    if (typeof keys !== 'function' || !Array.isArray(input) || typeof current !== 'function') throw new Error('invalid_algorithm_policy');
    const algorithms = [...input];
    if (!algorithms.length || algorithms.length > 2 || new Set(algorithms).size !== algorithms.length) throw new Error('invalid_algorithm_policy');
    algorithms.forEach(selectedAlgorithm);
    if (legacyOnly && !algorithms.includes('EdDSA')) throw new Error('legacy_signature_required');
    if (value.metadataFor !== undefined && typeof value.metadataFor !== 'function') throw new Error('invalid_algorithm_policy');
    const metadata = metadataSnapshot(value.metadata), metadataFor = value.metadataFor, verifyArtifact = value.verifyArtifact;
    if (value.artifactRequired !== undefined && value.artifactRequired !== true
        || verifyArtifact !== undefined && typeof verifyArtifact !== 'function'
        || value.artifactRequired === true && typeof verifyArtifact !== 'function') throw new Error('invalid_algorithm_policy');
    return { keys, algorithms: legacyOnly ? ['EdDSA'] : algorithms,
        assertCurrent: header => current.call(value, header), ...(metadata ? { metadata } : {}),
        ...(metadataFor ? { metadataFor: header => metadataFor.call(value, header) } : {}),
        ...(value.artifactRequired ? { artifactRequired: true } : {}),
        ...(verifyArtifact ? { verifyArtifact: async (token, options, validateClaims) => {
            const { requireVerifiedJwtArtifact } = await import('./pqc/runtime.js');
            const artifact = await verifyArtifact.call(value, token, options, validateClaims);
            requireVerifiedJwtArtifact(artifact);
            if (artifact.tokenDigest !== createHash('sha256').update(token).digest('hex')) throw new Error('invalid_verified_provenance');
            return artifact;
        } } : {}) };
}
// Use only after signature, claims, nonce and current-policy checks succeed.
async function verificationEvidence(policy, header, issuer) {
    const metadata = policy.metadataFor ? metadataSnapshot(await policy.metadataFor(header)) : policy.metadata;
    // Resolving provenance may itself await a refreshed directory. Recheck the
    // same verified header before returning any evidence for this request.
    if (policy.metadataFor) await policy.assertCurrent(header);
    if (!metadata) return null;
    if (typeof header.kid !== 'string' || !header.kid || header.kid.length > 200) throw new Error('invalid_verified_provenance');
    return { algorithm: selectedAlgorithm(header.alg), kid: header.kid, issuer,
        revision: metadata.revision, policy: metadata.policy };
}
async function verifiedArtifactEvidence(artifact, issuer, clientId) {
    const { requireVerifiedJwtArtifact } = await import('./pqc/runtime.js');
    requireVerifiedJwtArtifact(artifact);
    if (artifact.metadata.issuer !== issuer || artifact.metadata.peer !== clientId || artifact.metadata.purpose !== 'oidc-id-token'
        || artifact.metadata.kid !== artifact.protectedHeader.kid || artifact.metadata.algorithm !== artifact.protectedHeader.alg) throw new Error('invalid_verified_provenance');
    return { issuer, algorithm: selectedAlgorithm(artifact.metadata.algorithm), kid: artifact.metadata.kid,
        revision: artifact.metadata.revision, policy: artifact.metadata.policy };
}
module.exports = { verifiedArtifactEvidence, selectedAlgorithm, signer, verificationPolicy, verificationEvidence, LEGACY_ALGORITHMS, legacyNoopAssertCurrent };
