import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from './canonical.js';
const DEFAULT_FILE = '/pq-migration/admission.json';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const BASE = new Set(['GET /healthz', 'GET /readyz', 'POST /pq-directory/v1/challenge', 'POST /pq-directory/v1/readiness', 'GET /pq-directory/v1/jwks', 'GET /pq-directory/v2/jwks']);
const DRAIN = { sso: ['GET /jwks', 'POST /backchannel/events', 'GET /backchannel/access-state', 'POST /backchannel/access-state/v2'], account: ['GET /.well-known/jwks.json', 'POST /backchannel/events'], videosite: ['GET /.well-known/jwks.json', 'POST /backchannel/events'], dreamproxy: ['GET /api/sso/jwks', 'POST /api/sso/events'] };
function need(value) { if (!value)
    throw Error('migration_admission_unavailable'); }
export function validateMigrationAdmission(value, operationId) {
    need(value && typeof value === 'object' && !Array.isArray(value));
    const row = value;
    need(UUID.test(operationId) && row.version === 1 && row.operationId === operationId && ['drain', 'attest', 'failed', 'released'].includes(row.phase));
    need(Object.keys(row).sort().join(',') === (row.phase === 'released' ? 'operationId,phase,release,version' : 'operationId,phase,version'));
    if (row.phase === 'released') {
        const r = row.release;
        need(r && typeof r === 'object' && Object.keys(r).sort().join(',') === 'complete,hasFailure,operationId,receiptDigest');
        need(r.operationId === operationId && r.complete === true && r.hasFailure === false && /^[a-f0-9]{64}$/.test(r.receiptDigest));
    }
    return JSON.parse(canonicalJson(row));
}
export function readMigrationAdmission(file, operationId) {
    need(path.isAbsolute(file) && path.normalize(file) === file);
    const parent = path.dirname(file);
    const validFile = (value) => value.isFile() && value.uid === 0 && !(value.mode & 0o222) && value.size > 0 && value.size <= 8192;
    const same = (a, b) => ['dev', 'ino', 'size', 'uid', 'gid', 'mode', 'nlink', 'mtimeMs', 'ctimeMs'].every(key => a[key] === b[key]);
    for (let attempt = 0; attempt < 2; attempt++) {
        const dir = fs.lstatSync(parent);
        need(dir.isDirectory() && !dir.isSymbolicLink() && dir.uid === 0 && !(dir.mode & 0o022) && fs.realpathSync(parent) === parent);
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
            const before = fs.fstatSync(fd);
            need(validFile(before) && (before.nlink === 1 || before.nlink === 0));
            const raw = Buffer.alloc(before.size + 1);
            let used = 0;
            while (used < raw.length) {
                const size = fs.readSync(fd, raw, used, raw.length - used, null);
                if (!size)
                    break;
                used += size;
            }
            const after = fs.fstatSync(fd), named = fs.lstatSync(file), parentAfter = fs.lstatSync(parent);
            need(parentAfter.isDirectory() && !parentAfter.isSymbolicLink() && parentAfter.dev === dir.dev && parentAfter.ino === dir.ino && parentAfter.uid === dir.uid && parentAfter.gid === dir.gid && parentAfter.mode === dir.mode && fs.realpathSync(parent) === parent);
            need(validFile(named) && named.nlink === 1);
            if (named.ino !== before.ino || named.dev !== before.dev) {
                // Root publishes phases by atomic rename. Discard the old descriptor and
                // validate the replacement from scratch once; never accept mixed snapshots.
                need(attempt === 0);
                continue;
            }
            need(before.nlink === 1 && used === before.size && same(before, after) && same(before, named));
            const text = new TextDecoder('utf8', { fatal: true }).decode(raw.subarray(0, used)), parsed = JSON.parse(text);
            need(canonicalJson(parsed) === text);
            return validateMigrationAdmission(parsed, operationId);
        }
        finally {
            fs.closeSync(fd);
        }
    }
    throw Error('migration_admission_unavailable');
}
/** One migration activation barrier. Root owns the mounted record. No timer,
 * HTTP field or app database value can release it. Domain startup is deferred
 * until the accepted record; re-hold/error after release shuts down the process.
 * Already accepted requests are drained by the ordinary application lifecycle.
 */
export function createMigrationAdmission(service, options = {}) {
    need(Object.hasOwn(DRAIN, service));
    const env = options.env ?? process.env, file = env.PQC_MIGRATION_FILE ?? DEFAULT_FILE;
    let exists = false;
    try {
        fs.lstatSync(file);
        exists = true;
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw Error('migration_admission_unavailable');
    }
    const enabled = env.PQC_REQUIRED === '1' || exists || env.PQC_MIGRATION_FILE !== undefined || env.PQC_MIGRATION_OPERATION !== undefined;
    const operationId = env.PQC_MIGRATION_OPERATION ?? '';
    if (enabled)
        need(UUID.test(operationId));
    const read = options.read ?? readMigrationAdmission, pollMs = options.pollMs ?? 250;
    need(Number.isSafeInteger(pollMs) && pollMs >= 50 && pollMs <= 1000);
    let stopped = false, failed = false, started = false, ready = !enabled, starting, timer;
    let startWork, onFault, released = false, faultNotified = false;
    function current() { if (!enabled)
        return null; return read(file, operationId); }
    function notifyFault() { if (!failed || faultNotified || !onFault)
        return; faultNotified = true; onFault(); }
    function fault() { if (!failed) {
        failed = true;
        ready = false;
        if (timer)
            clearInterval(timer);
        timer = undefined;
    } notifyFault(); }
    function phase() { try {
        return current()?.phase ?? 'released';
    }
    catch {
        fault();
        return 'failed';
    } }
    function check() {
        if (stopped || failed)
            return;
        const value = phase();
        if (released && value !== 'released') {
            fault();
            return;
        }
        if (value === 'released' && startWork && !started) {
            released = true;
            started = true;
            ready = false;
            starting = Promise.resolve().then(async () => {
                if (stopped || failed)
                    return;
                if (phase() !== 'released') {
                    fault();
                    return;
                }
                await startWork();
            }).then(() => {
                if (stopped || failed)
                    return;
                if (phase() !== 'released') {
                    fault();
                    return;
                }
                ready = true;
            }, () => fault());
        }
    }
    // A malformed/missing configured record refuses boot before any domain work.
    if (enabled)
        current();
    return Object.freeze({
        enabled, operationId,
        held() { return enabled && (!ready || phase() !== 'released'); },
        status() { const value = phase(); return { enabled, operationId: enabled ? operationId : null, phase: value, businessReady: ready && !failed && !stopped, failed }; },
        async startBusiness(work, failedCallback) {
            need(!startWork && !stopped);
            onFault = failedCallback;
            startWork = async () => { await work(); };
            ready = false;
            if (failed) {
                notifyFault();
                return;
            }
            check();
            if (enabled && !failed) {
                timer = setInterval(check, pollMs);
                timer.unref();
            }
            if (starting)
                await starting;
        },
        handle(req, res) {
            if (!enabled)
                return false;
            const value = phase(), route = (req.method ?? '') + ' ' + (req.url ?? '');
            const startupHealth = (route === 'GET /healthz' || route === 'GET /readyz') && value === 'released' && !ready;
            const allow = !stopped && !failed && !startupHealth && value !== 'failed' && (value === 'released' && ready || BASE.has(route) || value === 'drain' && DRAIN[service].includes(route) || value === 'attest' && service === 'sso' && route === 'POST /backchannel/access-state/v2');
            if (allow)
                return false;
            res.statusCode = 503;
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Retry-After', '5');
            res.setHeader('Content-Type', 'application/json');
            res.end('{"error":"migration_hold"}');
            return true;
        },
        stop() { stopped = true; ready = false; if (timer)
            clearInterval(timer); timer = undefined; },
        async settle() { await starting; },
    });
}
