import { createHash } from 'node:crypto';
import { importJWK } from 'jose';
import { requirePqc } from './errors.js';
export const ROLE_ALGORITHM = Object.freeze({
    operational: 'ML-DSA-65',
    directory: 'ML-DSA-87',
});
const PUBLIC_BYTES = { 'ML-DSA-65': 1952, 'ML-DSA-87': 2592 };
const PRIVATE_MEMBERS = ['priv', 'd', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k', 'seed', 'privateDer'];
function object(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function material(value, role, names) {
    requirePqc(role === 'operational' || role === 'directory', 'key_role_invalid');
    const algorithm = ROLE_ALGORITHM[role];
    requirePqc(object(value), 'public_key_shape');
    requirePqc(Object.getOwnPropertySymbols(value).length === 0
        && Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property), 'public_key_members');
    requirePqc(!PRIVATE_MEMBERS.some(name => Object.hasOwn(value, name)), 'private_key_member');
    requirePqc(Object.keys(value).length === names.length && Object.keys(value).every(key => names.includes(key)), 'public_key_members');
    requirePqc(value.kty === 'AKP' && value.alg === algorithm, 'key_role_algorithm_mismatch');
    requirePqc(typeof value.pub === 'string' && value.pub.length === Math.ceil(PUBLIC_BYTES[algorithm] * 4 / 3)
        && /^[A-Za-z0-9_-]+$/.test(value.pub), 'public_key_encoding');
    const bytes = Buffer.from(value.pub, 'base64url');
    requirePqc(bytes.length === PUBLIC_BYTES[algorithm] && bytes.toString('base64url') === value.pub, 'public_key_encoding');
    return { kty: 'AKP', alg: algorithm, pub: value.pub };
}
/** RFC9964/RFC7638 AKP thumbprint member order is alg, kty, pub. */
export function publicKeyThumbprint(value) {
    requirePqc(value.alg === 'ML-DSA-65' || value.alg === 'ML-DSA-87', 'key_role_algorithm_mismatch');
    const role = value.alg === 'ML-DSA-65' ? 'operational' : 'directory';
    const key = material(value, role, ['kty', 'alg', 'pub']);
    return createHash('sha256').update(JSON.stringify({ alg: key.alg, kty: key.kty, pub: key.pub })).digest('base64url');
}
/** Only raw public material belongs here, never an exported private JWK. */
export function publicKeyFromMaterial(value, role) {
    const key = material(value, role, ['kty', 'alg', 'pub']);
    return Object.freeze({ ...key, kid: publicKeyThumbprint(key), use: 'sig' });
}
/** Exact public wire shape. New PQ kids are canonical thumbprints, not aliases. */
export function publicKeyForRole(value, role) {
    const key = material(value, role, ['kty', 'alg', 'pub', 'kid', 'use']);
    const record = value;
    requirePqc(record.use === 'sig' && record.kid === publicKeyThumbprint(key), 'public_key_identity');
    return Object.freeze({ ...key, kid: record.kid, use: 'sig' });
}
export async function importPublicKey(value, role) {
    const jwk = publicKeyForRole(value, role);
    const key = await importJWK(jwk, jwk.alg, { extractable: true });
    requirePqc(!(key instanceof Uint8Array) && key.type === 'public', 'public_key_import');
    return key;
}
