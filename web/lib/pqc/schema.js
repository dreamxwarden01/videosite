import { canonicalDigest, canonicalJson } from './canonical.js';
import { requirePqc } from './errors.js';
import { publicKeyForRole } from './publicKey.js';
import { SIGNATURE_PURPOSES } from './types.js';
export const MAX_DIRECTORY_KEYS = 4;
/** Only the v1 wire format carries a roster. Each v2 directory is a single relation. */
export const MAX_DIRECTORY_PEERS = 8;
export const MAX_REVOKED_KIDS = 32;
export const MAX_DIRECTORY_PAYLOAD_BYTES = 18 * 1024;
export const MAX_DIRECTORY_TOKEN_BYTES = 32 * 1024;
export const MAX_CHALLENGE_BYTES = 1024;
export const MAX_SIGNED_CHALLENGE_BYTES = 12 * 1024;
export const SCOPED_DIRECTORY_CHALLENGE_TYPE = 'pq-directory-v2+jwt';
export const DIRECTORY_CHALLENGE_TYPE = 'pq-directory-v1+jwt';
export const DIRECTORY_CHALLENGE_PATH = '/pq-directory/v1/challenge';
// The transport retains the protected ingress route. Wire v2 requires a signed
// request, a different media type and distinct signed response types.
export const SCOPED_DIRECTORY_CHALLENGE_PATH = DIRECTORY_CHALLENGE_PATH;
export const MAX_COUNTER = 9223372036854775807n;
export const MODES = ['legacy', 'both', 'pq_only'];
export function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
        && Object.getOwnPropertySymbols(value).length === 0
        && Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
}
export function members(value, names, code = 'shape_invalid') {
    requirePqc(record(value) && Object.getOwnPropertyNames(value).length === names.length
        && Object.getOwnPropertyNames(value).every(name => names.includes(name)), code);
}
export function principal(value) {
    requirePqc(typeof value === 'string' && /^[\x21-\x7e]{1,256}$/.test(value), 'principal_invalid');
    return value;
}
export function counter(value, allowZero = false) {
    requirePqc(typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value)
        && BigInt(value) <= MAX_COUNTER && (allowZero || value !== '0'), 'counter_invalid');
    return value;
}
export function kid(value) {
    requirePqc(typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
        && Buffer.from(value, 'base64url').toString('base64url') === value, 'kid_invalid');
    return value;
}
export function digest(value) {
    requirePqc(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'digest_invalid');
    return value;
}
export function epochSeconds(value) {
    // Directory liveness reports raw wall time even when the OS clock is wrong.
    // Business-time admission is a separate ClockGuard responsibility.
    requirePqc(typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0), 'timestamp_invalid');
    return value;
}
export function servingInstance(value) {
    members(value, ['build', 'instance'], 'serving_instance_shape');
    requirePqc(typeof value.build === 'string' && /^[\x21-\x7e]{1,128}$/.test(value.build)
        && typeof value.instance === 'string' && /^[\x21-\x7e]{1,128}$/.test(value.instance), 'serving_instance_invalid');
    return Object.freeze({ build: value.build, instance: value.instance });
}
function keyEntry(value) {
    members(value, ['publicKey', 'state', 'purposes'], 'key_entry_shape');
    const publicKey = publicKeyForRole(value.publicKey, 'operational');
    requirePqc(value.state === 'staged' || value.state === 'active' || value.state === 'retiring', 'key_state_invalid');
    requirePqc(Array.isArray(value.purposes) && value.purposes.length > 0 && value.purposes.length <= SIGNATURE_PURPOSES.length
        && value.purposes.every(purpose => typeof purpose === 'string' && SIGNATURE_PURPOSES.includes(purpose))
        && new Set(value.purposes).size === value.purposes.length, 'key_purposes_invalid');
    const purposes = [...value.purposes].sort();
    requirePqc(value.state !== 'staged' || purposes.includes('key-readiness'), 'staged_readiness_missing');
    return { publicKey, state: value.state, purposes };
}
export function peerPolicies(value) {
    requirePqc(record(value) && Object.keys(value).length > 0 && Object.keys(value).length <= MAX_DIRECTORY_PEERS, 'peer_policies_invalid');
    const result = Object.create(null);
    for (const [name, policy] of Object.entries(value)) {
        principal(name);
        members(policy, ['policy'], 'peer_policy_shape');
        requirePqc(typeof policy.policy === 'string' && MODES.includes(policy.policy), 'peer_policy_invalid');
        result[name] = { policy: policy.policy };
    }
    return result;
}
export function scopedPolicy(issuer, policies) {
    const names = Object.keys(policies);
    const recipient = names[0];
    requirePqc(names.length === 1 && recipient !== undefined && recipient !== issuer
        && policies[recipient]?.policy === 'pq_only', 'scoped_policy_invalid');
    return recipient;
}
export function revokedKids(value) {
    requirePqc(Array.isArray(value) && value.length <= MAX_REVOKED_KIDS, 'revocation_limit');
    const result = value.map(kid);
    requirePqc(new Set(result).size === result.length, 'revocation_duplicate');
    return result.sort();
}
export function validateDirectorySnapshot(value) {
    members(value, ['version', 'issuer', 'anchorEpoch', 'revision', 'keys', 'peers', 'revokedKids'], 'directory_shape');
    requirePqc(value.version === 1 || value.version === 2, 'directory_version');
    requirePqc(Array.isArray(value.keys) && value.keys.length <= MAX_DIRECTORY_KEYS, 'directory_key_limit');
    const keys = value.keys.map(keyEntry).sort((a, b) => a.publicKey.kid < b.publicKey.kid ? -1 : a.publicKey.kid > b.publicKey.kid ? 1 : 0);
    requirePqc(new Set(keys.map(key => key.publicKey.kid)).size === keys.length, 'directory_key_duplicate');
    const revoked = revokedKids(value.revokedKids);
    requirePqc(!keys.some(key => revoked.includes(key.publicKey.kid)), 'revoked_key_present');
    const result = { version: value.version, issuer: principal(value.issuer), anchorEpoch: counter(value.anchorEpoch),
        revision: counter(value.revision), keys, peers: peerPolicies(value.peers), revokedKids: revoked };
    if (result.version === 2)
        scopedPolicy(result.issuer, result.peers);
    canonicalJson(result, { maxBytes: MAX_DIRECTORY_PAYLOAD_BYTES });
    return result;
}
/** An existing peer may be projected only when the original policy is already strict.
 * Publishing the new revision and pinning its floor is a separate operator decision. */
export function scopedDirectorySnapshot(value, peer, revision = value.revision) {
    const source = validateDirectorySnapshot(value);
    requirePqc(Object.hasOwn(source.peers, principal(peer)), 'directory_requester_unknown');
    return validateDirectorySnapshot({ ...source, version: 2, revision, peers: { [peer]: source.peers[peer] } });
}
export function directoryDigest(value) {
    const view = validateDirectorySnapshot(value);
    // v1 digests are durable. Never reinterpret a v1 digest as a v2 pair, even
    // for legacy issuers whose entire roster happened to contain one entry.
    return view.version === 2 ? canonicalDigest({ domain: 'dreamsso/pair/v2', view })
        : canonicalDigest(view, { maxBytes: MAX_DIRECTORY_PAYLOAD_BYTES });
}
export function directoryChallengeType(version) {
    requirePqc(version === 1 || version === 2, 'directory_version');
    return version === 2 ? SCOPED_DIRECTORY_CHALLENGE_TYPE : DIRECTORY_CHALLENGE_TYPE;
}
export function validateAnchor(value) {
    members(value, ['issuer', 'epoch', 'publicKey'], 'anchor_shape');
    return { issuer: principal(value.issuer), epoch: counter(value.epoch), publicKey: publicKeyForRole(value.publicKey, 'directory') };
}
