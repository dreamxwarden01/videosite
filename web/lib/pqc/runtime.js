import { candidateIssuer, rootJwks, viewFor } from './scopedChallenge.js';
import { ManagedPeers } from './managedPeers.js';
import { ScopedLinks, RP_PURPOSES } from './scopedLinks.js';
import { assertHostTimeReady, configuredHostTimeReadyPath } from './hostTimeReady.js';
import { compareAndSwapStateFile, readStateFile, stateIoFaulted, StateFileError } from './stateFile.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalDigest } from './canonical.js';
import { bootstrapFingerprint } from './bootstrap.js';
import { decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import { ChallengeBook } from './challenge.js';
import { DirectoryClient, DirectoryUnavailable } from './client.js';
import { requireFreshDirectory } from './clock.js';
import { DurableState } from './durableState.js';
import { PqcValidationError, requirePqc } from './errors.js';
import { createLinuxClockGuard } from './linuxClock.js';
import { LocalPublisher, memberState } from './localPublisher.js';
import { publicKeyManagementStatus } from './keyManagement.js';
import { PreparedRotationStore } from './preparedRotation.js';
import { RotationDriver } from './rotationDriver.js';
import { advancePublisherFloor, signaturePermission, strongerMode, validateTrustFloor } from './policy.js';
import { importPublicKey } from './publicKey.js';
import { readinessRequestType, requireFreshVerifiedReadinessProof, MAX_READINESS_TOKEN_BYTES, beginReadiness, signReadinessReply, verifyReadinessReply, verifyReadinessRequest } from './readiness.js';
import { loadRuntimeTrustConfig, validateRuntimeTrustConfig } from './runtimeConfig.js';
import { servingInstance as actualServingInstance } from './servingInstance.js';
import { requiredSigningPurposes } from './serviceProfile.js';
import { DIRECTORY_CHALLENGE_PATH, directoryDigest, principal, servingInstance } from './schema.js';
import { validateChallenge } from './challenge.js';
export const READINESS_PATH = '/pq-directory/v1/readiness';
export const PUBLIC_PQ_JWKS_PATH = '/pq-directory/v1/jwks';
const verifiedArtifacts = new WeakSet();
export function requireVerifiedJwtArtifact(value) {
    requirePqc(value !== null && typeof value === 'object' && verifiedArtifacts.has(value), 'artifact_not_verified');
}
function frozenJson(value) {
    let nodes = 0;
    const freeze = (item, depth) => {
        requirePqc(++nodes <= 20_000 && depth <= 32, 'artifact_claims_limit');
        if (item !== null && typeof item === 'object') {
            for (const child of Object.values(item))
                freeze(child, depth + 1);
            Object.freeze(item);
        }
    };
    const copy = structuredClone(value);
    freeze(copy, 0);
    return copy;
}
function artifactType(purpose, channel, typ) {
    const types = {
        'oidc-id-token': ['JWT'], 'oidc-access-token': ['at+jwt'], 'client-assertion': ['client-assertion+jwt'],
        'event-envelope': [channel === 'backchannel-v1' ? 'events+jwt' : 'events-v2+jwt'],
        'event-receipt': ['events-receipt+jwt'],
        'access-state-query': [channel === 'backchannel-v1' ? 'backchannel-query+jwt' : 'backchannel-query-v2+jwt'],
        'access-state-reply': ['backchannel-state-v2+jwt'], 'verdict': ['verdict+jwt'],
        'key-control': ['key-control-request-v1+jwt', 'key-control-response-v1+jwt'],
    };
    requirePqc(typeof typ === 'string' && types[purpose]?.includes(typ), 'artifact_purpose_type_mismatch');
}
function durationSeconds(value, fallback = 0) {
    if (value === undefined)
        return fallback;
    if (typeof value === 'number') {
        requirePqc(Number.isFinite(value) && value >= 0, 'artifact_time_options_invalid');
        return value;
    }
    const match = /^([+]?) ?(\d+(?:\.\d+)?) ?(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|y|yrs?|years?)( from now)?$/i.exec(value);
    requirePqc(match && !(match[1] && match[4]), 'artifact_time_options_invalid');
    const units = { s: 1, m: 60, h: 3600, d: 86400, w: 604800, y: 365.25 * 86400 };
    const result = Math.round(Number(match[2]) * units[match[3].slice(0, 1).toLowerCase()]);
    requirePqc(Number.isFinite(result) && result >= 0, 'artifact_time_options_invalid');
    return result;
}
function artifactTimes(payload, options, currentSeconds) {
    const tolerance = durationSeconds(options.clockTolerance);
    requirePqc(payload.exp === undefined || typeof payload.exp === 'number' && payload.exp > currentSeconds - tolerance, 'artifact_expired');
    requirePqc(payload.nbf === undefined || typeof payload.nbf === 'number' && payload.nbf <= currentSeconds + tolerance, 'artifact_not_yet_valid');
    if (options.maxTokenAge !== undefined) {
        const maximum = durationSeconds(options.maxTokenAge);
        requirePqc(typeof payload.iat === 'number' && currentSeconds - payload.iat <= maximum + tolerance
            && payload.iat <= currentSeconds + tolerance, 'artifact_expired');
    }
}
function validateArtifactClaims(check, payload, header) {
    const result = check(payload, header);
    if (result && typeof result.then === 'function')
        void Promise.resolve(result).catch(() => { });
    requirePqc(result === undefined, 'artifact_claims_must_be_synchronous');
}
function origin(value) {
    const url = new URL(value);
    requirePqc(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
        && url.pathname === '/' && url.origin === value, 'runtime_origin_invalid');
    return value;
}
function algorithms(mode, readiness = false) {
    return Object.freeze(readiness || mode === 'pq_only' ? ['ML-DSA-65'] : mode === 'both' ? ['EdDSA', 'ML-DSA-65'] : ['EdDSA']);
}
function headerIdentity(header) {
    requirePqc(header && (header.alg === 'EdDSA' || header.alg === 'ML-DSA-65')
        && typeof header.kid === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(header.kid), 'signature_header_invalid');
    return { algorithm: header.alg, kid: header.kid, id: header.alg + '\0' + header.kid };
}
function metadata(permission, keyId) {
    return Object.freeze({ issuer: permission.issuer, peer: permission.peer, purpose: permission.purpose,
        algorithm: permission.algorithm, kid: keyId, anchorEpoch: permission.anchorEpoch,
        revision: permission.revision, digest: permission.digest, policy: permission.mode });
}
function clockError(error) {
    return !!error && typeof error === 'object' && error.code === 'time_uncertain';
}
/** Composition uses explicit trusted ports. Construction does not contact peers,
 * query a DB, generate keys, provision floors or select a legacy private key. */
export class PqRuntime {
    issuer;
    serving;
    #peers;
    #cursor = 0;
    #changing = false;
    #upgrading = false;
    #nextProbe = new Map();
    #peerClient;
    #ownClient;
    #readiness = new ChallengeBook();
    #readinessControllers = new Set();
    #closed = false;
    #closing;
    #trustConfigDigest;
    get trustConfigDigest() { return this.#trustConfigDigest; }
    #membership;
    #ports;
    constructor(ports) {
        this.#ports = ports;
        requiredSigningPurposes(ports.serviceProfile);
        const config = validateRuntimeTrustConfig(ports.config);
        this.#trustConfigDigest = canonicalDigest(config);
        this.issuer = config.issuer;
        this.serving = servingInstance(ports.serving);
        this.#peers = config.peers;
        const ownOrigin = origin(ports.origin);
        const common = { requester: this.issuer, floors: ports.floors, clock: ports.clock, confirmClock: ports.confirmClock,
            ...(ports.wait ? { wait: ports.wait } : {}) };
        this.#peerClient = new DirectoryClient({ ...common, transport: ports.transport,
            issuers: this.#peers.map(peer => ({ issuer: peer.issuer, anchor: peer.anchor, challengeUrl: peer.origin + DIRECTORY_CHALLENGE_PATH })) });
        // Own publication never waits for its HTTP listener or another service.
        this.#ownClient = new DirectoryClient({ ...common,
            selfTransport: 'in-process',
            issuers: [{ issuer: this.issuer, anchor: config.ownAnchor, challengeUrl: ownOrigin + DIRECTORY_CHALLENGE_PATH }],
            transport: async (url, init) => {
                requirePqc(url === ownOrigin + DIRECTORY_CHALLENGE_PATH && typeof init.body === 'string', 'self_directory_transport_invalid');
                const token = await ports.publisher.answerChallenge(validateChallenge(JSON.parse(init.body)));
                return new Response(token, { status: 200, headers: { 'content-type': 'application/jose', 'cache-control': 'no-store' } });
            } });
    }
    operatorRequired() { return stateIoFaulted() || !!this.#ports.rotation?.operatorRequired(); }
    open() { if (this.operatorRequired())
        throw new StateFileError('state_io_fault'); if (this.#closed)
        throw new DirectoryUnavailable('runtime_closed'); }
    client(issuer) {
        this.open();
        if (issuer === this.issuer)
            return this.#ownClient;
        requirePqc(this.hasPeer(issuer), 'runtime_peer_unknown');
        return this.#ports.links?.has(issuer) ? this.#ports.links.client(issuer) : this.#peerClient;
    }
    peerIds() { return [...this.#peers.map(peer => peer.issuer), ...this.#ports.links?.managed?.ids() ?? []]; }
    hasPeer(issuer) {
        if (this.isManagedPeer(issuer))
            return !this.#ports.links.managed.read(issuer).value.retiredBy;
        return memberState(this.#membership, issuer) === 'active' && this.#peers.some(peer => peer.issuer === issuer);
    }
    peerOrigin(issuer) {
        this.open();
        if (this.isManagedPeer(issuer))
            return this.#ports.links.pin(issuer).origin;
        const peer = this.#peers.find(value => value.issuer === issuer);
        requirePqc(peer && this.hasPeer(issuer), 'runtime_peer_unknown');
        return peer.origin;
    }
    async initializeLocal() {
        this.open();
        const local = await this.#ports.publisher.inspectLocal();
        if (local.membership) {
            requirePqc(local.membership.pinsDigest === this.#trustConfigDigest, 'runtime_membership_conflict');
        }
        if (this.#ports.serviceProfile === 'sso') {
            requirePqc(this.#peers.length === Object.keys(local.snapshot.peers).length &&
                this.#peers.every(peer => Object.hasOwn(local.snapshot.peers, peer.issuer)), 'runtime_membership_conflict');
        }
        this.#membership = local.membership;
        this.#ports.links?.managed?.scan();
        this.#ports.publisherFloor.read();
        for (const peer of this.#peers) {
            const floor = validateTrustFloor((await this.#ports.floors.read(peer.issuer)).floor);
            this.#ports.links?.restore(peer.issuer, floor);
            requirePqc(floor.issuer === peer.issuer && floor.anchorEpoch === peer.anchor.epoch, 'receiver_floor_pin_mismatch');
        }
        // Uncertain time may recover automatically; missing/corrupt required state
        // still fails. No peer request or clock-floor write occurs here.
        this.#ports.clock.read();
    }
    publicRootJwks() { this.open(); return rootJwks(this.#ports.config.ownAnchor); }
    isManagedPeer(issuer) { return this.#ports.links?.managed?.has(issuer) ?? false; }
    async answerScopedChallenge(token, admit) {
        this.open();
        const id = candidateIssuer(token), links = this.#ports.links;
        requirePqc(links && this.hasPeer(id), 'runtime_peer_unknown');
        const result = await links.answer(token, admit);
        if (!links.has(id))
            this.#nextProbe.delete(id);
        this.open();
        requirePqc(this.hasPeer(id), 'runtime_peer_unknown');
        return result;
    }
    /** A verified proof can advance an already strict legacy directory. A failed
     * probe cannot authorize a profile change or lower a persisted floor. */
    async maintainDirectory() {
        const links = this.#ports.links;
        if (!links || this.#closed || this.#upgrading || this.#changing || this.#readinessControllers.size)
            return;
        this.#upgrading = true;
        try {
            const now = this.#ports.clock.read().monotonicMs;
            const pin = this.#peers.find(p => this.hasPeer(p.issuer) && !links.has(p.issuer) &&
                (this.#nextProbe.get(p.issuer) ?? 0) <= now);
            if (!pin)
                return;
            this.#nextProbe.set(pin.issuer, now + 120_000);
            const current = await this.rotationStatus();
            if (current && current.phase !== 'complete')
                return;
            const local = await this.#ports.publisher.inspectLocal();
            if (local.snapshot.peers[pin.issuer]?.policy === 'pq_only')
                await links.upgrade(pin.issuer);
        }
        finally {
            this.#upgrading = false;
        }
    }
    async enrollPeer(pin, actor, assertCurrent) {
        this.open();
        const registry = this.#ports.links?.managed;
        requirePqc(registry, 'managed_unavailable');
        await registry.approve(pin, actor, assertCurrent);
    }
    async suspendPeer(id, by) {
        this.open();
        const registry = this.#ports.links?.managed;
        requirePqc(registry, 'managed_unavailable');
        // SQL has committed. Queue this suspension behind any in-flight record()
        // in the registry, even while a separate rotation owns #manage.
        await registry.hold(id, by);
    }
    async holdPeer(id) {
        this.open();
        const registry = this.#ports.links?.managed;
        requirePqc(registry, 'managed_unavailable');
        await registry.hold(id, null);
    }
    async resumePeer(id, assertCurrent) {
        this.open();
        const registry = this.#ports.links?.managed;
        requirePqc(registry, 'managed_unavailable');
        await this.#manage(() => registry.resume(id, assertCurrent));
    }
    async refreshPeer(id, assertCurrent) {
        this.open();
        const registry = this.#ports.links?.managed;
        requirePqc(registry && registry.has(id), 'managed_unknown_peer');
        requirePqc(!registry.active(id).value.suspendedBy, 'managed_suspended');
        const rotation = await this.rotationStatus();
        requirePqc(!rotation || rotation.phase === 'complete', 'rotation_busy');
        const proof = await this.performReadiness(id, 'active', { freshDirectory: true });
        await this.assertPeerActivation(id, proof, RP_PURPOSES);
        const view = await this.#ports.publisher.readPublic(), row = registry.active(id).value;
        const entry = view.keys.find(k => k.publicKey.kid === proof.binding.kid);
        requirePqc(entry?.state === 'active' && requiredSigningPurposes('sso').every(p => entry.purposes.includes(p))
            && proof.binding.digest === directoryDigest(viewFor(view, id)), 'managed_issuance_invalid');
        if (row.signingKid === null) {
            await this.#manage(async () => {
                const current = await this.rotationStatus();
                requirePqc(!current || current.phase === 'complete', 'rotation_busy');
                const actual = await this.#ports.publisher.readPublic();
                requirePqc(directoryDigest(actual) === directoryDigest(view), 'managed_issuance_invalid');
                await registry.record(id, proof, 'enroll', () => this.#currentProof(proof), assertCurrent);
            });
        }
        return { ready: (await this.peerStatus(id)).ready };
    }
    async retirePeer(id, actor) {
        this.open();
        const links = this.#ports.links;
        requirePqc(links && links.managed && links.managed.has(id), 'managed_unknown_peer');
        await this.#manage(async () => {
            await links.managed.retire(id, actor);
            await links.forget(id);
        });
    }
    async #manage(work) {
        requirePqc(!this.#changing, 'managed_busy');
        this.#changing = true;
        try {
            return await work();
        }
        finally {
            this.#changing = false;
        }
    }
    #currentProof(proof) {
        this.open();
        const now = this.#ports.clock.read(), age = now.monotonicMs - proof.verifiedMonotonicMs;
        requirePqc(now.bootId === proof.verifiedBootId && age >= 0 && age <= 30_000 &&
            proof.requester.build === this.serving.build && proof.requester.instance === this.serving.instance, 'managed_proof_stale');
    }
    // First business use, never registration or a background timer. Readiness
    // traffic itself must bypass this path so the two peers can bootstrap.
    #activating = new Map();
    async #ensureBusiness(id) {
        if (!this.isManagedPeer(id))
            return;
        const row = this.#ports.links.managed.active(id).value;
        if (row.signingKid !== null)
            return;
        const authorize = this.#ports.authorizeManagedBusiness;
        requirePqc(!row.suspendedBy && authorize, 'managed_not_ready');
        let task = this.#activating.get(id);
        if (!task) {
            const check = () => authorize(id, row.pin.origin);
            task = (async () => {
                await check();
                await this.refreshPeer(id, check);
            })().finally(() => this.#activating.delete(id));
            this.#activating.set(id, task);
        }
        await task;
        this.#requireBusiness(id);
    }
    #requireBusiness(issuer) {
        if (this.isManagedPeer(issuer))
            requirePqc(this.#ports.links.managed.active(issuer).value.signingKid !== null, 'managed_not_ready');
    }
    async #localView(peer) {
        this.#requireBusiness(peer);
        requirePqc(this.#ports.publisher.scopedView, 'managed_unavailable');
        const value = await this.#ports.publisher.scopedView(peer);
        const snapshot = await this.#ports.publisher.readPublic();
        const floor = advancePublisherFloor(null, viewFor(snapshot, peer));
        requirePqc(value.contentDigest === floor.contentDigest, 'publisher_changed');
        this.#requireBusiness(peer);
        return { value, floor, mode: 'pq_only' };
    }
    /** Extra members never enter the original whole-roster rotation file.
     * Keep the signed receipt commitment and issuance pointer together, retry
     * independently, and refuse to cross a barrier while any peer is behind. */
    async advanceManaged(kid, phase) {
        const registry = this.#ports.links?.managed;
        if (!registry)
            return;
        registry.scan();
        const pending = registry.ids().filter(id => {
            const row = registry.read(id).value;
            if (!row.signingKid)
                return false;
            if (phase === 'retire')
                return row.signingKid === kid;
            return phase === 'staged' ? row.staged?.kid !== kid : row.signingKid !== kid;
        });
        if (!pending.length)
            return;
        requirePqc(phase !== 'retire', 'publisher_key_still_issuing');
        // A failed peer must not prevent other peers from recording their ACKs.
        const at = this.#cursor % pending.length;
        const slice = [...pending.slice(at), ...pending.slice(0, at)].slice(0, 4);
        this.#cursor = at + slice.length;
        const results = await Promise.allSettled(slice.map(async (id) => {
            const proof = await this.performReadiness(id, phase, { freshDirectory: true });
            const view = viewFor(await this.#ports.publisher.readPublic(), id);
            requirePqc(proof.binding.kid === kid && proof.binding.digest === directoryDigest(view), 'managed_proof_invalid');
            await registry.record(id, proof, phase, () => this.#currentProof(proof));
        }));
        const failed = results.find(r => r.status === 'rejected');
        if (failed?.status === 'rejected')
            throw failed.reason;
        requirePqc(pending.length === slice.length, 'managed_rotation_pending');
    }
    async answerChallenge(value) {
        this.open();
        const request = validateChallenge(value);
        // Legacy replies are confined to the original static set. Receiving a
        // scoped reply in one direction cannot strand a peer during a rolling update.
        requirePqc(!this.isManagedPeer(request.requester) &&
            (request.requester === this.issuer || this.hasPeer(request.requester)), 'challenge_profile_denied');
        const token = await this.#ports.publisher.answerChallenge(request);
        this.open();
        return token;
    }
    async publicJwks() {
        this.open();
        const snapshot = await this.#ports.publisher.readPublic();
        return { keys: snapshot.keys.filter(key => key.state === 'active' || key.state === 'retiring').map(key => key.publicKey) };
    }
    /** No private key is returned. Clock confirmation can recover after a normal
     * reboot, but never resets a floor or overrides the OS-clock guard. */
    async ensureBusinessTime() {
        this.open();
        await this.#ports.publisher.readPublic();
        await this.#ownClient.getBusinessDirectory(this.issuer);
    }
    /** Local evidence only. Never infer fresh reachability or authorize a signature from this display. */
    async peerStatuses() {
        this.open();
        const local = await this.#ports.publisher.inspectLocal();
        const result = [];
        for (const id of this.peerIds())
            result.push(await this.peerStatus(id, local));
        return result;
    }
    async peerStatus(issuer, snapshot) {
        this.open();
        const stored = this.isManagedPeer(issuer) ? this.#ports.links.managed.read(issuer).value : null;
        const peer = stored?.pin ?? this.#peers.find(item => item.issuer === issuer);
        requirePqc(peer, 'runtime_peer_unknown');
        const local = snapshot ?? await this.#ports.publisher.inspectLocal();
        const received = stored?.floor ?? validateTrustFloor((await this.#ports.floors.read(issuer)).floor);
        requirePqc(received.issuer === issuer && received.anchorEpoch === peer.anchor.epoch, 'receiver_floor_pin_mismatch');
        const inbound = received.peers[this.issuer]?.policy ?? null;
        const outbound = stored ? 'pq_only' : local.snapshot.peers[issuer]?.policy ?? null;
        const selected = requiredSigningPurposes(this.#ports.serviceProfile).map(purpose => stored ? stored.signingKid : local.issuance?.[issuer]?.[purpose]);
        const state = stored?.retiredBy ? 'removed' : stored?.suspendedBy ? 'suspended' : memberState(local.membership, issuer);
        const ready = state === 'active' && local.reconciliation === 'serve' && inbound === 'pq_only' && outbound === 'pq_only'
            && received.revision !== '0' && selected.every(kid => typeof kid === 'string' && local.snapshot.keys.some(k => k.publicKey.kid === kid && k.state === 'active'));
        return { issuer, state, managed: !!stored, directoryVersion: received.version, origin: peer.origin, fingerprint: bootstrapFingerprint(peer.anchor), anchorEpoch: peer.anchor.epoch,
            inbound, outbound, ready, receivedRevision: received.revision, publishedRevision: received.version === 2 ? viewFor(local.snapshot, issuer).revision : local.snapshot.revision,
            signingKids: [...new Set(selected.filter((kid) => typeof kid === 'string'))] };
    }
    async keyStatus(operationId) {
        this.open();
        for (let attempt = 0; attempt < 2; attempt++) {
            const snapshot = await this.#ports.publisher.readPublic(), rotation = await this.rotationStatus(operationId);
            const current = await this.#ports.publisher.readPublic();
            if (directoryDigest(snapshot) !== directoryDigest(current))
                continue;
            return publicKeyManagementStatus({ profile: 'pq', issuer: snapshot.issuer, anchorEpoch: snapshot.anchorEpoch,
                revision: snapshot.revision, keys: snapshot.keys.map(key => ({ kid: key.publicKey.kid, alg: 'ML-DSA-65',
                    status: key.state, purposes: [...key.purposes] })), rotation });
        }
        throw new DirectoryUnavailable('key_status_changed');
    }
    async rotationStatus(operationId) {
        this.open();
        requirePqc(this.#ports.rotation, 'rotation_unavailable');
        return this.#ports.rotation.status(operationId);
    }
    /** Admin callers supply only an idempotency UUID. Scope comes from already
     * published server policy; an HTTP body cannot add peers or signing purposes. */
    async startRotation(operationId) {
        this.open();
        requirePqc(this.#ports.rotation, 'rotation_unavailable');
        const snapshot = await this.#ports.publisher.readPublic();
        const peers = Object.keys(snapshot.peers).filter(id => memberState(this.#membership, id) === 'active').sort();
        requirePqc(peers.length > 0 && peers.every(peer => this.hasPeer(peer)), 'rotation_peer_unavailable');
        const purposes = [...requiredSigningPurposes(this.#ports.serviceProfile)];
        requirePqc(!this.#upgrading, 'directory_upgrade_busy');
        return this.#manage(async () => {
            // A rolling deployment can leave only one direction on scoped replies.
            // Confirm a common ACK profile *before* reserving or staging a new key.
            // Replays must keep their existing plan, including any already saved ACK.
            const links = this.#ports.links, current = links ? await this.rotationStatus() : null;
            if (links && snapshot.keys.some(k => k.state === 'active') &&
                (!current || current.phase === 'complete' && current.operationId !== operationId)) {
                await Promise.all(peers.map(async (id) => {
                    if (snapshot.peers[id].policy !== 'pq_only')
                        return;
                    const old = validateTrustFloor((await this.#ports.floors.read(id)).floor);
                    if (old.peers[this.issuer]?.policy !== 'pq_only' || old.revision === '0')
                        return;
                    if (!links.has(id)) {
                        try {
                            await links.upgrade(id);
                        }
                        catch (error) {
                            // Only a still-persisted v1 selection can use a v1 ACK. A failed
                            // v2 read can never lower an already-persisted v2 floor.
                            if (this.operatorRequired() || links.has(id) ||
                                (await this.#ports.floors.read(id)).floor?.version !== 1)
                                throw error;
                        }
                    }
                    const proof = await this.performReadiness(id, 'active');
                    requirePqc(proof.version === (links.has(id) ? 2 : 1), 'readiness_profile_mismatch');
                }));
            }
            return this.#ports.rotation.start({ operationId, peers, purposes });
        });
    }
    async advanceRotation(expectedOperationId) {
        this.open();
        requirePqc(this.#ports.rotation, 'rotation_unavailable');
        return this.#ports.rotation.advance(expectedOperationId);
    }
    async signer(peer, purpose) {
        this.open();
        principal(peer);
        requirePqc(memberState(this.#membership, peer) === 'active', 'runtime_peer_inactive');
        await this.#ports.publisher.readPublic();
        if (purpose !== 'key-readiness') {
            await this.#ownClient.getBusinessDirectory(this.issuer);
            await this.#ensureBusiness(peer);
        }
        if (this.isManagedPeer(peer)) {
            const registry = this.#ports.links.managed;
            requirePqc(this.#ports.publisher.scopedSigner, 'managed_unavailable');
            return this.#ports.publisher.scopedSigner(peer, purpose, () => registry.active(peer).value.signingKid);
        }
        try {
            return await this.#ports.publisher.signer(peer, purpose);
        }
        catch (error) {
            if (!clockError(error) || purpose === 'key-readiness')
                throw error;
            this.#ports.publisher.invalidateDirectoryCache();
            await this.#ownClient.getBusinessDirectory(this.issuer);
            return this.#ports.publisher.signer(peer, purpose);
        }
    }
    async pair(issuer, peer, readiness = false) {
        if (issuer === this.issuer)
            await this.#ports.publisher.readPublic();
        requirePqc(memberState(this.#membership, peer) === 'active', 'runtime_peer_inactive');
        if (!readiness)
            await this.#ensureBusiness(issuer === this.issuer ? peer : issuer);
        if (issuer === this.issuer && this.isManagedPeer(peer))
            return this.#localView(peer);
        if (!readiness)
            this.#requireBusiness(issuer);
        const client = this.client(issuer);
        const value = readiness ? await client.getVerified(issuer) : await client.getBusinessDirectory(issuer);
        const floor = validateTrustFloor((await this.#ports.floors.read(issuer)).floor);
        requireFreshDirectory(value.lease, this.#ports.clock.read());
        requirePqc(floor.issuer === issuer && floor.anchorEpoch === value.snapshot.anchorEpoch
            && floor.revision === value.snapshot.revision && floor.contentDigest === value.contentDigest, 'trust_floor_not_current');
        const published = value.snapshot.peers[peer], retained = floor.peers[peer];
        requirePqc(published && retained, 'runtime_peer_policy_missing');
        requirePqc(readiness || value.snapshot.keys.length > 0, 'operational_keys_unavailable');
        return { value, floor, mode: strongerMode(published.policy, retained.policy) };
    }
    async verification(issuer, purpose, options = {}) {
        this.open();
        const peer = principal(options.peer ?? this.issuer);
        requirePqc(peer === this.issuer || issuer === this.issuer, 'runtime_verifier_peer_invalid');
        const channel = options.channel ?? this.#ports.channelForPurpose(purpose);
        const initial = await this.pair(issuer, peer, purpose === 'key-readiness');
        const accepted = algorithms(initial.mode, purpose === 'key-readiness');
        if (accepted.includes('EdDSA'))
            requirePqc(typeof options.legacyKeys === 'function', 'explicit_legacy_resolver_required');
        const resolved = new Map();
        const postchecked = new Set();
        const permission = async (header) => {
            this.open();
            const selected = headerIdentity(header);
            if (issuer === this.issuer)
                await this.#ports.publisher.readPublic();
            requirePqc(accepted.includes(selected.algorithm), 'signature_algorithm_denied');
            const context = { issuer, peer, purpose, operation: 'verify', channel, algorithm: selected.algorithm, kid: selected.kid };
            if (purpose !== 'key-readiness')
                this.#requireBusiness(issuer);
            if (issuer === this.issuer && this.isManagedPeer(peer)) {
                const own = await this.#localView(peer);
                const value = await signaturePermission(own.value, { read: async () => ({ generation: '0', floor: own.floor }),
                    compareAndSwap: async () => false }, context, this.#ports.clock);
                this.#requireBusiness(peer);
                return { selected, value };
            }
            const value = await this.client(issuer).permission(context);
            if (purpose !== 'key-readiness')
                this.#requireBusiness(issuer);
            return { selected, value };
        };
        const current = async (header) => {
            const { selected, value } = await permission(header), previous = resolved.get(selected.id);
            requirePqc(previous, 'signature_key_not_resolved');
            requirePqc(selected.algorithm !== 'ML-DSA-65' || value.key?.publicKey.pub === previous.publicKey, 'signature_key_changed');
            return metadata(value, selected.kid);
        };
        const policy = { algorithms: accepted,
            keys: async (header, flattened) => {
                const { selected, value } = await permission(header);
                if (selected.algorithm === 'EdDSA') {
                    requirePqc(options.legacyKeys, 'explicit_legacy_resolver_required');
                    const key = await options.legacyKeys(header, flattened);
                    resolved.set(selected.id, {});
                    return key;
                }
                requirePqc(value.key, 'operational_key_unavailable');
                const key = await importPublicKey(value.key.publicKey, 'operational');
                resolved.set(selected.id, { publicKey: value.key.publicKey.pub });
                return key;
            },
            assertCurrent: async (header) => { const value = await current(header); postchecked.add(value.algorithm + '\0' + value.kid); },
            metadataFor: async (header) => {
                const selected = headerIdentity(header);
                requirePqc(postchecked.has(selected.id), 'signature_not_postchecked');
                return current(header);
            },
            verifyArtifact: async (token, verifyOptions, validateClaims) => {
                this.open();
                requirePqc(typeof token === 'string' && Buffer.byteLength(token) <= 262_144
                    && typeof validateClaims === 'function', 'artifact_input_invalid');
                artifactType(purpose, channel, verifyOptions.typ);
                const audiences = Array.isArray(verifyOptions.audience) ? verifyOptions.audience : [verifyOptions.audience];
                requirePqc(audiences.length > 0 && audiences.length <= 8 && audiences.every(value => typeof value === 'string' && value.length > 0), 'artifact_audience_required');
                const header = decodeProtectedHeader(token);
                const { allowLegacyMissingTyp, ...provided } = verifyOptions;
                requirePqc(allowLegacyMissingTyp === undefined || allowLegacyMissingTyp === true && purpose === 'client-assertion', 'artifact_legacy_type_invalid');
                const options = { ...provided, issuer, algorithms: [...accepted],
                    currentDate: provided.currentDate ?? new Date(this.#ports.clock.read().wallTimeMs) };
                if (allowLegacyMissingTyp && header.alg === 'EdDSA' && header.typ === undefined)
                    delete options.typ;
                const result = await jwtVerify(token, policy.keys, options);
                const payload = frozenJson(result.payload), protectedHeader = frozenJson(result.protectedHeader);
                validateArtifactClaims(validateClaims, payload, protectedHeader);
                await policy.assertCurrent(protectedHeader);
                const evidence = await current(protectedHeader);
                this.open();
                // No awaits follow the final checks: metadata acquisition itself may
                // have crossed exp/nbf/maxAge or the domain's nonce/profile deadline.
                artifactTimes(payload, verifyOptions, Math.floor(this.#ports.clock.read().wallTimeMs / 1000));
                validateArtifactClaims(validateClaims, payload, protectedHeader);
                const artifact = Object.freeze({ payload, protectedHeader, metadata: Object.freeze({ ...evidence }),
                    tokenDigest: createHash('sha256').update(token).digest('hex') });
                verifiedArtifacts.add(artifact);
                return artifact;
            },
        };
        return Object.freeze(policy);
    }
    async verifyArtifact(issuer, purpose, token, options, validateClaims, resolution = {}) {
        return (await this.verification(issuer, purpose, resolution)).verifyArtifact(token, options, validateClaims);
    }
    async sessionPolicy(issuer) {
        const initial = await this.pair(issuer, this.issuer);
        const accepted = algorithms(initial.mode), revoked = Object.freeze([...initial.floor.revokedKids]);
        const { lease, snapshot } = initial.value;
        const sample = this.#ports.clock.read();
        requireFreshDirectory(lease, sample);
        return Object.freeze({ issuer, algorithms: accepted, revokedKids: revoked,
            metadata: Object.freeze({ revision: snapshot.revision, policy: initial.mode,
                directoryAgeMs: sample.monotonicMs - lease.sentAtMonotonicMs,
                leaseRemainingMs: lease.expiresAtMonotonicMs - sample.monotonicMs }),
            assertCurrent: async () => {
                const now = await this.pair(issuer, this.issuer);
                requirePqc(JSON.stringify(algorithms(now.mode)) === JSON.stringify(accepted)
                    && JSON.stringify(now.floor.revokedKids) === JSON.stringify(revoked), 'session_policy_changed');
            } });
    }
    async #readinessInputs(peer) {
        const links = this.#ports.links;
        const full = await this.#ports.publisher.readPublic();
        const scope = links?.has(peer);
        const snapshot = scope ? viewFor(full, peer) : full;
        const floor = scope ? advancePublisherFloor(null, snapshot) : this.#ports.publisherFloor.read().value;
        const selected = await this.signer(peer, 'key-readiness');
        requirePqc(selected.kind === 'pq' && selected.permission.digest === directoryDigest(this.isManagedPeer(peer) ? snapshot : full), 'readiness_signer_obsolete');
        return { snapshot, floor, selected };
    }
    async prepareReadiness(peer, phase) {
        this.open();
        requirePqc(this.hasPeer(peer), 'runtime_peer_unknown');
        const links = this.#ports.links;
        if (links && !links.has(peer)) {
            const saved = validateTrustFloor((await this.#ports.floors.read(peer)).floor);
            // A freshly provisioned PQ-only pair has no legacy history to preserve.
            if (saved.revision === '0' && saved.peers[this.issuer]?.policy === 'pq_only')
                await links.upgrade(peer);
        }
        const { snapshot, floor, selected } = await this.#readinessInputs(peer);
        const entry = snapshot.keys.find(key => key.publicKey.kid === selected.kid);
        requirePqc(entry, 'readiness_key_missing');
        const pending = await beginReadiness(snapshot, floor, { issuer: this.issuer, publicKey: entry.publicKey, key: selected.key }, peer, phase, this.serving, this.#readiness, this.#ports.clock);
        try {
            await selected.assertCurrent();
            return pending;
        }
        catch (error) {
            this.#readiness.cancel(pending.pending);
            throw error;
        }
    }
    async answerReadiness(token, admit) {
        this.open();
        requirePqc(typeof token === 'string' && Buffer.byteLength(token) <= MAX_READINESS_TOKEN_BYTES, 'readiness_token_invalid');
        let issuer;
        try {
            issuer = principal(decodeJwt(token).iss);
        }
        catch {
            throw new PqcValidationError('readiness_issuer_invalid');
        }
        requirePqc(this.hasPeer(issuer), 'runtime_peer_unknown');
        const version = decodeProtectedHeader(token).typ === readinessRequestType(2) ? 2 : 1;
        if (version === 2 && !this.#ports.links?.has(issuer)) {
            requirePqc(!this.#changing, 'rotation_busy');
            const rotation = this.#ports.rotation ? await this.rotationStatus() : null;
            const saved = validateTrustFloor((await this.#ports.floors.read(issuer)).floor);
            requirePqc(!rotation || rotation.phase === 'complete' || saved.revision === '0', 'rotation_busy');
            // A claimed version is insufficient. A signed reply under the independently
            // pinned root must pass and be persisted before using the new profile.
            requirePqc(this.#ports.links, 'runtime_scope_unavailable');
            await this.#ports.links.upgrade(issuer);
        }
        requirePqc((this.#ports.links?.has(issuer) ? 2 : 1) === version, 'readiness_profile_mismatch');
        const client = this.client(issuer);
        let directory = await client.getVerified(issuer);
        let request;
        try {
            request = await verifyReadinessRequest(token, { directory, floors: this.#ports.floors, clock: this.#ports.clock,
                expectedIssuer: issuer, expectedAudience: this.issuer, expectedRequester: directory.serving });
        }
        catch (error) {
            if (!(error instanceof PqcValidationError) || !['readiness_request_binding', 'readiness_instance_mismatch',
                'readiness_directory_instance_mismatch', 'trust_floor_not_current', 'operational_key_unavailable'].includes(error.code))
                throw error;
            directory = await client.refresh(issuer);
            request = await verifyReadinessRequest(token, { directory, floors: this.#ports.floors, clock: this.#ports.clock,
                expectedIssuer: issuer, expectedAudience: this.issuer, expectedRequester: directory.serving });
        }
        admit?.(request.issuer);
        const { snapshot, floor, selected } = await this.#readinessInputs(issuer);
        const entry = snapshot.keys.find(key => key.publicKey.kid === selected.kid);
        requirePqc(entry, 'readiness_key_missing');
        const reply = await signReadinessReply(request, snapshot, floor, { issuer: this.issuer, publicKey: entry.publicKey, key: selected.key }, this.serving);
        await selected.assertCurrent();
        return reply;
    }
    async completeReadiness(pending, token, options = {}) {
        this.open();
        requirePqc(pending.issuer === this.issuer && this.hasPeer(pending.peer), 'readiness_peer_invalid');
        const client = this.client(pending.peer);
        let directory = options.freshDirectory ? await client.refreshAfter(pending.peer, { bootId: pending.pending.bootId, monotonicMs: pending.pending.sentAtMonotonicMs }, options.signal) : await client.getVerified(pending.peer);
        const verify = () => verifyReadinessReply(token, { pending, challenges: this.#readiness, directory, floors: this.#ports.floors,
            clock: this.#ports.clock, expectedResponder: directory.serving });
        try {
            const proof = await verify();
            this.open();
            return proof;
        }
        catch (error) {
            if (!(error instanceof PqcValidationError) || !['readiness_reply_binding', 'readiness_instance_mismatch',
                'readiness_directory_instance_mismatch', 'trust_floor_not_current', 'operational_key_unavailable'].includes(error.code))
                throw error;
            directory = await client.refresh(pending.peer);
            const proof = await verify();
            this.open();
            return proof;
        }
    }
    /** A rotation ACK may legally be signed by a staged responder. Registration
     * instead requires that very signer to be active for every required purpose
     * in the authenticated snapshot to which the reply committed. */
    async assertPeerActivation(peer, proof, purposes) {
        requireFreshVerifiedReadinessProof(proof);
        requirePqc(proof.binding.issuer === this.issuer && proof.binding.peer === peer && proof.binding.phase === 'active'
            && this.hasPeer(peer) && purposes.length > 0, 'runtime_activation_binding');
        const { value } = await this.pair(peer, this.issuer, true);
        this.#ports.clock.assertBusinessTime(peer, value.lease);
        const snapshot = value.snapshot;
        const key = snapshot.keys.find(item => item.publicKey.kid === proof.responderKeyId);
        requirePqc(snapshot.revision === proof.binding.responderRevision && value.contentDigest === proof.binding.responderDigest
            && snapshot.anchorEpoch === proof.responderAnchorEpoch && snapshot.peers[this.issuer]?.policy === 'pq_only'
            && key?.state === 'active' && purposes.every(purpose => key.purposes.includes(purpose)), 'runtime_activation_incomplete');
    }
    async performReadiness(peer, phase, options = {}) {
        const pending = await this.prepareReadiness(peer, phase), pin = { origin: this.peerOrigin(peer) };
        this.open();
        const controller = new AbortController();
        this.#readinessControllers.add(controller);
        try {
            const transport = this.isManagedPeer(peer) ? this.#ports.links.transport(pin.origin) : this.#ports.transport;
            const response = await transport(pin.origin + READINESS_PATH, { method: 'POST', redirect: 'manual', credentials: 'omit',
                headers: { 'content-type': 'application/jose', accept: 'application/jose' }, body: pending.requestToken,
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
            this.open();
            if (response.status !== 200 || response.redirected || response.headers.get('cf-mitigated')
                || !/^application\/jose(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
                await response.body?.cancel().catch(() => { });
                throw new DirectoryUnavailable('readiness_http_unavailable');
            }
            const reader = response.body?.getReader();
            requirePqc(reader, 'readiness_body_missing');
            const chunks = [];
            let size = 0;
            try {
                for (;;) {
                    const part = await reader.read();
                    if (part.done)
                        break;
                    size += part.value.byteLength;
                    requirePqc(size <= MAX_READINESS_TOKEN_BYTES, 'readiness_response_limit');
                    chunks.push(part.value);
                }
                return await this.completeReadiness(pending, new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)), { ...options, signal: controller.signal });
            }
            finally {
                await reader.cancel().catch(() => { });
                reader.releaseLock();
            }
        }
        catch (error) {
            this.#readiness.cancel(pending.pending);
            throw error;
        }
        finally {
            this.#readinessControllers.delete(controller);
        }
    }
    close() {
        if (this.#closing)
            return this.#closing;
        this.#closed = true;
        this.#closing = Promise.resolve().then(async () => {
            const settleRotation = this.#ports.rotation?.close();
            for (const controller of this.#readinessControllers)
                controller.abort();
            // Even failed client cleanup must not skip an in-flight mutation's actual
            // settlement. Only then may the owned sealing-key copy be cleared.
            const settled = await Promise.allSettled([this.#peerClient.close(), this.#ownClient.close(), settleRotation]);
            await this.#ports.links?.close();
            this.#ports.publisher.invalidateDirectoryCache();
            await this.#ports.dispose?.();
            if (settled.some(result => result.status === 'rejected'))
                throw new DirectoryUnavailable('runtime_close_unavailable');
        });
        return this.#closing;
    }
}
export function runtimeStatePaths(directory, issuer) {
    requirePqc(path.isAbsolute(directory) && path.normalize(directory) === directory, 'runtime_state_path_invalid');
    return { purpose: path.join(directory, 'purpose.bin'), publisher: path.join(directory, 'publisher-floor.json'),
        clock: path.join(directory, 'clock-floor.json'),
        rotation: path.join(directory, 'rotation.bin'),
        receiver: (peer) => path.join(directory, 'receiver-' + createHash('sha256').update(principal(peer)).digest('hex') + '.json'),
        issuer: principal(issuer) };
}
/** Local initialization only. Missing declared state is never interpreted as
 * permission to provision or to return an implicit legacy runtime. */
export async function openPqRuntime(options) {
    assertHostTimeReady(options.hostTimeReadyFile ?? configuredHostTimeReadyPath());
    const inUsePurposes = requiredSigningPurposes(options.serviceProfile);
    const config = loadRuntimeTrustConfig(options.paths.file);
    requirePqc(config.issuer === options.expectedIssuer && config.privateSealing === options.privateSealing.mode, 'runtime_identity_or_sealing_mismatch');
    const paths = runtimeStatePaths(options.paths.stateDirectory, config.issuer);
    const sealing = options.privateSealing.mode === 'aes-256-gcm'
        ? { mode: 'aes-256-gcm', key: Uint8Array.from(options.privateSealing.key) } : { mode: 'os-protected' };
    const publisherFloor = new DurableState(paths.publisher, { issuer: config.issuer, storeId: config.storeId, kind: 'publisher-floor' }, validateTrustFloor);
    const clock = createLinuxClockGuard(paths.clock, config.issuer, config.storeId);
    const receivers = new Map(config.peers.map(peer => [peer.issuer,
        new DurableState(paths.receiver(peer.issuer), { issuer: peer.issuer, storeId: config.storeId, kind: 'receiver-floor' }, validateTrustFloor)]));
    const managed = options.serviceProfile === 'sso' && sealing.mode === 'aes-256-gcm'
        ? new ManagedPeers(options.paths.stateDirectory, config, sealing.key) : undefined;
    const floors = {
        read: async (issuer) => {
            if (issuer === config.issuer) {
                const row = publisherFloor.read();
                return { generation: row.generation, floor: row.value };
            }
            if (managed?.has(issuer)) {
                const row = managed.read(issuer);
                return { generation: row.generation, floor: row.value.floor };
            }
            const store = receivers.get(issuer);
            requirePqc(store, 'runtime_peer_unknown');
            const row = store.read();
            return { generation: row.generation, floor: row.value };
        },
        compareAndSwap: async (issuer, generation, next) => {
            requirePqc(issuer !== config.issuer, 'publisher_floor_read_only_adapter');
            if (managed?.has(issuer))
                return managed.advanceFloor(issuer, generation, next);
            const store = receivers.get(issuer);
            requirePqc(store, 'runtime_peer_unknown');
            const current = store.read();
            if (current.generation !== generation)
                return false;
            requirePqc(next.version >= current.value.version, 'directory_profile_rollback');
            if (next.version !== current.value.version) {
                // Preserve the original floor before committing an irreversible receive
                // profile upgrade. No automatic reader ever falls back to this checkpoint.
                const raw = readStateFile(store.file);
                try {
                    if (raw.digest !== current.digest)
                        return false;
                    await compareAndSwapStateFile(store.file + '.v1-' + current.digest, null, raw.bytes);
                }
                finally {
                    raw.bytes.fill(0);
                }
            }
            return store.compareAndSwap(generation, next);
        },
    };
    try {
        const serving = actualServingInstance(options.build);
        const publisher = new LocalPublisher({ file: paths.purpose, binding: { issuer: config.issuer, storeId: config.storeId, sealing },
            anchorPin: { storeId: config.storeId, anchor: config.ownAnchor }, publisherFloor, clock, serving,
            channelForPurpose: options.channelForPurpose, inUsePurposes: () => inUsePurposes });
        const confirmClock = async (_issuer, value) => {
            try {
                await clock.confirmPeerTime(value.lease.publisherTimeSeconds, value.lease.sentAtMonotonicMs, value.lease.bootId);
                return 'confirmed';
            }
            catch (error) {
                if (clockError(error))
                    return 'uncertain';
                throw error;
            }
        };
        const links = new ScopedLinks({ config, clock, publisher, confirmClock, transport: options.transport, floors,
            ...(managed ? { managed } : {}), ...(options.registration ? { registration: options.registration } : {}) });
        let runtime;
        const rotation = new RotationDriver({ publisher, prepared: new PreparedRotationStore(paths.rotation, { issuer: config.issuer, storeId: config.storeId, sealing }),
            managedBarrier: (kid, phase) => runtime.advanceManaged(kid, phase),
            performReadiness: (peer, phase, options) => runtime.performReadiness(peer, phase, options), confirmBusinessTime: () => runtime.ensureBusinessTime() });
        runtime = new PqRuntime({ serviceProfile: options.serviceProfile, config, origin: options.origin, serving, publisher, publisherFloor, floors, clock, rotation,
            transport: options.transport, channelForPurpose: options.channelForPurpose,
            ...(options.authorizeManagedBusiness ? { authorizeManagedBusiness: options.authorizeManagedBusiness } : {}),
            confirmClock, links, dispose: () => { if (sealing.mode === 'aes-256-gcm')
                sealing.key.fill(0); } });
        await runtime.initializeLocal();
        return runtime;
    }
    catch (error) {
        if (sealing.mode === 'aes-256-gcm')
            sealing.key.fill(0);
        throw error;
    }
}
