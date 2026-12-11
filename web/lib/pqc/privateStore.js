import crypto from 'node:crypto';
import { exportJWK, exportPKCS8, generateKeyPair, CompactSign, compactVerify } from 'jose';
import { canonicalJson } from './canonical.js';
import { publicKeyForRole, publicKeyFromMaterial, importPublicKey } from './publicKey.js';
import { STATE_FILE_MAX_BYTES, StateFileError } from './stateFile.js';
const MAGIC = Buffer.from('DREAM-PQ-PRIVATE\0\x01', 'binary');
const INNER = Buffer.from('DREAM-PQ-SLOTS\0\x01', 'binary');
// The version-1 storage profile pins the RFC 9881 seed-only PKCS8 form.
// No expanded-key encoding is silently imported during runtime upgrades.
const MAX_DER_BYTES = 54, MAX_METADATA_BYTES = 1024 * 1024;
export const PRIVATE_STATE_MAX_BYTES = 768 * 1024;
const SEED_PREFIX = {
    operational: Buffer.from('3034020100300b060960864801650304031204228020', 'hex'),
    directory: Buffer.from('3034020100300b060960864801650304031304228020', 'hex'),
};
export const MAX_OPERATIONAL_SLOTS = 4;
const invalid = () => { throw new StateFileError('state_invalid'); };
function signingKey(value, algorithm) {
    if (value.type !== 'private' || value.algorithm.name !== algorithm || value.extractable
        || value.usages.length !== 1 || value.usages[0] !== 'sign')
        return invalid();
    // Node's newer KeyUsage union also contains KEM operations. This validated
    // signing-only native key implements the narrower JOSE/DOM CryptoKey surface.
    return value;
}
const object = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => Object.keys(value).length === keys.length
    && Object.keys(value).every(key => keys.includes(key));
const uuid = (value) => typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
function binding(value, generation) {
    if (typeof value.issuer !== 'string' || !value.issuer || value.issuer.length > 500
        || /[\x00-\x20\x7f]/.test(value.issuer) || !uuid(value.storeId)
        || !value.sealing || !['aes-256-gcm', 'os-protected'].includes(value.sealing.mode)
        || value.sealing.mode === 'aes-256-gcm' && (!(value.sealing.key instanceof Uint8Array) || value.sealing.key.length !== 32 || !value.sealing.key.some(byte => byte !== 0)))
        return invalid();
    if (generation !== undefined && (!/^(0|[1-9][0-9]{0,18})$/.test(generation) || BigInt(generation) > 9223372036854775807n))
        return invalid();
    return Buffer.from(canonicalJson({ version: 1, issuer: value.issuer, storeId: value.storeId, mode: value.sealing.mode,
        ...(generation !== undefined ? { generation } : {}) }));
}
function snapshotBinding(value) {
    binding(value);
    return { issuer: value.issuer, storeId: value.storeId, sealing: value.sealing.mode === 'aes-256-gcm'
            ? { mode: 'aes-256-gcm', key: Uint8Array.from(value.sealing.key) } : { mode: 'os-protected' } };
}
const validatedPairs = new Map();
function length(value) { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; }
export function clearPrivateStore(value) { for (const slot of value.slots)
    slot.privateDer.fill(0); }
export async function validatePrivateSlot(value) {
    if (!object(value) || !exact(value, ['role', 'publicJwk', 'privateDer']) || !['directory', 'operational'].includes(String(value.role))
        || !Buffer.isBuffer(value.privateDer) || !value.privateDer.length || value.privateDer.length > MAX_DER_BYTES)
        return invalid();
    const role = value.role, publicJwk = publicKeyForRole(value.publicJwk, role), der = Buffer.from(value.privateDer);
    try {
        if (der.length !== MAX_DER_BYTES || !der.subarray(0, 22).equals(SEED_PREFIX[role]))
            return invalid();
        const fingerprint = crypto.createHash('sha256').update(role).update(canonicalJson(publicJwk)).update(der).digest('hex');
        // Cache only successful validation of exact public and private bytes, never
        // a caller-supplied kid alone. No private material is retained in this cache.
        if (validatedPairs.has(fingerprint))
            return { role, publicJwk, privateDer: Buffer.from(der) };
        const native = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
        if (String(native.asymmetricKeyType) !== (role === 'directory' ? 'ml-dsa-87' : 'ml-dsa-65'))
            return invalid();
        const canonical = native.export({ format: 'der', type: 'pkcs8' });
        try {
            if (!canonical.equals(der))
                return invalid();
        }
        finally {
            canonical.fill(0);
        }
        const publicDer = crypto.createPublicKey(native).export({ format: 'der', type: 'spki' });
        const publicKey = await crypto.webcrypto.subtle.importKey('spki', Uint8Array.from(publicDer), { name: publicJwk.alg }, true, ['verify']);
        const exported = await exportJWK(publicKey);
        const derived = publicKeyFromMaterial({ kty: exported.kty, alg: publicJwk.alg, pub: exported.pub }, role);
        if (canonicalJson(derived) !== canonicalJson(publicJwk))
            return invalid();
        const input = Uint8Array.from(der);
        let signer;
        try {
            signer = signingKey(await crypto.webcrypto.subtle.importKey('pkcs8', input, { name: publicJwk.alg }, false, ['sign']), publicJwk.alg);
        }
        finally {
            input.fill(0);
        }
        const proof = await new CompactSign(Buffer.from('pq-private-store-pair-check')).setProtectedHeader({ alg: publicJwk.alg }).sign(signer);
        await compactVerify(proof, await importPublicKey(publicJwk, role), { algorithms: [publicJwk.alg] });
        validatedPairs.delete(fingerprint);
        validatedPairs.set(fingerprint, true);
        if (validatedPairs.size > 32)
            validatedPairs.delete(validatedPairs.keys().next().value);
        return { role, publicJwk, privateDer: Buffer.from(der) };
    }
    catch {
        return invalid();
    }
    finally {
        der.fill(0);
    }
}
async function validate(input, expected) {
    binding(expected);
    if (!object(input) || !exact(input, ['version', 'issuer', 'storeId', 'generation', 'state', 'slots'])
        || input.version !== 1 || input.issuer !== expected.issuer || input.storeId !== expected.storeId
        || typeof input.generation !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(input.generation)
        || BigInt(input.generation) > 9223372036854775807n || !object(input.state) || !Array.isArray(input.slots)
        || input.slots.length < 1 || input.slots.length > MAX_OPERATIONAL_SLOTS + 1)
        return invalid();
    const state = JSON.parse(canonicalJson(input.state, { maxBytes: PRIVATE_STATE_MAX_BYTES }));
    const result = { version: 1, issuer: input.issuer, storeId: input.storeId, generation: input.generation, state, slots: [] };
    try {
        for (const raw of input.slots)
            result.slots.push(await validatePrivateSlot(raw));
        if (result.slots.filter(slot => slot.role === 'directory').length !== 1
            || new Set(result.slots.map(slot => slot.publicJwk.kid)).size !== result.slots.length)
            return invalid();
        return result;
    }
    catch (error) {
        clearPrivateStore(result);
        throw error;
    }
}
function metadata(value) {
    return { version: 1, issuer: value.issuer, storeId: value.storeId, generation: value.generation, state: value.state,
        slots: value.slots.map(slot => ({ role: slot.role, publicJwk: slot.publicJwk })) };
}
/** Explicit sealing mode is part of the caller's trusted configuration.
 * Missing/wrong KEKs and encrypted/plaintext mismatches never fall back.
 */
export async function encodePrivateStore(input, expected) {
    const owned = snapshotBinding(expected);
    let value, plaintext;
    try {
        value = await validate(input, owned);
        const aad = binding(owned, value.generation);
        const meta = Buffer.from(canonicalJson(metadata(value), { maxBytes: MAX_METADATA_BYTES }));
        plaintext = Buffer.concat([INNER, length(meta.length), meta, ...value.slots.flatMap(slot => [length(slot.privateDer.length), slot.privateDer])]);
        const header = Buffer.concat([MAGIC, Buffer.from([owned.sealing.mode === 'aes-256-gcm' ? 1 : 0]), length(aad.length), aad]);
        let body;
        if (owned.sealing.mode === 'aes-256-gcm') {
            const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', owned.sealing.key, iv);
            cipher.setAAD(header);
            const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
            body = Buffer.concat([header, iv, cipher.getAuthTag(), encrypted]);
        }
        else {
            body = Buffer.concat([header, plaintext]);
        }
        try {
            if (body.length + 32 > STATE_FILE_MAX_BYTES)
                return invalid();
            return Buffer.concat([body, crypto.createHash('sha256').update(body).digest()]);
        }
        finally {
            body.fill(0);
        }
    }
    finally {
        plaintext?.fill(0);
        if (value)
            clearPrivateStore(value);
        if (owned.sealing.mode === 'aes-256-gcm')
            owned.sealing.key.fill(0);
    }
}
export async function decodePrivateStore(bytes, expected) {
    binding(expected);
    const minimum = MAGIC.length + 1 + 4 + 2 + INNER.length + 4 + 32;
    if (!Buffer.isBuffer(bytes) || bytes.length < minimum || bytes.length > STATE_FILE_MAX_BYTES
        || !bytes.subarray(0, MAGIC.length).equals(MAGIC))
        return invalid();
    const body = bytes.subarray(0, -32);
    if (!crypto.timingSafeEqual(crypto.createHash('sha256').update(body).digest(), bytes.subarray(-32)))
        return invalid();
    const mode = bytes[MAGIC.length], lengthAt = MAGIC.length + 1, aadSize = bytes.readUInt32BE(lengthAt);
    if (mode !== (expected.sealing.mode === 'aes-256-gcm' ? 1 : 0) || !aadSize || aadSize > 2048
        || lengthAt + 4 + aadSize >= body.length)
        return invalid();
    let generation;
    try {
        const raw = bytes.subarray(lengthAt + 4, lengthAt + 4 + aadSize);
        const header = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(raw));
        if (!object(header) || !exact(header, ['version', 'issuer', 'storeId', 'mode', 'generation']) || typeof header.generation !== 'string'
            || !raw.equals(binding(expected, header.generation)))
            return invalid();
        generation = header.generation;
    }
    catch {
        return invalid();
    }
    const headerEnd = lengthAt + 4 + aadSize;
    let plaintext;
    const slots = [];
    try {
        if (expected.sealing.mode === 'aes-256-gcm') {
            if (body.length < headerEnd + 28 + INNER.length + 4)
                return invalid();
            const decipher = crypto.createDecipheriv('aes-256-gcm', expected.sealing.key, body.subarray(headerEnd, headerEnd + 12));
            decipher.setAAD(body.subarray(0, headerEnd));
            decipher.setAuthTag(body.subarray(headerEnd + 12, headerEnd + 28));
            plaintext = Buffer.concat([decipher.update(body.subarray(headerEnd + 28)), decipher.final()]);
        }
        else
            plaintext = Buffer.from(body.subarray(headerEnd));
        if (!plaintext.subarray(0, INNER.length).equals(INNER))
            return invalid();
        let offset = INNER.length;
        const take = (maximum) => {
            if (offset + 4 > plaintext.length)
                return invalid();
            const size = plaintext.readUInt32BE(offset);
            offset += 4;
            if (!size || size > maximum || offset + size > plaintext.length)
                return invalid();
            const result = plaintext.subarray(offset, offset + size);
            offset += size;
            return result;
        };
        const raw = new TextDecoder('utf8', { fatal: true }).decode(take(MAX_METADATA_BYTES));
        const meta = JSON.parse(raw);
        if (!object(meta) || !exact(meta, ['version', 'issuer', 'storeId', 'generation', 'state', 'slots'])
            || meta.generation !== generation || !Array.isArray(meta.slots) || meta.slots.length < 1 || meta.slots.length > MAX_OPERATIONAL_SLOTS + 1
            || canonicalJson(meta, { maxBytes: MAX_METADATA_BYTES }) !== raw)
            return invalid();
        for (const slot of meta.slots) {
            if (!object(slot) || !exact(slot, ['role', 'publicJwk']))
                return invalid();
            slots.push({ role: slot.role, publicJwk: slot.publicJwk, privateDer: Buffer.from(take(MAX_DER_BYTES)) });
        }
        if (offset !== plaintext.length)
            return invalid();
        return await validate({ ...meta, slots }, expected);
    }
    catch {
        return invalid();
    }
    finally {
        plaintext?.fill(0);
        for (const slot of slots)
            slot.privateDer.fill(0);
    }
}
/** Used only by explicit operator provisioning/staging, never startup or reads. */
export async function generatePrivateSlot(role) {
    if (role !== 'directory' && role !== 'operational')
        return invalid();
    const algorithm = role === 'directory' ? 'ML-DSA-87' : 'ML-DSA-65';
    const pair = await generateKeyPair(algorithm, { extractable: true });
    const exported = await exportJWK(pair.publicKey);
    const publicJwk = publicKeyFromMaterial({ kty: exported.kty, alg: algorithm, pub: exported.pub }, role);
    const pem = await exportPKCS8(pair.privateKey);
    const privateDer = crypto.createPrivateKey(pem).export({ type: 'pkcs8', format: 'der' });
    try {
        return await validatePrivateSlot({ role, publicJwk, privateDer });
    }
    finally {
        privateDer.fill(0);
    }
}
export async function importSlotSigner(slot) {
    const valid = await validatePrivateSlot(slot);
    const bytes = Uint8Array.from(valid.privateDer);
    try {
        return signingKey(await crypto.webcrypto.subtle.importKey('pkcs8', bytes, { name: valid.publicJwk.alg }, false, ['sign']), valid.publicJwk.alg);
    }
    finally {
        bytes.fill(0);
        valid.privateDer.fill(0);
    }
}
