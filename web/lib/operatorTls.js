'use strict';
const { createDecipheriv } = require('node:crypto');
const { requirePqc } = require('./pqc/errors.js');

// Operator and attestation commands read the same settings as the Web process,
// directly from their read-only transactions. Never start the settings cache.
function operatorTls(settings, kek, origins) {
    if (settings.mtls_enforce === 'false' || !Object.hasOwn(settings, 'mtls_enforce'))
        return { mtls: false, origins, dispose() {} };

    const sealed = settings.mtls_private_key;
    requirePqc(settings.mtls_enforce === 'true' && typeof settings.mtls_cert === 'string' &&
        settings.mtls_cert && typeof sealed === 'string' &&
        /^enc:v1:[a-f0-9]{32}:[a-f0-9]{32}:[a-f0-9]{2,32768}$/i.test(sealed), 'operator_mtls_unavailable');
    const [, , iv, tag, body] = sealed.split(':');
    requirePqc(body.length % 2 === 0, 'operator_mtls_unavailable');
    const decipher = createDecipheriv('aes-256-gcm', kek, Buffer.from(iv, 'hex'));
    decipher.setAuthTag(Buffer.from(tag, 'hex'));
    let head;
    try {
        head = decipher.update(Buffer.from(body, 'hex'));
        const key = Buffer.concat([head, decipher.final()]);
        return { cert: settings.mtls_cert, key, origins, dispose: () => key.fill(0) };
    } finally { head?.fill(0); }
}
module.exports = { operatorTls };
