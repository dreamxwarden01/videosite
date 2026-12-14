import { MAX_SIGNED_CHALLENGE_BYTES } from '../pqc/schema.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { configuredTrustPaths, loadRuntimeTrustConfig } from '../pqc/runtimeConfig.js';
import { openPqRuntime } from '../pqc/runtime.js';
import { readMigrationAdmission } from '../pqc/migrationAdmission.js';
import { stopStateWriters } from '../pqc/stateFile.js';
import { requiredSigningPurposes } from '../pqc/serviceProfile.js';
import { need, hash } from './attestation.js';
/** Configured HTTPS transport, fixed pinned origins/routes and no cache/DB writes. */
export function operatorTransport(origins, cert, key, mtls = true) {
    need(mtls === true || (mtls === false && cert === undefined && key === undefined), 'policy_unavailable');
    const ownedCert = mtls ? Buffer.from(cert) : undefined, ownedKey = mtls ? Buffer.from(key) : undefined;
    try {
        const leaf = mtls ? new X509Certificate(ownedCert) : null;
        if (mtls) need(leaf.checkPrivateKey(createPrivateKey(ownedKey)), 'policy_unavailable');
        const routes = new Map();
        for (const origin of origins) {
            need(new URL(origin).origin === origin && origin.startsWith('https://'), 'invalid_request');
            for (const [path, type] of [['/pq-directory/v1/challenge', 'application/json'], ['/pq-directory/v1/readiness', 'application/jose'], ['/backchannel/access-state/v2', 'application/jwt']])
                routes.set(origin + path, type);
        }
        const dispatcher = new Agent({ connections: 3, headersTimeout: 5000, bodyTimeout: 5000, maxResponseSize: 262144, connect: { ...(mtls ? { cert: ownedCert, key: ownedKey } : {}), minVersion: 'TLSv1.2', rejectUnauthorized: true, timeout: 5000 } });
        return { async request(url, init) {
                need(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' && (!mtls || (Date.now() >= Date.parse(leaf.validFrom) && Date.now() < Date.parse(leaf.validTo))), 'policy_unavailable');
                const type = routes.get(url), headers = new Headers(init.headers);
                // Scoped peers sign their nonce challenge on the same ingress path.
                const signedChallenge = type === 'application/json' && url.endsWith('/pq-directory/v1/challenge') &&
                    headers.get('content-type') === 'application/jose';
                need(type && init.method === 'POST' && (headers.get('content-type') === type || signedChallenge) &&
                    typeof init.body === 'string' && Buffer.byteLength(init.body) <= (signedChallenge ? MAX_SIGNED_CHALLENGE_BYTES : 262144), 'invalid_request');
                for (const [name] of headers)
                    need(['content-type', 'accept'].includes(name), 'invalid_request');
                return await undiciFetch(url, { method: 'POST', body: init.body, headers: Object.fromEntries(headers), redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.any([AbortSignal.timeout(10000), ...(init.signal ? [init.signal] : [])]), dispatcher });
            }, async close() { try {
                await dispatcher.close();
            }
            finally {
                ownedCert?.fill(0);
                ownedKey?.fill(0);
            } } };
    }
    catch (error) {
        ownedCert?.fill(0);
        ownedKey?.fill(0);
        throw error;
    }
}
export async function operatorRuntime(service, init, key, transport, identity, env = process.env) {
    const expected = init.participant, paths = configuredTrustPaths(env);
    need(paths && env.PQC_REQUIRED === '1' && env.PQC_MIGRATION_OPERATION === init.operationId, 'invalid_request');
    need(expected.issuer === identity.issuer && expected.origin === identity.origin && expected.build === env.PQC_BUILD_ID && expected.uid === process.getuid?.(), 'scope_mismatch');
    const pins = loadRuntimeTrustConfig(paths.file);
    need(pins.issuer === expected.issuer && pins.storeId === expected.storeId && pins.privateSealing === 'aes-256-gcm' && hash(pins.peers.map(p => p.issuer).sort()) === hash([...expected.peerIssuers].sort()), 'scope_mismatch');
    need(hash(Object.fromEntries(pins.peers.map(peer => [peer.issuer, peer.origin]))) === hash(expected.peerOrigins), 'scope_mismatch');
    const checkGate = () => need(readMigrationAdmission(env.PQC_MIGRATION_FILE ?? '/pq-migration/admission.json', init.operationId).phase === 'attest', 'policy_unavailable');
    checkGate();
    const runtime = await openPqRuntime({ serviceProfile: service, paths: paths, expectedIssuer: expected.issuer, origin: expected.origin, build: expected.build, privateSealing: { mode: 'aes-256-gcm', key }, transport,
        channelForPurpose: purpose => purpose === 'key-readiness' ? 'readiness' : ['event-envelope', 'event-receipt', 'access-state-query', 'access-state-reply'].includes(purpose) ? 'backchannel-v2' : 'oidc' });
    try {
        need(hash(runtime.serving) === hash(expected.serving) && runtime.trustConfigDigest === hash(pins), 'scope_mismatch');
        const current = async () => { checkGate(); await runtime.initializeLocal(); for (const peer of pins.peers)
            for (const purpose of requiredSigningPurposes(service)) {
                const signer = await runtime.signer(peer.issuer, purpose);
                need(signer.kind === 'pq' && signer.permission.mode === 'pq_only', 'policy_unavailable');
                await signer.assertCurrent();
            } checkGate(); };
        await current();
        return { runtime, assertLive: current, async close() { try {
                await runtime.close();
            }
            finally {
                await stopStateWriters();
            } } };
    }
    catch (error) {
        await runtime.close().catch(() => { });
        await stopStateWriters().catch(() => { });
        throw error;
    }
}
