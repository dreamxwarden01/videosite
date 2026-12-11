import { requirePqc } from './errors.js';
export const CHALLENGE_LIFETIME_MS = 30_000;
export const DIRECTORY_REFRESH_MS = 120_000;
export const DIRECTORY_HARD_LIFETIME_MS = 600_000;
export const RECHALLENGE_COOLDOWN_MS = 5_000;
/** OS-independent checks only. The real adapter must supply CLOCK_BOOTTIME (or
 * a proven equivalent that advances through suspend), not process uptime. */
export function validateClockReading(reading) {
    requirePqc(typeof reading.bootId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(reading.bootId), 'boot_identity_invalid');
    requirePqc(Number.isSafeInteger(reading.monotonicMs) && reading.monotonicMs >= 0
        && Number.isSafeInteger(reading.wallTimeMs)
        && typeof reading.wallTimeTrusted === 'boolean', 'clock_reading_invalid');
    return reading;
}
export function requireFreshDirectory(lease, reading) {
    validateClockReading(reading);
    requirePqc(lease.bootId === reading.bootId, 'trust_rechallenge_required');
    requirePqc([lease.sentAtMonotonicMs, lease.receivedAtMonotonicMs, lease.refreshAtMonotonicMs, lease.expiresAtMonotonicMs]
        .every(value => Number.isSafeInteger(value) && value >= 0), 'directory_lease_invalid');
    requirePqc(Number.isSafeInteger(lease.sentAtMonotonicMs) && lease.sentAtMonotonicMs >= 0
        && lease.receivedAtMonotonicMs >= lease.sentAtMonotonicMs
        && lease.receivedAtMonotonicMs - lease.sentAtMonotonicMs <= CHALLENGE_LIFETIME_MS
        && lease.refreshAtMonotonicMs === lease.sentAtMonotonicMs + DIRECTORY_REFRESH_MS
        && lease.expiresAtMonotonicMs === lease.sentAtMonotonicMs + DIRECTORY_HARD_LIFETIME_MS, 'directory_lease_invalid');
    requirePqc(reading.monotonicMs >= lease.receivedAtMonotonicMs && reading.monotonicMs < lease.expiresAtMonotonicMs, 'trust_unavailable');
}
/** Conservative T1/T3 check. This does not advance or persist L: co-located peer
 * clock agreement is not independent proof against a shared forward glitch. */
export function assertBusinessClock(reading, lease, floor) {
    requireFreshDirectory(lease, reading);
    requirePqc(reading.wallTimeTrusted, 'time_uncertain');
    requirePqc(Number.isSafeInteger(floor.lowerBoundMs) && floor.lowerBoundMs >= 0
        && Number.isSafeInteger(floor.monotonicMs) && floor.monotonicMs >= 0, 'time_floor_invalid');
    const elapsed = floor.bootId === reading.bootId ? reading.monotonicMs - floor.monotonicMs : 0;
    requirePqc(elapsed >= 0 && reading.wallTimeMs >= floor.lowerBoundMs + elapsed, 'time_uncertain');
    const roundTrip = lease.receivedAtMonotonicMs - lease.sentAtMonotonicMs;
    const peerNow = lease.publisherTimeSeconds * 1000 + reading.monotonicMs - lease.receivedAtMonotonicMs;
    requirePqc(Number.isSafeInteger(peerNow) && Math.abs(reading.wallTimeMs - peerNow) <= 10_000 + roundTrip, 'time_disagreement');
    return reading;
}
export function wallProgressDiverged(before, after) {
    validateClockReading(before);
    validateClockReading(after);
    if (before.bootId !== after.bootId || after.monotonicMs < before.monotonicMs)
        return true;
    return Math.abs((after.wallTimeMs - before.wallTimeMs) - (after.monotonicMs - before.monotonicMs)) > 2000;
}
