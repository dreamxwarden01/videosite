"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.eventBatchHash = exports.ProtocolV2Error = exports.REJECT_CODES = exports.ACCESS_V2_REPLY_MAX_BYTES = exports.ACCESS_V2_QUERY_MAX_BYTES = exports.RECEIPT_V2_MAX_BYTES = exports.EVENT_JSON_MAX_BYTES = exports.EVENT_V2_MAX_BYTES = exports.ACCESS_V2_REPLY_TYPE = exports.ACCESS_V2_QUERY_TYPE = exports.ACCESS_V2_PATH = exports.RECEIPT_V2_TYPE = exports.EVENT_V2_TYPE = void 0;
exports.protocolVersion = protocolVersion;
exports.sha256 = sha256;
exports.canonicalJson = canonicalJson;
exports.eventPayload = eventPayload;
exports.eventBinding = eventBinding;
exports.signEventsV2 = signEventsV2;
exports.verifyEventsV2 = verifyEventsV2;
exports.signReceiptV2 = signReceiptV2;
exports.verifyReceiptV2 = verifyReceiptV2;
exports.signAccessQueryV2 = signAccessQueryV2;
exports.verifyAccessQueryV2 = verifyAccessQueryV2;
exports.validateSnapshot = validateSnapshot;
exports.signAccessReplyV2 = signAccessReplyV2;
exports.verifyAccessReplyV2 = verifyAccessReplyV2;
exports.readBoundedResponse = readBoundedResponse;
exports.receiptTokenFromResponse = receiptTokenFromResponse;
exports.accessTokenFromResponse = accessTokenFromResponse;
// Shared v2 wire codec. Keep copies in the owned SSO and RPs in sync.
// Algorithms come from trusted peer policy, never negotiation with a token header.
// A missing policy is invalid; legacy operation must be selected explicitly.
const node_crypto_1 = require("node:crypto");
const jose_1 = require("jose");
exports.EVENT_V2_TYPE = 'events-v2+jwt', exports.RECEIPT_V2_TYPE = 'events-receipt+jwt';
exports.ACCESS_V2_PATH = '/backchannel/access-state/v2';
exports.ACCESS_V2_QUERY_TYPE = 'backchannel-query-v2+jwt', exports.ACCESS_V2_REPLY_TYPE = 'backchannel-state-v2+jwt';
exports.EVENT_V2_MAX_BYTES = 262144, exports.EVENT_JSON_MAX_BYTES = 190000, exports.RECEIPT_V2_MAX_BYTES = 65536;
exports.ACCESS_V2_QUERY_MAX_BYTES = 65536, exports.ACCESS_V2_REPLY_MAX_BYTES = 131072;
exports.REJECT_CODES = ['unsupported_event', 'invalid_event', 'event_conflict'];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, HEX = /^[0-9a-f]{64}$/;
const record = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
class ProtocolV2Error extends Error {
    code;
    constructor(code = 'invalid_protocol') {
        super('Signed backchannel response is unavailable.');
        this.code = code;
        this.name = 'ProtocolV2Error';
    }
}
exports.ProtocolV2Error = ProtocolV2Error;
const bad = (code) => { throw new ProtocolV2Error(code); };
function algorithms(value) {
    const chosen = value;
    if (!Array.isArray(chosen) || !chosen.length || chosen.length > 2 || new Set(chosen).size !== chosen.length
        || chosen.some(alg => alg !== 'EdDSA' && alg !== 'ML-DSA-65'))
        return bad('invalid_algorithm_policy');
    return [...chosen];
}
function protocolVersion(value) { if (value === undefined || value === '1' || value === 1)
    return 1; if (value === '2' || value === 2)
    return 2; return bad('invalid_protocol_configuration'); }
function sha256(value) { return (0, node_crypto_1.createHash)('sha256').update(value, 'utf8').digest('hex'); }
function canonicalJson(value) {
    let nodes = 0;
    const visiting = new Set();
    function encode(v, depth) {
        if (++nodes > 20000 || depth > 32)
            return bad('payload_bounds');
        if (v === null)
            return 'null';
        if (typeof v === 'string') {
            if (/[\uD800-\uDFFF\u0000]/u.test(v))
                return bad('invalid_json');
            return JSON.stringify(v);
        }
        if (typeof v === 'boolean')
            return String(v);
        if (typeof v === 'number') {
            if (!Number.isSafeInteger(v) || Object.is(v, -0))
                return bad('invalid_json');
            return JSON.stringify(v);
        }
        if (!v || typeof v !== 'object' || visiting.has(v))
            return bad('invalid_json');
        visiting.add(v);
        let result;
        if (Array.isArray(v)) {
            if (Object.keys(v).length !== v.length || Array.from({ length: v.length }, (_, i) => i).some(i => !Object.hasOwn(v, i)))
                return bad('invalid_json');
            result = '[' + v.map(item => encode(item, depth + 1)).join(',') + ']';
        }
        else {
            if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)
                return bad('invalid_json');
            result = '{' + Object.keys(v).sort().map(key => encode(key, depth + 1) + ':' + encode(v[key], depth + 1)).join(',') + '}';
        }
        visiting.delete(v);
        return result;
    }
    const text = encode(value, 0);
    if (Buffer.byteLength(text) > exports.EVENT_JSON_MAX_BYTES)
        return bad('payload_bounds');
    return text;
}
function eventPayload(events) {
    if (!Array.isArray(events) || !events.length || events.length > 100)
        return bad('invalid_events');
    const ids = new Set();
    for (const e of events) {
        if (!record(e) || Object.keys(e).some(k => !['id', 'type', 'payload'].includes(k)) || typeof e.id !== 'string' || !UUID.test(e.id) || e.id !== e.id.toLowerCase()
            || ids.has(e.id.toLowerCase()) || typeof e.type !== 'string' || !e.type || e.type.length > 200 || /[\x00-\x1f\x7f]/.test(e.type) || !record(e.payload))
            return bad('invalid_events');
        ids.add(e.id.toLowerCase());
    }
    const json = canonicalJson(events);
    // Copy now so a caller cannot mutate a queued signature after an await.
    return { v: 2, events: JSON.parse(json), batch_hash: sha256(json) };
}
const eventBatchHash = (events) => eventPayload(events).batch_hash;
exports.eventBatchHash = eventBatchHash;
function tokenBounds(token, max) {
    if (typeof token !== 'string' || Buffer.byteLength(token) > max || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
        return bad('invalid_token');
}
function base(p, issuer, audience, ttl, now) {
    const seconds = Math.floor(now / 1000);
    if (p.v !== 2 || p.iss !== issuer || p.aud !== audience || typeof p.jti !== 'string' || !UUID.test(p.jti)
        || !Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp) || p.iat < 0 || p.exp <= p.iat || p.exp - p.iat > ttl
        || p.iat > seconds + 10 || p.exp <= seconds - 10 || seconds - p.iat > ttl + 10)
        return bad('invalid_claims');
}
async function verify(token, keys, ctx, typ, ttl, max) {
    tokenBounds(token, max);
    const { payload, protectedHeader } = await (0, jose_1.jwtVerify)(token, keys, { algorithms: algorithms(ctx.algorithms), typ, issuer: ctx.issuer, audience: ctx.audience,
        requiredClaims: ['iss', 'aud', 'iat', 'exp', 'jti'], clockTolerance: 10, maxTokenAge: ttl + 10, currentDate: new Date(ctx.now ?? Date.now()) });
    if (typeof protectedHeader.kid !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(protectedHeader.kid))
        return bad('invalid_kid');
    base(payload, ctx.issuer, ctx.audience, ttl, ctx.now ?? Date.now());
    return payload;
}
async function sign(payload, signer, audience, typ, ttl, max, now = Date.now()) {
    if (!signer.issuer || !audience || !signer.kid)
        return bad('invalid_signer');
    const seconds = Math.floor(now / 1000), algorithm = algorithms([signer.algorithm])[0];
    const token = await new jose_1.SignJWT(payload).setProtectedHeader({ alg: algorithm, typ, kid: signer.kid }).setIssuer(signer.issuer).setAudience(audience)
        .setIssuedAt(seconds).setExpirationTime(seconds + ttl).setJti((0, node_crypto_1.randomUUID)()).sign(signer.key);
    tokenBounds(token, max);
    return token;
}
function eventClaims(token, p) {
    const value = eventPayload(p.events);
    if (p.v !== 2 || p.batch_hash !== value.batch_hash)
        return bad('batch_mismatch');
    if (typeof p.iss !== 'string' || typeof p.aud !== 'string' || typeof p.jti !== 'string' || !UUID.test(p.jti))
        return bad('invalid_claims');
    return { issuer: p.iss, audience: p.aud, requestJti: p.jti, requestHash: sha256(token), batchHash: value.batch_hash, events: value.events, time: { iat: p.iat, exp: p.exp } };
}
/** For an OWN freshly signed request only; does not authenticate peer input. */
function eventBinding(token) { tokenBounds(token, exports.EVENT_V2_MAX_BYTES); return eventClaims(token, (0, jose_1.decodeJwt)(token)); }
function signEventsV2(events, signer, audience, now = Date.now()) {
    return sign(eventPayload(events), signer, audience, exports.EVENT_V2_TYPE, 120, exports.EVENT_V2_MAX_BYTES, now);
}
async function verifyEventsV2(token, keys, ctx) {
    return eventClaims(token, await verify(token, keys, ctx, exports.EVENT_V2_TYPE, 120, exports.EVENT_V2_MAX_BYTES));
}
function assertRequestCurrent(time, now) {
    const seconds = Math.floor(now / 1000);
    if (!Number.isSafeInteger(time.iat) || !Number.isSafeInteger(time.exp) || time.iat < 0 || time.exp <= time.iat || time.exp - time.iat > 120
        || time.iat > seconds + 10 || time.exp <= seconds - 10 || seconds - time.iat > 130)
        return bad('request_expired');
}
function signReceiptV2(request, signer, result, errorCode, now = Date.now()) {
    assertRequestCurrent(request.time, now);
    if (!['completed', 'rejected'].includes(result) || signer.issuer !== request.audience || !UUID.test(request.requestJti) || !HEX.test(request.requestHash) || !HEX.test(request.batchHash)
        || result === 'rejected' && !exports.REJECT_CODES.includes(errorCode) || result === 'completed' && errorCode !== undefined)
        return bad('invalid_receipt');
    return sign({ v: 2, request_jti: request.requestJti, request_hash: request.requestHash, batch_hash: request.batchHash, result,
        ...(result === 'rejected' ? { error_code: errorCode } : {}) }, signer, request.issuer, exports.RECEIPT_V2_TYPE, 60, exports.RECEIPT_V2_MAX_BYTES, now);
}
async function verifyReceiptV2(token, requestToken, keys, ctx) {
    const binding = eventBinding(requestToken), p = await verify(token, keys, ctx, exports.RECEIPT_V2_TYPE, 60, exports.RECEIPT_V2_MAX_BYTES);
    if (binding.issuer !== ctx.audience || binding.audience !== ctx.issuer || p.request_jti !== binding.requestJti || p.request_hash !== binding.requestHash
        || p.iat < binding.time.iat - 10 || p.batch_hash !== binding.batchHash || !['completed', 'rejected'].includes(String(p.result))
        || p.result === 'completed' && p.error_code !== undefined || p.result === 'rejected' && !exports.REJECT_CODES.includes(p.error_code))
        return bad('receipt_mismatch');
    return { result: p.result, ...(p.result === 'rejected' ? { errorCode: p.error_code } : {}) };
}
function subjects(value) {
    if (!Array.isArray(value) || !value.length || value.length > 100 || value.some(s => typeof s !== 'string' || !UUID.test(s) || s !== s.toLowerCase()) || new Set(value).size !== value.length)
        return bad('invalid_subjects');
    return [...value];
}
function accessClaims(token, p) {
    if (p.v !== 2 || p.method !== 'POST' || p.path !== exports.ACCESS_V2_PATH || p.action !== 'access-state' || p.sub !== p.iss
        || typeof p.iss !== 'string' || typeof p.aud !== 'string' || typeof p.jti !== 'string' || !UUID.test(p.jti))
        return bad('invalid_query');
    return { issuer: p.iss, audience: p.aud, requestJti: p.jti, requestHash: sha256(token), subjects: subjects(p.subjects), time: { iat: p.iat, exp: p.exp } };
}
function signAccessQueryV2(ids, signer, ssoIssuer, now = Date.now()) {
    return sign({ v: 2, sub: signer.issuer, action: 'access-state', method: 'POST', path: exports.ACCESS_V2_PATH, subjects: subjects(ids) }, signer, ssoIssuer.replace(/\/$/, '') + exports.ACCESS_V2_PATH, exports.ACCESS_V2_QUERY_TYPE, 120, exports.ACCESS_V2_QUERY_MAX_BYTES, now);
}
async function verifyAccessQueryV2(token, keys, ctx) {
    return accessClaims(token, await verify(token, keys, ctx, exports.ACCESS_V2_QUERY_TYPE, 120, exports.ACCESS_V2_QUERY_MAX_BYTES));
}
function validateSnapshot(value, binding) {
    if (!record(value) || value.client_id !== binding.issuer || value.request_id !== binding.requestJti || value.complete !== true
        || typeof value.checked_at !== 'string' || !Number.isFinite(Date.parse(value.checked_at)) || new Date(value.checked_at).toISOString() !== value.checked_at
        || !Array.isArray(value.subjects) || value.subjects.length !== binding.subjects.length)
        return bad('invalid_snapshot');
    let managed;
    for (let i = 0; i < value.subjects.length; i++) {
        const s = value.subjects[i];
        if (!record(s) || s.sub !== binding.subjects[i] || !record(s.account) || !record(s.rp))
            return bad('invalid_snapshot');
        const a = s.account, r = s.rp;
        if (!['active', 'disabled', 'locked', 'deleted', 'not_found'].includes(String(a.status)) || typeof r.catalog_synced !== 'boolean'
            || r.role_id !== null && (!Number.isInteger(r.role_id) || Number(r.role_id) < -2147483648 || Number(r.role_id) > 2147483647)
            || !['override', 'org', 'catalog', 'none'].includes(String(r.role_source)) || !['allowed', 'no_access', 'unmanaged', 'unknown_role'].includes(String(r.access)))
            return bad('invalid_snapshot');
        if (managed === undefined)
            managed = r.catalog_synced;
        else if (managed !== r.catalog_synced)
            return bad('invalid_snapshot');
        if (a.status === 'not_found') {
            if (r.role_id !== null || r.role_source !== 'none' || r.access !== 'no_access')
                return bad('invalid_snapshot');
        }
        else if (!r.catalog_synced) {
            if (r.role_id !== null || r.role_source !== 'none' || r.access !== 'unmanaged')
                return bad('invalid_snapshot');
        }
        else if (r.role_id === null ? r.access !== 'no_access' : !['allowed', 'unknown_role'].includes(String(r.access)))
            return bad('invalid_snapshot');
        if (s.allowed !== (a.status === 'active' && (r.access === 'allowed' || r.access === 'unmanaged')))
            return bad('invalid_snapshot');
    }
    const authority = value.authority;
    if (managed) {
        if (!record(authority) || typeof authority.epoch !== 'string' || !UUID.test(authority.epoch) || authority.epoch !== authority.epoch.toLowerCase() || typeof authority.revision !== 'string'
            || !/^(0|[1-9][0-9]{0,18})$/.test(authority.revision) || BigInt(authority.revision) > 9223372036854775807n)
            return bad('invalid_authority');
    }
    else if (authority !== null)
        return bad('invalid_authority');
    return value;
}
function signAccessReplyV2(request, snapshot, signer, now = Date.now()) {
    assertRequestCurrent(request.time, now);
    if (request.audience !== signer.issuer.replace(/\/$/, '') + exports.ACCESS_V2_PATH)
        return bad('invalid_audience');
    const value = validateSnapshot(snapshot, request);
    return sign({ v: 2, request_jti: request.requestJti, request_hash: request.requestHash, result: 'complete', snapshot: value }, signer, request.issuer, exports.ACCESS_V2_REPLY_TYPE, 60, exports.ACCESS_V2_REPLY_MAX_BYTES, now);
}
async function verifyAccessReplyV2(token, requestToken, keys, ctx) {
    tokenBounds(requestToken, exports.ACCESS_V2_QUERY_MAX_BYTES);
    const binding = accessClaims(requestToken, (0, jose_1.decodeJwt)(requestToken));
    const p = await verify(token, keys, ctx, exports.ACCESS_V2_REPLY_TYPE, 60, exports.ACCESS_V2_REPLY_MAX_BYTES);
    if (binding.issuer !== ctx.audience || binding.audience !== ctx.issuer.replace(/\/$/, '') + exports.ACCESS_V2_PATH
        || p.iat < binding.time.iat - 10 || p.request_jti !== binding.requestJti || p.request_hash !== binding.requestHash || p.result !== 'complete')
        return bad('query_mismatch');
    return validateSnapshot(p.snapshot, binding);
}
async function readBoundedResponse(response, max) {
    const reader = response.body?.getReader();
    if (!reader)
        return bad('empty_response');
    let length = 0;
    const parts = [];
    try {
        for (;;) {
            const next = await reader.read();
            if (next.done)
                break;
            length += next.value.byteLength;
            if (length > max)
                return bad('response_bounds');
            parts.push(next.value);
        }
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
    }
    finally {
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}
async function receiptTokenFromResponse(response) {
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) {
        await response.body?.cancel().catch(() => { });
        return bad('receipt_unavailable');
    }
    const text = await readBoundedResponse(response, exports.RECEIPT_V2_MAX_BYTES);
    let value;
    try {
        value = JSON.parse(text);
    }
    catch {
        return bad('invalid_receipt');
    }
    if (!record(value) || Object.keys(value).length !== 1)
        return bad('invalid_receipt');
    tokenBounds(value.receipt_token, exports.RECEIPT_V2_MAX_BYTES);
    return value.receipt_token;
}
async function accessTokenFromResponse(response) {
    if (response.status !== 200 || !/^application\/jwt(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) {
        await response.body?.cancel().catch(() => { });
        return bad('state_unavailable');
    }
    const token = await readBoundedResponse(response, exports.ACCESS_V2_REPLY_MAX_BYTES);
    tokenBounds(token, exports.ACCESS_V2_REPLY_MAX_BYTES);
    return token;
}
