import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { canonicalJson, canonicalDigest } from './canonical.js';
import { bootstrapFingerprint } from './bootstrap.js';
import { createLinuxClockGuard, sampleLinuxClock, validateClockFloor } from './linuxClock.js';
import { initialPublisherState, LocalPublisher } from './localPublisher.js';
import { validateTrustFloor } from './policy.js';
import { clearPrivateStore, decodePrivateStore, encodePrivateStore, generatePrivateSlot } from './privateStore.js';
import { loadRuntimeTrustConfig, validateRuntimeTrustConfig } from './runtimeConfig.js';
import { runtimeStatePaths } from './runtime.js';
import { members, principal, validateDirectorySnapshot } from './schema.js';
import { compareAndSwapStateFile, readStateFile, stateDirectory, StateFileError, STATE_FILE_MAX_BYTES } from './stateFile.js';
export class ProvisioningError extends Error {
    code;
    constructor(code) {
        super(code);
        this.code = code;
    }
}
const fail = (code) => { throw new ProvisioningError(code); };
const uuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const equal = (a, b) => canonicalJson(a) === canonicalJson(b);
function origin(value) {
    if (typeof value !== 'string' || value.length > 500)
        return fail('provision_input_invalid');
    let url;
    try {
        url = new URL(value);
    }
    catch {
        return fail('provision_input_invalid');
    }
    if (url.protocol !== 'https:' || url.origin !== value || url.pathname !== '/' || url.username || url.password || url.search || url.hash)
        return fail('provision_input_invalid');
    return value;
}
function clock(value) {
    members(value, ['bootId', 'monotonicMs', 'wallTimeMs', 'rtcTimeMs'], 'provision_clock_shape');
    const sample = value;
    validateClockFloor({ version: 1, bootId: sample.bootId, monotonicMs: sample.monotonicMs, wallTimeMs: sample.wallTimeMs, lowerBoundMs: sample.wallTimeMs });
    if (!Number.isSafeInteger(sample.rtcTimeMs) || sample.rtcTimeMs < 0 || Math.abs(sample.wallTimeMs - sample.rtcTimeMs) > 10_000)
        return fail('provision_clock_invalid');
    return { bootId: sample.bootId, monotonicMs: sample.monotonicMs, wallTimeMs: sample.wallTimeMs, rtcTimeMs: sample.rtcTimeMs };
}
function request(value, mode) {
    try {
        const strict = !!value && typeof value === 'object' && 'pqOnly' in value && value.pqOnly === true;
        members(value, ['version', 'issuer', 'storeId', 'operationId', 'origin', 'peers', 'sealingMode', 'clockBaseline', ...(strict ? ['pqOnly'] : [])], 'provision_request_shape');
        if (value.version !== 1 || !uuid(value.storeId) || !uuid(value.operationId) || value.sealingMode !== mode || !Array.isArray(value.peers) || !value.peers.length || value.peers.length > 8)
            return fail('provision_input_invalid');
        const issuer = principal(value.issuer), peers = value.peers.map(item => { members(item, ['issuer', 'origin'], 'provision_peer_shape'); return { issuer: principal(item.issuer), origin: origin(item.origin) }; }).sort((a, b) => a.issuer < b.issuer ? -1 : a.issuer > b.issuer ? 1 : 0);
        if (new Set(peers.map(peer => peer.issuer)).size !== peers.length || peers.some(peer => peer.issuer === issuer))
            return fail('provision_input_invalid');
        return { version: 1, issuer, storeId: value.storeId, operationId: value.operationId, origin: origin(value.origin), peers, ...(strict ? { pqOnly: true } : {}), sealingMode: mode, clockBaseline: clock(value.clockBaseline) };
    }
    catch (error) {
        if (error instanceof ProvisioningError)
            throw error;
        return fail('provision_input_invalid');
    }
}
function parse(bytes) {
    try {
        if (bytes.length > 64 * 1024)
            return fail('provision_conflict');
        const text = new TextDecoder('utf8', { fatal: true }).decode(bytes), value = JSON.parse(text);
        if (canonicalJson(value) !== text)
            return fail('provision_conflict');
        return value;
    }
    catch (error) {
        if (error instanceof ProvisioningError)
            throw error;
        return fail('provision_conflict');
    }
}
function optionalRead(file) {
    try {
        stateDirectory(file);
        try {
            fs.lstatSync(file);
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return null;
            throw error;
        }
        return readStateFile(file).bytes;
    }
    catch {
        return fail('provision_unavailable');
    }
}
/** Explicit server-local operator only. No application startup calls this class.
 * Root creates the service-owned 0700 directory and independently installs pins.
 * Secrets are private fields and in-process/pipe inputs, never return values.
 */
export class InitialProvisioner {
    #directory;
    #sealing;
    #io;
    #sample;
    #generate;
    #loadPins;
    #closed = false;
    constructor(options) {
        if (!options || typeof options.directory !== 'string' || !path.isAbsolute(options.directory) || path.normalize(options.directory) !== options.directory
            || !options.sealing || !['aes-256-gcm', 'os-protected'].includes(options.sealing.mode)
            || options.sealing.mode === 'aes-256-gcm' && (!(options.sealing.key instanceof Uint8Array) || options.sealing.key.length !== 32 || !options.sealing.key.some(byte => byte !== 0)))
            throw new ProvisioningError('provision_input_invalid');
        this.#directory = options.directory;
        this.#sealing = options.sealing.mode === 'aes-256-gcm' ? { mode: 'aes-256-gcm', key: Uint8Array.from(options.sealing.key) } : { mode: 'os-protected' };
        this.#io = options.io ?? { read: optionalRead, compareAndSwap: compareAndSwapStateFile };
        this.#sample = options.sample ?? sampleLinuxClock;
        this.#generate = options.generateRoot ?? (() => generatePrivateSlot('directory'));
        this.#loadPins = options.loadPins ?? loadRuntimeTrustConfig;
    }
    #open() { if (this.#closed)
        return fail('provision_unavailable'); }
    #files() { return { intent: path.join(this.#directory, 'provision-intent.json'), prepared: path.join(this.#directory, 'provision-prepared.bin'), receipt: path.join(this.#directory, 'provision-prepared.json'), complete: path.join(this.#directory, 'provision-complete.json') }; }
    #binding(value) { return { issuer: value.issuer, storeId: value.storeId, sealing: this.#sealing }; }
    #read(file) { const bytes = this.#io.read(file); if (bytes && (!bytes.length || bytes.length > STATE_FILE_MAX_BYTES)) {
        bytes.fill(0);
        return fail('provision_conflict');
    } return bytes; }
    #intent(value) {
        const bytes = this.#read(this.#files().intent);
        if (!bytes)
            return null;
        try {
            const stored = parse(bytes);
            members(stored, ['version', 'request', 'requestDigest', 'ownerNonce'], 'provision_intent_shape');
            if (stored.version !== 1 || typeof stored.ownerNonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(stored.ownerNonce))
                return fail('provision_conflict');
            const decoded = request(stored.request, this.#sealing.mode), requestDigest = canonicalDigest(decoded);
            if (stored.requestDigest !== requestDigest || requestDigest !== canonicalDigest(value))
                return fail('provision_conflict');
            return { version: 1, request: decoded, requestDigest, ownerNonce: stored.ownerNonce };
        }
        finally {
            bytes.fill(0);
        }
    }
    #public(value, phase, anchor) {
        return { phase, operationId: value.operationId, requestDigest: canonicalDigest(value), issuer: value.issuer, storeId: value.storeId,
            ...(anchor ? { anchor: structuredClone(anchor), fingerprint: bootstrapFingerprint(anchor) } : {}) };
    }
    async #prepared(value) {
        const files = this.#files(), bytes = this.#read(files.prepared);
        if (!bytes) {
            const receipt = this.#read(files.receipt);
            if (receipt) {
                receipt.fill(0);
                return fail('provision_conflict');
            }
            return null;
        }
        let store, success = false;
        try {
            store = await decodePrivateStore(bytes, this.#binding(value));
            if (store.generation !== '0' || store.slots.length !== 1 || store.slots[0].role !== 'directory')
                return fail('provision_conflict');
            const snapshot = validateDirectorySnapshot(store.state.snapshot);
            if (snapshot.issuer !== value.issuer || snapshot.anchorEpoch !== '1' || !equal(store.state, initialPublisherState(snapshot))
                || !equal(Object.keys(snapshot.peers).sort(), value.peers.map(peer => peer.issuer).sort())
                || Object.values(snapshot.peers).some(peer => peer.policy !== (value.pqOnly ? 'pq_only' : 'legacy')))
                return fail('provision_conflict');
            const anchor = { issuer: value.issuer, epoch: '1', publicKey: store.slots[0].publicJwk };
            const receipt = { version: 1, operationId: value.operationId, requestDigest: canonicalDigest(value), purposeHash: hash(bytes), anchorFingerprint: bootstrapFingerprint(anchor) };
            const stored = this.#read(files.receipt);
            let receiptReady = false;
            try {
                if (stored) {
                    if (!equal(parse(stored), receipt))
                        return fail('provision_conflict');
                    receiptReady = true;
                }
            }
            finally {
                stored?.fill(0);
            }
            success = true;
            return { bytes, anchor, receipt, receiptReady };
        }
        finally {
            if (store)
                clearPrivateStore(store);
            if (!success)
                bytes.fill(0);
        }
    }
    async #writeJson(file, value) { const bytes = Buffer.from(canonicalJson(value)); try {
        await this.#io.compareAndSwap(file, null, bytes);
    }
    finally {
        bytes.fill(0);
    } }
    #clockAdmission(value) {
        let current;
        try {
            current = clock(this.#sample());
        }
        catch {
            return fail('provision_clock_invalid');
        }
        const previous = value.clockBaseline, elapsed = current.monotonicMs - previous.monotonicMs;
        if (current.bootId !== previous.bootId || elapsed < 0 || elapsed > 30_000 || Math.abs((current.wallTimeMs - previous.wallTimeMs) - elapsed) > 2000)
            return fail('provision_clock_invalid');
    }
    #runtimeFiles(value) { const paths = runtimeStatePaths(this.#directory, value.issuer); return [paths.purpose, paths.publisher, paths.clock, ...value.peers.map(peer => paths.receiver(peer.issuer))]; }
    async #prepareInitial(input) {
        this.#open();
        const value = request(input, this.#sealing.mode), files = this.#files(), existing = this.#intent(value);
        if (existing) {
            const prepared = await this.#prepared(value);
            if (!prepared)
                return fail('provision_incomplete');
            try {
                if (!prepared.receiptReady)
                    await this.#writeJson(files.receipt, prepared.receipt);
                return this.#public(value, 'prepared', prepared.anchor);
            }
            finally {
                prepared.bytes.fill(0);
            }
        }
        // A unique nonce makes simultaneous identical public requests compete for
        // exclusive ownership. Idempotent CAS of an existing identical intent can
        // never grant a second caller permission to generate a root.
        for (const file of [files.prepared, files.receipt, files.complete, ...this.#runtimeFiles(value)]) {
            const bytes = this.#read(file);
            if (bytes) {
                bytes.fill(0);
                return fail('provision_conflict');
            }
        }
        this.#clockAdmission(value);
        const intent = { version: 1, request: value, requestDigest: canonicalDigest(value), ownerNonce: randomBytes(32).toString('base64url') };
        await this.#writeJson(files.intent, intent); // An uncertain result stops here.
        this.#clockAdmission(value);
        this.#open();
        let slot, bytes;
        try {
            slot = await this.#generate();
            if (slot.role !== 'directory')
                return fail('provision_conflict');
            const snapshot = { version: 1, issuer: value.issuer, anchorEpoch: '1', revision: '1', keys: [], peers: Object.fromEntries(value.peers.map(peer => [peer.issuer, { policy: value.pqOnly ? 'pq_only' : 'legacy' }])), revokedKids: [] };
            const store = { version: 1, issuer: value.issuer, storeId: value.storeId, generation: '0', state: initialPublisherState(snapshot), slots: [slot] };
            bytes = await encodePrivateStore(store, this.#binding(value));
            this.#open();
            // No formal runtime file is written until these exact bytes are durable.
            await this.#io.compareAndSwap(files.prepared, null, bytes);
            const prepared = await this.#prepared(value);
            if (!prepared)
                return fail('provision_incomplete');
            try {
                await this.#writeJson(files.receipt, prepared.receipt);
                return this.#public(value, 'prepared', prepared.anchor);
            }
            finally {
                prepared.bytes.fill(0);
            }
        }
        finally {
            slot?.privateDer.fill(0);
            bytes?.fill(0);
        }
    }
    #floors(value, pins) {
        const paths = runtimeStatePaths(this.#directory, value.issuer);
        const floor = (issuer, epoch) => ({ version: 1, issuer, anchorEpoch: epoch, revision: '0', contentDigest: null,
            peers: value.pqOnly && issuer !== value.issuer ? { [value.issuer]: { policy: 'pq_only' } } : {}, revokedKids: [] });
        const rows = [
            { file: paths.publisher, binding: { issuer: value.issuer, storeId: value.storeId, kind: 'publisher-floor' }, value: floor(value.issuer, '1'), validate: validateTrustFloor },
            { file: paths.clock, binding: { issuer: value.issuer, storeId: value.storeId, kind: 'clock-floor' }, value: { version: 1, bootId: value.clockBaseline.bootId, monotonicMs: value.clockBaseline.monotonicMs, wallTimeMs: value.clockBaseline.wallTimeMs, lowerBoundMs: value.clockBaseline.wallTimeMs }, validate: validateClockFloor },
            ...pins.peers.map(peer => ({ file: paths.receiver(peer.issuer), binding: { issuer: peer.issuer, storeId: value.storeId, kind: 'receiver-floor' }, value: floor(peer.issuer, peer.anchor.epoch), validate: validateTrustFloor }))
        ];
        return rows.map(row => ({ ...row, bytes: Buffer.from(canonicalJson({ version: 1, ...row.binding, generation: '0', value: row.validate(row.value) })) }));
    }
    async #publishInitial(input, pinFile, expectedAssurance, expectedPinsDigest) {
        this.#open();
        const value = request(input, this.#sealing.mode);
        if (!this.#intent(value))
            return fail('provision_incomplete');
        const prepared = await this.#prepared(value);
        if (!prepared || !prepared.receiptReady) {
            prepared?.bytes.fill(0);
            return fail('provision_incomplete');
        }
        const floorRows = [];
        try {
            let pins;
            try {
                pins = validateRuntimeTrustConfig(this.#loadPins(pinFile));
            }
            catch {
                return fail('provision_pins_invalid');
            }
            // Bind the approved configuration to the exact snapshot used for every publication write.
            const pinConfigDigest = canonicalDigest(pins);
            if (expectedPinsDigest !== undefined && expectedPinsDigest !== pinConfigDigest)
                return fail('provision_pins_invalid');
            if (!['physical-console', 'local-filesystem', 'classical-integrity-at-bootstrap'].includes(expectedAssurance) || pins.bootstrapAssurance !== expectedAssurance
                || pins.issuer !== value.issuer || pins.storeId !== value.storeId || pins.privateSealing !== value.sealingMode || !equal(pins.ownAnchor, prepared.anchor)
                || !equal(pins.peers.map(peer => ({ issuer: peer.issuer, origin: peer.origin })).sort((a, b) => a.issuer < b.issuer ? -1 : a.issuer > b.issuer ? 1 : 0), value.peers))
                return fail('provision_pins_invalid');
            floorRows.push(...this.#floors(value, pins));
            const paths = runtimeStatePaths(this.#directory, value.issuer), artifacts = Object.fromEntries([...floorRows.map(row => [path.basename(row.file), hash(row.bytes)]), [path.basename(paths.purpose), hash(prepared.bytes)]]);
            const completion = { version: 1, operationId: value.operationId, requestDigest: canonicalDigest(value), pinConfigDigest, artifacts };
            const completionBytes = Buffer.from(canonicalJson(completion));
            try {
                // Preflight every existing file before the first publication. Concurrent
                // differing writes are also rejected by each exclusive durable CAS.
                for (const row of [...floorRows, { file: paths.purpose, bytes: prepared.bytes }, { file: this.#files().complete, bytes: completionBytes }]) {
                    const current = this.#read(row.file);
                    try {
                        if (current && !current.equals(row.bytes))
                            return fail('provision_conflict');
                    }
                    finally {
                        current?.fill(0);
                    }
                }
                for (const row of floorRows)
                    await this.#io.compareAndSwap(row.file, null, row.bytes);
                // These are the exact generation-zero DurableState frames. The runtime
                // validators read them; no missing floor is interpreted as revision zero.
                const publisherBinding = { issuer: value.issuer, storeId: value.storeId, kind: 'publisher-floor' };
                const publisherFloor = { file: paths.publisher, binding: publisherBinding, read: () => {
                        const bytes = this.#read(paths.publisher);
                        if (!bytes)
                            return fail('provision_incomplete');
                        try {
                            const frame = parse(bytes);
                            const expected = floorRows.find(row => row.file === paths.publisher);
                            if (!bytes.equals(expected.bytes))
                                return fail('provision_conflict');
                            return { generation: frame.generation, value: validateTrustFloor(frame.value), digest: hash(bytes) };
                        }
                        finally {
                            bytes.fill(0);
                        }
                    }, compareAndSwap: async () => fail('provision_conflict') };
                await LocalPublisher.provision({ file: paths.purpose, binding: this.#binding(value), anchorPin: { storeId: value.storeId, anchor: prepared.anchor }, publisherFloor,
                    clock: createLinuxClockGuard(paths.clock, value.issuer, value.storeId),
                    // Static provision never signs or creates a serving proof. The real
                    // application supplies its actual build/instance on subsequent startup.
                    serving: { build: 'operator-initialization', instance: value.operationId },
                    inUsePurposes: () => { throw new ProvisioningError('provision_conflict'); },
                    channelForPurpose: purpose => purpose === 'key-readiness' ? 'readiness' : ['oidc-id-token', 'oidc-access-token', 'client-assertion', 'verdict'].includes(purpose) ? 'oidc' : 'backchannel-v2',
                    io: { read: file => { const bytes = this.#read(file); if (!bytes)
                            return fail('provision_incomplete'); return { bytes, digest: hash(bytes) }; }, compareAndSwap: (file, expected, bytes) => this.#io.compareAndSwap(file, expected, bytes) } }, prepared.bytes);
                await this.#io.compareAndSwap(this.#files().complete, null, completionBytes);
            }
            finally {
                completionBytes.fill(0);
            }
            return this.#public(value, 'published', prepared.anchor);
        }
        finally {
            prepared.bytes.fill(0);
            for (const row of floorRows)
                row.bytes.fill(0);
        }
    }
    async #inspectInitial(input) {
        this.#open();
        const value = request(input, this.#sealing.mode), intent = this.#intent(value);
        if (!intent) {
            for (const file of [this.#files().prepared, this.#files().receipt, this.#files().complete, ...this.#runtimeFiles(value)]) {
                const bytes = this.#read(file);
                if (bytes) {
                    bytes.fill(0);
                    return fail('provision_conflict');
                }
            }
            return this.#public(value, 'empty');
        }
        const prepared = await this.#prepared(value);
        if (!prepared)
            return this.#public(value, 'reserved');
        try {
            const completion = this.#read(this.#files().complete);
            let phase = 'prepared';
            try {
                if (completion) {
                    const record = parse(completion);
                    members(record, ['version', 'operationId', 'requestDigest', 'pinConfigDigest', 'artifacts'], 'provision_completion_shape');
                    if (record.version !== 1 || record.operationId !== value.operationId || record.requestDigest !== canonicalDigest(value) || typeof record.pinConfigDigest !== 'string' || !/^[a-f0-9]{64}$/.test(record.pinConfigDigest)
                        || !record.artifacts || typeof record.artifacts !== 'object' || Array.isArray(record.artifacts))
                        return fail('provision_conflict');
                    const files = this.#runtimeFiles(value);
                    if (!equal(Object.keys(record.artifacts).sort(), files.map(file => path.basename(file)).sort()))
                        return fail('provision_conflict');
                    for (const file of files) {
                        const bytes = this.#read(file);
                        try {
                            if (!bytes || hash(bytes) !== record.artifacts[path.basename(file)])
                                return fail('provision_conflict');
                        }
                        finally {
                            bytes?.fill(0);
                        }
                    }
                    if (record.artifacts['purpose.bin'] !== prepared.receipt.purposeHash || !prepared.receiptReady)
                        return fail('provision_conflict');
                    phase = 'published';
                }
            }
            finally {
                completion?.fill(0);
            }
            return { ...this.#public(value, phase, prepared.anchor), preparedReceiptReady: prepared.receiptReady };
        }
        finally {
            prepared.bytes.fill(0);
        }
    }
    #safe(error) {
        if (error instanceof ProvisioningError)
            throw error;
        if (error instanceof StateFileError && error.code === 'state_conflict')
            return fail('provision_conflict');
        return fail('provision_unavailable');
    }
    async prepareInitial(input) { try {
        return await this.#prepareInitial(input);
    }
    catch (error) {
        return this.#safe(error);
    } }
    async publishInitial(input, pinFile, expectedAssurance, expectedPinsDigest) { try {
        return await this.#publishInitial(input, pinFile, expectedAssurance, expectedPinsDigest);
    }
    catch (error) {
        return this.#safe(error);
    } }
    async inspectInitial(input) { try {
        return await this.#inspectInitial(input);
    }
    catch (error) {
        return this.#safe(error);
    } }
    close() { this.#closed = true; if (this.#sealing.mode === 'aes-256-gcm')
        this.#sealing.key.fill(0); }
}
