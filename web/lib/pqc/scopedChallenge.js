import { CompactSign, compactVerify, decodeJwt, decodeProtectedHeader } from 'jose';
import { canonicalJson } from './canonical.js';
import { validateChallenge } from './challenge.js';
import { requirePqc } from './errors.js';
import { importPublicKey } from './publicKey.js';
import { MAX_SIGNED_CHALLENGE_BYTES, members, principal, validateAnchor } from './schema.js';
import { validateDirectorySnapshot } from './schema.js';
export const ROOT_JWKS_PATH = '/pq-directory/v2/jwks';
const TYPE = 'pq-directory-request-v2+jwt';
/** The registration root is separate from rotating application JWKS. */
export function rootJwks(anchor) {
    const pin = validateAnchor(anchor);
    return { issuer: pin.issuer, anchor_epoch: pin.epoch, keys: [pin.publicKey] };
}
export function viewFor(snapshot, peer) {
    requirePqc(snapshot.version === 1 && snapshot.issuer !== principal(peer), 'directory_scope_mismatch');
    return validateDirectorySnapshot({ ...snapshot, version: 2, revision: String(BigInt(snapshot.revision) + 1n),
        peers: { [peer]: { policy: 'pq_only' } } });
}
/** Used only for rate limiting and choosing a previously trusted anchor. */
export function candidateIssuer(token) {
    requirePqc(typeof token === 'string' && Buffer.byteLength(token) <= MAX_SIGNED_CHALLENGE_BYTES &&
        /^[A-Za-z0-9_-]{1,1024}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token), 'challenge_token_invalid');
    return principal(decodeJwt(token).iss);
}
/** A directory key signs only this closed, domain-separated format here.
 * No caller can supply claims, headers, timestamps or arbitrary signing bytes. */
export async function signRequest(challenge, anchor, key, reading) {
    const request = validateChallenge(challenge, 2);
    requirePqc(request.requester === anchor.issuer, 'challenge_origin');
    const payload = { v: 2, iss: anchor.issuer, aud: request.issuer, nonce: request.nonce, iat: Math.floor(reading.wallTimeMs / 1000) };
    const token = await new CompactSign(Buffer.from(canonicalJson(payload))).setProtectedHeader({
        alg: 'ML-DSA-87', kid: anchor.publicKey.kid, typ: TYPE
    }).sign(key);
    requirePqc(Buffer.byteLength(token) <= MAX_SIGNED_CHALLENGE_BYTES, 'challenge_token_invalid');
    return token;
}
/** Mutual TLS gates the transport. The individual directory root binds the
 * requester independently of any shared certificate authority or HTTP header. */
export class RequestVerifier {
    #accepted = new Map();
    async verify(token, anchor, local, read) {
        requirePqc(candidateIssuer(token) === anchor.issuer && local !== anchor.issuer, 'challenge_origin');
        const header = decodeProtectedHeader(token);
        members(header, ['alg', 'typ', 'kid'], 'challenge_header');
        requirePqc(header.alg === 'ML-DSA-87' && header.typ === TYPE && header.kid === anchor.publicKey.kid, 'challenge_header');
        const { payload } = await compactVerify(token, await importPublicKey(anchor.publicKey, 'directory'), { algorithms: ['ML-DSA-87'] });
        const raw = new TextDecoder('utf8', { fatal: true }).decode(payload), data = JSON.parse(raw);
        members(data, ['v', 'iss', 'aud', 'nonce', 'iat'], 'challenge_claims');
        const now = read();
        requirePqc(raw === canonicalJson(data) && data.v === 2 && data.iss === anchor.issuer && data.aud === local
            && typeof data.iat === 'number' && Number.isSafeInteger(data.iat)
            && Math.abs(now.wallTimeMs - data.iat * 1000) <= 30_000, 'challenge_claims');
        const result = validateChallenge({ v: 2, issuer: local, requester: data.iss, nonce: data.nonce }, 2);
        for (const [nonce, expiry] of this.#accepted) {
            if (expiry > now.monotonicMs)
                break;
            this.#accepted.delete(nonce);
        }
        requirePqc(!this.#accepted.has(result.nonce) && this.#accepted.size < 4096, 'challenge_replay');
        this.#accepted.set(result.nonce, now.monotonicMs + 61_000);
        return result;
    }
}
