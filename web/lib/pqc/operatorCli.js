import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { CompactSign, compactVerify } from 'jose';
import { canonicalJson, canonicalDigest } from './canonical.js';
import { InitialProvisioner } from './provisioning.js';
import { configuredTrustPaths, loadRuntimeTrustConfig } from './runtimeConfig.js';
import { openPqRuntime, runtimeStatePaths } from './runtime.js';
import { LocalPublisher } from './localPublisher.js';
import { DurableState } from './durableState.js';
import { createLinuxClockGuard, sampleLinuxClock } from './linuxClock.js';
import { validateTrustFloor } from './policy.js';
import { servingInstance } from './servingInstance.js';
import { requiredSigningPurposes } from './serviceProfile.js';
import { principal, counter, digest, members } from './schema.js';
import { assertHostTimeReady, configuredHostTimeReadyPath } from './hostTimeReady.js';
import { compareAndSwapStateFile, readStateFile, stateDirectory, stopStateWriters, stateIoFaulted } from './stateFile.js';
import { bootstrapFingerprint } from './bootstrap.js';
import { requireFreshVerifiedReadinessProof } from './readiness.js';
import { requirePqc } from './errors.js';
export const OPERATOR_MAX_INPUT_BYTES = 32 * 1024;
export const OPERATOR_MAX_OUTPUT_BYTES = 64 * 1024;
export const OPERATOR_COMMANDS = ['provision-prepare', 'provision-inspect', 'provision-publish', 'rotation-start', 'rotation-advance', 'rotation-status', 'policy-inspect', 'policy-raise', 'local-status', 'canary'];
const uuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
function origin(value) { requirePqc(typeof value === 'string' && value.length <= 500, 'operator_input_invalid'); const parsed = new URL(value); requirePqc(parsed.protocol === 'https:' && parsed.origin === value && !parsed.username && !parsed.password && !parsed.search && !parsed.hash, 'operator_input_invalid'); return value; }
const channel = (purpose) => purpose === 'key-readiness' ? 'readiness' : ['oidc-id-token', 'oidc-access-token', 'client-assertion', 'verdict', 'key-control'].includes(purpose) ? 'oidc' : 'backchannel-v2';
function initial(value) {
    const strict = !!value && typeof value === 'object' && 'pqOnly' in value && value.pqOnly === true;
    members(value, ['issuer', 'storeId', 'origin', 'peers', ...(strict ? ['pqOnly'] : [])], 'operator_input_invalid');
    requirePqc(uuid(value.storeId) && Array.isArray(value.peers) && value.peers.length > 0 && value.peers.length <= 8, 'operator_input_invalid');
    const issuer = principal(value.issuer), peers = value.peers.map(peer => { members(peer, ['issuer', 'origin'], 'operator_input_invalid'); return { issuer: principal(peer.issuer), origin: origin(peer.origin) }; }).sort((a, b) => a.issuer < b.issuer ? -1 : a.issuer > b.issuer ? 1 : 0);
    requirePqc(new Set(peers.map(peer => peer.issuer)).size === peers.length && !peers.some(peer => peer.issuer === issuer), 'operator_input_invalid');
    return { issuer, storeId: value.storeId, origin: origin(value.origin), peers, ...(strict ? { pqOnly: true } : {}) };
}
export function parseOperatorRequest(text, service) {
    requirePqc(typeof text === 'string' && Buffer.byteLength(text) <= OPERATOR_MAX_INPUT_BYTES, 'operator_input_invalid');
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch {
        throw Error('operator_input_invalid');
    }
    requirePqc(canonicalJson(raw) === text || canonicalJson(raw) + '\n' === text, 'operator_noncanonical_input');
    const value = raw;
    requirePqc(value && value.version === 1 && value.service === service && uuid(value.operationId) && OPERATOR_COMMANDS.includes(value.command), 'operator_input_invalid');
    const command = value.command, extra = command === 'provision-prepare' ? ['initial'] : command === 'provision-publish' ? ['bootstrapAssurance'] : command === 'policy-raise' ? ['peer', 'expectedGeneration', 'expectedDigest', 'businessQuiesced'] : [];
    if (command === 'provision-publish' && Object.hasOwn(value, 'expectedPinsDigest'))
        extra.push('expectedPinsDigest');
    members(value, ['version', 'operationId', 'command', 'service', ...extra], 'operator_input_invalid');
    const result = { version: 1, operationId: value.operationId, command, service };
    if (command === 'provision-prepare')
        result.initial = initial(value.initial);
    if (command === 'provision-publish') {
        requirePqc(value.bootstrapAssurance === 'classical-integrity-at-bootstrap', 'operator_bootstrap_assurance');
        result.bootstrapAssurance = value.bootstrapAssurance;
        if (Object.hasOwn(value, 'expectedPinsDigest')) {
            requirePqc(typeof value.expectedPinsDigest === 'string' && /^[a-f0-9]{64}$/.test(value.expectedPinsDigest), 'operator_input_invalid');
            result.expectedPinsDigest = value.expectedPinsDigest;
        }
    }
    if (command === 'policy-raise') {
        requirePqc(value.businessQuiesced === true, 'operator_quiescence_required');
        result.peer = principal(value.peer);
        result.expectedGeneration = counter(value.expectedGeneration, true);
        result.expectedDigest = digest(value.expectedDigest);
        result.businessQuiesced = true;
    }
    return result;
}
export function operatorPaths(env) { const paths = configuredTrustPaths(env); requirePqc(paths && env.PQC_REQUIRED === '1', 'operator_required_profile'); return { paths, hostTimeReadyFile: configuredHostTimeReadyPath(env) }; }
function optional(file) { stateDirectory(file); try {
    fs.lstatSync(file);
}
catch (error) {
    if (error.code === 'ENOENT')
        return null;
    throw error;
} return readStateFile(file); }
function mutationId(operationId, service, peer) {
    const bytes = createHash('sha256').update(canonicalJson({ purpose: 'operator-policy-raise/v1', operationId, service, peer })).digest().subarray(0, 16);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = bytes.toString('hex');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
async function initialRecord(request, app) {
    const file = path.join(app.paths.stateDirectory, 'operator-initial-request.json'), record = optional(file);
    if (record) {
        try {
            const text = new TextDecoder('utf8', { fatal: true }).decode(record.bytes), value = JSON.parse(text);
            members(value, ['version', 'service', 'operationId', 'planDigest', 'request'], 'operator_initial_record_invalid');
            requirePqc(canonicalJson(value) === text && value.version === 1 && value.service === app.service && value.operationId === request.operationId, 'operator_operation_mismatch');
            requirePqc(value.request.operationId === request.operationId && value.request.sealingMode === app.sealing.mode, 'operator_initial_record_invalid');
            const saved = initial({ ...(Object.hasOwn(value.request, 'pqOnly') ? { pqOnly: value.request.pqOnly } : {}), issuer: value.request.issuer, storeId: value.request.storeId, origin: value.request.origin, peers: value.request.peers });
            requirePqc(!app.requirePqOnly || saved.pqOnly === true, 'operator_pq_only_required');
            requirePqc(value.planDigest === canonicalDigest(saved) && (!request.initial || canonicalDigest(request.initial) === value.planDigest), 'operator_operation_mismatch');
            requirePqc(saved.origin === app.origin && (!app.expectedIssuer || saved.issuer === app.expectedIssuer), 'operator_identity_mismatch');
            return value.request;
        }
        finally {
            record.bytes.fill(0);
        }
    }
    requirePqc(request.command === 'provision-prepare' && request.initial, 'operator_initial_record_missing');
    const plan = request.initial;
    requirePqc(!app.requirePqOnly || plan.pqOnly === true, 'operator_pq_only_required');
    requirePqc(plan.origin === app.origin && (!app.expectedIssuer || plan.issuer === app.expectedIssuer), 'operator_identity_mismatch');
    const value = { version: 1, service: app.service, operationId: request.operationId, planDigest: canonicalDigest(plan), request: { version: 1, ...plan, operationId: request.operationId, sealingMode: app.sealing.mode, clockBaseline: sampleLinuxClock() } };
    const bytes = Buffer.from(canonicalJson(value));
    try {
        await compareAndSwapStateFile(file, null, bytes);
    }
    finally {
        bytes.fill(0);
    }
    return value.request;
}
export function operatorPublisher(app, pins) {
    const paths = runtimeStatePaths(app.paths.stateDirectory, pins.issuer), clock = createLinuxClockGuard(paths.clock, pins.issuer, pins.storeId);
    const value = new LocalPublisher({ file: paths.purpose, binding: { issuer: pins.issuer, storeId: pins.storeId, sealing: app.sealing }, anchorPin: { storeId: pins.storeId, anchor: pins.ownAnchor },
        publisherFloor: new DurableState(paths.publisher, { issuer: pins.issuer, storeId: pins.storeId, kind: 'publisher-floor' }, validateTrustFloor), clock, serving: servingInstance(app.build), channelForPurpose: channel, inUsePurposes: () => requiredSigningPurposes(app.service) });
    return { value, clock };
}
const operatorTrustErrors = new Set([
    'trust_required_invalid', 'trust_config_unavailable', 'trust_config_invalid', 'trust_config_path',
    'trust_config_permissions', 'trust_config_changed', 'trust_config_shape', 'trust_config_identity',
    'trust_config_peers', 'trust_peer_shape', 'trust_peer_identity', 'trust_peer_duplicate',
    'trust_origin_invalid', 'trust_sealing_invalid', 'trust_bootstrap_assurance',
]);
export function safeOperatorError(error) {
    const value = error, code = typeof value?.code === 'string' ? value.code : typeof value?.message === 'string' ? value.message : '';
    if (operatorTrustErrors.has(code))
        return code;
    return /^(operator_[a-z_]+|state_(?:io_fault|unavailable|conflict|invalid)|host_time_[a-z_]+|publisher_[a-z_]+|rotation_[a-z_]+|provision_[a-z_]+|time_uncertain)$/.test(code) && code.length <= 100 ? code : 'operator_unavailable';
}
export async function executeOperator(request, app) {
    const mutating = ['provision-prepare', 'provision-publish', 'rotation-start', 'rotation-advance', 'policy-raise'].includes(request.command);
    let runtime, failed = false;
    try {
        request = parseOperatorRequest(canonicalJson(request), app.service);
        // A request-scoped digest cannot reopen an installation with a stored seal.
        const provisioning = request.command.startsWith('provision-');
        if (provisioning)
            requirePqc(app.expectedTrustConfigDigest === undefined, 'operator_already_sealed');
        if (mutating || request.command === 'canary')
            assertHostTimeReady(app.hostTimeReadyFile);
        if (provisioning) {
            const saved = await initialRecord(request, app), tool = new InitialProvisioner({ directory: app.paths.stateDirectory, sealing: app.sealing });
            try {
                if (request.command === 'provision-prepare')
                    return await tool.prepareInitial(saved);
                if (request.command === 'provision-inspect')
                    return await tool.inspectInitial(saved);
                return await tool.publishInitial(saved, app.paths.file, request.bootstrapAssurance, request.expectedPinsDigest);
            }
            finally {
                tool.close();
            }
        }
        const pins = loadRuntimeTrustConfig(app.paths.file);
        requirePqc(pins.privateSealing === app.sealing.mode && (!app.expectedIssuer || pins.issuer === app.expectedIssuer), 'operator_identity_mismatch');
        if (app.expectedTrustConfigDigest !== undefined)
            requirePqc(canonicalDigest(pins) === app.expectedTrustConfigDigest, 'operator_pin_change');
        const local = operatorPublisher(app, pins);
        if (request.command === 'policy-inspect' || request.command === 'local-status') {
            const view = await local.value.inspectLocal();
            let timeReady = true;
            try {
                assertHostTimeReady(app.hostTimeReadyFile);
            }
            catch {
                timeReady = false;
            }
            return { issuer: pins.issuer, generation: view.generation, digest: view.digest, revision: view.snapshot.revision, anchorEpoch: view.snapshot.anchorEpoch, publicFingerprint: bootstrapFingerprint(pins.ownAnchor), pinsDigest: canonicalDigest(pins),
                keys: view.snapshot.keys.map(key => ({ kid: key.publicKey.kid, state: key.state, purposes: key.purposes })), peers: Object.entries(view.snapshot.peers).map(([issuer, value]) => ({ issuer, policy: value.policy })), requiredPurposes: [...requiredSigningPurposes(app.service)], reconciliation: view.reconciliation, timeReady, operatorRequired: stateIoFaulted() };
        }
        runtime = await openPqRuntime({ ...(app.registration ? { registration: app.registration } : {}), serviceProfile: app.service, paths: app.paths, expectedIssuer: pins.issuer, origin: app.origin, build: app.build, privateSealing: app.sealing, transport: app.transport, channelForPurpose: channel, hostTimeReadyFile: app.hostTimeReadyFile });
        requirePqc(runtime.trustConfigDigest === canonicalDigest(pins), 'operator_pin_change');
        if (request.command === 'rotation-start')
            return await runtime.startRotation(request.operationId);
        if (request.command === 'rotation-status')
            return await runtime.rotationStatus(request.operationId);
        if (request.command === 'rotation-advance')
            return await runtime.advanceRotation(request.operationId);
        if (request.command === 'policy-raise') {
            app.assertQuiesced(request.operationId);
            requirePqc(pins.peers.some(peer => peer.issuer === request.peer), 'operator_peer_unknown');
            await runtime.ensureBusinessTime();
            app.assertQuiesced(request.operationId);
            const raised = await local.value.raisePolicy({ operationId: mutationId(request.operationId, app.service, request.peer), expectedGeneration: request.expectedGeneration, expectedDigest: request.expectedDigest, peer: request.peer, policy: 'pq_only', inUsePurposes: requiredSigningPurposes(app.service) });
            return { outcome: raised.outcome, generation: raised.generation, digest: raised.digest, revision: raised.snapshot.revision, peer: request.peer, policy: 'pq_only' };
        }
        if (request.command === 'canary') {
            const before = await local.value.inspectLocal(), result = await runOperatorCanary(runtime, pins, request.operationId, app.service), after = await local.value.inspectLocal();
            requirePqc(before.generation === after.generation && before.digest === after.digest, 'operator_canary_changed');
            return result;
        }
        throw Error('operator_command_invalid');
    }
    catch (error) {
        failed = true;
        throw error;
    }
    finally {
        let cleanupFailed = false;
        for (const close of [() => runtime?.close(), () => stopStateWriters(), () => app.close()])
            try {
                await close();
            }
            catch {
                cleanupFailed = true;
            }
        if (cleanupFailed && !failed)
            throw Error(stateIoFaulted() ? 'state_io_fault' : 'operator_cleanup_failed');
    }
}
const artifactTypes = { 'oidc-id-token': 'JWT', 'oidc-access-token': 'at+jwt', 'client-assertion': 'client-assertion+jwt', 'event-envelope': 'events-v2+jwt', 'event-receipt': 'events-receipt+jwt', 'access-state-query': 'backchannel-query-v2+jwt', 'access-state-reply': 'backchannel-state-v2+jwt', verdict: 'verdict+jwt', 'key-control': 'key-control-request-v1+jwt' };
/** Fixed synthetic payloads only. The sample port is for isolated clock tests;
 * the CLI always uses the real Linux boot/wall sample. */
export async function runOperatorCanary(runtime, pins, operationId, service, sample = sampleLinuxClock) {
    const rotation = await runtime.rotationStatus();
    requirePqc(rotation?.operationId === operationId && rotation.phase === 'complete', 'operator_rotation_incomplete');
    const results = [];
    const roster = [...pins.peers.map(p => p.issuer), ...runtime.peerIds().filter(id => runtime.isManagedPeer(id))];
    for (const id of roster) {
        const peer = { issuer: id };
        if (!runtime.hasPeer(id))
            continue;
        if (runtime.isManagedPeer(id)) {
            const status = await runtime.peerStatus(id);
            if (status.state !== 'active' || status.signingKids.length === 0)
                continue;
            requirePqc(status.ready, 'operator_issuance_not_pq');
        }
        const proof = await runtime.performReadiness(peer.issuer, 'active', { freshDirectory: true });
        requireFreshVerifiedReadinessProof(proof);
        const seen = new Set();
        let legacyDenied = 0;
        for (const purpose of requiredSigningPurposes(service)) {
            const selected = await runtime.signer(peer.issuer, purpose);
            requirePqc(selected.kind === 'pq', 'operator_issuance_not_pq');
            requirePqc(selected.permission.mode === 'pq_only', 'operator_policy_not_pq_only');
            requirePqc(selected.kid === proof.binding.kid && proof.requester.build === runtime.serving.build && proof.requester.instance === runtime.serving.instance, 'operator_canary_binding');
            const payload = Buffer.from(canonicalJson({ version: 1, kind: 'operator-canary', operationId, issuer: runtime.issuer, peer: peer.issuer, purpose }));
            const token = await new CompactSign(payload).setProtectedHeader({ alg: 'ML-DSA-65', kid: selected.kid, typ: 'pq-operator-canary+jws' }).sign(selected.key);
            await selected.assertCurrent();
            let legacyReads = 0;
            const policy = await runtime.verification(runtime.issuer, purpose, { peer: peer.issuer, legacyKeys: async () => { legacyReads++; throw Error('operator_legacy_resolver_used'); } });
            const checked = await compactVerify(token, policy.keys, { algorithms: [...policy.algorithms] });
            await policy.assertCurrent(checked.protectedHeader);
            requirePqc(checked.protectedHeader.typ === 'pq-operator-canary+jws' && Buffer.from(checked.payload).equals(payload), 'operator_canary_invalid');
            if (selected.permission.mode === 'pq_only') {
                const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid: 'synthetic', typ: artifactTypes[purpose] })).toString('base64url');
                const denied = header + '.' + Buffer.from('{}').toString('base64url') + '.' + Buffer.alloc(64).toString('base64url');
                let rejected = false;
                try {
                    await compactVerify(denied, policy.keys, { algorithms: [...policy.algorithms] });
                }
                catch (error) {
                    rejected = error.code === 'ERR_JOSE_ALG_NOT_ALLOWED';
                }
                requirePqc(rejected && legacyReads === 0, 'operator_legacy_not_denied');
                legacyDenied++;
            }
            seen.add(selected.kid);
        }
        const now = sample();
        requirePqc(now.bootId === proof.verifiedBootId && now.monotonicMs - proof.verifiedMonotonicMs >= 0 && now.monotonicMs - proof.verifiedMonotonicMs <= 30000, 'operator_canary_stale');
        results.push({ peer: peer.issuer, policy: 'pq_only', purposes: requiredSigningPurposes(service).length, kids: [...seen], legacyAlgorithmsRejected: legacyDenied, servingVerified: true });
    }
    requirePqc(results.length > 0, 'operator_empty_scope');
    return { status: 'verified', rotationOperationId: rotation.operationId, peers: results, serving: { ...runtime.serving } };
}
