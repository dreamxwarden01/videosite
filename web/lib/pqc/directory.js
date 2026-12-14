import { createHash } from 'node:crypto';
import { CompactSign, compactVerify, decodeProtectedHeader } from 'jose';
import { canonicalJson } from './canonical.js';
import { validateChallenge } from './challenge.js';
import { DIRECTORY_HARD_LIFETIME_MS, DIRECTORY_REFRESH_MS, validateClockReading } from './clock.js';
import { PqcValidationError, requirePqc } from './errors.js';
import { importPublicKey, publicKeyForRole } from './publicKey.js';
import { directoryChallengeType, MAX_DIRECTORY_KEYS, MAX_DIRECTORY_PAYLOAD_BYTES, MAX_DIRECTORY_TOKEN_BYTES, digest, directoryDigest, epochSeconds, members, servingInstance, validateAnchor, validateDirectorySnapshot } from './schema.js';
const verified = new WeakSet();
function deepFreeze(value) {
    if (value && typeof value === 'object') {
        for (const child of Object.values(value))
            deepFreeze(child);
        Object.freeze(value);
    }
    return value;
}
export function requireVerifiedDirectory(value) {
    requirePqc(value !== null && typeof value === 'object' && verified.has(value), 'directory_not_verified');
}
function tokenShape(token) {
    requirePqc(typeof token === 'string' && Buffer.byteLength(token) <= MAX_DIRECTORY_TOKEN_BYTES
        && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token), 'directory_token_invalid');
    requirePqc(token.indexOf('.') <= 1024, 'directory_header_limit');
}
export function signingInputDigest(token) {
    tokenShape(token);
    return createHash('sha256').update(token.slice(0, token.lastIndexOf('.')), 'ascii').digest('hex');
}
function wireKeys(snapshot) {
    return snapshot.keys.map(entry => ({ kid: entry.publicKey.kid, alg: entry.publicKey.alg, pub: entry.publicKey.pub,
        state: entry.state, purposes: entry.purposes }));
}
/** The caller must durably publish this exact content floor before invoking the
 * codec, and serialize publisher state changes with this selection. No IO here. */
export function assertPublisherFloor(snapshot, floor) {
    requirePqc(floor && floor.version === snapshot.version && floor.issuer === snapshot.issuer && floor.anchorEpoch === snapshot.anchorEpoch
        && floor.revision === snapshot.revision && floor.contentDigest === directoryDigest(snapshot), 'publisher_floor_mismatch');
}
/** Only the fixed directory response can be signed with a directory identity. */
export async function signDirectoryReply(snapshotInput, challengeInput, signer, publisherFloor, publisherTimeSeconds) {
    const snapshot = validateDirectorySnapshot(snapshotInput);
    const challenge = validateChallenge(challengeInput, snapshot.version);
    const publicKey = publicKeyForRole(signer.publicKey, 'directory');
    requirePqc(snapshot.issuer === signer.issuer && snapshot.anchorEpoch === signer.anchorEpoch
        && challenge.issuer === signer.issuer, 'directory_signer_binding');
    requirePqc(challenge.requester === snapshot.issuer || Object.hasOwn(snapshot.peers, challenge.requester), 'directory_requester_unknown');
    assertPublisherFloor(snapshot, publisherFloor);
    const payload = { v: snapshot.version, iss: snapshot.issuer, aud: challenge.requester, nonce: challenge.nonce,
        anchor_epoch: snapshot.anchorEpoch, revision: snapshot.revision, digest: directoryDigest(snapshot),
        time: epochSeconds(publisherTimeSeconds), serving: servingInstance(signer.serving),
        keys: wireKeys(snapshot), peers: snapshot.peers, revoked: snapshot.revokedKids };
    const bytes = Buffer.from(canonicalJson(payload, { maxBytes: MAX_DIRECTORY_PAYLOAD_BYTES }), 'utf8');
    try {
        const token = await new CompactSign(bytes).setProtectedHeader({ alg: 'ML-DSA-87', kid: publicKey.kid,
            typ: directoryChallengeType(snapshot.version) }).sign(signer.key);
        tokenShape(token);
        return token;
    }
    catch (error) {
        if (error instanceof PqcValidationError)
            throw error;
        throw new PqcValidationError('directory_signing_unavailable');
    }
}
/** No JWT wall-clock validation: this response is fresh only for the outstanding
 * single-use nonce, timed from send on the verifier's current boot clock. */
export async function verifyDirectoryReply(token, context) {
    tokenShape(token);
    const anchor = validateAnchor(context.anchor);
    const version = context.pending.request.v;
    context.challenges.assertPending(context.pending, context.clock.read());
    requirePqc(context.pending.request.issuer === anchor.issuer, 'directory_issuer_mismatch');
    let header;
    try {
        header = decodeProtectedHeader(token);
    }
    catch {
        throw new PqcValidationError('directory_header_invalid');
    }
    members(header, ['alg', 'kid', 'typ'], 'directory_header_invalid');
    requirePqc(header.alg === 'ML-DSA-87' && header.typ === directoryChallengeType(version) && header.kid === anchor.publicKey.kid, 'directory_header_binding');
    let payloadBytes;
    try {
        const result = await compactVerify(token, await importPublicKey(anchor.publicKey, 'directory'), { algorithms: ['ML-DSA-87'] });
        payloadBytes = result.payload;
    }
    catch {
        throw new PqcValidationError('directory_signature_invalid');
    }
    requirePqc(payloadBytes.byteLength <= MAX_DIRECTORY_PAYLOAD_BYTES, 'directory_payload_limit');
    let payload;
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes);
        payload = JSON.parse(text);
        requirePqc(canonicalJson(payload, { maxBytes: MAX_DIRECTORY_PAYLOAD_BYTES }) === text, 'directory_noncanonical');
    }
    catch (error) {
        if (error instanceof PqcValidationError)
            throw error;
        throw new PqcValidationError('directory_payload_invalid');
    }
    members(payload, ['v', 'iss', 'aud', 'nonce', 'anchor_epoch', 'revision', 'digest', 'time', 'serving', 'keys', 'peers', 'revoked'], 'directory_payload_shape');
    requirePqc(payload.v === version && payload.iss === anchor.issuer && payload.aud === context.pending.request.requester
        && payload.nonce === context.pending.request.nonce && payload.anchor_epoch === anchor.epoch, 'directory_response_binding');
    requirePqc(Array.isArray(payload.keys) && payload.keys.length <= MAX_DIRECTORY_KEYS, 'directory_key_limit');
    const keys = payload.keys.map(value => {
        members(value, ['kid', 'alg', 'pub', 'state', 'purposes'], 'directory_wire_key_shape');
        return { publicKey: { kty: 'AKP', use: 'sig', kid: value.kid, alg: value.alg, pub: value.pub },
            state: value.state, purposes: value.purposes };
    });
    const snapshot = validateDirectorySnapshot({ version, issuer: payload.iss, anchorEpoch: payload.anchor_epoch,
        revision: payload.revision, keys, peers: payload.peers, revokedKids: payload.revoked });
    requirePqc(context.pending.request.requester === snapshot.issuer || Object.hasOwn(snapshot.peers, context.pending.request.requester), 'directory_requester_unknown');
    const contentDigest = directoryDigest(snapshot);
    requirePqc(digest(payload.digest) === contentDigest, 'directory_digest_mismatch');
    const publisherTimeSeconds = epochSeconds(payload.time);
    const serving = servingInstance(payload.serving);
    const received = validateClockReading(context.clock.read());
    context.challenges.consume(context.pending, received);
    const result = deepFreeze({ snapshot, contentDigest, serving, signingInputDigest: signingInputDigest(token),
        lease: { bootId: received.bootId, sentAtMonotonicMs: context.pending.sentAtMonotonicMs,
            receivedAtMonotonicMs: received.monotonicMs, refreshAtMonotonicMs: context.pending.sentAtMonotonicMs + DIRECTORY_REFRESH_MS,
            expiresAtMonotonicMs: context.pending.sentAtMonotonicMs + DIRECTORY_HARD_LIFETIME_MS, publisherTimeSeconds } });
    verified.add(result);
    return result;
}
