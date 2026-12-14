'use strict';

const { canonicalDigest } = require('./pqc/canonical.js');
const { operatorOrigin } = require('./pqc/operatorApplication.js');

function check(condition) {
    if (!condition) throw Error('pq_install_identity_mismatch');
}

// The RP slug and HTTPS host must be registerable before creating even the
// first provision intent. No registered identity may be silently normalized.
function nativeIdentity(env) {
    const client = env.OIDC_CLIENT_ID, peer = env.SSO_ISSUER;
    const site = operatorOrigin(env.OIDC_REDIRECT_URI);
    check(/^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/.test(client || '') && client !== 'new' && !Object.hasOwn(Object.prototype, client) &&
        /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(new URL(site).host) &&
        site + '/auth/callback' === env.OIDC_REDIRECT_URI && peer === operatorOrigin(peer) &&
        (!env.SSO_INTERNAL || env.SSO_INTERNAL === peer) && site !== peer);
    return { client, peer, site };
}

// This survives ordinary operational key rotation, new admission operations
// and site renames. Changing a trust anchor requires deliberate re-enrollment.
function identityDigest(env, pins) {
    const { client, peer, site } = nativeIdentity(env);
    check(client === pins.issuer && pins.peers.length === 1 &&
        pins.peers[0].issuer === peer && pins.peers[0].origin === peer);
    return canonicalDigest({ version: 1, client, peer, site, storeId: pins.storeId,
        ownAnchor: pins.ownAnchor, peerAnchor: pins.peers[0].anchor });
}

async function requirePolicy(runtime, peer, requireReady) {
    const status = await runtime.peerStatus(peer);
    if (status.inbound !== 'pq_only' || status.outbound !== 'pq_only') throw Error('pq_install_policy_required');
    if (requireReady && status.ready !== true) throw Error('pq_install_not_ready');
}

async function verifyInstalledIdentity(env, pins, runtime, settings) {
    const { client, peer, site } = nativeIdentity(env);
    check(env.PQC_REQUIRED === '1' && env.SSO_BACKCHANNEL_PROTOCOL === '2' &&
        settings.pq_install_identity === identityDigest(env, pins) && runtime.trustConfigDigest === canonicalDigest(pins) &&
        runtime.issuer === client && settings.sso_client_id === client && settings.sso_issuer === peer &&
        settings.site_protocol === 'https' && settings.site_hostname === new URL(site).host);
    await requirePolicy(runtime, peer, true);
}

module.exports = { nativeIdentity, identityDigest, requirePolicy, verifyInstalledIdentity };
