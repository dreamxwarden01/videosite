'use strict';
const ALGORITHMS = new Set(['EdDSA', 'ML-DSA-65']);
const FIELDS = ['algorithm', 'kid', 'issuer', 'revision', 'policy'];
function unavailable() { return Object.assign(new Error('session_policy_unavailable'), { code: 'session_policy_unavailable' }); }
function text(value, max) { return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value); }
// SQL NULL (including a pre-migration synthetic row's absent field) means legacy.
// A non-null malformed value is a storage failure, never an excuse to log out.
function evidence(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') { if (value.length > 4096) throw unavailable(); try { value = JSON.parse(value); } catch { throw unavailable(); } }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== FIELDS.length
        || FIELDS.some(key => !Object.hasOwn(value, key)) || !ALGORITHMS.has(value.algorithm)
        || !text(value.kid, 200) || !text(value.issuer, 2048) || !text(value.revision, 200) || !text(value.policy, 200)) throw unavailable();
    return Object.fromEntries(FIELDS.map(key => [key, value[key]]));
}
function createSessionSignatureGate({ sessionPolicy } = {}) {
    if (typeof sessionPolicy !== 'function') throw unavailable();
    return Object.freeze({ async check(value) {
        try {
            const stored = evidence(value), supplied = await sessionPolicy();
            if (!supplied || !text(supplied.issuer, 2048) || typeof supplied.assertCurrent !== 'function'
                || !Array.isArray(supplied.algorithms) || !Array.isArray(supplied.revokedKids)) throw unavailable();
            const algorithms = [...supplied.algorithms], revoked = [...supplied.revokedKids];
            if (!algorithms.length || algorithms.length > 2 || new Set(algorithms).size !== algorithms.length
                || algorithms.some(alg => !ALGORITHMS.has(alg)) || revoked.length > 4096
                || revoked.some(kid => !text(kid, 200)) || new Set(revoked).size !== revoked.length) throw unavailable();
            const allowed = stored === null ? algorithms.includes('EdDSA')
                : stored.issuer === supplied.issuer && algorithms.includes(stored.algorithm) && !revoked.includes(stored.kid);
            // Retiring/unpublished keys do not revoke old sessions. Only the
            // trusted explicit revocation set or algorithm/issuer policy does.
            await supplied.assertCurrent();
            return allowed;
        } catch { throw unavailable(); }
    } });
}
// Runtime installation is one-shot and must happen before the first request.
function createSessionPolicyController(initial) {
    let gate = createSessionSignatureGate(initial), installed = false, consumed = false;
    return Object.freeze({
        install(sessionPolicy) {
            if (installed || consumed) throw unavailable();
            const next = createSessionSignatureGate({ sessionPolicy });
            gate = next; installed = true;
        },
        async check(value) { consumed = true; return gate.check(value); },
    });
}
module.exports = { evidence, unavailable, createSessionSignatureGate, createSessionPolicyController };
