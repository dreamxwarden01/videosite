'use strict';
const { createSessionPolicyController } = require('../lib/sessionSignaturePolicy');
// Explicit legacy composition; the trusted PQ runtime installs its required
// provider once before traffic. There is no fallback after it is installed.
async function legacyVideoSessionPolicy() {
    const issuer = (await require('./cache/settingsCache').getSetting('sso_issuer', '')) || process.env.SSO_ISSUER;
    return { issuer, algorithms: ['EdDSA'], revokedKids: [], assertCurrent() {} };
}
const controller = createSessionPolicyController({ sessionPolicy: legacyVideoSessionPolicy });
module.exports = { checkSessionSignature: value => controller.check(value), installSessionPolicy: provider => controller.install(provider) };
