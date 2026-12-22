import { canonicalJson } from './canonical.js';
import { ChallengeBook } from './challenge.js';
import { RECHALLENGE_COOLDOWN_MS, requireFreshDirectory, validateClockReading } from './clock.js';
import { requireVerifiedDirectory, verifyDirectoryReply } from './directory.js';
import { PqcValidationError, requirePqc } from './errors.js';
import { persistReceiverFloor, signaturePermission, validateTrustFloor } from './policy.js';
import { DIRECTORY_CHALLENGE_PATH, SCOPED_DIRECTORY_CHALLENGE_PATH, MAX_CHALLENGE_BYTES, MAX_SIGNED_CHALLENGE_BYTES, MAX_DIRECTORY_PEERS, MAX_DIRECTORY_TOKEN_BYTES, principal, validateAnchor } from './schema.js';
function waitForCooldown(milliseconds, signal) {
    if (signal.aborted)
        return Promise.reject(new DirectoryUnavailable('directory_request_aborted'));
    return new Promise((resolve, reject) => {
        const aborted = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); reject(new DirectoryUnavailable('directory_request_aborted')); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', aborted); resolve(); }, milliseconds);
        signal.addEventListener('abort', aborted, { once: true });
    });
}
export class DirectoryUnavailable extends Error {
    retryAfterMs;
    code = 'trust_unavailable';
    reason;
    constructor(reason = 'directory_unavailable', retryAfterMs) {
        super('Authenticated signing-key information is temporarily unavailable.');
        this.retryAfterMs = retryAfterMs;
        this.name = 'DirectoryUnavailable';
        this.reason = /^[a-z][a-z0-9_]{0,79}$/.test(reason) ? reason : 'directory_unavailable';
    }
}
function unavailable(error, fallback = 'directory_transport_or_store_failed') {
    if (error instanceof DirectoryUnavailable)
        return error;
    return new DirectoryUnavailable(errorCode(error) ?? fallback);
}
function errorCode(error) {
    if (!error || typeof error !== 'object')
        return undefined;
    const code = error.code;
    return typeof code === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(code) ? code : undefined;
}
// Keep adapter diagnostics local and bounded. Native fetch may only report a
// failure after headers, while the managed adapter buffers the entire body.
function transportFailure(error, signal, reading) {
    if (error instanceof DirectoryUnavailable)
        return error;
    const detail = error;
    const issue = detail?.issue;
    if (signal.aborted || detail?.name === 'AbortError' || detail?.name === 'TimeoutError' || issue === 'timeout') {
        const timeout = signal.aborted ? signal.reason?.name === 'TimeoutError' : detail?.name === 'TimeoutError' || issue === 'timeout';
        return new DirectoryUnavailable(timeout ? 'directory_transport_timeout' : 'directory_request_aborted');
    }
    switch (issue) {
        case 'unavailable':
            if (detail?.status)
                return new DirectoryUnavailable('directory_http_unavailable');
            break;
        case 'size': return new DirectoryUnavailable('directory_response_limit');
        case 'format': return new DirectoryUnavailable('directory_response_invalid');
        case 'challenge': return new DirectoryUnavailable('directory_challenged');
        case 'redirect': return new DirectoryUnavailable('directory_http_unavailable');
        case 'tls':
        case 'mtls':
        case 'address':
        case 'origin':
        case 'request':
            return new DirectoryUnavailable('directory_transport_' + issue);
    }
    return new DirectoryUnavailable(reading || issue === 'body' ? 'directory_response_interrupted' : 'directory_transport_failed');
}
async function responseToken(response) {
    if (response.headers.get('cf-mitigated')?.trim().toLowerCase() === 'challenge') {
        await response.body?.cancel().catch(() => { });
        throw new DirectoryUnavailable('directory_challenged');
    }
    if (response.status !== 200 || response.redirected || !/^application\/jose(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel().catch(() => { });
        throw new DirectoryUnavailable('directory_http_unavailable');
    }
    const length = response.headers.get('content-length');
    if (length && /^\d+$/.test(length) && Number(length) > MAX_DIRECTORY_TOKEN_BYTES) {
        await response.body?.cancel().catch(() => { });
        throw new DirectoryUnavailable('directory_response_limit');
    }
    const reader = response.body?.getReader();
    if (!reader)
        throw new DirectoryUnavailable('directory_response_missing');
    const parts = [];
    let size = 0;
    try {
        for (;;) {
            const part = await reader.read();
            if (part.done)
                break;
            size += part.value.byteLength;
            if (size > MAX_DIRECTORY_TOKEN_BYTES)
                throw new DirectoryUnavailable('directory_response_limit');
            parts.push(part.value);
        }
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
        }
        catch {
            throw new DirectoryUnavailable('directory_response_invalid');
        }
    }
    finally {
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}
/** No periodic timers, filesystem or business adapters. A process starts with an empty
 * cache; anchors and URLs come only from explicit trusted configuration. */
export class DirectoryClient {
    options;
    issuers = new Map();
    challenges;
    cache = new Map();
    inFlight = new Map();
    failures = new Map();
    controllers = new Set();
    requester;
    closed = false;
    constructor(options) {
        this.options = options;
        this.requester = principal(options.requester);
        requirePqc(Array.isArray(options.issuers) && options.issuers.length > 0
            && options.issuers.filter(entry => entry.version !== 2).length <= MAX_DIRECTORY_PEERS, 'directory_configuration_invalid');
        requirePqc(options.selfTransport === undefined || options.selfTransport === 'in-process'
            && options.issuers.length === 1 && options.issuers[0]?.issuer === this.requester, 'directory_configuration_invalid');
        this.challenges = new ChallengeBook(undefined, options.selfTransport === 'in-process' ? 0 : undefined);
        requirePqc(options.persistVerified === undefined || typeof options.persistVerified === 'function', 'directory_configuration_invalid');
        requirePqc(typeof options.transport === 'function' && typeof options.confirmClock === 'function'
            && options.floors && options.clock, 'directory_configuration_invalid');
        for (const entry of options.issuers) {
            const issuer = principal(entry.issuer), anchor = validateAnchor(entry.anchor);
            const version = entry.version === undefined ? 1 : entry.version;
            requirePqc(version === 2 ? issuer !== this.requester && typeof entry.signChallenge === 'function'
                : version === 1 && entry.signChallenge === undefined, 'directory_configuration_invalid');
            const expectedPath = version === 2 ? SCOPED_DIRECTORY_CHALLENGE_PATH : DIRECTORY_CHALLENGE_PATH;
            requirePqc(anchor.issuer === issuer && !this.issuers.has(issuer), 'directory_configuration_invalid');
            let url;
            try {
                url = new URL(entry.challengeUrl);
            }
            catch {
                throw new PqcValidationError('directory_url_invalid');
            }
            requirePqc(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
                && url.pathname === expectedPath && url.href === entry.challengeUrl, 'directory_url_invalid');
            this.issuers.set(issuer, Object.freeze({ issuer, anchor: Object.freeze(anchor), challengeUrl: url.href, version,
                ...(entry.signChallenge ? { signChallenge: entry.signChallenge } : {}) }));
        }
    }
    configured(issuer) {
        if (this.closed)
            throw new DirectoryUnavailable('directory_client_closed');
        const entry = this.issuers.get(issuer);
        if (!entry)
            throw new DirectoryUnavailable('directory_issuer_not_configured');
        return entry;
    }
    async currentFloor(value) {
        requireVerifiedDirectory(value);
        requireFreshDirectory(value.lease, this.options.clock.read());
        const read = await this.options.floors.read(value.snapshot.issuer);
        const floor = validateTrustFloor(read.floor);
        requirePqc(floor.version === value.snapshot.version && floor.issuer === value.snapshot.issuer && floor.anchorEpoch === value.snapshot.anchorEpoch
            && floor.revision === value.snapshot.revision && floor.contentDigest === value.contentDigest, 'trust_floor_not_current');
        requireFreshDirectory(value.lease, this.options.clock.read());
    }
    async cached(issuer) {
        // A concurrent refresh can replace this entry while the durable read
        // yields. Never evict its replacement or return an invalidated snapshot.
        for (let attempt = 0; attempt < 2; attempt++) {
            const value = this.cache.get(issuer);
            if (!value)
                return undefined;
            try {
                await this.currentFloor(value);
            }
            catch (error) {
                if (this.cache.get(issuer) !== value)
                    continue;
                this.cache.delete(issuer);
                // Evict the unusable object, but keep its diagnostic for exactly the
                // remaining delay. Another read must never move that deadline.
                const failure = unavailable(error, 'directory_floor_read_failed');
                const now = this.options.clock.read();
                const delay = this.cooldown(issuer, now);
                if (delay > 0)
                    this.failures.set(issuer, { bootId: now.bootId, at: now.monotonicMs, delay, reason: failure.reason });
                throw failure;
            }
            if (this.cache.get(issuer) === value)
                return value;
        }
        throw new DirectoryUnavailable('trust_floor_not_current');
    }
    cooldown(issuer, reading) {
        const send = this.challenges.remainingCooldown(issuer, this.requester, reading);
        const failure = this.failures.get(issuer);
        if (!failure)
            return send;
        const age = reading.monotonicMs - failure.at;
        if (failure.bootId !== reading.bootId || age >= failure.delay) {
            this.failures.delete(issuer);
            return send;
        }
        requirePqc(age >= 0, 'clock_reading_invalid');
        return Math.max(send, failure.delay - age);
    }
    async fetchDirectory(entry) {
        const reading = this.options.clock.read();
        const wait = this.cooldown(entry.issuer, reading);
        if (wait > 0)
            throw new DirectoryUnavailable(this.failures.get(entry.issuer)?.reason ?? 'challenge_rate_limited', wait);
        const pending = this.challenges.issue(entry.issuer, this.requester, reading, entry.version);
        const controller = new AbortController();
        this.controllers.add(controller);
        try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
            const scoped = pending.request.v === 2;
            const body = scoped ? await entry.signChallenge(pending.request)
                : canonicalJson(pending.request, { maxBytes: MAX_CHALLENGE_BYTES });
            if (scoped) {
                requirePqc(typeof body === 'string' && Buffer.byteLength(body) <= MAX_SIGNED_CHALLENGE_BYTES
                    && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(body), 'directory_challenge_invalid');
                this.challenges.assertPending(pending, this.options.clock.read());
                if (this.closed || signal.aborted)
                    throw new DirectoryUnavailable('directory_request_aborted');
            }
            let response, token;
            try {
                response = await this.options.transport(entry.challengeUrl, { method: 'POST', redirect: 'manual', credentials: 'omit',
                    headers: { 'content-type': scoped ? 'application/jose' : 'application/json', accept: 'application/jose' },
                    body, signal });
                token = await responseToken(response);
            }
            catch (error) {
                if (this.options.selfTransport)
                    throw error;
                throw transportFailure(error, signal, response !== undefined);
            }
            const value = await verifyDirectoryReply(token, { anchor: entry.anchor, pending, challenges: this.challenges, clock: this.options.clock });
            if (this.options.persistVerified) {
                requireVerifiedDirectory(value);
                await this.options.persistVerified(value);
                await this.currentFloor(value);
            }
            else {
                await persistReceiverFloor(value, this.options.floors, this.options.clock);
            }
            await this.options.confirmClock(entry.issuer, value);
            await this.currentFloor(value);
            if (this.closed || controller.signal.aborted)
                throw new DirectoryUnavailable('directory_request_aborted');
            this.cache.set(entry.issuer, value);
            this.failures.delete(entry.issuer);
            return value;
        }
        catch (error) {
            this.challenges.cancel(pending);
            const failure = unavailable(error);
            if (!this.closed && !this.options.selfTransport) {
                const end = validateClockReading(this.options.clock.read());
                if (end.bootId === reading.bootId && end.monotonicMs >= reading.monotonicMs) {
                    this.failures.set(entry.issuer, { bootId: end.bootId, at: end.monotonicMs,
                        delay: RECHALLENGE_COOLDOWN_MS, reason: failure.reason });
                }
            }
            throw failure;
        }
        finally {
            this.controllers.delete(controller);
        }
    }
    async refresh(issuer) {
        const entry = this.configured(issuer);
        const existing = this.inFlight.get(issuer);
        if (existing)
            return existing;
        const work = this.fetchDirectory(entry).catch(error => { throw unavailable(error); });
        this.inFlight.set(issuer, work);
        try {
            return await work;
        }
        finally {
            if (this.inFlight.get(issuer) === work)
                this.inFlight.delete(issuer);
        }
    }
    async getVerified(issuer) {
        this.configured(issuer);
        let value;
        try {
            value = await this.cached(issuer);
        }
        catch {
            return this.refresh(issuer);
        }
        if (value && this.options.clock.read().monotonicMs < value.lease.refreshAtMonotonicMs)
            return value;
        try {
            return await this.refresh(issuer);
        }
        catch (error) {
            // Availability within the original hard lease is not an algorithm fallback.
            // A changed durable floor, reboot or hard expiry makes this unusable.
            const remaining = await this.cached(issuer);
            if (remaining)
                return remaining;
            throw unavailable(error);
        }
    }
    /** A switch ACK must be checked against a directory nonce sent during that
     * same readiness attempt. Respect the remote cooldown rather than falling
     * back to a still-live cache. The normal pending nonce keeps its30s bound. */
    async refreshAfter(issuer, after, signal) {
        this.configured(issuer);
        requirePqc(typeof after.bootId === 'string' && Number.isSafeInteger(after.monotonicMs) && after.monotonicMs >= 0, 'directory_freshness_invalid');
        const controller = new AbortController();
        this.controllers.add(controller);
        const cancellation = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
        let waited = 0;
        try {
            for (let attempt = 0; attempt < 3; attempt++) {
                if (this.closed || cancellation.aborted)
                    throw new DirectoryUnavailable('directory_request_aborted');
                const reading = this.options.clock.read();
                requirePqc(reading.bootId === after.bootId && reading.monotonicMs >= after.monotonicMs, 'trust_rechallenge_required');
                const wait = this.cooldown(issuer, reading);
                if (wait > 0) {
                    requirePqc(waited + wait <= RECHALLENGE_COOLDOWN_MS, 'challenge_rate_limited');
                    waited += wait;
                    await (this.options.wait ?? waitForCooldown)(wait, cancellation);
                    if (this.closed || cancellation.aborted)
                        throw new DirectoryUnavailable('directory_request_aborted');
                }
                try {
                    const value = await this.refresh(issuer);
                    if (this.closed || cancellation.aborted)
                        throw new DirectoryUnavailable('directory_request_aborted');
                    if (value.lease.bootId === after.bootId && value.lease.sentAtMonotonicMs >= after.monotonicMs)
                        return value;
                }
                catch (error) {
                    const code = error instanceof DirectoryUnavailable ? error.reason : errorCode(error);
                    if (code !== 'challenge_rate_limited')
                        throw error;
                }
            }
            throw new DirectoryUnavailable('directory_freshness_unavailable');
        }
        finally {
            this.controllers.delete(controller);
        }
    }
    async getBusinessDirectory(issuer) {
        let value = await this.getVerified(issuer);
        try {
            const reading = this.options.clock.assertBusinessTime(issuer, value.lease);
            requirePqc(reading.wallTimeTrusted, 'time_uncertain');
            requireFreshDirectory(value.lease, reading);
            return value;
        }
        catch (error) {
            const code = errorCode(error);
            if (code !== 'time_uncertain' && code !== 'time_disagreement')
                throw error;
            try {
                value = await this.refresh(issuer);
            }
            catch {
                throw new DirectoryUnavailable('time_uncertain');
            }
            try {
                const reading = this.options.clock.assertBusinessTime(issuer, value.lease);
                requirePqc(reading.wallTimeTrusted, 'time_uncertain');
                requireFreshDirectory(value.lease, reading);
                return value;
            }
            catch {
                throw new DirectoryUnavailable('time_uncertain');
            }
        }
    }
    async permission(context) {
        const issuer = context.issuer;
        let value = context.purpose === 'key-readiness' ? await this.getVerified(issuer) : await this.getBusinessDirectory(issuer);
        try {
            return await signaturePermission(value, this.options.floors, context, this.options.clock);
        }
        catch (error) {
            const refreshable = new Set(['operational_key_unavailable', 'operational_keys_unavailable', 'staged_key_business_denied',
                'trust_floor_not_current', 'time_disagreement', 'time_uncertain', 'trust_unavailable', 'trust_rechallenge_required']);
            const code = errorCode(error);
            if (code === 'operational_key_revoked')
                throw unavailable(error);
            if (!code || !refreshable.has(code))
                throw error;
            try {
                // A finished refresh may already have published the new snapshot.
                // Otherwise refresh joins the in-flight request, if any. Both paths
                // run the complete policy, clock and durable-floor checks again.
                const replacement = this.cache.get(issuer);
                value = replacement && replacement !== value ? replacement : await this.refresh(issuer);
            }
            catch (refreshError) {
                if (code === 'time_uncertain' || code === 'time_disagreement')
                    throw new DirectoryUnavailable('time_uncertain');
                if (refreshError instanceof DirectoryUnavailable && refreshError.retryAfterMs) {
                    throw new DirectoryUnavailable(code, refreshError.retryAfterMs);
                }
                throw refreshError;
            }
            try {
                return await signaturePermission(value, this.options.floors, context, this.options.clock);
            }
            catch (again) {
                const repeated = errorCode(again);
                if (repeated && (refreshable.has(repeated) || repeated === 'operational_key_revoked'))
                    throw unavailable(again);
                throw again;
            }
        }
    }
    invalidate(issuer) {
        if (issuer === undefined)
            this.cache.clear();
        else {
            this.configured(issuer);
            this.cache.delete(issuer);
        }
    }
    async close() {
        this.closed = true;
        this.cache.clear();
        this.failures.clear();
        for (const controller of this.controllers)
            controller.abort();
        await Promise.allSettled(this.inFlight.values());
    }
}
