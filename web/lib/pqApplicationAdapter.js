'use strict';
const { createVideoOidcCrypto } = require('./ssoCrypto');
const PURPOSES = Object.freeze({
    'oidc-token': 'client-assertion', avatar: 'client-assertion', 'session-activity': 'client-assertion', 'client-assertion': 'client-assertion',
    'id-token': 'oidc-id-token', 'role-events-v1': 'event-envelope', 'role-events-v2': 'event-envelope',
    'events-v1': 'event-envelope', 'events-v2': 'event-envelope', 'event-receipt-v2': 'event-receipt',
    'access-state-v1': 'access-state-query', 'access-state-v2': 'access-state-query', 'access-state-reply-v2': 'access-state-reply',
    'activity-verdict': 'verdict', 'logout-token': 'event-envelope',
});
function channel(purpose) {
    if (['client-assertion', 'oidc-id-token', 'oidc-access-token', 'verdict'].includes(purpose)) return 'oidc';
    return purpose === 'key-readiness' ? 'readiness' : 'backchannel-v2';
}
function createPqApplicationAdapter({ runtime, context, legacySigner, legacyKeys, loadJose } = {}) {
    if (!runtime || typeof runtime.signer !== 'function' || typeof runtime.verification !== 'function'
        || typeof context !== 'function' || typeof legacySigner !== 'function' || typeof legacyKeys !== 'function') throw Error('pqc_adapter_unavailable');
    const purposeFor = value => { if (typeof value !== 'string' || !Object.hasOwn(PURPOSES, value)) throw Error('pqc_purpose_unavailable'); return PURPOSES[value]; };
    return createVideoOidcCrypto({ context, loadJose,
        async selectSigner(value) {
            const selected = await runtime.signer(context().issuer, purposeFor(value));
            if (selected?.kind === 'legacy' && typeof selected.assertCurrent === 'function') {
                const old = await legacySigner();
                return { key: old.key, kid: old.kid, algorithm: 'EdDSA', assertCurrent: () => selected.assertCurrent() };
            }
            if (selected?.kind !== 'pq' || selected.algorithm !== 'ML-DSA-65' || typeof selected.assertCurrent !== 'function') throw Error('pqc_signer_unavailable');
            return selected;
        },
        async verification(value) {
            const purpose = purposeFor(value);
            const policy = await runtime.verification(context().issuer, purpose, {
                legacyKeys,
                channel: value.endsWith('-v1') || value === 'logout-token' ? 'backchannel-v1' : channel(purpose),
            });
            if (typeof policy.verifyArtifact !== 'function') throw Error('pqc_artifact_verifier_unavailable');
            return { ...policy, artifactRequired: true };
        },
    });
}
module.exports = { createPqApplicationAdapter, channelForPurpose: channel };
