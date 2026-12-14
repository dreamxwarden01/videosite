import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson, canonicalDigest } from './canonical.js';
import { requirePqc } from './errors.js';
import { validateTrustFloor } from './policy.js';
import { counter, digest, kid, members, validateAnchor } from './schema.js';
import { compareAndSwapStateFile, readStateFile, stateDirectory, StateFileError } from './stateFile.js';
import { requireFreshVerifiedReadinessProof } from './readiness.js';
const FILE = /^scoped-peer-([a-f0-9]{64})\.json$/;
export function validatePin(pin) {
    members(pin, ['issuer', 'origin', 'anchor'], 'managed_pin_invalid');
    const anchor = validateAnchor(pin.anchor);
    requirePqc(typeof pin.issuer === 'string' && /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/.test(pin.issuer)
        && pin.issuer !== 'new' && !Object.hasOwn(Object.prototype, pin.issuer) && anchor.issuer === pin.issuer && anchor.epoch === '1'
        && typeof pin.origin === 'string' && pin.origin.length <= 261 && /^https:\/\/[a-z0-9.-]+$/.test(pin.origin)
        && new URL(pin.origin).origin === pin.origin, 'managed_pin_invalid');
    return { issuer: pin.issuer, origin: pin.origin, anchor };
}
function actor(value) {
    requirePqc(typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/.test(value), 'managed_actor_required');
    return value;
}
function validate(row, owner) {
    members(row, ['pin', 'actor', 'createdAt', 'retiredBy', 'retiredAt', 'suspendedBy', 'floor', 'signingKid', 'acceptance', 'staged'], 'managed_row_invalid');
    const pin = validatePin(row.pin), floor = validateTrustFloor(row.floor);
    requirePqc(floor.version === 2 && floor.issuer === pin.issuer && floor.anchorEpoch === pin.anchor.epoch &&
        floor.peers[owner]?.policy === 'pq_only' && Number.isSafeInteger(row.createdAt), 'managed_floor_invalid');
    actor(row.actor);
    if (row.suspendedBy !== null) {
        actor(row.suspendedBy);
        requirePqc(row.signingKid === null && row.staged === null, 'managed_suspension_invalid');
    }
    if (row.retiredBy !== null) {
        actor(row.retiredBy);
        requirePqc(Number.isSafeInteger(row.retiredAt) && row.signingKid === null && row.staged === null, 'managed_retirement_invalid');
    }
    else
        requirePqc(row.retiredAt === null, 'managed_retirement_invalid');
    if (row.signingKid !== null) {
        kid(row.signingKid);
        digest(row.acceptance);
        requirePqc(floor.revision !== '0', 'managed_floor_invalid');
    }
    if (row.staged !== null) {
        members(row.staged, ['kid', 'digest'], 'managed_evidence_invalid');
        kid(row.staged.kid);
        digest(row.staged.digest);
    }
    return { ...row, pin, floor };
}
export function initialFloor(pin, owner) {
    return validateTrustFloor({ version: 2, issuer: pin.issuer, anchorEpoch: pin.anchor.epoch, revision: '0',
        contentDigest: null, peers: { [owner]: { policy: 'pq_only' } }, revokedKids: [] });
}
/** Operator pins stay read-only. The SSO can append a confirmed identity but
 * never overwrite a root. Its monotonic state and evidence live outside the
 * OAuth DB in the same fsync/CAS domain as existing private signing state. */
export class ManagedPeers {
    #directory;
    #identity;
    #mac;
    #ids = new Set();
    #origins = new Map();
    #roots = new Map();
    #tail = Promise.resolve();
    constructor(directory, config, key) {
        this.#directory = stateDirectory(path.join(directory, 'scoped-check'));
        this.#identity = config;
        this.#mac = createHmac('sha256', key).update(canonicalJson({ domain: 'scoped-peer/v2', store: config.storeId, anchor: config.ownAnchor })).digest();
        this.scan();
    }
    #file(id) { return path.join(this.#directory, 'scoped-peer-' + createHash('sha256').update(id).digest('hex') + '.json'); }
    #signature(text) { return createHmac('sha256', this.#mac).update(text).digest(); }
    #load(file) {
        const contents = readStateFile(file);
        try {
            const raw = contents.bytes.toString('utf8'), doc = JSON.parse(raw);
            const { generation, value, tag } = doc;
            const data = canonicalJson({ generation, value });
            requirePqc(canonicalJson({ generation, value, tag }) === raw && timingSafeEqual(Buffer.from(digest(tag), 'hex'), this.#signature(data)), 'managed_mac_invalid');
            const parsed = validate(value, this.#identity.issuer);
            requirePqc(this.#file(parsed.pin.issuer) === file, 'managed_file_identity');
            return { generation: counter(generation, true), value: parsed, fileDigest: contents.digest };
        }
        finally {
            contents.bytes.fill(0);
        }
    }
    scan() {
        const names = new Set(fs.readdirSync(this.#directory).filter(name => FILE.test(name)));
        for (const id of this.#ids) {
            const found = names.delete(path.basename(this.#file(id)));
            if (!found)
                throw new StateFileError('state_unavailable');
        }
        for (const name of names) {
            const { value } = this.#load(path.join(this.#directory, name));
            this.#unique(value.pin, value.retiredBy !== null);
            this.#index(value);
        }
    }
    #index(row) {
        const pin = row.pin;
        this.#ids.add(pin.issuer);
        this.#roots.set(pin.anchor.publicKey.kid, pin.issuer);
        if (!row.retiredBy)
            this.#origins.set(pin.origin, pin.issuer);
        else if (this.#origins.get(pin.origin) === pin.issuer)
            this.#origins.delete(pin.origin);
    }
    #unique(pin, retired = false) {
        const conflicts = (other, removed = false) => other.issuer === pin.issuer || other.anchor.publicKey.kid === pin.anchor.publicKey.kid ||
            (!retired && !removed && other.origin === pin.origin);
        requirePqc(pin.issuer !== this.#identity.issuer && pin.anchor.publicKey.kid !== this.#identity.ownAnchor.publicKey.kid &&
            this.#identity.peers.every(other => !conflicts(other)), 'managed_reserved_identity');
        requirePqc(!this.#ids.has(pin.issuer) && !this.#roots.has(pin.anchor.publicKey.kid) &&
            (retired || !this.#origins.has(pin.origin)), 'managed_reserved_identity');
    }
    ids() { return Array.from(this.#ids); }
    has(id) { return this.#ids.has(id); }
    read(id) { requirePqc(this.has(id), 'managed_unknown_peer'); return this.#load(this.#file(id)); }
    active(id) { const record = this.read(id); requirePqc(!record.value.retiredBy, 'managed_retired'); return record; }
    async #store(row, previous) {
        const generation = previous ? String(BigInt(previous.generation) + 1n) : '0';
        const value = validate(row, this.#identity.issuer), file = this.#file(value.pin.issuer);
        const tag = this.#signature(canonicalJson({ generation, value })).toString('hex');
        const bytes = Buffer.from(canonicalJson({ generation, value, tag }));
        try {
            await compareAndSwapStateFile(file, previous?.fileDigest ?? null, bytes);
        }
        finally {
            bytes.fill(0);
        }
        const stored = this.#load(file);
        this.#index(stored.value);
        return stored;
    }
    async #serial(work) {
        const task = this.#tail.then(work, work);
        this.#tail = task.then(() => { }, () => { });
        return task;
    }
    async approve(input, approvedBy, assertCurrent) {
        const pin = validatePin(input);
        return this.#serial(async () => {
            this.scan();
            if (this.has(pin.issuer)) {
                const existing = this.active(pin.issuer);
                requirePqc(canonicalDigest(existing.value.pin) === canonicalDigest(pin), 'managed_root_change');
                return existing;
            }
            this.#unique(pin);
            await assertCurrent();
            return this.#store({ pin, actor: actor(approvedBy), createdAt: Date.now(), suspendedBy: null, retiredBy: null, retiredAt: null, floor: initialFloor(pin, this.#identity.issuer),
                signingKid: null, acceptance: null, staged: null }, null);
        });
    }
    async advanceFloor(id, generation, next) {
        return this.#serial(async () => {
            const record = this.active(id);
            if (record.generation !== generation)
                return false;
            requirePqc(BigInt(next.revision) >= BigInt(record.value.floor.revision) &&
                (next.revision !== record.value.floor.revision || next.contentDigest === record.value.floor.contentDigest) &&
                record.value.floor.revokedKids.every(k => next.revokedKids.includes(k)), 'managed_rollback');
            await this.#store({ ...record.value, floor: next }, record);
            return true;
        });
    }
    async record(id, proof, change, check, authorize) {
        return this.#serial(async () => {
            if (authorize)
                await authorize();
            const old = this.active(id), row = old.value, b = proof.binding;
            requirePqc(!row.suspendedBy, 'managed_suspended');
            requireFreshVerifiedReadinessProof(proof);
            check();
            requirePqc(proof.version === 2 && b.issuer === this.#identity.issuer && b.peer === id &&
                b.phase === (change === 'staged' ? 'staged' : 'active') && proof.responderAnchorEpoch === row.pin.anchor.epoch &&
                row.floor.revision === b.responderRevision && row.floor.contentDigest === b.responderDigest, 'managed_proof_invalid');
            const hash = canonicalDigest(proof);
            if (change === 'staged') {
                requirePqc(row.signingKid !== null, 'managed_not_ready');
                row.staged = { kid: b.kid, digest: hash };
            }
            else {
                requirePqc(change !== 'active' ? row.signingKid === null : row.staged?.kid === b.kid, 'managed_missing_stage');
                row.acceptance = canonicalDigest({ staged: row.staged?.digest ?? null, active: hash });
                row.signingKid = b.kid;
                row.staged = null;
                row.suspendedBy = null;
            }
            return this.#store(row, old);
        });
    }
    async hold(id, by) {
        return this.#serial(async () => {
            const previous = this.active(id);
            if (previous.value.signingKid === null && (by === null || previous.value.suspendedBy))
                return;
            await this.#store({ ...previous.value, suspendedBy: by === null ? null : actor(by), signingKid: null, staged: null }, previous);
        });
    }
    async resume(id, assertCurrent) {
        return this.#serial(async () => {
            const previous = this.active(id);
            await assertCurrent();
            // Restoring registration never restores an old issuance decision.
            if (previous.value.suspendedBy || previous.value.signingKid)
                await this.#store({ ...previous.value, suspendedBy: null, signingKid: null, staged: null }, previous);
        });
    }
    async retire(id, by) {
        return this.#serial(async () => {
            const previous = this.read(id);
            if (previous.value.retiredBy)
                return;
            await this.#store({ ...previous.value, retiredBy: actor(by), retiredAt: Date.now(), signingKid: null, staged: null }, previous);
        });
    }
    async close() { await this.#tail; this.#mac.fill(0); }
}
