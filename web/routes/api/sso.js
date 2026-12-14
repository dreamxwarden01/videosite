// Admin: DreamSSO connection config + service-to-service mTLS management.
// Backs the two settings cards. All routes require manageSite.
const express = require('express');
const router = express.Router();
const { requireAuth } = require('../../middleware/auth');
const { checkPermission } = require('../../middleware/permissions');
const { requireStepup } = require('../../middleware/stepup');
const { getSetting } = require('../../services/cache/settingsCache');
const { setSetting } = require('../../services/tokenService');
const mtls = require('../../services/mtlsService');
const oidc = require('../../lib/oidc');
const { isHostUrl, normalizeHostUrl } = require('../../services/hostValidation');

// The SSO connection + mTLS are the most sensitive site settings (a bad edit
// breaks sign-in for everyone), so they ride the same 'settings' step-up scenario
// as the rest of the Settings page. A no-op while the scenario is disabled; when
// enabled, scope='W' still lets the two GET reads through and only gates writes.
router.use('/sso', requireAuth, checkPermission('manageSite'), requireStepup('settings'));

// EDITABLE connection params (external references): the SSO issuer, videosite's
// client_id, and the account-portal URL. videosite's OWN endpoints (callback,
// back-channel) are derived from the site hostname and returned view-only — they
// can't drift from what's registered at the SSO. (Post-logout is dropped: our SSO
// shows a terminal signed-out page and doesn't honor post_logout_redirect_uri.)
// issuer + account_portal are scheme://<bare-host[:port]> (no path/space);
// client_id is a free token with no whitespace. The `host` rule is validated
// and normalized via services/hostValidation.js (mirrors the client).
const EDITABLE = {
  issuer: { key: 'sso_issuer', env: 'SSO_ISSUER', rule: 'host' },
  client_id: { key: 'sso_client_id', env: 'OIDC_CLIENT_ID', rule: 'id' },
  account_portal: { key: 'sso_account_portal_url', env: null, rule: 'host' },
};

async function siteBase() {
  const proto = await getSetting('site_protocol', 'https');
  const host = await getSetting('site_hostname', '');
  return host ? `${proto}://${host}` : null;
}

router.get('/sso/config', async (req, res) => {
  const pick = async (key, env, fb) => {
    const v = await getSetting(key, null);
    return (v != null && v !== '') ? v : (env && process.env[env]) || fb || '';
  };
  const base = await siteBase();
  res.json({
    // editable
    issuer: await pick('sso_issuer', 'SSO_ISSUER'),
    client_id: await pick('sso_client_id', 'OIDC_CLIENT_ID', 'videosite'),
    account_portal: await pick('sso_account_portal_url', null, 'https://account-dev.dreamxwarden.ca'),
    // derived, view-only (videosite's own endpoints — register these at the SSO)
    callback: base ? base + '/auth/callback' : process.env.OIDC_REDIRECT_URI || '',
    backchannel: base ? base + '/backchannel/events' : '',
    backchannel_protocol: oidc.backchannelProtocol(),
    jwks: base ? base + (require('../../middleware/installer').isNativePq()
        ? require('../../lib/pqc/runtime.js').PUBLIC_PQ_JWKS_PATH : '/.well-known/jwks.json') : '',
    directory: oidc.directoryRegistration(),
    client_key: await oidc.clientKeyInfo().catch(() => null),
  });
});

router.get('/sso/client-key', async (_req, res) => {
  try { res.json(await oidc.clientKeyInfo()); }
  catch { res.status(503).json({ error: 'client_key_unavailable' }); }
});

// Publish first; the current signer remains active during cache propagation.
router.post('/sso/rotate-client-key', async (req, res) => {
  try { const result=await oidc.rotateClientKey(req.body?.operationId);res.status(result.state==='pending'?202:200).json(result); }
  catch { res.status(503).json({ error: 'client_key_unavailable' }); }
});

router.put('/sso/config', async (req, res) => {
  const body = req.body || {};
  const errors = {};
  for (const [k, def] of Object.entries(EDITABLE)) {
    const v = String(body[k] ?? '').trim();
    if (!v) errors[k] = 'Required';
    else if (def.rule === 'id' && /\s/.test(v)) errors[k] = 'Cannot contain spaces';
    else if (def.rule === 'host' && !isHostUrl(v)) errors[k] = 'Enter a valid hostname or IP address (no spaces, slashes, or path)';
  }
  if (Object.keys(errors).length) return res.status(422).json({ errors });
  const updates = {};
  for (const [k, def] of Object.entries(EDITABLE)) {
    const v = String(body[k]).trim();
    updates[def.key] = def.rule === 'host' ? normalizeHostUrl(v) : v;
  }
  const pinned = oidc.pinnedConfigurationErrors(updates);
  for (const [field, def] of Object.entries(EDITABLE)) if (pinned[def.key]) errors[field] = pinned[def.key];
  if (Object.keys(errors).length) return res.status(422).json({ errors });
  for (const [key, value] of Object.entries(updates)) await setSetting(key, value);
  await oidc.loadConfig(); // apply to the live OIDC flow immediately
  res.status(204).end();
});

// --- mTLS ---
router.get('/sso/mtls', async (req, res) => res.json(await mtls.getStatus()));

router.post('/sso/mtls/csr', async (req, res) => {
  res.json(await mtls.startSetup(req.body && req.body.cn));
});

router.post('/sso/mtls/cert', async (req, res) => {
  const r = await mtls.installCert(req.body && req.body.cert);
  if (!r.ok) return res.status(422).json({ error: r.reason });
  res.json(r);
});

router.put('/sso/mtls/enforce', async (req, res) => {
  const r = await mtls.setEnforce(!!(req.body && req.body.enabled));
  if (!r.ok) return res.status(422).json({ error: r.reason });
  res.status(204).end();
});

router.delete('/sso/mtls', async (req, res) => {
  await mtls.reset();
  res.status(204).end();
});

module.exports = router;
