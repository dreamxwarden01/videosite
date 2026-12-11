import { performance } from 'node:perf_hooks';
import { decodeJwt } from 'jose';
import { validateChallenge } from './challenge.js';
import { DirectoryUnavailable } from './client.js';
import { PqcValidationError, requirePqc } from './errors.js';
import { publicKeyForRole } from './publicKey.js';
import { MAX_READINESS_TOKEN_BYTES } from './readiness.js';
import { PUBLIC_PQ_JWKS_PATH, READINESS_PATH } from './runtime.js';
import { DIRECTORY_CHALLENGE_PATH, MAX_CHALLENGE_BYTES, MAX_DIRECTORY_KEYS, MAX_DIRECTORY_TOKEN_BYTES } from './schema.js';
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
/** Mount before business body parsers, setup gates and authentication middleware.
 * No DB, cookies, redirects, user data or raw exception payloads are involved.
 * Requester names only select a bounded rate bucket; they confer no authority. */
export function createDirectoryHttpHandler(options) {
    const runtime = options.runtime, now = options.now ?? (() => performance.now());
    const globalLimit = options.globalPerMinute ?? 120, peerLimit = options.peerPerMinute ?? 30;
    const publicLimit = options.publicPerMinute ?? 30;
    const timeout = options.bodyTimeoutMs ?? 5_000;
    requirePqc(Number.isSafeInteger(globalLimit) && globalLimit > 0 && globalLimit <= 1_000
        && Number.isSafeInteger(peerLimit) && peerLimit > 0 && peerLimit <= globalLimit
        && Number.isSafeInteger(publicLimit) && publicLimit > 0 && publicLimit <= 1_000
        && Number.isSafeInteger(timeout) && timeout >= 10 && timeout <= 10_000, 'http_limits_invalid');
    let window = now(), total = 0;
    let publicWindow = window, publicTotal = 0;
    const peers = new Map();
    const limit = (peer) => {
        const instant = now();
        if (!Number.isFinite(instant))
            throw new HttpFault(503, 'trust_unavailable');
        if (instant < window || instant - window >= 60_000) {
            window = instant;
            total = 0;
            peers.clear();
        }
        if (peer === undefined) {
            if (++total > globalLimit)
                throw new HttpFault(429, 'rate_limited');
            return;
        }
        const bucket = peer === runtime.issuer || runtime.hasPeer(peer) ? peer : '<unknown>';
        const count = (peers.get(bucket) ?? 0) + 1;
        // Configured runtime has at most eight peers, self and one shared unknown bucket.
        if (!peers.has(bucket) && peers.size >= 10)
            throw new HttpFault(429, 'rate_limited');
        peers.set(bucket, count);
        if (count > peerLimit)
            throw new HttpFault(429, 'rate_limited');
    };
    const limitPublic = () => {
        const instant = now();
        if (!Number.isFinite(instant))
            throw new HttpFault(503, 'trust_unavailable');
        if (instant < publicWindow || instant - publicWindow >= 60_000) {
            publicWindow = instant;
            publicTotal = 0;
        }
        if (++publicTotal > publicLimit)
            throw new HttpFault(429, 'rate_limited');
    };
    return async (request, response) => {
        const route = request.url;
        if (![DIRECTORY_CHALLENGE_PATH, READINESS_PATH, PUBLIC_PQ_JWKS_PATH].includes(route ?? ''))
            return false;
        try {
            // Public discovery cannot consume the mTLS-protected machine budget,
            // including malformed methods and already rate-limited public attempts.
            if (route === PUBLIC_PQ_JWKS_PATH)
                limitPublic();
            else
                limit();
            const expectedMethod = route === PUBLIC_PQ_JWKS_PATH ? 'GET' : 'POST';
            if (request.method !== expectedMethod) {
                response.setHeader('allow', expectedMethod);
                throw new HttpFault(405, 'method_not_allowed');
            }
            if (route === PUBLIC_PQ_JWKS_PATH) {
                const result = await runtime.publicJwks();
                requirePqc(Array.isArray(result.keys) && result.keys.length <= MAX_DIRECTORY_KEYS, 'public_jwks_unavailable');
                const body = JSON.stringify({ keys: result.keys.map(key => publicKeyForRole(key, 'operational')) });
                if (Buffer.byteLength(body) > MAX_DIRECTORY_TOKEN_BYTES)
                    throw new HttpFault(503, 'trust_unavailable');
                send(response, 200, 'application/json', body);
                return true;
            }
            const contentType = request.headers['content-type'] ?? '';
            const expectedType = route === DIRECTORY_CHALLENGE_PATH ? 'application/json' : 'application/jose';
            if (request.headers['content-encoding'] !== undefined
                || contentType.split(';')[0]?.trim().toLowerCase() !== expectedType) {
                throw new HttpFault(415, 'unsupported_media_type');
            }
            const text = await textBody(request, route === DIRECTORY_CHALLENGE_PATH ? MAX_CHALLENGE_BYTES : MAX_READINESS_TOKEN_BYTES, timeout);
            let output;
            if (route === DIRECTORY_CHALLENGE_PATH) {
                let value;
                try {
                    value = validateChallenge(JSON.parse(text));
                }
                catch {
                    throw new HttpFault(400, 'request_invalid');
                }
                limit(value.requester);
                if (value.issuer !== runtime.issuer || (value.requester !== runtime.issuer && !runtime.hasPeer(value.requester))) {
                    throw new HttpFault(400, 'request_invalid');
                }
                output = await runtime.answerChallenge(value);
            }
            else {
                let claimedIssuer;
                try {
                    const claim = decodeJwt(text).iss;
                    if (typeof claim !== 'string')
                        throw new Error();
                    claimedIssuer = claim;
                }
                catch {
                    throw new HttpFault(400, 'request_invalid');
                }
                limit(claimedIssuer);
                output = await runtime.answerReadiness(text);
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
