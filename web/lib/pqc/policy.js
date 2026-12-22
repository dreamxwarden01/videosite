import { canonicalDigest } from './canonical.js';
import { requireFreshDirectory } from './clock.js';
import { requireVerifiedDirectory } from './directory.js';
import { PqcValidationError, requirePqc } from './errors.js';
import { MAX_DIRECTORY_PEERS, MAX_REVOKED_KIDS, MODES, counter, digest, directoryDigest, members, peerPolicies, principal, record, revokedKids, scopedPolicy, validateDirectorySnapshot } from './schema.js';
import { SIGNATURE_PURPOSES } from './types.js';
const MODE_ORDER = { legacy: 0, both: 1, pq_only: 2 };
export function strongerMode(left, right) {
    requirePqc(MODES.includes(left) && MODES.includes(right), 'policy_invalid');
    return MODE_ORDER[left] >= MODE_ORDER[right] ? left : right;
}
export function validateTrustFloor(value) {
    members(value, ['version', 'issuer', 'anchorEpoch', 'revision', 'contentDigest', 'peers', 'revokedKids'], 'trust_floor_shape');
    requirePqc(value.version === 1 || value.version === 2, 'trust_floor_version');
    const revision = counter(value.revision, true);
    requirePqc(revision === '0' ? value.contentDigest === null : typeof value.contentDigest === 'string', 'trust_floor_digest');
    requirePqc(record(value.peers), 'trust_floor_peers');
    const peers = Object.keys(value.peers).length ? peerPolicies(value.peers) : Object.create(null);
    const issuer = principal(value.issuer);
    if (value.version === 2)
        scopedPolicy(issuer, peers);
    return { version: value.version, issuer, anchorEpoch: counter(value.anchorEpoch), revision,
        contentDigest: revision === '0' ? null : digest(value.contentDigest), peers, revokedKids: revokedKids(value.revokedKids) };
}
function initialFloor(snapshot) {
    return { version: snapshot.version, issuer: snapshot.issuer, anchorEpoch: snapshot.anchorEpoch, revision: '0', contentDigest: null,
        peers: snapshot.version === 2 ? snapshot.peers : Object.create(null), revokedKids: [] };
}
/** Pure plan only. A receiver calls this only after pinned-signature verification,
 * then persists the result before exposing any verification key to business use. */
export function advanceReceiverFloor(previous, snapshotInput) {
    const snapshot = validateDirectorySnapshot(snapshotInput);
    const floor = previous === null ? initialFloor(snapshot) : validateTrustFloor(previous);
    requirePqc(floor.issuer === snapshot.issuer && floor.anchorEpoch === snapshot.anchorEpoch, 'anchor_floor_mismatch');
    requirePqc(floor.version === snapshot.version, 'directory_profile_mismatch');
    if (snapshot.version === 2)
        requirePqc(Object.hasOwn(floor.peers, scopedPolicy(snapshot.issuer, snapshot.peers)), 'directory_scope_mismatch');
    requirePqc(BigInt(snapshot.revision) >= BigInt(floor.revision), 'directory_revision_rollback');
    const contentDigest = directoryDigest(snapshot);
    requirePqc(snapshot.revision !== floor.revision || floor.contentDigest === contentDigest, 'directory_revision_conflict');
    requirePqc(!snapshot.keys.some(key => floor.revokedKids.includes(key.publicKey.kid)), 'revoked_key_reintroduced');
    const peers = Object.create(null);
    for (const [peer, policy] of Object.entries(floor.peers))
        peers[peer] = { ...policy };
    for (const [peer, policy] of Object.entries(snapshot.peers)) {
        peers[peer] = { policy: peers[peer] ? strongerMode(peers[peer].policy, policy.policy) : policy.policy };
    }
    const revoked = [...new Set([...floor.revokedKids, ...snapshot.revokedKids])].sort();
    requirePqc(Object.keys(peers).length <= MAX_DIRECTORY_PEERS && revoked.length <= MAX_REVOKED_KIDS, 'trust_floor_capacity');
    return { version: floor.version, issuer: floor.issuer, anchorEpoch: floor.anchorEpoch, revision: snapshot.revision,
        contentDigest, peers, revokedKids: revoked };
}
/** Publisher state is sole content authority. It may not advertise a policy or
 * tombstone rollback, even though receivers independently retain stronger floors. */
export function advancePublisherFloor(previous, snapshotInput) {
    const snapshot = validateDirectorySnapshot(snapshotInput);
    if (previous) {
        const floor = validateTrustFloor(previous);
        for (const [peer, policy] of Object.entries(floor.peers)) {
            const published = snapshot.peers[peer];
            requirePqc(Object.hasOwn(snapshot.peers, peer) && published
                && strongerMode(published.policy, policy.policy) === published.policy, 'publisher_policy_rollback');
        }
        requirePqc(floor.revokedKids.every(id => snapshot.revokedKids.includes(id)), 'publisher_revocation_rollback');
    }
    return advanceReceiverFloor(previous, snapshot);
}
/**
 * Offline transition planning only. Both parties must already enforce PQ and
 * the operator must retain the same independently pinned root. The caller
 * persists this result separately from the immutable v1 source and commits
 * the profile switch before use. A normal fetch cannot upgrade or downgrade.
 */
function scopePrevious(previousV1, peer, next) {
    const before = validateTrustFloor(previousV1);
    requirePqc(before.version === 1 && next.version === 2 && before.revision !== '0'
        && BigInt(next.revision) > BigInt(before.revision), 'directory_cutover_revision');
    requirePqc(before.issuer === next.issuer && before.anchorEpoch === next.anchorEpoch, 'anchor_floor_mismatch');
    requirePqc(principal(peer) === scopedPolicy(next.issuer, next.peers)
        && Object.hasOwn(before.peers, peer) && before.peers[peer].policy === 'pq_only', 'directory_cutover_policy');
    // The old content digest names the whole roster. This intermediate floor is
    // used only for monotonicity checks against a strictly newer publication.
    return { ...before, version: 2, peers: { [peer]: { policy: 'pq_only' } } };
}
export function upgradeReceiverFloor(previousV1, peer, next, clock) {
    requireVerifiedDirectory(next);
    requireFreshDirectory(next.lease, clock.read());
    return advanceReceiverFloor(scopePrevious(previousV1, peer, next.snapshot), next.snapshot);
}
export function upgradePublisherFloor(previousV1, peer, next) {
    const snapshot = validateDirectorySnapshot(next);
    return advancePublisherFloor(scopePrevious(previousV1, peer, snapshot), snapshot);
}
/** A local operator can raise policy without waiting for the publisher. No
 * down-transition is available through this function or a directory response. */
export function raisePeerFloor(previous, peerInput, policy) {
    const floor = validateTrustFloor(previous), peer = principal(peerInput);
    requirePqc(MODES.includes(policy), 'policy_invalid');
    requirePqc(floor.version === 1 || Object.hasOwn(floor.peers, peer), 'directory_scope_mismatch');
    const old = floor.peers[peer]?.policy ?? 'legacy';
    requirePqc(strongerMode(old, policy) === policy, 'policy_downgrade');
    const peers = Object.assign(Object.create(null), floor.peers, { [peer]: { policy } });
    requirePqc(Object.keys(peers).length <= MAX_DIRECTORY_PEERS, 'trust_floor_capacity');
    return { ...floor, peers };
}
/** Pure reconciliation decision for a restored publisher. IO/signing is outside. */
export function publisherReconciliation(storeContent, floor) {
    const next = advancePublisherFloor(floor, storeContent);
    return floor !== null && floor.revision === next.revision && floor.contentDigest === next.contentDigest ? 'serve' : 'advance_floor';
}
/** Store injection is mandatory. Its successful CAS must mean durable/fsynced,
 * not merely an enqueued write. An ambiguous write must reject, not return true. */
export async function persistReceiverFloor(value, store, clock) {
    requireVerifiedDirectory(value);
    for (let attempt = 0; attempt < 4; attempt++) {
        requireFreshDirectory(value.lease, clock.read());
        const current = await store.read(value.snapshot.issuer);
        counter(current.generation, true);
        requirePqc(current.floor !== null || current.generation === '0', 'trust_floor_missing');
        const next = advanceReceiverFloor(current.floor, value.snapshot);
        if (current.floor && canonicalDigest(validateTrustFloor(current.floor)) === canonicalDigest(next)) {
            requireFreshDirectory(value.lease, clock.read());
            return next;
        }
        if (await store.compareAndSwap(value.snapshot.issuer, current.generation, next)) {
            // Re-read after the durable boundary; a concurrent newer revision must not
            // be paired with this now-obsolete snapshot or returned as successful use.
            const saved = await store.read(value.snapshot.issuer);
            const observed = validateTrustFloor(saved.floor);
            requirePqc(canonicalDigest(observed) === canonicalDigest(next), 'trust_refresh_required');
            requireFreshDirectory(value.lease, clock.read());
            return observed;
        }
    }
    throw new PqcValidationError('trust_store_busy');
}
/** Resolve only after a fresh proof and a current durable floor read. The legacy
 * verification source is deliberately not a PQ directory key. No default policy. */
export async function signaturePermission(value, store, context, clock) {
    requirePqc(record(context) && SIGNATURE_PURPOSES.includes(context.purpose)
        && ['oidc', 'backchannel-v1', 'backchannel-v2', 'readiness'].includes(context.channel), 'signature_context_invalid');
    principal(context.peer);
    requireVerifiedDirectory(value);
    requireFreshDirectory(value.lease, clock.read());
    const read = await store.read(value.snapshot.issuer);
    const floor = validateTrustFloor(read.floor);
    requirePqc(floor.version === value.snapshot.version && floor.issuer === value.snapshot.issuer && floor.anchorEpoch === value.snapshot.anchorEpoch
        && floor.revision === value.snapshot.revision && floor.contentDigest === value.contentDigest, 'trust_floor_not_current');
    requireFreshDirectory(value.lease, clock.read());
    const published = value.snapshot.peers[context.peer], retained = floor.peers[context.peer];
    requirePqc(published && retained, 'peer_not_published');
    const mode = strongerMode(published.policy, retained.policy);
    const readiness = context.purpose === 'key-readiness';
    // Revocation remains definitive when the key has left the published set.
    const kid = context.kid;
    requirePqc(context.algorithm !== 'ML-DSA-65' || kid === undefined || !floor.revokedKids.includes(kid), 'operational_key_revoked');
    requirePqc(readiness || value.snapshot.keys.length > 0, 'operational_keys_unavailable');
    requirePqc(readiness === (context.channel === 'readiness'), 'signature_purpose_channel_mismatch');
    requirePqc(context.operation === 'sign' || context.operation === 'verify', 'signature_operation_invalid');
    requirePqc(context.channel !== 'backchannel-v1' || mode !== 'pq_only', 'legacy_protocol_denied');
    requirePqc(context.channel !== 'backchannel-v1' || context.algorithm === 'EdDSA', 'pq_requires_backchannel_v2');
    if (!readiness) {
        const reading = clock.assertBusinessTime(value.snapshot.issuer, value.lease);
        requirePqc(reading.wallTimeTrusted, 'time_uncertain');
        requireFreshDirectory(value.lease, reading);
    }
    const result = { algorithm: context.algorithm, mode, issuer: value.snapshot.issuer,
        peer: context.peer, purpose: context.purpose, anchorEpoch: value.snapshot.anchorEpoch,
        revision: value.snapshot.revision, digest: value.contentDigest };
    if (context.algorithm === 'EdDSA') {
        requirePqc(!readiness && mode !== 'pq_only', 'legacy_signature_denied');
        return Object.freeze(result);
    }
    requirePqc(context.algorithm === 'ML-DSA-65' && (readiness || mode !== 'legacy'), 'signature_algorithm_denied');
    const key = value.snapshot.keys.find(candidate => candidate.publicKey.kid === kid);
    requirePqc(key, 'operational_key_unavailable');
    requirePqc(key.purposes.includes(context.purpose), 'key_purpose_denied');
    requirePqc(!readiness || key.state !== 'retiring', 'retiring_readiness_denied');
    requirePqc(readiness || key.state !== 'staged', 'staged_key_business_denied');
    requirePqc(context.operation !== 'sign' || key.state !== 'retiring', 'retiring_key_issuance_denied');
    return Object.freeze({ ...result, key });
}
/** This compares already authenticated readiness bindings; it does not turn
 * arbitrary JSON into an ACK. The integration must retain both signed proofs. */
export function issuanceReady(snapshot, peer, kid, ack1, ack2) {
    const content = validateDirectorySnapshot(snapshot);
    const key = content.keys.find(entry => entry.publicKey.kid === kid);
    if (!key || key.state !== 'active' || !Object.hasOwn(content.peers, peer))
        return false;
    return (ack1.profile ?? 1) === content.version && (ack2.profile ?? 1) === content.version
        && ack1.phase === 'staged' && ack2.phase === 'active'
        && ack1.issuer === content.issuer && ack2.issuer === content.issuer && ack1.peer === peer && ack2.peer === peer
        && ack1.kid === kid && ack2.kid === kid && BigInt(counter(ack1.revision)) < BigInt(content.revision)
        && ack2.revision === content.revision && ack2.digest === directoryDigest(content)
        && ack1.nonce !== ack2.nonce && ack1.challengeHash !== ack2.challengeHash;
}
