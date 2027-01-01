// OIDC relying-party auth routes. Replaces the old password-login flow:
// videosite no longer authenticates anyone — primary login is the DreamSSO.
//   GET  /auth/login    -> PKCE+state+nonce, 302 to the SSO /authorize
//   GET  /auth/callback -> exchange code, verify id_token, find/JIT user, set sid
//   GET  /auth/error    -> standalone failure page with a Retry button
//   POST /auth/logout   -> kill the local session, return the SSO end_session URL
const express = require('express');
const router = express.Router();
const oidc = require('../lib/oidc');
const flowStore = require('../services/oidcFlowStore');
const { checkSessionSignature } = require('../services/sessionSignature');
const { unavailable: sessionPolicyUnavailable } = require('../lib/sessionSignaturePolicy');
const { createSession, deleteSession, deleteSessionsBySsoSid, getSessionMaxDays, getSession, isSessionValid, stampSessionStepup } = require('../config/session');
const { STEPUP_METHODS, STEPUP_PRECHECK_BUFFER_MS, STEPUP_WINDOW_MS, stepupState, scenarioPolicy, stepupMethodsForLevel, windowSecondsFor } = require('../middleware/stepup');
const { SESSION_COOKIE, getClientIp } = require('../middleware/auth');
const { findOrCreateBySub, recordSignIn } = require('../services/userService');

const FLOW_COOKIE = 'oidc_flow';
// Dockerfile sets NODE_ENV=production and the site is HTTPS (Caddy), so cookies
// are Secure in normal operation. OIDC_COOKIE_SECURE=false is an escape hatch
// for a plain-HTTP dev run.
const cookieSecure = process.env.OIDC_COOKIE_SECURE !== 'false';

// Older builds stored the complete ID token at Express's default root path.
// DreamSSO uses its own session cookie at /logout and does not consume an
// id_token_hint at /authorize. Retire that browser copy without touching the
// opaque local session or any other in-flight flow cookie.
function clearLegacyIdToken(req, res) {
  if (Object.prototype.hasOwnProperty.call(req.cookies || {}, 'oidc_idt')) {
    res.clearCookie('oidc_idt', { path: '/', httpOnly: true, secure: cookieSecure, sameSite: 'lax' });
  }
}

// Separate opaque cookies preserve concurrent browser flows. All nonce, PKCE
// and identity binding fields live only in server-side TTL records.
const FLOW_COOKIE_PREFIX = 'oidc_flow_';
const MAX_CONCURRENT_FLOWS = 5;
const FLOW_TTL_MS = 10 * 60 * 1000;
// NumericDate claims have second precision; allow bounded issuer clock skew.
const STEPUP_CLOCK_SKEW_MS = 30 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function subjectId(value) {
  if (typeof value !== 'string') return null;
  const id = value.replace(/-/g, '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(id) ? id : null;
}
function ssoSid(value) { return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null; }
function stepupTimeCurrent(flow, authTime, now) {
  return Number.isSafeInteger(flow.startedAt) && flow.startedAt > 0
    && now - flow.startedAt >= -STEPUP_CLOCK_SKEW_MS
    && now - flow.startedAt < FLOW_TTL_MS
    && Number.isSafeInteger(authTime) && authTime > 0
    && authTime * 1000 >= flow.startedAt - STEPUP_CLOCK_SKEW_MS
    && authTime * 1000 <= now + STEPUP_CLOCK_SKEW_MS;
}

// State is base64url from crypto.randomBytes, so it is already a valid cookie
// name character set; validate anyway before using it to build a name.
const FLOW_STATE_RE = /^[A-Za-z0-9_-]{8,128}$/;

function flowCookieName(state) { return FLOW_COOKIE_PREFIX + state; }
function flowCookieOpts() {
  return { httpOnly: true, secure: cookieSecure, sameSite: 'lax', maxAge: FLOW_TTL_MS };
}
function flowCookieNames(req) {
  return Object.keys(req.cookies || {}).filter((n) => n.startsWith(FLOW_COOKIE_PREFIX));
}

function flowClearOpts() { return { httpOnly: true, secure: cookieSecure, sameSite: 'lax', path: '/' }; }
function flowUnavailable(res) {
  res.setHeader?.('Cache-Control', 'no-store'); res.setHeader?.('Retry-After', '5');
  return res.status(503).json({ error: 'Authentication temporarily unavailable', code: 'authentication_unavailable' });
}
async function pushFlow(req, res, flow) {
  const opaque = await flowStore.saveFlow(flow, getClientIp(req));
  if (opaque === null) {
    res.setHeader?.('Cache-Control', 'no-store'); res.setHeader?.('Retry-After', '60');
    res.status(429).json({ error: 'Too many sign-in attempts. Try again in a minute.', code: 'login_rate_limited' });
    return false;
  }
  const names = flowCookieNames(req);
  if (names.length >= MAX_CONCURRENT_FLOWS) for (const name of names.slice(0, names.length - MAX_CONCURRENT_FLOWS + 1)) res.clearCookie(name, flowClearOpts());
  res.cookie(flowCookieName(flow.state), opaque, flowCookieOpts());
  return true;
}
async function takeFlow(req, res, state) {
  if (!state || !FLOW_STATE_RE.test(state)) return null;
  const name = flowCookieName(state), opaque = req.cookies && req.cookies[name];
  const flow = await flowStore.consumeFlow(opaque, state);
  // Wrong state, unavailable storage and unknown records never clear another
  // valid opaque cookie. Unsigned pre-upgrade JSON is deliberately not read.
  if (flow) res.clearCookie(name, flowClearOpts());
  return flow;
}

function sanitizeReturnTo(rt) {
  if (!rt || typeof rt !== 'string') return '/';
  // Keep stored flow metadata and eventual redirects bounded.
  if (rt.length > 512) return '/';
  // Reject protocol-relative ('//'), absolute ('://'), and the backslash variant
  // ('/\\evil.com' — browsers treat '\' as '/', so it resolves off-origin and
  // encodeUrl leaves '\' unescaped in the Location header).
  if (!rt.startsWith('/') || rt.startsWith('//') || rt.includes('://') || /[\\\x00-\x1f\x7f]/.test(rt)) return '/';
  return rt;
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// Standalone sign-in error page (not the SPA): code/detail + a Retry button.
function renderAuthErrorPage(code, detail) {
  return `<!DOCTYPE html><meta charset="utf-8"><title>Sign-in failed</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/fonts/ui-inter-32b1c1d253ef89d7/fonts.css" />
<body style="font-family:var(--font-ui,system-ui,sans-serif);max-width:520px;margin:12vh auto;padding:0 20px;color:#1f2330">
  <h1 style="font-size:20px;margin-bottom:4px">Couldn't sign you in</h1>
  <p style="color:#5b6472">Something went wrong while completing sign-in. You can try again.</p>
  <pre style="background:#f4f5f7;border:1px solid #e3e6ea;border-radius:8px;padding:12px;white-space:pre-wrap;word-break:break-word;color:#7a2230;font-size:13px">${esc(code || 'unknown')}${detail ? '\n' + esc(detail) : ''}</pre>
  <p style="margin-top:24px"><a href="/auth/login" style="display:inline-block;background:#1a73e8;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Try again</a></p>
</body>`;
}

// GET /auth/login -> bounce to the SSO.
router.get('/auth/login', async (req, res) => {
  clearLegacyIdToken(req, res);
  const returnTo = sanitizeReturnTo(req.query.returnTo);
  // Already signed in (loadUser ran): no need to round-trip the SSO.
  if (res.locals.user) return res.redirect(returnTo);

  const { verifier, challenge, state, nonce } = oidc.beginFlow();
  try { if (!await pushFlow(req, res, { verifier, state, nonce, returnTo })) return; } catch { return flowUnavailable(res); }
  res.redirect(oidc.authorizeUrl({ challenge, state, nonce }));
});

// GET /auth/stepup/start -> begin the SSO step-up ceremony. Unlike /auth/login this
// forces the SSO round-trip even though the user is signed in, and passes the app's
// accepted method set. The server-side flow carries purpose+required
// so the shared /auth/callback records and enforces it. The client saved its draft
// (sessionStorage) before navigating here.
router.get('/auth/stepup/start', async (req, res) => {
  clearLegacyIdToken(req, res);
  const returnTo = sanitizeReturnTo(req.query.returnTo);
  if (!res.locals.user) {
    // No live session -> the page they land on will bounce through /auth/login.
    return res.redirect('/auth/login?returnTo=' + encodeURIComponent(returnTo));
  }
  // The client conveys the scenario's accepted set (from the gate's 403). Whitelist
  // it to strong factors — the gate re-checks against the server policy on resubmit,
  // so this only chooses which factor the SSO prompts for.
  const reqParam = typeof req.query.required === 'string' ? req.query.required : '';
  const whitelisted = [...new Set(reqParam.split(',').map((s) => s.trim()).filter((m) => m === 'totp' || m === 'passkey'))];
  const required = whitelisted.length ? whitelisted : STEPUP_METHODS;
  // Capture the original SQL-backed local/SSO session, rather than relying on an
  // id_token hint (which is only a hint). A later login by the same user must not
  // receive this flow's proof.
  const current = res.locals.user;
  let session;
  try {
    session = await getSession(current.session_id);
    if (!session || !(await isSessionValid(session)) || !ssoSid(session.sso_sid) || !subjectId(current.user_id)
        || subjectId(session.user_id) !== subjectId(current.user_id)) {
      return res.redirect(stepupReturn({ returnTo }, 'failed'));
    }
  } catch (err) {
    console.error('step-up start failed:', err.message);
    return res.redirect(stepupReturn({ returnTo }, 'error'));
  }
  const { verifier, challenge, state, nonce } = oidc.beginFlow();
  try { if (!await pushFlow(req, res, { verifier, state, nonce, returnTo, purpose: 'stepup', required,
    sessionId: current.session_id, subjectId: subjectId(session.user_id),
    ssoSid: ssoSid(session.sso_sid), startedAt: Date.now() })) return; } catch { return flowUnavailable(res); }
  const extra = { stepup: required.join(',') };
  res.redirect(oidc.authorizeUrl({ challenge, state, nonce, extra }));
});

// GET /auth/stepup/status -> the client pre-check. Reports whether THIS session
// already satisfies a fresh step-up and how long it has left, so the SPA can
// pre-empt a redirect on modal-open when the window is thin. Reads videosite's own
// session state — never the SSO.
router.get('/auth/stepup/status', async (req, res) => {
  const user = res.locals.user;
  if (!user) return res.status(401).json({ error: 'Authentication required' });
  // A scenario narrows the accepted set (via its policy level); without one, the
  // strong superset is used. Freshness is measured against that set.
  const scenario = typeof req.query.scenario === 'string' ? req.query.scenario : null;
  let methods = STEPUP_METHODS;
  let windowMs = STEPUP_WINDOW_MS;
  let policy = null;
  if (scenario) {
    policy = await scenarioPolicy(scenario);
    methods = stepupMethodsForLevel(policy.level);
    windowMs = (await windowSecondsFor(policy)) * 1000;
  }
  // A disabled scenario is a no-op at the gate, so the pre-check (only ever run for
  // a write action) must report satisfied — otherwise every guarded button would
  // spuriously challenge in the default, step-up-off state.
  if (policy && !policy.enabled) {
    return res.json({ satisfied: true, enabled: false, method: null, seconds_left: windowMs / 1000, accepted: methods, buffer_seconds: 0 });
  }
  const st = await stepupState(user.session_id, methods, windowMs);
  // Buffer can't exceed half the window (short windows would otherwise always
  // read as "too thin" and over-challenge).
  const bufferSeconds = Math.min(Math.floor(STEPUP_PRECHECK_BUFFER_MS / 1000), Math.floor(windowMs / 2000));
  res.json({
    satisfied: st.satisfied,
    method: st.method,
    seconds_left: st.secondsLeft,
    accepted: methods,
    buffer_seconds: bufferSeconds,
  });
});

// A step-up return: bounce back to the page the user was on, tagging the outcome so
// the SPA can restore the draft / show the right banner or error card.
function stepupReturn(flow, outcome) {
  const rt = sanitizeReturnTo(flow.returnTo);
  return rt + (rt.includes('?') ? '&' : '?') + 'stepup=' + encodeURIComponent(outcome);
}

// The step-up half of the callback: verify the token, bind identity to THIS session
// (sub-match), re-check the factor, stamp the sudo window. Never creates/rotates a
// session — the user keeps the one they have; we only record the fresh factor.
async function handleStepupCallback(req, res, flow) {
  try {
    const current = res.locals.user;
    // Old unbound flows, logout, and any local-session replacement fail closed.
    // Do not exchange a proof intended for another browser login.
    if (!current || !flow.sessionId || current.session_id !== flow.sessionId
        || req.cookies[SESSION_COOKIE] !== flow.sessionId
        || !flow.subjectId || subjectId(current.user_id) !== flow.subjectId
        || !ssoSid(flow.ssoSid)) {
      return res.redirect(stepupReturn(flow, 'failed'));
    }
    const tok = await oidc.exchangeCode(String(req.query.code), flow.verifier);
    const claims = await oidc.verifyIdToken(tok.id_token, flow.nonce);

    // Re-read after the network round-trip: loadUser may have run before logout
    // or revocation. getSession includes the persistent terminal-SID fence.
    const session = await getSession(flow.sessionId);
    if (!session || !(await isSessionValid(session))
        || subjectId(session.user_id) !== flow.subjectId
        || ssoSid(session.sso_sid) !== flow.ssoSid
        || subjectId(claims.sub) !== flow.subjectId
        || ssoSid(claims.sid) !== flow.ssoSid) {
      return res.redirect(stepupReturn(flow, 'account'));
    }

    if (!(await checkSessionSignature(session.sso_signature_evidence))) {
      await deleteSession(flow.sessionId);
      res.clearCookie(SESSION_COOKIE);
      return res.redirect('/auth/login?returnTo=' + encodeURIComponent(sanitizeReturnTo(flow.returnTo)));
    }

    // Freshness guard: ONLY the SSO's fresh-challenge step-up fork stamps this acr.
    // A silently-reused login code echoes the original login's acr/amr, so requiring
    // this acr stops a stale strong-factor session from satisfying a step-up without
    // a fresh factor actually being proven.
    if (claims.acr !== 'urn:dreamsso:stepup') {
      return res.redirect(stepupReturn(flow, 'failed'));
    }

    // Map the returned factor and re-check it against the requested set. The SSO
    // already enforced this — this is the "didn't satisfy" guard (stray method /
    // clock skew) that stops a redirect loop.
    const amr = Array.isArray(claims.amr) ? claims.amr : [];
    const method = amr.includes('passkey') ? 'passkey'
      : amr.includes('otp') ? 'totp'
      : amr.includes('email') ? 'email' : 'password';
    const want = Array.isArray(flow.required) ? flow.required : STEPUP_METHODS;
    if (!want.includes(method)) return res.redirect(stepupReturn(flow, 'failed'));

    // Check after all awaited reads, and preserve the factor's actual proof time:
    // leaving a callback open must not restart a full sudo window on receipt.
    const now = Date.now();
    if (!stepupTimeCurrent(flow, claims.auth_time, now)) return res.redirect(stepupReturn(flow, 'failed'));
    const stamped = await stampSessionStepup(flow.sessionId, method, {
      userId: flow.subjectId, ssoSid: flow.ssoSid, expiresAt: flow.startedAt + FLOW_TTL_MS,
      authenticatedAt: new Date(Math.min(claims.auth_time * 1000, now)),
    });
    return res.redirect(stepupReturn(flow, stamped ? 'done' : 'failed'));
  } catch (err) {
    if (err.code === 'session_policy_unavailable') {
      res.setHeader?.('Retry-After', '5');
      return res.status(503).json({ error: 'Authentication temporarily unavailable', code: 'authentication_unavailable' });
    }
    console.error('step-up callback failed:', err.message);
    return res.redirect(stepupReturn(flow, 'error'));
  }
}

// GET /auth/callback -> exchange the code and establish the session.
router.get('/auth/callback', async (req, res) => {
  clearLegacyIdToken(req, res);
  const returnedState = typeof req.query.state === 'string' ? req.query.state : '';
  const pendingCount = flowCookieNames(req).length;
  // Claim only the flow this callback belongs to; any others stay valid.
  let flow;
  try { flow = await takeFlow(req, res, returnedState) || {}; } catch { return flowUnavailable(res); }
  const isStepup = flow.purpose === 'stepup';

  if (req.query.error) {
    // A step-up cancel / enroll-declined comes back as access_denied -> user cancel
    // (silent, action stays blocked). Any other error (e.g. the attempt-cap's
    // login_required) -> the "didn't complete" card.
    if (isStepup) {
      return res.redirect(stepupReturn(flow, req.query.error === 'access_denied' ? 'cancel' : 'failed'));
    }
    const q = '?code=' + encodeURIComponent(req.query.error) +
      (req.query.error_description ? '&detail=' + encodeURIComponent(req.query.error_description) : '');
    return res.redirect('/auth/error' + q);
  }
  if (!req.query.code || !flow.state || req.query.state !== flow.state) {
    // bad_state used to fail silently, which left no way to tell a clobbered
    // cookie from an expired one from a host mismatch. Log the distinguishing
    // facts (never the code or the state values themselves — both are live
    // credentials): whether the browser sent a cookie at all, how many flows
    // it held, and which host served this callback. A missing cookie on a host
    // that differs from the one that served /auth/login means the cookie is
    // host-scoped to the wrong name; zero pending flows means it expired or was
    // already consumed; pending > 0 with no match means a genuine mismatch.
    console.warn('auth callback bad_state:', JSON.stringify({
      host: req.headers.host,
      hasCode: !!req.query.code,
      hasStateParam: !!returnedState,
      legacyCookiePresent: Object.prototype.hasOwnProperty.call(req.cookies || {}, FLOW_COOKIE),
      pendingFlows: pendingCount,
      stepup: isStepup,
    }));
    if (isStepup) return res.redirect(stepupReturn(flow, 'error'));
    return res.redirect('/auth/error?code=bad_state');
  }

  if (isStepup) return handleStepupCallback(req, res, flow);

  try {
    const tok = await oidc.exchangeCode(String(req.query.code), flow.verifier);
    const { payload: claims, evidence } = await oidc.verifyIdTokenWithEvidence(tok.id_token, flow.nonce);
    if (!(await checkSessionSignature(evidence))) throw sessionPolicyUnavailable();

    const user = await findOrCreateBySub(claims);

    // Login claims obey the same per-subject watermark as event deliveries.
    // An older login response cannot undo a role event received in flight.
    const authorityService = require('../services/ssoRoleAuthority').service();
    const authority = await authorityService.applyLogin(claims);
    user.role_id = authority.role_id;

    // A versioned login updates profile and picture atomically. Retain the
    // old no-picture behavior only for unversioned tokens and legacy rows.
    if (claims.profile_revision === undefined && user.profile_revision == null) {
      const pic = typeof claims.picture === 'string' ? claims.picture : null;
      if ((user.sso_avatar ?? null) !== pic) {
        const { applyAvatar } = require('../services/avatarService');
        await applyAvatar(String(claims.sub).replace(/-/g, '').toLowerCase(), pic)
          .catch((e) => console.error('avatar apply at login failed:', e.message));
      }
    }

    // Org name claim (the SSO's site_name): mirror it for the profile menu.
    if (typeof claims.site_name === 'string' && claims.site_name.trim()) {
      const { getSetting } = require('../services/cache/settingsCache');
      if ((await getSetting('sso_org_name', '')) !== claims.site_name) {
        const { setSetting } = require('../services/tokenService');
        await setSetting('sso_org_name', claims.site_name);
      }
    }

    // Rotate: one app session per SSO session — drop the browser's prior videosite
    // session for this SSO session (e.g. after a silent re-auth on browser reopen).
    if (!(await checkSessionSignature(evidence))) throw sessionPolicyUnavailable();
    const ssoSid = typeof claims.sid === 'string' ? claims.sid : null;
    if (ssoSid) await deleteSessionsBySsoSid(ssoSid);

    // Session durability follows the SSO's KMSI claims: persistent -> expiring
    // cookie capped at min(our absolute window, the SSO session's sess_exp);
    // transient -> browser-session cookie. Validity logic enforces sess_exp too.
    const persistent = claims.sess_persistent === true;
    const ssoExpMs = typeof claims.sess_exp === 'number' ? claims.sess_exp * 1000 : null;
    const sessionId = await createSession(
      user.user_id, req.headers['user-agent'] || null, getClientIp(req), ssoSid,
      ssoExpMs ? new Date(ssoExpMs) : null, authority.session_generation, evidence,
    );
    const currentAuthority = await authorityService.read(claims.sub);
    if (!currentAuthority || !require('../lib/ssoRoleProtocol').sessionPermitted(currentAuthority, authority.session_generation)) {
      await deleteSession(sessionId);
      return res.redirect('/auth/error?code=role_out_of_sync');
    }
    if (!(await checkSessionSignature(evidence))) {
      await deleteSession(sessionId);
      throw sessionPolicyUnavailable();
    }
    const baseCookie = { httpOnly: true, secure: cookieSecure, sameSite: 'lax' };
    let cookieOpts = baseCookie;
    if (persistent) {
      const maxDays = await getSessionMaxDays();
      const capMs = Math.min(Date.now() + maxDays * 24 * 60 * 60 * 1000, ssoExpMs ?? Infinity);
      cookieOpts = { ...baseCookie, expires: new Date(capMs) };
    }
    // A verified profile, a grant and even a newly created session can
    // precede a failed callback. Record completion only at cookie issuance.
    if (!user.has_signed_in) {
      try {
        await recordSignIn(user.user_id, sessionId);
      } catch {
        await deleteSession(sessionId);
        throw sessionPolicyUnavailable();
      }
    }
    res.cookie(SESSION_COOKIE, sessionId, cookieOpts);

    return res.redirect(sanitizeReturnTo(flow.returnTo));
  } catch (err) {
    if (err.code === 'session_policy_unavailable') {
      res.setHeader?.('Retry-After', '5');
      return res.status(503).json({ error: 'Authentication temporarily unavailable', code: 'authentication_unavailable' });
    }
    const detail = err.message === 'token_endpoint_error'
      ? (err.detail && err.detail.error) || 'token_exchange_failed'
      : err.message;
    console.error('OIDC callback failed:', err.message);
    return res.redirect('/auth/error?code=' + encodeURIComponent(detail || 'callback_failed'));
  }
});

// GET /auth/error
router.get('/auth/error', (req, res) => {
  res.status(400).type('html').send(renderAuthErrorPage(req.query.code, req.query.detail));
});

// POST /auth/logout -> kill local session, hand back the SSO end_session URL.
router.post('/auth/logout', async (req, res) => {
  clearLegacyIdToken(req, res);
  const sid = req.cookies[SESSION_COOKIE];
  if (sid) { try { await deleteSession(sid); } catch (e) { console.error('logout deleteSession:', e.message); } }
  res.clearCookie(SESSION_COOKIE);
  res.json({ success: true, logoutUrl: oidc.endSessionUrl() });
});

module.exports = router;
