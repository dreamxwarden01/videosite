import { performance } from 'node:perf_hooks';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { validateChallenge } from './challenge.js';
import { DirectoryUnavailable } from './client.js';
import { PqcValidationError, requirePqc } from './errors.js';
import { publicKeyForRole } from './publicKey.js';
import { MAX_READINESS_TOKEN_BYTES, READINESS_REQUEST_TYPE, SCOPED_READINESS_REQUEST_TYPE } from './readiness.js';
import { PUBLIC_PQ_JWKS_PATH, READINESS_PATH } from './runtime.js';
import { ROOT_JWKS_PATH, candidateIssuer, rootJwks } from './scopedChallenge.js';
import { DIRECTORY_CHALLENGE_PATH, MAX_CHALLENGE_BYTES, MAX_SIGNED_CHALLENGE_BYTES, MAX_DIRECTORY_KEYS, MAX_DIRECTORY_TOKEN_BYTES, principal } from './schema.js';
class HttpFault extends Error {
    status;
    code;
    constructor(status, code) {
        super(code);
        this.status = status;
        this.code = code;
    }
}
function textBody(request, maximum, timeoutMs) {
    const length = request.headers['content-length'];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > maximum)) {
        throw new HttpFault(413, 'request_too_large');
    }
    if (request.readableEnded || request.destroyed)
        throw new HttpFault(400, 'request_body_unavailable');
    return new Promise((resolve, reject) => {
        let size = 0, settled = false;
        const chunks = [];
        const cleanup = () => {
            clearTimeout(timer);
            request.off('data', data);
            request.off('end', end);
            request.off('error', failed);
            request.off('aborted', failed);
        };
        const fail = (error) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            request.pause();
            reject(error);
        };
        const data = (chunk) => {
            if (!Buffer.isBuffer(chunk)) {
                fail(new HttpFault(400, 'request_body_unavailable'));
                return;
            }
            size += chunk.length;
            if (size > maximum) {
                fail(new HttpFault(413, 'request_too_large'));
                return;
            }
            chunks.push(chunk);
        };
        const end = () => {
            if (settled)
                return;
            settled = true;
            cleanup();
            try {
                resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
            }
            catch {
                reject(new HttpFault(400, 'request_invalid'));
            }
        };
        const failed = () => fail(new HttpFault(400, 'request_incomplete'));
        const timer = setTimeout(() => fail(new HttpFault(408, 'request_timeout')), timeoutMs);
        timer.unref();
        request.on('data', data);
        request.on('end', end);
        request.on('error', failed);
        request.on('aborted', failed);
    });
}
function send(response, status, type, body) {
    response.statusCode = status;
    response.setHeader('cache-control', 'no-store');
    response.setHeader('content-type', type);
    response.setHeader('x-content-type-options', 'nosniff');
    response.end(body);
}
// One anonymous bucket for all unsigned v1 replies. No issuer can name it.
const unsignedJson = Symbol('unsigned v1 challenge');
// Separate the two public resources, anonymous verification work, and
// accepted machine requests. Bucket count is bounded by the window budget.
function minuteBudget(now, maximum, perPeer = maximum) {
    let window = now(), total = 0;
    const buckets = new Map();
    // Keep the v1 total unchanged and reserve at least half for signed readiness
    // when possible. A one-reply window can only serve the first arrival.
    const jsonLimit = Math.min(perPeer, Math.max(1, Math.floor(maximum / 2)));
    return (bucket) => {
        const instant = now();
        if (!Number.isFinite(instant))
            throw new HttpFault(503, 'trust_unavailable');
        if (instant < window || instant - window >= 60_000) {
            window = instant;
            total = 0;
            buckets.clear();
        }
        if (total >= maximum)
            throw new HttpFault(429, 'rate_limited');
        if (bucket !== undefined) {
            const count = buckets.get(bucket) ?? 0;
            if (count >= (bucket === unsignedJson ? jsonLimit : perPeer))
                throw new HttpFault(429, 'rate_limited');
            buckets.set(bucket, count + 1);
        }
        total++;
    };
}
// The runtime calls admit synchronously after verification and before signing.
// A runtime missing the hook must not return an unmetered successful reply.
async function verifiedReply(candidate, charge, answer) {
    let admitted = false;
    const output = await answer(verifiedPeer => {
        requirePqc(!admitted && verifiedPeer === candidate, 'directory_admission_mismatch');
        charge(verifiedPeer);
        admitted = true;
    });
    requirePqc(admitted, 'directory_admission_missing');
    return output;
}
/** Mount before business body parsers, setup gates and authentication middleware. */
export function createDirectoryHttpHandler(options) {
    const runtime = options.runtime, now = options.now ?? (() => performance.now());
    const globalLimit = options.globalPerMinute ?? 120, peerLimit = options.peerPerMinute ?? 30;
    const publicLimit = options.publicPerMinute ?? 30, rootLimit = options.rootPerMinute ?? 30;
    const scopedLimit = options.scopedPerMinute ?? 4096;
    const timeout = options.bodyTimeoutMs ?? 5_000;
    requirePqc(Number.isSafeInteger(globalLimit) && globalLimit > 0 && globalLimit <= 1_000
        && Number.isSafeInteger(peerLimit) && peerLimit > 0 && peerLimit <= globalLimit
        && Number.isSafeInteger(publicLimit) && publicLimit > 0 && publicLimit <= 1_000
        && Number.isSafeInteger(rootLimit) && rootLimit > 0 && rootLimit <= 1_000
        && Number.isSafeInteger(scopedLimit) && scopedLimit > 0 && scopedLimit <= 16_384
        && Number.isSafeInteger(timeout) && timeout >= 10 && timeout <= 10_000, 'http_limits_invalid');
    const legacy = minuteBudget(now, globalLimit, peerLimit);
    const scoped = minuteBudget(now, scopedLimit, peerLimit);
    const publicKeys = minuteBudget(now, publicLimit), rootKeys = minuteBudget(now, rootLimit);
    const inspectJson = minuteBudget(now, 2 * globalLimit);
    const inspectChallenge = minuteBudget(now, 2 * scopedLimit);
    const inspectReadiness = minuteBudget(now, 2 * (globalLimit + scopedLimit));
    // Keep the aggregate verification ceilings even for rejected proofs.
    // Unverified names never select a signed request's per-peer bucket.
    const inspectLegacyProof = minuteBudget(now, globalLimit);
    const inspectScopedProof = minuteBudget(now, scopedLimit);
    return async (request, response) => {
        const route = request.url;
        const isPublic = route === PUBLIC_PQ_JWKS_PATH || route === ROOT_JWKS_PATH;
        if (!isPublic && route !== DIRECTORY_CHALLENGE_PATH && route !== READINESS_PATH)
            return false;
        try {
            const type = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
            const signed = type === 'application/jose';
            if (route === ROOT_JWKS_PATH)
                rootKeys();
            else if (isPublic)
                publicKeys();
            else if (route === READINESS_PATH)
                inspectReadiness();
            else if (signed)
                inspectChallenge();
            else
                inspectJson();
            const expectedMethod = isPublic ? 'GET' : 'POST';
            if (request.method !== expectedMethod) {
                response.setHeader('allow', expectedMethod);
                throw new HttpFault(405, 'method_not_allowed');
            }
            if (isPublic) {
                let body;
                if (route === ROOT_JWKS_PATH) {
                    requirePqc(runtime.publicRootJwks, 'public_anchor_unavailable');
                    const record = await runtime.publicRootJwks();
                    requirePqc(record.issuer === runtime.issuer && Array.isArray(record.keys) && record.keys.length === 1, 'public_anchor_unavailable');
                    body = JSON.stringify(rootJwks({ issuer: record.issuer, epoch: record.anchor_epoch, publicKey: record.keys[0] }));
                }
                else {
                    const result = await runtime.publicJwks();
                    requirePqc(Array.isArray(result.keys) && result.keys.length <= MAX_DIRECTORY_KEYS, 'public_jwks_unavailable');
                    body = JSON.stringify({ keys: result.keys.map(key => publicKeyForRole(key, 'operational')) });
                }
                if (Buffer.byteLength(body) > MAX_DIRECTORY_TOKEN_BYTES)
                    throw new HttpFault(503, 'trust_unavailable');
                send(response, 200, 'application/json', body);
                return true;
            }
            if (request.headers['content-encoding'] !== undefined
                || !(signed || (route === DIRECTORY_CHALLENGE_PATH && type === 'application/json'))) {
                throw new HttpFault(415, 'unsupported_media_type');
            }
            const maxInput = route === READINESS_PATH ? MAX_READINESS_TOKEN_BYTES : signed ? MAX_SIGNED_CHALLENGE_BYTES : MAX_CHALLENGE_BYTES;
            const text = await textBody(request, maxInput, timeout);
            let output;
            if (route === DIRECTORY_CHALLENGE_PATH && !signed) {
                let value;
                try {
                    value = validateChallenge(JSON.parse(text));
                }
                catch {
                    throw new HttpFault(400, 'request_invalid');
                }
                if (value.issuer !== runtime.issuer || value.requester === runtime.issuer || runtime.isManagedPeer?.(value.requester)
                    || !runtime.hasPeer(value.requester))
                    throw new HttpFault(400, 'request_invalid');
                legacy(unsignedJson);
                output = await runtime.answerChallenge(value);
            }
            else if (route === DIRECTORY_CHALLENGE_PATH) {
                let peer;
                try {
                    peer = candidateIssuer(text);
                }
                catch {
                    throw new HttpFault(400, 'request_invalid');
                }
                if (!runtime.answerScopedChallenge || peer === runtime.issuer || !runtime.hasPeer(peer))
                    throw new HttpFault(400, 'request_invalid');
                inspectScopedProof();
                try {
                    output = await verifiedReply(peer, scoped, admit => runtime.answerScopedChallenge(text, admit));
                }
                catch (error) {
                    if (error?.code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED')
                        throw new HttpFault(400, 'request_invalid');
                    throw error;
                }
            }
            else {
                let peer, version;
                try {
                    const header = decodeProtectedHeader(text);
                    if (header.alg !== 'ML-DSA-65' ||
                        (header.typ !== READINESS_REQUEST_TYPE && header.typ !== SCOPED_READINESS_REQUEST_TYPE))
                        throw Error();
                    peer = principal(decodeJwt(text).iss);
                    version = header.typ === SCOPED_READINESS_REQUEST_TYPE ? 2 : 1;
                }
                catch {
                    throw new HttpFault(400, 'request_invalid');
                }
                if (peer === runtime.issuer || !runtime.hasPeer(peer) || (version === 1 && runtime.isManagedPeer?.(peer)))
                    throw new HttpFault(400, 'request_invalid');
                if (version === 2)
                    inspectScopedProof();
                else
                    inspectLegacyProof();
                output = await verifiedReply(peer, version === 2 ? scoped : legacy, admit => runtime.answerReadiness(text, admit));
            }
            const maximum = route === DIRECTORY_CHALLENGE_PATH ? MAX_DIRECTORY_TOKEN_BYTES : MAX_READINESS_TOKEN_BYTES;
            if (typeof output !== 'string' || Buffer.byteLength(output) > maximum)
                throw new HttpFault(503, 'trust_unavailable');
            send(response, 200, 'application/jose', output);
        }
        catch (error) {
            const fault = error instanceof HttpFault ? error
                : error instanceof DirectoryUnavailable ? new HttpFault(503, 'trust_unavailable')
                    : error instanceof PqcValidationError && /^(readiness_(issuer|peer|request|reply|token|payload|header|signature)|challenge_|runtime_peer_unknown)/.test(error.code)
                        ? new HttpFault(400, 'request_invalid') : new HttpFault(503, 'trust_unavailable');
            if (fault.status === 429 || fault.status === 503)
                response.setHeader('retry-after', '5');
            if (!request.complete) {
                response.setHeader('connection', 'close');
                response.once('finish', () => request.destroy());
            }
            send(response, fault.status, 'application/json', JSON.stringify({ error: fault.code }));
        }
        return true;
    };
}
