import { createHash, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from './canonical.js';
import { validateAnchor } from './schema.js';
/** Show this on the generating host's trusted local console. It binds the
 * principal and role as well as the public key; a bare key digest is ambiguous.
 */
export function bootstrapFingerprint(input) {
    const anchor = validateAnchor(input);
    return createHash('sha256').update('owned-pq-directory-bootstrap/v1\0', 'ascii')
        .update(canonicalJson({ issuer: anchor.issuer, role: 'directory', algorithm: 'ML-DSA-87',
        anchorEpoch: anchor.epoch, jwkThumbprint: anchor.publicKey.kid }), 'utf8').digest('hex');
}
/** The import side accepts a value supplied through the chosen independent
 * procedure. On mismatch it must not suggest the locally computed answer.
 */
export function confirmBootstrapFingerprint(input, supplied) {
    if (typeof supplied !== 'string' || !/^[a-f0-9]{64}$/.test(supplied))
        return false;
    return timingSafeEqual(Buffer.from(bootstrapFingerprint(input), 'hex'), Buffer.from(supplied, 'hex'));
}
