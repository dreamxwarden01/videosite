'use strict';
const crypto = require('node:crypto');
const { signer: checkedSigner, verificationPolicy, verificationEvidence, verifiedArtifactEvidence } = require('./ssoSignaturePolicy');
const codec = require('./ssoProtocolV2');
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Pure crypto adapter. A trusted caller supplies policy on every operation;
 * environment, key storage, network responses and token headers never select it. */
function createVideoOidcCrypto(deps) {
    if (!deps || typeof deps.context !== 'function' || typeof deps.selectSigner !== 'function'
        || typeof deps.verification !== 'function') throw new Error('invalid_signature_dependencies');
    if (deps.loadJose !== undefined && typeof deps.loadJose !== 'function'
        || deps.now !== undefined && typeof deps.now !== 'function') throw new Error('invalid_signature_dependencies');
    const loadJose = deps.loadJose || (() => import('jose')), now = deps.now || (() => Date.now());
    const context = () => {
        const value = deps.context();
        if (!value || typeof value.issuer !== 'string' || !value.issuer || typeof value.clientId !== 'string' || !value.clientId) throw new Error('invalid_signature_context');
        return { issuer: value.issuer, clientId: value.clientId };
    };
    async function select(purpose, legacyOnly = false) {
        const selected = checkedSigner(await deps.selectSigner(purpose));
        if (legacyOnly && selected.algorithm !== 'EdDSA') throw new Error('legacy_signature_required');
        return selected;
    }
    const policy = async (purpose, legacyOnly = false) => verificationPolicy(await deps.verification(purpose), legacyOnly);
    async function signWith(selected, pending) {
        const token = await pending; await selected.assertCurrent(); return token;
    }
    const protocol = value => { if (value !== 1 && value !== 2) throw new Error('invalid_backchannel_protocol'); return value; };
    async function verifiedJwt(token, purpose, options, legacyOnly = false) {
        const trusted = await policy(purpose, legacyOnly), { jwtVerify } = await loadJose();
        const result = await jwtVerify(token, trusted.keys, { ...options, algorithms: trusted.algorithms, currentDate: new Date(now()) });
        await trusted.assertCurrent(result.protectedHeader);
        return { ...result, policy: trusted };
    }
    async function verifyIdTokenWithEvidence(token, expectedNonce) {
        if (typeof expectedNonce !== 'string' || !expectedNonce) throw new Error('nonce_mismatch');
        const { issuer, clientId } = context(), trusted = await policy('id-token'), { jwtVerify, errors } = await loadJose();
        // Pure checks only: the runtime invokes this twice around policy work.
        const validateClaims = (payload, header) => {
            if (payload.nonce !== expectedNonce) throw new Error('nonce_mismatch');
            if (header.alg === 'ML-DSA-65') {
                const at = Math.floor(now() / 1000), issued = payload.iat, expires = payload.exp;
                const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
                if (!Number.isSafeInteger(issued) || !Number.isSafeInteger(expires) || issued < 0 || expires < 0
                    || Object.is(issued, -0) || Object.is(expires, -0) || expires <= issued || expires - issued > 600 || expires <= at
                    || issued > at + 10 || at - issued > 610 || payload.aud !== clientId || payload.azp !== clientId
                    || typeof payload.sub !== 'string' || !uuid.test(payload.sub) || typeof payload.sid !== 'string' || !uuid.test(payload.sid))
                    throw new errors.JWTClaimValidationFailed('invalid_id_token_profile', payload, 'profile', 'check_failed');
            }
        };
        if (trusted.verifyArtifact) {
            const artifact = await trusted.verifyArtifact(token, { audience: clientId, typ: 'JWT', currentDate: new Date(now()) }, validateClaims);
            const evidence = await verifiedArtifactEvidence(artifact, issuer, clientId);
            validateClaims(artifact.payload, artifact.protectedHeader);
            return { payload: artifact.payload, evidence };
        }
        // Only explicitly supplied legacy/test policies lack the artifact API.
        const result = await jwtVerify(token, trusted.keys, { issuer, audience: clientId, algorithms: trusted.algorithms, typ: 'JWT', currentDate: new Date(now()) });
        await trusted.assertCurrent(result.protectedHeader); validateClaims(result.payload, result.protectedHeader);
        return { payload: result.payload, evidence: await verificationEvidence(trusted, result.protectedHeader, issuer) };
    }

    async function verifySsoToken(token, typ) {
        if (!['events+jwt', 'verdict+jwt'].includes(typ)) throw new Error('unsupported_sso_token_type');
        const { issuer, clientId } = context();
        return (await verifiedJwt(token, typ === 'events+jwt' ? 'events-v1' : 'activity-verdict',
            { issuer, audience: clientId, typ, clockTolerance: 10, maxTokenAge: '5 minutes' }, typ === 'events+jwt')).payload;
    }
    return {
        verifyIdTokenWithEvidence,
        async verifyIdToken(token, nonce) { return (await verifyIdTokenWithEvidence(token, nonce)).payload; },
        async signClientAssertion(path) {
            if (typeof path !== 'string' || !/^\/[A-Za-z0-9_/-]+$/.test(path) || path.includes('//')) throw new Error('invalid_assertion_path');
            const { issuer, clientId } = context(), { SignJWT } = await loadJose();
            const purpose = path === '/token' ? 'oidc-token' : path === '/internal/avatar' ? 'avatar'
                : path === '/internal/session-activity' ? 'session-activity' : 'client-assertion';
            const selected = await select(purpose), at = Math.floor(now() / 1000);
            return signWith(selected, new SignJWT({ method: 'POST', path })
                .setProtectedHeader({ alg: selected.algorithm, kid: selected.kid, typ: 'client-assertion+jwt' })
                .setIssuer(clientId).setSubject(clientId).setAudience(issuer).setIssuedAt(at)
                .setExpirationTime(at + 60).setJti(crypto.randomUUID()).sign(selected.key));
        },
        async verifyLogoutToken(token) {
            const { issuer, clientId } = context();
            const { payload } = await verifiedJwt(token, 'logout-token', { issuer, audience: clientId, typ: 'logout+jwt' }, true);
            if (!payload.events?.['http://schemas.openid.net/event/backchannel-logout']) throw new Error('not_a_logout_token');
            if ('nonce' in payload) throw new Error('nonce_present');
            if (!payload.sid && !payload.sub) throw new Error('missing_sid_or_sub');
            return payload;
        },
        verifySsoToken,
        async signEventToken(events, version) {
            protocol(version); const { issuer, clientId } = context(), selected = await select('role-events-v' + version, version === 1);
            if (version === 2) return signWith(selected, codec.signEventsV2(events, { issuer: clientId, ...selected }, issuer, now()));
            const { SignJWT } = await loadJose(), at = Math.floor(now() / 1000);
            return signWith(selected, new SignJWT({ events }).setProtectedHeader({ alg: selected.algorithm, kid: selected.kid, typ: 'events+jwt' })
                .setIssuer(clientId).setSubject(clientId).setAudience(issuer).setIssuedAt(at)
                .setExpirationTime(at + 120).setJti(crypto.randomUUID()).sign(selected.key));
        },
        async verifyEventToken(token, version) {
            if (typeof token !== 'string' || !token || token.length > 262144) throw new Error('invalid_event_token');
            protocol(version); if (version === 1) return verifySsoToken(token, 'events+jwt');
            const { issuer, clientId } = context(), trusted = await policy('events-v2');
            const request = await codec.verifyEventsV2(token, trusted.keys, { issuer, audience: clientId, algorithms: trusted.algorithms, now: now() });
            const { decodeProtectedHeader } = await loadJose(); await trusted.assertCurrent(decodeProtectedHeader(token)); return request;
        },
        async signEventReceipt(request, result, errorCode) {
            const { clientId } = context(), selected = await select('event-receipt-v2');
            return signWith(selected, codec.signReceiptV2(request, { issuer: clientId, ...selected }, result, errorCode, now()));
        },
        async verifyEventReceipt(response, requestToken) {
            const token = await codec.receiptTokenFromResponse(response), { issuer, clientId } = context(), trusted = await policy('event-receipt-v2');
            const result = await codec.verifyReceiptV2(token, requestToken, trusted.keys, { issuer, audience: clientId, algorithms: trusted.algorithms, now: now() });
            const { decodeProtectedHeader } = await loadJose(); await trusted.assertCurrent(decodeProtectedHeader(token)); return result;
        },
        async signAccessQuery(subjects, version) {
            protocol(version);
            if (!Array.isArray(subjects) || !subjects.length || subjects.length > 100 || subjects.some(s => typeof s !== 'string' || !UUID.test(s))
                || new Set(subjects).size !== subjects.length) throw new Error('invalid_subjects');
            const { issuer, clientId } = context(), selected = await select('access-state-v' + version, version === 1);
            if (version === 2) return { token: await signWith(selected, codec.signAccessQueryV2(subjects, { issuer: clientId, ...selected }, issuer, now())) };
            const { SignJWT } = await loadJose(), requestId = crypto.randomUUID(), at = Math.floor(now() / 1000), route = '/backchannel/access-state';
            const token = await signWith(selected, new SignJWT({ method: 'GET', path: route, action: 'access-state', subjects: [...subjects] })
                .setProtectedHeader({ alg: selected.algorithm, kid: selected.kid, typ: 'backchannel-query+jwt' })
                .setIssuer(clientId).setSubject(clientId).setAudience(issuer.replace(/\/$/, '') + route)
                .setIssuedAt(at).setExpirationTime(at + 120).setJti(requestId).sign(selected.key));
            return { token, requestId };
        },
        async verifyAccessReply(token, requestToken) {
            const { issuer, clientId } = context(), trusted = await policy('access-state-reply-v2');
            const result = await codec.verifyAccessReplyV2(token, requestToken, trusted.keys, { issuer, audience: clientId, algorithms: trusted.algorithms, now: now() });
            const { decodeProtectedHeader } = await loadJose(); await trusted.assertCurrent(decodeProtectedHeader(token)); return result;
        },
    };
}
module.exports = { createVideoOidcCrypto };
