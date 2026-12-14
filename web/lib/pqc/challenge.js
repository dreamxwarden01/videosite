import { randomBytes } from 'node:crypto';
import { canonicalDigest, canonicalJson } from './canonical.js';
import { CHALLENGE_LIFETIME_MS, RECHALLENGE_COOLDOWN_MS, validateClockReading } from './clock.js';
import { requirePqc } from './errors.js';
import { MAX_CHALLENGE_BYTES, members, principal } from './schema.js';
export function validateChallenge(value, expectedVersion = 1) {
    members(value, ['v', 'nonce', 'requester', 'issuer'], 'challenge_shape');
    requirePqc((expectedVersion === 1 || expectedVersion === 2) && value.v === expectedVersion, 'challenge_version_invalid');
    requirePqc(expectedVersion === 1 || value.requester !== value.issuer, 'challenge_self_forbidden');
    requirePqc(typeof value.nonce === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.nonce)
        && Buffer.from(value.nonce, 'base64url').toString('base64url') === value.nonce, 'challenge_nonce_invalid');
    const result = { v: expectedVersion, nonce: value.nonce, requester: principal(value.requester), issuer: principal(value.issuer) };
    canonicalJson(result, { maxBytes: MAX_CHALLENGE_BYTES });
    return result;
}
// Keep concurrency and per-pair cooldown independent. A busy issuer can
// complete many more exchanges than it holds open simultaneously.
const MAX_OUTSTANDING = 8;
const MAX_COOLING_SCOPES = 4096;
/** Process-local and deliberately not serializable. Startup always re-challenges. */
export class ChallengeBook {
    randomNonce;
    cooldownMs;
    pending = new Map();
    lastSent = new Map();
    constructor(randomNonce = () => randomBytes(32).toString('base64url'), cooldownMs = RECHALLENGE_COOLDOWN_MS) {
        this.randomNonce = randomNonce;
        this.cooldownMs = cooldownMs;
        requirePqc(cooldownMs === 0 || cooldownMs === RECHALLENGE_COOLDOWN_MS, 'challenge_configuration_invalid');
    }
    issue(issuer, requester, reading, version = 1) {
        validateClockReading(reading);
        const scope = JSON.stringify([principal(issuer), principal(requester)]);
        for (const [key, pending] of this.pending) {
            if (pending.bootId !== reading.bootId || pending.deadlineMonotonicMs < reading.monotonicMs)
                this.pending.delete(key);
        }
        for (const [key, previous] of this.lastSent) {
            if (previous.bootId !== reading.bootId || reading.monotonicMs - previous.at >= this.cooldownMs)
                this.lastSent.delete(key);
        }
        requirePqc(!this.pending.has(scope), 'challenge_in_flight');
        requirePqc(this.pending.size < MAX_OUTSTANDING, 'challenge_capacity');
        requirePqc(this.lastSent.has(scope) || this.lastSent.size < MAX_COOLING_SCOPES, 'challenge_capacity');
        const previous = this.lastSent.get(scope);
        requirePqc(!previous || previous.bootId !== reading.bootId || reading.monotonicMs - previous.at >= this.cooldownMs, 'challenge_rate_limited');
        const request = Object.freeze(validateChallenge({ v: version, nonce: this.randomNonce(), requester, issuer }, version));
        const value = Object.freeze({ request, requestDigest: canonicalDigest(request), bootId: reading.bootId,
            sentAtMonotonicMs: reading.monotonicMs, deadlineMonotonicMs: reading.monotonicMs + CHALLENGE_LIFETIME_MS });
        requirePqc(Number.isSafeInteger(value.deadlineMonotonicMs), 'clock_reading_invalid');
        this.pending.set(scope, value);
        this.lastSent.set(scope, { bootId: reading.bootId, at: reading.monotonicMs });
        return value;
    }
    assertPending(value, reading) {
        validateClockReading(reading);
        const scope = JSON.stringify([value.request.issuer, value.request.requester]);
        requirePqc(this.pending.get(scope) === value && value.bootId === reading.bootId
            && reading.monotonicMs >= value.sentAtMonotonicMs && reading.monotonicMs <= value.deadlineMonotonicMs, 'challenge_not_pending');
    }
    consume(value, reading) {
        this.assertPending(value, reading);
        this.pending.delete(JSON.stringify([value.request.issuer, value.request.requester]));
    }
    cancel(value) {
        const scope = JSON.stringify([value.request.issuer, value.request.requester]);
        if (this.pending.get(scope) === value)
            this.pending.delete(scope);
    }
    remainingCooldown(issuer, requester, reading) {
        validateClockReading(reading);
        const previous = this.lastSent.get(JSON.stringify([principal(issuer), principal(requester)]));
        if (!previous || previous.bootId !== reading.bootId)
            return 0;
        return Math.max(0, previous.at + this.cooldownMs - reading.monotonicMs);
    }
}
