import { createHash, randomUUID } from 'node:crypto';
import { decodeProtectedHeader, jwtVerify, SignJWT } from 'jose';
import { requirePqc } from './errors.js';
import { publicKeyManagementStatus } from './keyManagement.js';
import { operationId } from './preparedRotation.js';
import { members, principal } from './schema.js';
export const KEY_CONTROL_REQUEST_TYPE = 'key-control-request-v1+jwt';
export const KEY_CONTROL_RESPONSE_TYPE = 'key-control-response-v1+jwt';
export const KEY_CONTROL_MAX_BYTES = 32 * 1024;
const pending = new WeakSet(), verified = new WeakSet();
const hash = (value) => createHash('sha256').update(value).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
function tokenShape(value) {
    requirePqc(typeof value === 'string' && Buffer.byteLength(value) <= KEY_CONTROL_MAX_BYTES
        && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value) && value.indexOf('.') <= 1_024, 'key_control_token_invalid');
}
function route(value) {
    requirePqc(typeof value === 'string' && /^\/[a-zA-Z0-9/_-]{1,200}$/.test(value), 'key_control_path_invalid');
    return value;
}
function times(iat, exp, reading) {
    requirePqc(Number.isSafeInteger(reading) && Number.isSafeInteger(iat) && Number.isSafeInteger(exp)
        && iat <= reading + 5 && exp > reading && exp > iat
        && exp - iat <= 90 && reading - iat <= 90, 'key_control_expired');
}
function checkRequest(value, reading) { times(value.issuedAt, value.expiresAt, reading); }
export function assertKeyControlRequestCurrent(value, clock = now) {
    requirePqc(verified.has(value), 'key_control_request_not_verified');
    checkRequest(value, clock());
}
function signer(value) {
    requirePqc(value && ['EdDSA', 'ML-DSA-65'].includes(value.algorithm) && typeof value.kid === 'string'
        && /^[A-Za-z0-9_.:-]{1,200}$/.test(value.kid) && typeof value.assertCurrent === 'function', 'key_control_signer_invalid');
}
async function verifyToken(token, typ, policy, issuer, audience, clock) {
    tokenShape(token);
    const header = decodeProtectedHeader(token);
    members(header, ['alg', 'typ', 'kid'], 'key_control_header_invalid');
    requirePqc(header.typ === typ && typeof header.kid === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(header.kid)
        && policy && typeof policy.keys === 'function' && typeof policy.assertCurrent === 'function'
        && Array.isArray(policy.algorithms) && policy.algorithms.length > 0 && policy.algorithms.length <= 2
        && policy.algorithms.every(algorithm => algorithm === 'EdDSA' || algorithm === 'ML-DSA-65')
        && new Set(policy.algorithms).size === policy.algorithms.length, 'key_control_policy_invalid');
    const result = await jwtVerify(token, policy.keys, { algorithms: [...policy.algorithms], typ,
        issuer, audience, requiredClaims: ['iat', 'exp', 'jti'], maxTokenAge: 90, clockTolerance: 0,
        currentDate: new Date(clock() * 1000) });
    await policy.assertCurrent(result.protectedHeader);
    times(result.payload.iat, result.payload.exp, clock());
    requirePqc(result.payload.iss === issuer && result.payload.aud === audience, 'key_control_identity_invalid');
    operationId(result.payload.jti);
    return result.payload;
}
export async function createKeyControlRequest(input) {
    signer(input.signer);
    const clock = input.clock ?? now, issuedAt = clock();
    requirePqc(input.action === 'status' || input.action === 'rotate', 'key_control_action_invalid');
    const request = { issuer: principal(input.issuer), audience: principal(input.audience), jti: randomUUID(), issuedAt, expiresAt: issuedAt + 60,
        action: input.action, method: input.action === 'status' ? 'GET' : 'POST', path: route(input.path),
        operationId: input.operationId === undefined ? null : operationId(input.operationId) };
    requirePqc(request.action !== 'rotate' || request.operationId !== null, 'key_control_operation_required');
    const token = await new SignJWT({ v: 1, action: request.action, method: request.method, path: request.path, operation_id: request.operationId })
        .setProtectedHeader({ alg: input.signer.algorithm, typ: KEY_CONTROL_REQUEST_TYPE, kid: input.signer.kid })
        .setIssuer(request.issuer).setAudience(request.audience).setJti(request.jti).setIssuedAt(issuedAt).setExpirationTime(request.expiresAt)
        .sign(input.signer.key);
    await input.signer.assertCurrent();
    times(issuedAt, request.expiresAt, clock());
    tokenShape(token);
    const result = Object.freeze({ ...request, requestHash: hash(token), token });
    pending.add(result);
    return result;
}
export async function verifyKeyControlRequest(token, options) {
    const clock = options.clock ?? now;
    const value = await verifyToken(token, KEY_CONTROL_REQUEST_TYPE, options.policy, options.issuer, options.audience, clock);
    members(value, ['v', 'iss', 'aud', 'jti', 'iat', 'exp', 'action', 'method', 'path', 'operation_id'], 'key_control_request_shape');
    requirePqc(value.v === 1 && (value.action === 'status' || value.action === 'rotate')
        && value.method === (value.action === 'status' ? 'GET' : 'POST') && value.method === options.method
        && value.path === route(options.path), 'key_control_request_binding');
    const id = value.operation_id === null ? null : operationId(value.operation_id);
    requirePqc(value.action !== 'rotate' || id !== null, 'key_control_operation_required');
    const result = Object.freeze({ issuer: options.issuer, audience: options.audience, jti: operationId(value.jti),
        issuedAt: value.iat, expiresAt: value.exp, action: value.action, method: value.method,
        path: options.path, operationId: id, requestHash: hash(token) });
    verified.add(result);
    return result;
}
export async function signKeyControlResponse(request, status, selected, clock = now) {
    requirePqc(verified.has(request), 'key_control_request_not_verified');
    signer(selected);
    checkRequest(request, clock());
    const result = publicKeyManagementStatus(status);
    requirePqc(result.issuer === request.audience && (request.action !== 'rotate' || result.rotation?.operationId === request.operationId), 'key_control_result_binding');
    const issuedAt = clock(), expiresAt = Math.min(request.expiresAt, issuedAt + 60);
    const token = await new SignJWT({ v: 1, request_jti: request.jti, request_hash: request.requestHash, action: request.action,
        method: request.method, path: request.path, operation_id: request.operationId, result })
        .setProtectedHeader({ alg: selected.algorithm, typ: KEY_CONTROL_RESPONSE_TYPE, kid: selected.kid })
        .setIssuer(request.audience).setAudience(request.issuer).setJti(randomUUID()).setIssuedAt(issuedAt).setExpirationTime(expiresAt).sign(selected.key);
    await selected.assertCurrent();
    checkRequest(request, clock());
    tokenShape(token);
    return token;
}
export async function verifyKeyControlResponse(token, request, options) {
    requirePqc(pending.has(request), 'key_control_request_not_pending');
    const clock = options.clock ?? now;
    checkRequest(request, clock());
    const value = await verifyToken(token, KEY_CONTROL_RESPONSE_TYPE, options.policy, request.audience, request.issuer, clock);
    members(value, ['v', 'iss', 'aud', 'jti', 'iat', 'exp', 'request_jti', 'request_hash', 'method', 'path', 'action', 'operation_id', 'result'], 'key_control_response_shape');
    requirePqc(value.v === 1 && value.request_jti === request.jti && value.request_hash === request.requestHash
        && value.method === request.method && value.path === request.path && value.action === request.action
        && value.operation_id === request.operationId && value.exp <= request.expiresAt, 'key_control_response_binding');
    const result = publicKeyManagementStatus(value.result);
    requirePqc(result.issuer === request.audience && (request.action !== 'rotate' || result.rotation?.operationId === request.operationId), 'key_control_result_binding');
    await options.policy.assertCurrent(decodeProtectedHeader(token));
    checkRequest(request, clock());
    pending.delete(request);
    return result;
}
export async function readKeyControlToken(response) {
    if ((response.status !== 200 && response.status !== 202) || response.redirected || response.headers.get('cf-mitigated')
        || !/^application\/jose(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel().catch(() => { });
        throw new Error('key_control_response_unavailable');
    }
    const reader = response.body?.getReader();
    requirePqc(reader, 'key_control_response_unavailable');
    const parts = [];
    let size = 0;
    try {
        for (;;) {
            const part = await reader.read();
            if (part.done)
                break;
            size += part.value.byteLength;
            requirePqc(size <= KEY_CONTROL_MAX_BYTES, 'key_control_response_limit');
            parts.push(part.value);
        }
        const token = new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(parts));
        tokenShape(token);
        return token;
    }
    finally {
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}
