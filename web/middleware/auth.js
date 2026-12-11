const { getSession, updateSessionActivity, isSessionValid, deleteSession, deleteUserSessions } = require('../config/session');
const { resolveAuthBundle } = require('../services/permissionService');
const { getUserMeta } = require('../services/cache/userCache');

const SESSION_COOKIE = 'sid';

// Resolve real client IP: Cloudflare header → X-Forwarded-For → socket
function getClientIp(req) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (cfIp) return cfIp;

    const xff = req.headers['x-forwarded-for'];
    if (xff) return xff.split(',')[0].trim();

    return req.socket.remoteAddress || null;
}

// Load user from the cookie. Session resolution always checks SQL membership;
// cached activity, user metadata and permissions cannot revive a deleted row.
function createLoadUser({ signatureGate } = {}) {
    if (!signatureGate || typeof signatureGate.check !== 'function') throw new Error('session_policy_unavailable');
    return async function loadUser(req, res, next) {
    res.locals.user = null;

    const sessionId = req.cookies[SESSION_COOKIE];
    if (!sessionId) return next();

    try {
        const session = await getSession(sessionId);
        if (!session) {
            res.clearCookie(SESSION_COOKIE);
            return next();
        }

        if (!(await signatureGate.check(session.sso_signature_evidence))) {
            // Local replacement only: preserve the SSO master session and its
            // terminal fence so the normal SSO flow can establish a fresh SID.
            await deleteSession(sessionId);
            res.clearCookie(SESSION_COOKIE);
            return next();
        }

        // Absolute TTL check (max_days). Idle TTL is enforced by Redis expiry.
        const valid = await isSessionValid(session);
        if (!valid) {
            await deleteSession(sessionId);
            res.clearCookie(SESSION_COOKIE);
            return next();
        }

        // Look up user metadata from cache (replaces the old session→users JOIN).
        let userMeta = await getUserMeta(session.user_id);
        if (!userMeta) {
            // User row vanished — kill the orphan session.
            await deleteSession(sessionId);
            res.clearCookie(SESSION_COOKIE);
            return next();
        }

        const authorityService = require('../services/ssoRoleAuthority').service();
        let authority = await authorityService.sessionState(session.user_id);
        if (authority?.effects_pending) {
            await authorityService.completeEffects(authority.subject_id);
            authority = await authorityService.sessionState(session.user_id);
        }
        if (authority?.effects_pending) return next();
        if (!require('../lib/ssoRoleProtocol').sessionPermitted(authority, session.sso_role_generation || '0')) {
            await deleteSession(sessionId);
            res.clearCookie(SESSION_COOKIE);
            return next();
        }

        // Update last_seen + ip + ua in Redis. The periodic flusher drains
        // these to DB every 15 min — the per-request DB write is gone.
        await updateSessionActivity(sessionId, getClientIp(req), req.headers['user-agent'] || null);

        // Tell the SSO this session is in use, so its idle window reflects real
        // activity instead of only SSO-side traffic. Coalesced to ~5 min per
        // session inside the service, so this is a single Redis probe on the hot
        // path. Deliberately NOT awaited — it must never add latency here — which
        // also means it escapes the try/catch below, hence the explicit .catch().
        require('../services/ssoActivity')
            .reportActivity(sessionId, session.sso_sid, session.last_seen, session.user_id)
            .catch((e) => console.error('activity report failed:', e.message));

        // Resolve permissions + permission_level in one cached bundle (2 Redis GETs).
        let bundle = await resolveAuthBundle(session.user_id);
        if (authority && (bundle.role_id !== authority.role_id || userMeta.role_id !== authority.role_id)) {
            // A cache read begun before the SQL commit can finish after its
            // invalidation. Never authorize with that stale cached role pointer.
            await require('../services/userService').invalidateUserCaches(session.user_id);
            userMeta = await getUserMeta(session.user_id);
            bundle = await resolveAuthBundle(session.user_id);
            if (!userMeta || bundle.role_id !== authority.role_id || userMeta.role_id !== authority.role_id) {
                res.clearCookie(SESSION_COOKIE);
                return next();
            }
        }
        const { permissions, permission_level } = bundle;

        // Permission/authority reads may have waited while policy changed.
        if (!(await signatureGate.check(session.sso_signature_evidence))) {
            await deleteSession(sessionId);
            res.clearCookie(SESSION_COOKIE);
            return next();
        }
        res.locals.user = {
            user_id: session.user_id,
            username: userMeta.username,
            display_name: userMeta.display_name,
            sso_avatar: userMeta.sso_avatar || null,
            email: userMeta.email || null,
            role_id: userMeta.role_id,
            permissions,
            permission_level,
            session_id: sessionId,
        };
        // Persistent users may not revisit /auth/login for weeks. Retire the
        // old full-token cookie on their next authenticated API request too.
        // This middleware remains scoped to /api and /auth; never mount this
        // cookie write on public JWKS, static assets or the cacheable SPA shell.
        if (Object.prototype.hasOwnProperty.call(req.cookies, 'oidc_idt')) {
            res.clearCookie('oidc_idt', { path: '/', httpOnly: true,
                secure: process.env.OIDC_COOKIE_SECURE !== 'false', sameSite: 'lax' });
        }
    } catch (err) {
        console.error('Error loading user session:', err.message);
        // An unknown policy or unavailable SQL/Redis is not a logout.
        res.setHeader?.('Retry-After', '5');
        return res.status(503).json({ error: 'Authentication temporarily unavailable', code: 'authentication_unavailable' });
    }

    next();
    };
}
const loadUser = createLoadUser({ signatureGate: { check: value => require('../services/sessionSignature').checkSessionSignature(value) } });

// Require authentication - redirect to login or return 401
function requireAuth(req, res, next) {
    if (!res.locals.user) {
        // Check if this is an API request (use originalUrl — req.path is relative to mount point)
        if (req.originalUrl.startsWith('/api/') || req.xhr || req.headers.accept === 'application/json') {
            return res.status(401).json({ error: 'Authentication required' });
        }
        const returnTo = req.originalUrl === '/' ? '' : '?returnTo=' + encodeURIComponent(req.originalUrl);
        return res.redirect('/auth/login' + returnTo);
    }
    next();
}

module.exports = { createLoadUser, loadUser, requireAuth, SESSION_COOKIE, getClientIp };
