import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from './canonical.js';
import { principal, members, validateAnchor } from './schema.js';
import { PqcValidationError, requirePqc } from './errors.js';
export const DEFAULT_TRUST_FILE = '/pq-trust/anchors.json';
export const DEFAULT_STATE_DIRECTORY = '/private-pq';
function origin(value) {
    requirePqc(typeof value === 'string' && value.length <= 500, 'trust_origin_invalid');
    let url;
    try {
        url = new URL(value);
    }
    catch {
        throw new PqcValidationError('trust_origin_invalid');
    }
    requirePqc(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
        && url.pathname === '/' && url.origin === value, 'trust_origin_invalid');
    return value;
}
/** Operator-installed public records, never downloaded from an unauthenticated
 * directory or inferred from an existing classical JWKS response. */
export function validateRuntimeTrustConfig(value) {
    members(value, ['version', 'issuer', 'storeId', 'ownAnchor', 'peers', 'privateSealing', 'bootstrapAssurance'], 'trust_config_shape');
    requirePqc(value.version === 1 && typeof value.storeId === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.storeId), 'trust_config_identity');
    const issuer = principal(value.issuer), ownAnchor = validateAnchor(value.ownAnchor);
    requirePqc(ownAnchor.issuer === issuer && Array.isArray(value.peers) && value.peers.length > 0 && value.peers.length <= 8, 'trust_config_peers');
    const peers = value.peers.map(item => {
        members(item, ['issuer', 'anchor', 'origin'], 'trust_peer_shape');
        const peer = principal(item.issuer), anchor = validateAnchor(item.anchor);
        requirePqc(peer !== issuer && anchor.issuer === peer, 'trust_peer_identity');
        return { issuer: peer, anchor, origin: origin(item.origin) };
    });
    requirePqc(new Set(peers.map(peer => peer.issuer)).size === peers.length, 'trust_peer_duplicate');
    requirePqc(value.privateSealing === 'aes-256-gcm' || value.privateSealing === 'os-protected', 'trust_sealing_invalid');
    requirePqc(['physical-console', 'local-filesystem', 'classical-integrity-at-bootstrap'].includes(String(value.bootstrapAssurance)), 'trust_bootstrap_assurance');
    return { version: 1, issuer, storeId: value.storeId, ownAnchor, peers,
        privateSealing: value.privateSealing, bootstrapAssurance: value.bootstrapAssurance };
}
/** This read-only mount is root-owned; the application cannot rewrite its own
 * trust anchors. Public key records contain no private key or sealing secret. */
export function loadRuntimeTrustConfig(file) {
    try {
        requirePqc(path.isAbsolute(file) && path.normalize(file) === file, 'trust_config_path');
        const parent = path.dirname(file), directory = fs.lstatSync(parent);
        requirePqc(directory.isDirectory() && !directory.isSymbolicLink() && directory.uid === 0
            && !(directory.mode & 0o022) && fs.realpathSync(parent) === parent, 'trust_config_permissions');
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
            const stat = fs.fstatSync(fd);
            requirePqc(stat.isFile() && stat.nlink === 1 && stat.uid === 0 && !(stat.mode & 0o222)
                && stat.size > 0 && stat.size <= 64 * 1024, 'trust_config_permissions');
            const buffer = Buffer.alloc(stat.size + 1);
            let used = 0;
            while (used < buffer.length) {
                const count = fs.readSync(fd, buffer, used, buffer.length - used, null);
                if (!count)
                    break;
                used += count;
            }
            const raw = buffer.subarray(0, used);
            const after = fs.fstatSync(fd), named = fs.lstatSync(file);
            requirePqc(raw.length === stat.size && after.size === stat.size && after.mtimeMs === stat.mtimeMs
                && after.ctimeMs === stat.ctimeMs && named.dev === stat.dev && named.ino === stat.ino, 'trust_config_changed');
            try {
                const value = validateRuntimeTrustConfig(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(raw)));
                // Return detached data with no unexpected inherited members.
                return JSON.parse(canonicalJson(value));
            }
            catch (error) {
                if (error instanceof PqcValidationError && error.code.startsWith('trust_'))
                    throw error;
                // Classify malformed input without printing a JSON fragment or nested key details.
                throw new PqcValidationError('trust_config_invalid');
            }
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch (error) {
        if (error instanceof PqcValidationError)
            throw error;
        throw new PqcValidationError('trust_config_unavailable');
    }
}
export function configuredTrustPaths(env = process.env) {
    const file = env.PQC_TRUST_FILE ?? DEFAULT_TRUST_FILE, stateDirectory = env.PQC_STATE_DIRECTORY ?? DEFAULT_STATE_DIRECTORY;
    requirePqc(env.PQC_REQUIRED === undefined || env.PQC_REQUIRED === '1', 'trust_required_invalid');
    const present = (name) => {
        try {
            fs.lstatSync(name);
            return true;
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return false;
            throw new PqcValidationError('trust_config_unavailable');
        }
    };
    const configured = env.PQC_REQUIRED === '1' || env.PQC_TRUST_FILE !== undefined || env.PQC_STATE_DIRECTORY !== undefined
        || present(DEFAULT_TRUST_FILE) || present(path.join(DEFAULT_STATE_DIRECTORY, 'purpose.bin'));
    if (!configured)
        return null;
    requirePqc(path.isAbsolute(file) && path.normalize(file) === file && path.isAbsolute(stateDirectory)
        && path.normalize(stateDirectory) === stateDirectory, 'trust_config_path');
    // Presence selects the required profile. Missing or malformed files are not
    // caught here and converted into a legacy fallback by the composition root.
    return { file, stateDirectory };
}
