import fs from 'node:fs';
import os from 'node:os';
import { canonicalDigest } from './canonical.js';
import { requirePqc, PqcValidationError } from './errors.js';
/** Public inventory identity. The operator still checks the complete deployment
 * set and image revision; one signed ACK does not prove unknown replicas ready.
 */
export function instanceIdentifier(value) {
    requirePqc(/^[A-Za-z0-9_.-]{1,128}$/.test(value.hostname)
        && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.bootId)
        // A host's init process can start within the first clock tick after boot.
        && typeof value.processOneStartTicks === 'string' && /^(?:0|[1-9][0-9]{0,29})$/.test(value.processOneStartTicks), 'serving_instance_invalid');
    return canonicalDigest(value);
}
export function servingInstance(build) {
    requirePqc(/^[a-f0-9]{40}$/.test(build) && process.platform === 'linux', 'serving_build_invalid');
    try {
        const stat = fs.readFileSync('/proc/1/stat', 'utf8');
        // comm is parenthesized and can contain spaces; fields after it start at 3.
        const separator = stat.lastIndexOf(')');
        requirePqc(separator >= 0, 'serving_instance_invalid');
        const start = stat.slice(separator + 1).trim().split(/\s+/)[19];
        requirePqc(typeof start === 'string', 'serving_instance_invalid');
        const instance = instanceIdentifier({ hostname: os.hostname(),
            bootId: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), processOneStartTicks: start });
        return Object.freeze({ build, instance });
    }
    catch (error) {
        if (error instanceof PqcValidationError)
            throw error;
        throw new PqcValidationError('serving_instance_unavailable');
    }
}
