import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from './canonical.js';
import { requirePqc } from './errors.js';
import { validatePrivateSlot } from './privateStore.js';
import { publicKeyForRole } from './publicKey.js';
import { counter, digest, kid, members, principal } from './schema.js';
import { compareAndSwapStateFile, readStateFile, stateDirectory, StateFileError } from './stateFile.js';
import { SIGNATURE_PURPOSES } from './types.js';
const MAGIC = Buffer.from('DREAM-PQ-ROTATION\0\x01', 'binary');
const DOMAIN = 'dream-pq-prepared-rotation-v1';
const MAX_BYTES = 32 * 1024;
const MAX_METADATA_BYTES = 16 * 1024;
const MAX_GENERATION = 9223372036854775807n;
export function operationId(value) {
    requirePqc(typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value), 'rotation_operation_invalid');
    return value;
}
function names(value, validate, maximum, minimum = 0) {
    requirePqc(Array.isArray(value) && value.length >= minimum && value.length <= maximum, 'rotation_list_invalid');
    const result = value.map(validate);
    requirePqc(new Set(result).size === result.length, 'rotation_list_duplicate');
    return result.sort();
}
export function validatePreparedMetadata(value) {
    members(value, ['version', 'operationId', 'peers', 'purposes', 'previousKids', 'phase', 'publicKey', 'attempt', 'pending', 'previous'], 'rotation_record_shape');
    requirePqc(value.version === 1 && ['reserved', 'prepared', 'running', 'complete'].includes(String(value.phase)), 'rotation_record_phase');
    const peers = names(value.peers, principal, 8, 1);
    const purposes = names(value.purposes, item => {
        requirePqc(typeof item === 'string' && item !== 'key-readiness' && SIGNATURE_PURPOSES.includes(item), 'rotation_purpose_invalid');
        return item;
    }, SIGNATURE_PURPOSES.length - 1, 1);
    const publicKey = value.publicKey === null ? null : publicKeyForRole(value.publicKey, 'operational');
    requirePqc((value.phase === 'reserved') === (publicKey === null), 'rotation_prepared_key_binding');
    let pending = null;
    if (value.pending !== null) {
        const input = value.pending;
        members(input, ['id', 'kind', 'expectedGeneration', 'expectedDigest', 'peer', 'kid'], 'rotation_intent_shape');
        requirePqc(['stage', 'ack-staged', 'activate', 'ack-active', 'switch', 'retire', 'prune'].includes(String(input.kind)), 'rotation_intent_kind');
        const kind = input.kind;
        requirePqc(['ack-staged', 'ack-active', 'switch'].includes(kind) ? typeof input.peer === 'string' && peers.includes(input.peer) : input.peer === null, 'rotation_intent_peer');
        requirePqc(['retire', 'prune'].includes(kind) ? typeof input.kid === 'string' : input.kid === null, 'rotation_intent_key');
        pending = { id: operationId(input.id), kind, expectedGeneration: counter(input.expectedGeneration, true),
            expectedDigest: digest(input.expectedDigest), peer: input.peer, kid: input.kid === null ? null : kid(input.kid) };
        requirePqc(value.phase !== 'reserved' && value.phase !== 'complete'
            && (kind !== 'stage' || pending.id === value.operationId), 'rotation_intent_phase');
    }
    let previous = null;
    if (value.previous !== null) {
        members(value.previous, ['operationId', 'kid', 'phase'], 'rotation_history_shape');
        requirePqc(value.previous.phase === 'complete', 'rotation_history_phase');
        previous = { operationId: operationId(value.previous.operationId), kid: kid(value.previous.kid), phase: 'complete' };
    }
    return { version: 1, operationId: operationId(value.operationId), peers, purposes,
        previousKids: names(value.previousKids, kid, 4), phase: value.phase,
        publicKey, attempt: counter(value.attempt, true), pending, previous };
}
function checkedBinding(binding) {
    principal(binding.issuer);
    operationId(binding.storeId);
    requirePqc(binding.sealing.mode === 'os-protected' || binding.sealing.mode === 'aes-256-gcm'
        && binding.sealing.key instanceof Uint8Array && binding.sealing.key.length === 32
        && binding.sealing.key.some(byte => byte !== 0), 'rotation_sealing_invalid');
}
function snapshotBinding(input) {
    const sealing = input.sealing;
    const copy = { issuer: input.issuer, storeId: input.storeId, sealing: sealing.mode === 'aes-256-gcm'
            ? { mode: 'aes-256-gcm', key: Uint8Array.from(sealing.key) } : { mode: sealing.mode } };
    try {
        checkedBinding(copy);
        return copy;
    }
    catch (error) {
        clearBinding(copy);
        throw error;
    }
}
function clearBinding(binding) { if (binding.sealing.mode === 'aes-256-gcm')
    binding.sealing.key.fill(0); }
function sameBinding(left, right) {
    checkedBinding(left);
    return left.issuer === right.issuer && left.storeId === right.storeId && left.sealing.mode === right.sealing.mode
        && (left.sealing.mode === 'os-protected' || right.sealing.mode === 'aes-256-gcm' && timingSafeEqual(left.sealing.key, right.sealing.key));
}
function aad(binding, op, generation) {
    checkedBinding(binding);
    operationId(op);
    counter(generation, true);
    return Buffer.from(canonicalJson({ version: 1, domain: DOMAIN, issuer: binding.issuer, storeId: binding.storeId,
        operationId: op, generation, mode: binding.sealing.mode }));
}
function length(value) { const result = Buffer.alloc(4); result.writeUInt32BE(value); return result; }
function slotsMatch(metadata, slot) {
    requirePqc(slot === null || slot.role === 'operational' && metadata.publicKey
        && canonicalJson(slot.publicJwk) === canonicalJson(metadata.publicKey), 'rotation_slot_binding');
    requirePqc(metadata.phase === 'prepared' ? slot !== null : metadata.phase === 'running' || slot === null, 'rotation_slot_phase');
}
/** Purpose-specific opaque envelope. It can contain one ML65 seed-only slot;
 * the directory ML87 private key is never copied into preparation state. */
export async function encodePreparedRotation(metadataInput, slotInput, generation, expected) {
    const binding = snapshotBinding(expected);
    let slot = null;
    let plaintext, framed;
    try {
        const metadata = validatePreparedMetadata(metadataInput);
        slot = slotInput === null ? null : await validatePrivateSlot(slotInput);
        slotsMatch(metadata, slot);
        const description = Buffer.from(canonicalJson(metadata, { maxBytes: MAX_METADATA_BYTES }));
        const privateBytes = slot?.privateDer ?? Buffer.alloc(0);
        plaintext = Buffer.concat([length(description.length), description, length(privateBytes.length), privateBytes]);
        const associated = aad(binding, metadata.operationId, generation);
        const header = Buffer.concat([MAGIC, Buffer.from([binding.sealing.mode === 'aes-256-gcm' ? 1 : 0]), length(associated.length), associated]);
        if (binding.sealing.mode === 'aes-256-gcm') {
            const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', binding.sealing.key, iv);
            cipher.setAAD(header);
            const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
            framed = Buffer.concat([header, iv, cipher.getAuthTag(), encrypted]);
        }
        else
            framed = Buffer.concat([header, plaintext]);
        requirePqc(framed.length + 32 <= MAX_BYTES, 'rotation_record_limit');
        return Buffer.concat([framed, createHash('sha256').update(framed).digest()]);
    }
    finally {
        plaintext?.fill(0);
        framed?.fill(0);
        slot?.privateDer.fill(0);
        clearBinding(binding);
    }
}
export async function decodePreparedRotation(bytes, expected) {
    const binding = snapshotBinding(expected);
    let plaintext, slot = null;
    try {
        requirePqc(Buffer.isBuffer(bytes) && bytes.length >= MAGIC.length + 1 + 4 + 8 + 32 && bytes.length <= MAX_BYTES
            && bytes.subarray(0, MAGIC.length).equals(MAGIC), 'rotation_envelope_invalid');
        const body = bytes.subarray(0, -32);
        requirePqc(timingSafeEqual(createHash('sha256').update(body).digest(), bytes.subarray(-32)), 'rotation_envelope_invalid');
        const mode = bytes[MAGIC.length], at = MAGIC.length + 1, associatedSize = bytes.readUInt32BE(at);
        requirePqc(mode === (binding.sealing.mode === 'aes-256-gcm' ? 1 : 0) && associatedSize > 0 && associatedSize <= 2_048
            && at + 4 + associatedSize < body.length, 'rotation_envelope_binding');
        const associated = bytes.subarray(at + 4, at + 4 + associatedSize);
        const raw = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(associated));
        const generation = counter(raw.generation, true), op = operationId(raw.operationId);
        requirePqc(associated.equals(aad(binding, op, generation)), 'rotation_envelope_binding');
        const headerEnd = at + 4 + associatedSize;
        if (binding.sealing.mode === 'aes-256-gcm') {
            requirePqc(body.length >= headerEnd + 28 + 8, 'rotation_envelope_invalid');
            const decipher = createDecipheriv('aes-256-gcm', binding.sealing.key, body.subarray(headerEnd, headerEnd + 12));
            decipher.setAAD(body.subarray(0, headerEnd));
            decipher.setAuthTag(body.subarray(headerEnd + 12, headerEnd + 28));
            plaintext = Buffer.concat([decipher.update(body.subarray(headerEnd + 28)), decipher.final()]);
        }
        else
            plaintext = Buffer.from(body.subarray(headerEnd));
        requirePqc(plaintext.length >= 8, 'rotation_envelope_invalid');
        const size = plaintext.readUInt32BE(0);
        requirePqc(size > 0 && size <= MAX_METADATA_BYTES && size + 8 <= plaintext.length, 'rotation_envelope_invalid');
        const text = new TextDecoder('utf8', { fatal: true }).decode(plaintext.subarray(4, 4 + size));
        const metadata = validatePreparedMetadata(JSON.parse(text));
        requirePqc(metadata.operationId === op && canonicalJson(metadata, { maxBytes: MAX_METADATA_BYTES }) === text, 'rotation_envelope_binding');
        const privateSize = plaintext.readUInt32BE(4 + size);
        requirePqc((privateSize === 0 || privateSize === 54) && size + 8 + privateSize === plaintext.length, 'rotation_envelope_invalid');
        if (privateSize)
            slot = await validatePrivateSlot({ role: 'operational', publicJwk: metadata.publicKey, privateDer: plaintext.subarray(8 + size) });
        slotsMatch(metadata, slot);
        return { generation, metadata, slot };
    }
    catch {
        slot?.privateDer.fill(0);
        throw new StateFileError('state_invalid');
    }
    finally {
        plaintext?.fill(0);
        clearBinding(binding);
    }
}
export function clearPrepared(record) { record?.slot?.privateDer.fill(0); }
function existing(file) {
    stateDirectory(file);
    try {
        fs.lstatSync(file);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return null;
        throw error;
    }
    return readStateFile(file);
}
export class PreparedRotationStore {
    #file;
    #binding;
    #io;
    constructor(file, binding, io) {
        requirePqc(path.isAbsolute(file) && path.normalize(file) === file, 'rotation_path_invalid');
        checkedBinding(binding);
        this.#file = file;
        this.#binding = binding;
        this.#io = io ?? { read: existing, compareAndSwap: compareAndSwapStateFile };
    }
    async read() {
        const record = this.#io.read(this.#file);
        if (record === null)
            return null;
        try {
            return { ...(await decodePreparedRotation(record.bytes, this.#binding)), digest: record.digest };
        }
        finally {
            record.bytes.fill(0);
        }
    }
    async replace(previous, metadata, slot) {
        const binding = snapshotBinding(this.#binding);
        let bytes;
        try {
            const generation = previous ? BigInt(counter(previous.generation, true)) + 1n : 0n;
            requirePqc(generation <= MAX_GENERATION, 'rotation_generation_exhausted');
            if (previous)
                digest(previous.digest);
            bytes = await encodePreparedRotation(metadata, slot, generation.toString(), binding);
            const decoded = await decodePreparedRotation(bytes, binding);
            try {
                requirePqc(decoded.generation === generation.toString(), 'rotation_envelope_binding');
            }
            finally {
                clearPrepared(decoded);
            }
            requirePqc(sameBinding(this.#binding, binding), 'rotation_sealing_changed');
            await this.#io.compareAndSwap(this.#file, previous?.digest ?? null, bytes);
        }
        finally {
            bytes?.fill(0);
            clearBinding(binding);
        }
    }
}
