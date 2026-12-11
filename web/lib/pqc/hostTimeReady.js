import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from './canonical.js';
import { requirePqc, PqcValidationError } from './errors.js';
import { members } from './schema.js';
import { sampleLinuxClock, validateClockFloor } from './linuxClock.js';
export const DEFAULT_HOST_TIME_READY_FILE = '/pq-host-time/ready.json';
export function configuredHostTimeReadyPath(env = process.env) {
    const file = env.PQC_HOST_TIME_READY_FILE;
    requirePqc(typeof file === 'string' && path.isAbsolute(file) && path.normalize(file) === file && path.basename(file) === 'ready.json', 'host_time_ready_configuration_missing');
    return file;
}
/** This is a root-owned local admission record, not independent UTC evidence.
 * OS/RTC integrity remains required. It prevents first self-confirmation before
 * the host's explicit synchronization waiter has succeeded in this boot. */
export function validateHostTimeReady(value, current) {
    members(value, ['version', 'bootId', 'monotonicMs', 'wallTimeMs', 'source', 'maxCorrectionMs', 'maxSkewPpm'], 'host_time_ready_invalid');
    requirePqc(value.version === 1 && value.source === 'chrony-waitsync' && value.maxCorrectionMs === 10 && value.maxSkewPpm === 100, 'host_time_ready_invalid');
    const before = validateClockFloor({ version: 1, bootId: value.bootId, monotonicMs: value.monotonicMs, wallTimeMs: value.wallTimeMs, lowerBoundMs: value.wallTimeMs });
    validateClockFloor({ version: 1, bootId: current.bootId, monotonicMs: current.monotonicMs, wallTimeMs: current.wallTimeMs, lowerBoundMs: current.wallTimeMs });
    const elapsed = current.monotonicMs - before.monotonicMs;
    requirePqc(Number.isSafeInteger(current.rtcTimeMs) && current.rtcTimeMs >= 0 && before.bootId === current.bootId && elapsed >= 0
        && Math.abs((current.wallTimeMs - before.wallTimeMs) - elapsed) <= 2000 && Math.abs(current.wallTimeMs - current.rtcTimeMs) <= 10_000, 'host_time_not_ready');
    return { version: 1, bootId: before.bootId, monotonicMs: before.monotonicMs, wallTimeMs: before.wallTimeMs, source: 'chrony-waitsync', maxCorrectionMs: 10, maxSkewPpm: 100 };
}
export function assertHostTimeReady(file, sample = sampleLinuxClock) {
    try {
        requirePqc(typeof file === 'string' && path.isAbsolute(file) && path.normalize(file) === file, 'host_time_ready_path');
        const parent = path.dirname(file), directory = fs.lstatSync(parent);
        requirePqc(directory.isDirectory() && !directory.isSymbolicLink() && directory.uid === 0 && !(directory.mode & 0o022) && fs.realpathSync(parent) === parent, 'host_time_ready_permissions');
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
            const before = fs.fstatSync(fd);
            requirePqc(before.isFile() && before.uid === 0 && before.nlink === 1 && (before.mode & 0o777) === 0o444 && before.size > 0 && before.size <= 2048, 'host_time_ready_permissions');
            const bytes = Buffer.alloc(before.size + 1);
            let used = 0;
            while (used < bytes.length) {
                const read = fs.readSync(fd, bytes, used, bytes.length - used, null);
                if (!read)
                    break;
                used += read;
            }
            const after = fs.fstatSync(fd), named = fs.lstatSync(file);
            requirePqc(used === before.size && [after, named].every(v => v.dev === before.dev && v.ino === before.ino && v.size === before.size && v.uid === before.uid && v.mode === before.mode && v.nlink === before.nlink && v.mtimeMs === before.mtimeMs && v.ctimeMs === before.ctimeMs), 'host_time_ready_changed');
            const text = new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(0, used)), parsed = JSON.parse(text);
            requirePqc(canonicalJson(parsed) + '\n' === text, 'host_time_ready_invalid');
            return validateHostTimeReady(parsed, sample());
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch (error) {
        if (error instanceof PqcValidationError)
            throw error;
        throw new PqcValidationError('host_time_ready_unavailable');
    }
}
