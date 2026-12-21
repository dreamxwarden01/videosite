import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
/** Private keys and rollback floors use the same durable compare-and-swap IO.
 * Files must live on a local filesystem in a dedicated service-owned directory.
 * A storage error is never permission to reconstruct state from an older source.
 */
export const STATE_FILE_MAX_BYTES = 2 * 1024 * 1024;
export class StateFileError extends Error {
    code;
    constructor(code) {
        super(code);
        this.code = code;
    }
}
const IO_FAULT_CODES = new Set(['EIO', 'ENOSPC', 'EDQUOT', 'EROFS']);
let ioFault = false;
/** Process-local alarm only. There is deliberately no automatic reset API. An
 * operator must investigate storage and control restart/maintenance externally;
 * a crashed process cannot promise that this alarm was durably recorded. */
export function stateIoFaulted() { return ioFault; }
export function isStateIoFault(error) { return error instanceof StateFileError && error.code === 'state_io_fault'; }
function markIoFault() { ioFault = true; durableReads.clear(); return new StateFileError('state_io_fault'); }
const unavailable = (error) => {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (ioFault || code === 'state_io_fault' || typeof code === 'string' && IO_FAULT_CODES.has(code))
        throw markIoFault();
    throw new StateFileError('state_unavailable');
};
function syncFile(fd) { try {
    fs.fsyncSync(fd);
}
catch {
    throw markIoFault();
} }
const hash = (value) => createHash('sha256').update(value).digest('hex');
// Only successful barriers are memoised, bound to both bytes and the full
// immutable-publication witness. A restarted process always flushes first.
const durableReads = new Map();
const durableWitness = (st, digest) => JSON.stringify([
    st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs, st.mode, st.uid, st.nlink, digest,
]);
const singleMount = (file) => process.platform === 'linux'
    && fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some(line => (line.split(' ')[4] ?? '').replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))) === file);
function checkedDirectory(file) {
    if (ioFault)
        return unavailable();
    if (!path.isAbsolute(file) || path.normalize(file) !== file)
        return unavailable();
    const parent = path.dirname(file), stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700
        || process.getuid && stat.uid !== process.getuid() || fs.realpathSync(parent) !== parent
        || singleMount(file))
        return unavailable();
    return parent;
}
export function stateDirectory(file) {
    try {
        return checkedDirectory(file);
    }
    catch (error) {
        if (error instanceof StateFileError)
            throw error;
        return unavailable(error);
    }
}
function validFile(stat, links = 1) {
    return stat.isFile() && stat.nlink === links && (stat.mode & 0o777) === 0o600
        && (!process.getuid || stat.uid === process.getuid());
}
function same(a, b) {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs
        && a.ctimeMs === b.ctimeMs && a.mode === b.mode && a.nlink === b.nlink && a.uid === b.uid;
}
function syncDirectory(parent) {
    const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
        syncFile(fd);
    }
    finally {
        fs.closeSync(fd);
    }
}
function prefix(file) {
    return '.pq-state-' + createHash('sha256').update(file).digest('hex').slice(0, 24) + '-';
}
/** Only a writer holding this target's persistent flock can remove its abandoned
 * unpublished files. Linked publications and foreign/suspicious entries stay.
 */
function cleanUnpublished(file) {
    const parent = stateDirectory(file), marker = prefix(file);
    let changed = false;
    for (const name of fs.readdirSync(parent)) {
        if (!name.startsWith(marker) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(name.slice(marker.length)))
            continue;
        const candidate = path.join(parent, name), stat = fs.lstatSync(candidate);
        if (!validFile(stat) || stat.size > STATE_FILE_MAX_BYTES)
            continue;
        if (!same(stat, fs.lstatSync(candidate)))
            return unavailable();
        fs.unlinkSync(candidate);
        changed = true;
    }
    if (changed)
        syncDirectory(parent);
}
function read(file, links = 1) {
    const parent = stateDirectory(file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const before = fs.fstatSync(fd);
        if (!validFile(before, links) || !before.size || before.size > STATE_FILE_MAX_BYTES)
            return unavailable();
        const buffer = Buffer.alloc(before.size + 1);
        try {
            let offset = 0;
            while (offset < buffer.length) {
                const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
                if (!count)
                    break;
                offset += count;
            }
            if (offset !== before.size || !same(before, fs.fstatSync(fd)) || !same(before, fs.lstatSync(file)))
                return unavailable();
            // Another writer may have renamed a fully written file but not completed
            // its directory fsync yet. Visibility alone is not a durable trust floor.
            // Any reader that wants to rely on that state finishes the durability
            // barrier itself and rejects a concurrent change or an uncertain flush.
            const digest = hash(buffer.subarray(0, offset)), confirmed = durableWitness(before, digest);
            if (durableReads.get(file) !== confirmed) {
                syncFile(fd);
                syncDirectory(parent);
            }
            if (!same(before, fs.fstatSync(fd)) || !same(before, fs.lstatSync(file)))
                return unavailable();
            durableReads.delete(file);
            durableReads.set(file, confirmed);
            if (durableReads.size > 64)
                durableReads.delete(durableReads.keys().next().value);
            const bytes = Buffer.from(buffer.subarray(0, offset));
            return { bytes, digest, witness: before };
        }
        finally {
            buffer.fill(0);
        }
    }
    finally {
        fs.closeSync(fd);
    }
}
export function readStateFile(file) {
    try {
        return read(file);
    }
    catch (error) {
        if (error instanceof StateFileError)
            throw error;
        return unavailable(error);
    }
}
function lockFile(file) {
    const parent = stateDirectory(file), lock = file + '.lock';
    let fd, created = false;
    try {
        fd = fs.openSync(lock, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        created = true;
    }
    catch (error) {
        if (error.code !== 'EEXIST')
            throw error;
        fd = fs.openSync(lock, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    }
    try {
        if (created)
            fs.fchmodSync(fd, 0o600);
        const stat = fs.fstatSync(fd);
        if (!validFile(stat) || stat.size || !same(stat, fs.lstatSync(lock)))
            return unavailable();
        if (created) {
            syncFile(fd);
            syncDirectory(parent);
        }
    }
    finally {
        fs.closeSync(fd);
    }
    return lock;
}
/** Recover only the exact hard link left by interrupted exclusive publication.
 * Readers do not perform this repair; the writer must already hold the lock.
 */
function recoverPublication(file, bytes) {
    const parent = stateDirectory(file), target = read(file, 2);
    try {
        if (!target.bytes.equals(bytes))
            throw new StateFileError('state_conflict');
        const candidates = fs.readdirSync(parent).filter(name => name.startsWith(prefix(file))
            && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(name.slice(prefix(file).length)))
            .map(name => path.join(parent, name)).filter(name => {
            const stat = fs.lstatSync(name);
            return validFile(stat, 2) && stat.dev === target.witness.dev && stat.ino === target.witness.ino;
        });
        if (candidates.length !== 1 || !same(target.witness, fs.lstatSync(file)))
            return unavailable();
        fs.unlinkSync(candidates[0]);
        syncDirectory(parent);
    }
    finally {
        target.bytes.fill(0);
    }
}
/** Internal writer. The caller must hold this file's persistent OS flock.
 * expected=null means exclusive creation. An identical retry is acknowledged
 * only after validating the existing file and syncing its directory again.
 */
function replaceLocked(file, expected, bytes) {
    const parent = stateDirectory(file);
    if (!bytes.length || bytes.length > STATE_FILE_MAX_BYTES || expected !== null && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)))
        throw new StateFileError('state_invalid');
    let current;
    try {
        const stat = fs.lstatSync(file);
        if (stat.nlink === 2 && expected === null)
            recoverPublication(file, bytes);
        current = read(file);
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
    let witness;
    try {
        if (current?.bytes.equals(bytes)) {
            cleanUnpublished(file);
            syncDirectory(parent);
            return;
        }
        if (expected === null ? current !== undefined : !current || current.digest !== expected)
            throw new StateFileError('state_conflict');
        witness = current?.witness;
    }
    finally {
        current?.bytes.fill(0);
    }
    cleanUnpublished(file);
    const temporary = path.join(parent, prefix(file) + randomUUID() + '.tmp');
    const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    const owned = fs.fstatSync(fd);
    let closed = false, published = false;
    try {
        fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, bytes);
        syncFile(fd);
        fs.closeSync(fd);
        closed = true;
        if (witness) {
            if (!same(witness, fs.lstatSync(file)))
                throw new StateFileError('state_conflict');
            fs.renameSync(temporary, file);
            published = true;
        }
        else {
            fs.linkSync(temporary, file);
            published = true;
            fs.unlinkSync(temporary);
        }
        syncDirectory(parent);
    }
    finally {
        if (!closed)
            fs.closeSync(fd);
        if (!published) {
            try {
                const stat = fs.lstatSync(temporary);
                if (stat.dev === owned.dev && stat.ino === owned.ino)
                    fs.unlinkSync(temporary);
            }
            catch { /* Preserve an uncertain or unattributable file. */ }
        }
    }
}
export function replaceStateFileLocked(file, expected, bytes) {
    try {
        replaceLocked(file, expected, bytes);
    }
    catch (error) {
        if (error instanceof StateFileError) {
            if (error.code === 'state_io_fault')
                throw markIoFault();
            throw error;
        }
        return unavailable(error);
    }
}
const FRAME = Buffer.from('PQ-CAS\0\x01', 'binary');
export const STATE_UPDATE_OVERHEAD = FRAME.length + 69;
export function encodeStateUpdate(expected, bytes) {
    if (!bytes.length || bytes.length > STATE_FILE_MAX_BYTES || expected !== null && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)))
        throw new StateFileError('state_invalid');
    const size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    return Buffer.concat([FRAME, Buffer.from([expected === null ? 0 : 1]), expected === null ? Buffer.alloc(32) : Buffer.from(expected, 'hex'),
        size, createHash('sha256').update(bytes).digest(), bytes]);
}
export function decodeStateUpdate(input) {
    if (input.length <= STATE_UPDATE_OVERHEAD || input.length > STATE_FILE_MAX_BYTES + STATE_UPDATE_OVERHEAD
        || !input.subarray(0, FRAME.length).equals(FRAME) || ![0, 1].includes(input[FRAME.length]))
        throw new StateFileError('state_invalid');
    const digest = input.subarray(FRAME.length + 1, FRAME.length + 33);
    if (!input[FRAME.length] && digest.some(byte => byte !== 0))
        throw new StateFileError('state_invalid');
    const size = input.readUInt32BE(FRAME.length + 33), bytes = input.subarray(STATE_UPDATE_OVERHEAD);
    const expectedPayload = input.subarray(FRAME.length + 37, STATE_UPDATE_OVERHEAD);
    if (!size || size !== bytes.length || !createHash('sha256').update(bytes).digest().equals(expectedPayload))
        throw new StateFileError('state_invalid');
    return { expected: input[FRAME.length] ? digest.toString('hex') : null, bytes };
}
const jobs = new Map();
let stopping = false;
/** Private bytes travel only over a server-local pipe, never argv or logs. */
export async function compareAndSwapStateFile(file, expected, bytes) {
    if (ioFault || stopping || process.platform !== 'linux')
        return unavailable();
    if (expected !== null && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) || !bytes.length || bytes.length > STATE_FILE_MAX_BYTES)
        throw new StateFileError('state_invalid');
    const running = jobs.get(file);
    if (running) {
        await running.closed;
        return compareAndSwapStateFile(file, expected, bytes);
    }
    if (jobs.size >= 16)
        return unavailable();
    let lock;
    try {
        lock = lockFile(file);
    }
    catch (error) {
        return unavailable(error);
    }
    const source = fileURLToPath(import.meta.url).endsWith('.ts');
    const worker = fileURLToPath(new URL('./stateFileWorker' + (source ? '.ts' : '.js'), import.meta.url));
    const loader = source ? ['--import', import.meta.resolve('tsx')] : [];
    const input = encodeStateUpdate(expected, bytes);
    let closed;
    const closure = new Promise(resolve => { closed = resolve; });
    return new Promise((resolve, reject) => {
        let child;
        try {
            // flock, Node and the optional source loader all use absolute paths.
            // Node forwards coverage from the parent unless explicitly overridden.
            const env = Object.create(null);
            env.NODE_V8_COVERAGE = undefined;
            child = spawn('/usr/bin/flock', ['--exclusive', '--wait', '5', '--no-fork', lock, process.execPath, ...loader, worker, file], { env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
        }
        catch {
            input.fill(0);
            closed();
            reject(new StateFileError('state_unavailable'));
            return;
        }
        let output = '', length = 0, failed = false, settled = false;
        const finish = (error) => {
            if (settled)
                return;
            settled = true;
            if (ioFault)
                reject(markIoFault());
            else if (error)
                reject(error);
            else
                resolve();
        };
        const kill = () => { failed = true; child.kill('SIGKILL'); finish(new StateFileError('state_unavailable')); };
        const job = { closed: closure, kill };
        jobs.set(file, job);
        const timer = setTimeout(kill, 12_000);
        timer.unref();
        child.on('error', () => { failed = true; input.fill(0); finish(new StateFileError('state_unavailable')); });
        child.once('close', code => {
            clearTimeout(timer);
            input.fill(0);
            if (jobs.get(file) === job)
                jobs.delete(file);
            closed();
            if (!failed && code === 0 && output === '{"ok":true}\n') {
                finish();
                return;
            }
            let error = new StateFileError('state_unavailable');
            if (!failed && code === 1 && output === '{"ok":false,"code":"state_conflict"}\n')
                error = new StateFileError('state_conflict');
            if (!failed && code === 1 && output === '{"ok":false,"code":"state_io_fault"}\n')
                error = markIoFault();
            finish(error);
        });
        if (!child.stdin || !child.stdout || !child.stderr) {
            kill();
            return;
        }
        child.stdout.on('data', (chunk) => { length += chunk.length; if (length > 1024)
            kill();
        else
            output += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk) => { length += chunk.length; if (length > 1024)
            kill(); });
        child.stdin.on('error', kill);
        child.stdin.end(input, () => input.fill(0));
    });
}
export async function stopStateWriters() {
    stopping = true;
    while (jobs.size)
        await Promise.all([...jobs.values()].map(job => job.closed));
}
export function killStateWriters() {
    stopping = true;
    for (const job of jobs.values())
        job.kill();
}
