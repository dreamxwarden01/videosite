import { createHash } from 'node:crypto';
import { CompactSign, compactVerify, decodeProtectedHeader } from 'jose';
import { canonicalJson } from './canonical.js';
import { validateChallenge } from './challenge.js';
import { assertPublisherFloor } from './directory.js';
import { PqcValidationError, requirePqc } from './errors.js';
import { signaturePermission } from './policy.js';
import { importPublicKey, publicKeyForRole } from './publicKey.js';
import { counter, digest, directoryDigest, kid, members, principal, servingInstance, validateDirectorySnapshot } from './schema.js';
export const READINESS_REQUEST_TYPE = 'pq-key-readiness-request-v1+jwt';
export const READINESS_REPLY_TYPE = 'pq-key-readiness-reply-v1+jwt';
export const SCOPED_READINESS_REQUEST_TYPE = 'pq-key-readiness-request-v2+jwt';
export const SCOPED_READINESS_REPLY_TYPE = 'pq-key-readiness-reply-v2+jwt';
export function readinessRequestType(version) {
    requirePqc(version === 1 || version === 2, 'directory_version');
    return version === 2 ? SCOPED_READINESS_REQUEST_TYPE : READINESS_REQUEST_TYPE;
}
export function readinessReplyType(version) {
    requirePqc(version === 1 || version === 2, 'directory_version');
    return version === 2 ? SCOPED_READINESS_REPLY_TYPE : READINESS_REPLY_TYPE;
}
export const MAX_READINESS_TOKEN_BYTES = 16 * 1024;
const MAX_PAYLOAD_BYTES = 8 * 1024;
const requests = new WeakSet();
const pendingRequests = new WeakSet();
const proofs = new WeakSet();
const freshProofs = new WeakSet();
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
export function requireVerifiedReadinessProof(value) {
    requirePqc(value !== null && typeof value === 'object' && proofs.has(value), 'readiness_proof_not_verified');
}
/** Stronger live capability for pointer movement: the responder directory was
 * nonce-challenged during this exact readiness attempt, not reused from cache. */
export function requireFreshVerifiedReadinessProof(value) {
    requireVerifiedReadinessProof(value);
    requirePqc(freshProofs.has(value), 'readiness_directory_not_refreshed');
}
function instance(value) {
    return servingInstance(value);
}
function sameInstance(left, right) {
    return left.build === right.build && left.instance === right.instance;
}
function tokenBounds(token) {
    requirePqc(typeof token === 'string' && Buffer.byteLength(token) <= MAX_READINESS_TOKEN_BYTES
        && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
        && token.indexOf('.') <= 1024, 'readiness_token_invalid');
}
function ownReadinessKey(snapshot, signer) {
    const publicKey = publicKeyForRole(signer.publicKey, 'operational');
    requirePqc(signer.issuer === snapshot.issuer, 'readiness_signer_binding');
    const entry = snapshot.keys.find(key => key.publicKey.kid === publicKey.kid);
    requirePqc(entry && entry.publicKey.pub === publicKey.pub && entry.state !== 'retiring'
        && entry.purposes.includes('key-readiness') && !snapshot.revokedKids.includes(publicKey.kid), 'readiness_signer_unavailable');
    return entry;
}
async function sign(payload, signer, typ) {
    try {
        const token = await new CompactSign(Buffer.from(canonicalJson(payload, { maxBytes: MAX_PAYLOAD_BYTES })))
            .setProtectedHeader({ alg: 'ML-DSA-65', typ, kid: signer.publicKey.kid }).sign(signer.key);
        tokenBounds(token);
        return token;
    }
    catch (error) {
        if (error instanceof PqcValidationError)
            throw error;
        throw new PqcValidationError('readiness_signing_unavailable');
    }
}
async function verify(token, typ, directory, store, peer, clock) {
    tokenBounds(token);
    let header;
    try {
        header = decodeProtectedHeader(token);
    }
    catch {
        throw new PqcValidationError('readiness_header_invalid');
    }
    members(header, ['alg', 'typ', 'kid'], 'readiness_header_invalid');
    requirePqc(header.alg === 'ML-DSA-65' && header.typ === typ, 'readiness_header_binding');
    const signerKid = kid(header.kid);
    const context = { peer, purpose: 'key-readiness', operation: 'verify', channel: 'readiness',
        algorithm: 'ML-DSA-65', kid: signerKid };
    const permission = await signaturePermission(directory, store, context, clock);
    requirePqc(permission.key, 'readiness_key_missing');
    let bytes;
    try {
        const result = await compactVerify(token, await importPublicKey(permission.key.publicKey, 'operational'), { algorithms: ['ML-DSA-65'] });
        bytes = result.payload;
    }
    catch {
        throw new PqcValidationError('readiness_signature_invalid');
    }
    requirePqc(bytes.byteLength <= MAX_PAYLOAD_BYTES, 'readiness_payload_limit');
    let payload;
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        payload = JSON.parse(text);
        requirePqc(canonicalJson(payload, { maxBytes: MAX_PAYLOAD_BYTES }) === text, 'readiness_noncanonical');
    }
    catch (error) {
        if (error instanceof PqcValidationError)
            throw error;
        throw new PqcValidationError('readiness_payload_invalid');
    }
    requirePqc(payload !== null && typeof payload === 'object' && !Array.isArray(payload), 'readiness_payload_invalid');
    await signaturePermission(directory, store, context, clock);
    return { payload: payload, signerKid };
}
export async function beginReadiness(snapshotInput, publisherFloor, signer, peer, phase, serving, challenges, clock) {
    const snapshot = validateDirectorySnapshot(snapshotInput);
    const entry = ownReadinessKey(snapshot, signer);
    requirePqc(entry.state === phase && Object.hasOwn(snapshot.peers, principal(peer)), 'readiness_phase_or_peer_invalid');
    assertPublisherFloor(snapshot, publisherFloor);
    const requester = instance(serving);
    const pending = challenges.issue(peer, snapshot.issuer, clock.read(), snapshot.version);
    const contentDigest = directoryDigest(snapshot);
    const payload = { v: snapshot.version, iss: snapshot.issuer, aud: peer, nonce: pending.request.nonce, phase,
        key_kid: entry.publicKey.kid, key_thumbprint: entry.publicKey.kid,
        revision: snapshot.revision, digest: contentDigest, build: requester.build, instance: requester.instance };
    const requestToken = await sign(payload, signer, readinessRequestType(snapshot.version));
    challenges.assertPending(pending, clock.read());
    const result = Object.freeze({ pending, requestToken, requestHash: hash(requestToken), issuer: snapshot.issuer, peer,
        kid: entry.publicKey.kid, phase, revision: snapshot.revision, digest: contentDigest, requester });
    pendingRequests.add(result);
    return result;
}
export async function verifyReadinessRequest(token, context) {
    requirePqc(context.directory.snapshot.issuer === context.expectedIssuer, 'readiness_issuer_mismatch');
    const expected = instance(context.expectedRequester);
    requirePqc(sameInstance(expected, context.directory.serving), 'readiness_directory_instance_mismatch');
    const version = context.directory.snapshot.version;
    const { payload, signerKid } = await verify(token, readinessRequestType(version), context.directory, context.floors, context.expectedAudience, context.clock);
    members(payload, ['v', 'iss', 'aud', 'nonce', 'phase', 'key_kid', 'key_thumbprint', 'revision', 'digest', 'build', 'instance'], 'readiness_request_shape');
    requirePqc(payload.v === version && payload.iss === context.expectedIssuer && payload.aud === context.expectedAudience
        && payload.key_kid === signerKid && payload.key_thumbprint === signerKid
        && payload.revision === context.directory.snapshot.revision && payload.digest === context.directory.contentDigest, 'readiness_request_binding');
    const entry = context.directory.snapshot.keys.find(key => key.publicKey.kid === signerKid);
    requirePqc((payload.phase === 'staged' || payload.phase === 'active') && payload.phase === entry.state, 'readiness_phase_mismatch');
    const requester = instance({ build: payload.build, instance: payload.instance });
    requirePqc(sameInstance(expected, requester), 'readiness_instance_mismatch');
    const nonce = validateChallenge({ v: version, issuer: payload.iss, requester: payload.aud, nonce: payload.nonce }, version).nonce;
    const result = Object.freeze({ version, issuer: context.expectedIssuer, peer: context.expectedAudience, kid: signerKid,
        phase: payload.phase, revision: counter(payload.revision), digest: digest(payload.digest), nonce,
        requestHash: hash(token), requestToken: token, requester });
    requests.add(result);
    return result;
}
export async function signReadinessReply(request, ownSnapshotInput, ownPublisherFloor, signer, serving) {
    requirePqc(requests.has(request), 'readiness_request_not_verified');
    const ownSnapshot = validateDirectorySnapshot(ownSnapshotInput);
    requirePqc(ownSnapshot.version === request.version, 'readiness_profile_mismatch');
    ownReadinessKey(ownSnapshot, signer);
    assertPublisherFloor(ownSnapshot, ownPublisherFloor);
    requirePqc(ownSnapshot.issuer === request.peer && Object.hasOwn(ownSnapshot.peers, request.issuer), 'readiness_response_peer');
    const responder = instance(serving);
    return sign({ v: request.version, iss: ownSnapshot.issuer, aud: request.issuer, nonce: request.nonce,
        request_hash: request.requestHash, key_issuer: request.issuer, key_kid: request.kid, key_thumbprint: request.kid,
        phase: request.phase, issuer_revision: request.revision, issuer_digest: request.digest,
        responder_revision: ownSnapshot.revision, responder_digest: directoryDigest(ownSnapshot),
        build: responder.build, instance: responder.instance }, signer, readinessReplyType(request.version));
}
export async function verifyReadinessReply(token, context) {
    const pending = context.pending;
    requirePqc(pendingRequests.has(pending), 'readiness_not_pending');
    context.challenges.assertPending(pending.pending, context.clock.read());
    requirePqc(context.directory.snapshot.issuer === pending.peer, 'readiness_responder_mismatch');
    requirePqc(sameInstance(instance(context.expectedResponder), context.directory.serving), 'readiness_directory_instance_mismatch');
    const version = pending.pending.request.v;
    requirePqc(context.directory.snapshot.version === version, 'readiness_profile_mismatch');
    const { payload, signerKid } = await verify(token, readinessReplyType(version), context.directory, context.floors, pending.issuer, context.clock);
    members(payload, ['v', 'iss', 'aud', 'nonce', 'request_hash', 'key_issuer', 'key_kid', 'key_thumbprint', 'phase',
        'issuer_revision', 'issuer_digest', 'responder_revision', 'responder_digest', 'build', 'instance'], 'readiness_reply_shape');
    requirePqc(payload.v === version && payload.iss === pending.peer && payload.aud === pending.issuer
        && payload.nonce === pending.pending.request.nonce && payload.request_hash === pending.requestHash
        && payload.key_issuer === pending.issuer && payload.key_kid === pending.kid && payload.key_thumbprint === pending.kid
        && payload.phase === pending.phase && payload.issuer_revision === pending.revision && payload.issuer_digest === pending.digest
        && payload.responder_revision === context.directory.snapshot.revision && payload.responder_digest === context.directory.contentDigest, 'readiness_reply_binding');
    const responder = instance({ build: payload.build, instance: payload.instance });
    requirePqc(sameInstance(instance(context.expectedResponder), responder), 'readiness_instance_mismatch');
    const reading = context.clock.read();
    context.challenges.consume(pending.pending, reading);
    pendingRequests.delete(pending);
    const binding = Object.freeze({ ...(version === 2 ? { profile: 2 } : {}),
        issuer: pending.issuer, peer: pending.peer, kid: pending.kid,
        phase: pending.phase, revision: pending.revision, digest: pending.digest, nonce: pending.pending.request.nonce,
        challengeHash: pending.requestHash, responderRevision: context.directory.snapshot.revision,
        responderDigest: context.directory.contentDigest, build: responder.build, instance: responder.instance });
    const result = Object.freeze({ version, binding, requester: pending.requester, responder,
        requestToken: pending.requestToken, responseToken: token, responseHash: hash(token),
        responderAnchorEpoch: context.directory.snapshot.anchorEpoch, responderKeyId: signerKid,
        verifiedBootId: reading.bootId, verifiedMonotonicMs: reading.monotonicMs });
    proofs.add(result);
    if (context.directory.lease.bootId === pending.pending.bootId
        && context.directory.lease.sentAtMonotonicMs >= pending.pending.sentAtMonotonicMs)
        freshProofs.add(result);
    return result;
}
