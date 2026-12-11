import fs from 'node:fs';
import { DurableState } from './durableState.js';
export class ClockUncertain extends Error {
    code = 'time_uncertain';
    constructor() { super('time_uncertain'); }
}
const bad = () => { throw new ClockUncertain(); };
const milliseconds = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const boot = (value) => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
let cachedLinuxSample;
export function validateClockFloor(value) {
    const v = value;
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join(',') !== 'bootId,lowerBoundMs,monotonicMs,version,wallTimeMs'
        || v.version !== 1 || !boot(v.bootId) || !milliseconds(v.monotonicMs) || !milliseconds(v.wallTimeMs)
        || !milliseconds(v.lowerBoundMs) || v.lowerBoundMs > v.wallTimeMs + 2000)
        return bad();
    return { version: 1, bootId: v.bootId, monotonicMs: v.monotonicMs, wallTimeMs: v.wallTimeMs, lowerBoundMs: v.lowerBoundMs };
}
export function sampleLinuxClock() {
    if (process.platform !== 'linux')
        return bad();
    try {
        const uptime = fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0];
        if (typeof uptime !== 'string' || !/^\d+\.\d{2}$/.test(uptime))
            return bad();
        // Always sample boot time: a suspended process must not retain a stale
        // monotonic lease. Only the boot-id and coarse RTC reads are amortized.
        const monotonicMs = Math.round(Number(uptime) * 1000), wallTimeMs = Date.now();
        const elapsed = cachedLinuxSample ? monotonicMs - cachedLinuxSample.monotonicMs : -1;
        if (cachedLinuxSample && elapsed >= 0 && elapsed < 20
            && Math.abs((wallTimeMs - cachedLinuxSample.wallTimeMs) - elapsed) <= 2) {
            return { ...cachedLinuxSample, monotonicMs, wallTimeMs, rtcTimeMs: cachedLinuxSample.rtcTimeMs + elapsed };
        }
        const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        const rtc = fs.readFileSync('/sys/class/rtc/rtc0/since_epoch', 'utf8').trim();
        if (!boot(bootId) || !/^\d{1,12}$/.test(rtc))
            return bad();
        const sample = { bootId, monotonicMs, wallTimeMs, rtcTimeMs: Number(rtc) * 1000 };
        if (![sample.monotonicMs, sample.wallTimeMs, sample.rtcTimeMs].every(milliseconds))
            return bad();
        cachedLinuxSample = sample;
        return { ...sample };
    }
    catch {
        return bad();
    }
}
/** OS/RTC integrity is an explicit assumption, not supplied by peer signatures.
 * Co-located peers share a clock; agreement cannot authenticate UTC independently.
 * CLOCK_BOOTTIME (/proc/uptime) includes suspend and survives process restarts.
 */
export class LinuxClockGuard {
    store;
    sample;
    constructor(store, sample = sampleLinuxClock) {
        this.store = store;
        this.sample = sample;
    }
    inspect() {
        const record = this.store.read(), floor = validateClockFloor(record.value), sample = this.sample();
        if (!boot(sample.bootId) || ![sample.monotonicMs, sample.wallTimeMs, sample.rtcTimeMs].every(milliseconds))
            return bad();
        const sameBoot = floor.bootId === sample.bootId;
        const elapsed = sameBoot ? sample.monotonicMs - floor.monotonicMs : 0;
        if (elapsed < 0)
            return bad();
        const lower = floor.lowerBoundMs + elapsed;
        const wallProgress = sample.wallTimeMs - floor.wallTimeMs;
        const sane = sample.wallTimeMs + 2000 >= lower
            && Math.abs(sample.wallTimeMs - sample.rtcTimeMs) <= 10_000
            && (!sameBoot || Math.abs(wallProgress - elapsed) <= 2000);
        return { record, floor, sample, sameBoot, sane, lower };
    }
    read() {
        const observed = this.inspect();
        return { bootId: observed.sample.bootId, monotonicMs: observed.sample.monotonicMs,
            wallTimeMs: observed.sample.wallTimeMs, wallTimeTrusted: observed.sameBoot && observed.sane };
    }
    /** Called only after a nonce-fresh response authenticated by an installed PQ
     * anchor. A clock step cannot rebase itself merely because a peer agrees.
     * The directory ratchet may be accepted even when this time check rejects it.
     */
    async confirmPeerTime(peerWallTimeSeconds, requestStartedMs, requestBootId) {
        if (!milliseconds(peerWallTimeSeconds) || !milliseconds(requestStartedMs) || !boot(requestBootId))
            return bad();
        for (let attempt = 0; attempt < 3; attempt++) {
            const value = this.inspect(), elapsed = value.sample.monotonicMs - requestStartedMs;
            if (!value.sane || value.sample.bootId !== requestBootId || elapsed < 0 || elapsed > 30_000
                || !Number.isSafeInteger(peerWallTimeSeconds * 1000)
                || Math.abs(value.sample.wallTimeMs - peerWallTimeSeconds * 1000) > 10_000 + elapsed)
                return bad();
            const next = { version: 1, bootId: value.sample.bootId, monotonicMs: value.sample.monotonicMs,
                wallTimeMs: value.sample.wallTimeMs, lowerBoundMs: Math.max(value.lower, value.sample.wallTimeMs) };
            if (await this.store.compareAndSwap(value.record.generation, next))
                return;
        }
        return bad();
    }
    assertBusinessTime(_issuer, lease) {
        const result = this.read();
        if (!result.wallTimeTrusted)
            return bad();
        if (lease) {
            const age = result.monotonicMs - lease.receivedAtMonotonicMs;
            const roundtrip = lease.receivedAtMonotonicMs - lease.sentAtMonotonicMs;
            if (lease.bootId !== result.bootId || !milliseconds(age) || !milliseconds(roundtrip) || roundtrip > 30_000
                || !milliseconds(lease.publisherTimeSeconds) || !Number.isSafeInteger(lease.publisherTimeSeconds * 1000)
                || result.monotonicMs >= lease.expiresAtMonotonicMs
                || Math.abs(result.wallTimeMs - (lease.publisherTimeSeconds * 1000 + age)) > 10_000 + roundtrip)
                return bad();
        }
        return result;
    }
}
export function createLinuxClockGuard(file, issuer, storeId) {
    return new LinuxClockGuard(new DurableState(file, { issuer, storeId, kind: 'clock-floor' }, validateClockFloor));
}
