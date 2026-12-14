'use strict';
const { channelForPurpose } = require('../lib/pqApplicationAdapter');
const { createRotationScheduler } = require('../lib/pqc/rotationScheduler.js');
function unavailable() { return Object.assign(new Error('pqc_runtime_unavailable'), { code: 'pqc_runtime_unavailable' }); }
function identity(env) {
    const issuer = env.OIDC_CLIENT_ID || 'videosite', peer = env.SSO_ISSUER;
    const parsed = new URL(env.OIDC_REDIRECT_URI);
    if (typeof issuer !== 'string' || !issuer || /\s/.test(issuer) || typeof peer !== 'string' || !peer
        || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash
        || parsed.pathname !== '/auth/callback') throw unavailable();
    return { issuer, peer, origin: parsed.origin };
}
async function loadCanonicalCore() {
    const [config, runtime, http, state] = await Promise.all([
        import('../lib/pqc/runtimeConfig.js'), import('../lib/pqc/runtime.js'),
        import('../lib/pqc/http.js'), import('../lib/pqc/stateFile.js'),
    ]);
    return { ...config, ...runtime, ...http, ...state };
}
/** Local-only bootstrap precedes every parser/setup/auth path. No peer is needed
 * to validate required local state or expose the directory listener. */
function createPqBootstrap({ env = process.env, loadCore = loadCanonicalCore,
    transport = (url, init) => require('./s2sFetch').s2sFetch(url, init, true),
    installCrypto = (runtime, expected) => require('../lib/oidc').installPqRuntime(runtime, expected),
    installSession = provider => require('./sessionSignature').installSessionPolicy(provider),
} = {}) {
    let state = 'new', required = false, runtime = null, core = null, handler = null, starting = null, closing = null, scheduler = null;
    const start = () => {
        if (starting) return starting;
        starting = (async () => {
            state = 'starting'; core = await loadCore();
            const paths = core.configuredTrustPaths(env);
            if (env.VIDEOSITE_PQ_INSTALL !== undefined &&
                (env.VIDEOSITE_PQ_INSTALL !== '1' || env.PQC_REQUIRED !== '1' || !paths)) throw unavailable();
            if (!paths) { state = 'legacy'; return; }
            required = true;
            if (env.SSO_BACKCHANNEL_PROTOCOL !== '2') throw unavailable();
            const expected = identity(env), raw = env.SETTINGS_SECRET_ENCRYPTION_KEY;
            if (typeof raw !== 'string' || !/^[a-fA-F0-9]{64}$/.test(raw)) throw unavailable();
            const key = Buffer.from(raw, 'hex');
            try {
                runtime = await core.openPqRuntime({ serviceProfile: 'videosite', paths, expectedIssuer: expected.issuer, origin: expected.origin,
                    build: env.PQC_BUILD_ID, privateSealing: { mode: 'aes-256-gcm', key }, transport, channelForPurpose });
            } finally { key.fill(0); }
            if (!runtime.hasPeer(expected.peer)) throw unavailable();
            installCrypto(runtime, expected);
            installSession(() => runtime.sessionPolicy(expected.peer));
            handler = core.createDirectoryHttpHandler({ runtime });
            scheduler = createRotationScheduler(runtime);
            state = 'ready';
        })().catch(async () => {
            state = 'failed';
            if (runtime) await runtime.close().catch(() => {});
            throw unavailable();
        });
        return starting;
    };
    function sendUnavailable(res) { res.set({ 'Cache-Control': 'no-store', 'Retry-After': '5' }); return res.status(503).json({ error: 'pqc_runtime_unavailable' }); }
    return {
        start,
        startRotations() { scheduler?.start(); },
        quiesceRotations() { scheduler?.quiesce(); },
        get required() { return required; },
        get state() { return state; },
        async verifyInstalledIdentity(settings) {
            if (state !== 'ready' || !required || !runtime) throw unavailable();
            const pins = core.loadRuntimeTrustConfig(core.configuredTrustPaths(env).file);
            await require('../lib/pqInstallIdentity').verifyInstalledIdentity(env, pins, runtime, settings);
        },
        async middleware(req, res, next) {
            try { await start(); } catch { return sendUnavailable(res); }
            if (state !== 'ready' && state !== 'legacy') return sendUnavailable(res);
            if (req.url === '/healthz') {
                res.set('Cache-Control', 'no-store');
                if (req.method !== 'GET') return res.status(405).set('Allow', 'GET').json({ error: 'method_not_allowed' });
                try { if (runtime) await runtime.initializeLocal(); } catch { return sendUnavailable(res); }
                return res.json({ status: 'ok', pqc_profile: required ? 'required' : 'legacy', sso_backchannel_protocol: Number(env.SSO_BACKCHANNEL_PROTOCOL || '1') });
            }
            if (handler && await handler(req, res)) return;
            if (required && /^\/(?:api\/install(?:\/|$)|install(?:\.html)?(?:[/?]|$))/i.test(req.url)) return res.status(404).set('Cache-Control', 'no-store').json({ error: 'not_found' });
            if (req.url.startsWith('/pq-directory/')) return res.status(required ? 404 : 503).set('Cache-Control', 'no-store').json({ error: 'trust_unavailable' });
            return next();
        },
        close() {
            if (closing) return closing;
            closing = (async () => {
                try { await start(); } catch { /* Required local failure stays closed. */ }
                state = 'closed';
                try { await scheduler?.settle(); if (runtime) await runtime.close(); }
                finally { if (core) await core.stopStateWriters(); }
            })(); return closing;
        },
        forceClose() { state = 'closed'; core?.killStateWriters(); },
    };
}
const controller = createPqBootstrap();
module.exports = { createPqBootstrap, controller };
