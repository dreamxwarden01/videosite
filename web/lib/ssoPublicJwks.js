'use strict';

const MAX_JWKS_BYTES = 256 * 1024, MAX_KEYS = 512;
const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k', 'priv'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
class SsoPublicJwksError extends Error {
    constructor(code) {
        super('Invalid SSO public key set.');
        this.name = 'SsoPublicJwksError';
        this.code = code;
    }
}
function invalid(code = 'malformed') { throw new SsoPublicJwksError(code); }

// Explicit legacy reader. PQ keys need their own authenticated profile. Check
// every supplied key before projecting public fields, including unused keys.
function publicSsoJwks(value) {
    if (!record(value) || !Array.isArray(value.keys) || !value.keys.length) return invalid();
    if (value.keys.length > MAX_KEYS) return invalid('too_large');
    const seen = new Set();
    return { keys: value.keys.map(key => {
        if (!record(key)) return invalid();
        if (PRIVATE_MEMBERS.some(name => Object.hasOwn(key, name))) return invalid('private_member');
        if (key.kty !== 'OKP' || key.crv !== 'Ed25519'
            || key.alg !== undefined && key.alg !== 'EdDSA'
            || key.use !== undefined && key.use !== 'sig'
            || key.key_ops !== undefined && (!Array.isArray(key.key_ops) || key.key_ops.length !== 1 || key.key_ops[0] !== 'verify')) return invalid('unsupported_key');
        if (typeof key.x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key.x)
            || Buffer.from(key.x, 'base64url').toString('base64url') !== key.x
            || typeof key.kid !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(key.kid) || seen.has(key.kid)) return invalid();
        seen.add(key.kid);
        return { kty: 'OKP', crv: 'Ed25519', x: key.x, kid: key.kid, use: 'sig', alg: 'EdDSA' };
    }) };
}

// Native public fetch, deliberately separate from the credential-bearing mTLS
// transport. jose still owns its timeout, refresh age and unknown-kid cooldown.
async function fetchSsoPublicJwks(url, init, transport = fetch) {
    const response = await transport(url, { ...init, redirect: 'manual' });
    // jose rejects non-200 responses without consuming their bodies.
    if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return response;
    }
    const reader = response.body?.getReader();
    if (!reader) return invalid();
    const chunks = []; let size = 0;
    try {
        for (;;) {
            let next;
            try { next = await reader.read(); }
            catch (error) {
                // Native fetch may report a body AbortError after headers even
                // when the controlling timeout reason is TimeoutError. Preserve
                // that reason so jose retains its JWKSTimeout classification.
                if (init?.signal?.aborted && init.signal.reason !== undefined) throw init.signal.reason;
                throw error;
            }
            if (next.done) break;
            size += next.value.byteLength;
            if (size > MAX_JWKS_BYTES) return invalid('too_large');
            chunks.push(next.value);
        }
        let parsed;
        try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
        catch { return invalid(); }
        return new Response(JSON.stringify(publicSsoJwks(parsed)), { status: 200, headers: { 'content-type': 'application/json' } });
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

module.exports = { publicSsoJwks, fetchSsoPublicJwks };
