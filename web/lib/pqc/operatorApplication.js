import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { operatorPaths } from './operatorCli.js';
import { requirePqc } from './errors.js';
import { readMigrationAdmission } from './migrationAdmission.js';
export const OPERATOR_COMMON_ENV = ['PQC_REQUIRED', 'PQC_TRUST_FILE', 'PQC_STATE_DIRECTORY', 'PQC_HOST_TIME_READY_FILE', 'PQC_BUILD_ID', 'PQC_MIGRATION_FILE', 'PQC_MIGRATION_OPERATION', 'NODE_TLS_REJECT_UNAUTHORIZED'];
/** Fixed local deployment files only, never a stdin-selected path. */
export function readOperatorFile(file, limit) {
    requirePqc(path.isAbsolute(file) && path.normalize(file) === file, 'operator_file_invalid');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const before = fs.fstatSync(fd), uid = process.getuid?.();
        requirePqc(before.isFile() && before.nlink === 1 && (before.uid === 0 || before.uid === uid) && !(before.mode & 0o027) && before.size > 0 && before.size <= limit, 'operator_file_invalid');
        const buffer = Buffer.alloc(before.size + 1);
        let used = 0;
        try {
            while (used < buffer.length) {
                const count = fs.readSync(fd, buffer, used, buffer.length - used, null);
                if (!count)
                    break;
                used += count;
            }
            const after = fs.fstatSync(fd), named = fs.lstatSync(file);
            requirePqc(used === before.size && [after, named].every(value => value.dev === before.dev && value.ino === before.ino && value.size === before.size && value.uid === before.uid && value.mode === before.mode && value.nlink === before.nlink && value.mtimeMs === before.mtimeMs && value.ctimeMs === before.ctimeMs), 'operator_file_changed');
            return Buffer.from(buffer.subarray(0, used));
        }
        finally {
            buffer.fill(0);
        }
    }
    finally {
        fs.closeSync(fd);
    }
}
/** Mirrors existing dotenv precedence without importing application startup or
 * mutating process.env. DP deliberately does not opt into dotenv parsing. */
export function existingOperatorEnv(names, env = process.env, allowDotEnv = false) {
    let parsed = {};
    if (allowDotEnv) {
        const file = path.resolve(process.cwd(), '.env');
        let exists = true;
        try {
            fs.lstatSync(file);
        }
        catch (error) {
            if (error.code === 'ENOENT')
                exists = false;
            else
                throw error;
        }
        if (exists) {
            const bytes = readOperatorFile(file, 64 * 1024);
            try {
                parsed = parseEnv(new TextDecoder('utf8', { fatal: true }).decode(bytes));
            }
            finally {
                bytes.fill(0);
            }
        }
    }
    const result = {};
    for (const name of [...OPERATOR_COMMON_ENV, ...names]) {
        const value = env[name] ?? parsed[name];
        if (value !== undefined)
            result[name] = value;
    }
    return result;
}
export function existingOperatorKek(value) {
    requirePqc(typeof value === 'string' && /^[a-fA-F0-9]{64}$/.test(value), 'operator_sealing_unavailable');
    const key = Buffer.from(value, 'hex');
    if (!key.some(byte => byte !== 0)) {
        key.fill(0);
        throw Error('operator_sealing_unavailable');
    }
    return key;
}
export function operatorOrigin(value) {
    requirePqc(typeof value === 'string', 'operator_identity_unavailable');
    const url = new URL(value);
    requirePqc(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash, 'operator_identity_unavailable');
    return url.origin;
}
/** Non-enumerable capabilities prevent accidental object spread/JSON output
 * from including sealing material or transport callbacks. */
export function createOperatorApplication(input) {
    const configured = operatorPaths(input.env);
    requirePqc(input.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' && /^[a-f0-9]{40}$/.test(input.env.PQC_BUILD_ID ?? ''), 'operator_configuration_unavailable');
    const sealing = input.sealing.mode === 'aes-256-gcm' ? { mode: 'aes-256-gcm', key: Uint8Array.from(input.sealing.key) } : { mode: 'os-protected' };
    let closed;
    if (input.expectedTrustConfigDigest !== undefined)
        requirePqc(/^[a-f0-9]{64}$/.test(input.expectedTrustConfigDigest), 'operator_pin_change');
    const values = { service: input.service, expectedTrustConfigDigest: input.expectedTrustConfigDigest, requirePqOnly: input.requirePqOnly === true, ...configured, origin: operatorOrigin(input.origin), ...(input.expectedIssuer ? { expectedIssuer: input.expectedIssuer } : {}), build: input.env.PQC_BUILD_ID, sealing,
        assertQuiesced: (operationId) => { requirePqc(input.env.PQC_MIGRATION_OPERATION === operationId, 'operator_quiescence_required'); requirePqc(readMigrationAdmission(input.env.PQC_MIGRATION_FILE ?? '/pq-migration/admission.json', operationId).phase === 'attest', 'operator_quiescence_required'); },
        registration: input.registration, transport: input.transport, close: () => closed ??= Promise.resolve().then(async () => { try {
            await input.close();
        }
        finally {
            if (sealing.mode === 'aes-256-gcm')
                sealing.key.fill(0);
        } }) };
    const result = Object.create(null);
    for (const [name, value] of Object.entries(values))
        Object.defineProperty(result, name, { value, enumerable: false, writable: false });
    return result;
}
