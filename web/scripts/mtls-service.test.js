'use strict';
require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto, createPublicKey, X509Certificate } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const x509 = require('@peculiar/x509');
x509.cryptoProvider.set(webcrypto);

// Only persistence is substituted; generation, CSR signing, import and identity
// selection use the real service. All fixture private material stays in memory.
function fixture(t, initial = {}) {
    const settings = new Map(Object.entries(initial)), writes = [];
    const getSetting = async (key, fallback) => settings.get(key) ?? fallback;
    const setSetting = async (key, value) => { writes.push(key);settings.set(key, value); };
    const mocks = {
        '../services/settingsEncryption': { getSecretSetting: getSetting, setSecretSetting: setSetting },
        '../services/cache/settingsCache': { getSetting },
        '../services/tokenService': { setSetting },
    };
    const originals = new Map();
    for (const [name, exports] of Object.entries(mocks)) {
        const id = require.resolve(name);originals.set(id, require.cache[id]);
        require.cache[id] = { id, filename: id, loaded: true, exports };
    }
    const id = require.resolve('../services/mtlsService'), previous = require.cache[id];
    delete require.cache[id];const service = require(id);
    t.after(() => {
        settings.clear();delete require.cache[id];if (previous) require.cache[id] = previous;
        for (const [name, original] of originals) { delete require.cache[name];if (original) require.cache[name] = original; }
    });
    return { service, settings, writes };
}

const issuer = webcrypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, false, ['sign', 'verify']);
async function issue(publicKey, name) {
    const keys = await issuer;
    const cert = await x509.X509CertificateGenerator.create({ subject: [{ CN: [name] }], issuer: 'CN=RSA test issuer',
        publicKey, signingKey: keys.privateKey, signingAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        notBefore: new Date(Date.now() - 60000), notAfter: new Date(Date.now() + 86400000),
        extensions: [new x509.BasicConstraintsExtension(false),
            new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
            new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.clientAuth])] });
    assert.equal(await cert.verify({ publicKey: keys.publicKey }), true);
    assert.equal(cert.signatureAlgorithm.name, 'RSASSA-PKCS1-v1_5');
    assert.equal(cert.signatureAlgorithm.hash.name, 'SHA-256');
    return cert.toString('pem');
}
async function legacyIdentity() {
    const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const der = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey));
    try { return { key: '-----BEGIN PRIVATE KEY-----\n' + der.toString('base64') + '\n-----END PRIVATE KEY-----\n',
        cert: await issue(keys.publicKey, 'legacy-videosite') }; }
    finally { der.fill(0); }
}
async function verifyCsr(csrPem, keyPem, commonName) {
    const csr = new x509.Pkcs10CertificateRequest(csrPem);
    assert.equal(await csr.verify(), true);
    assert.equal(csr.signatureAlgorithm.name, 'ECDSA');
    assert.equal(csr.signatureAlgorithm.hash.name, 'SHA-384');
    assert.equal(csr.subject, 'CN=' + commonName);
    const publicKey = createPublicKey(keyPem);
    assert.equal(publicKey.asymmetricKeyDetails.namedCurve, 'secp384r1');
    assert.ok(publicKey.export({ format: 'der', type: 'spki' }).equals(Buffer.from(csr.publicKey.rawData)));
    const verified = spawnSync('openssl', ['req', '-verify', '-noout'], { input: csrPem, encoding: 'utf8' });
    assert.equal(verified.status, 0, verified.stderr);
    const damaged = Buffer.from(csr.rawData);damaged[damaged.length - 1] ^= 1;
    assert.equal(await new x509.Pkcs10CertificateRequest(damaged).verify(), false);
    const rejected = spawnSync('openssl', ['req', '-inform', 'DER', '-verify', '-noout'], { input: damaged, encoding: 'utf8' });
    assert.notEqual(rejected.status, 0);
    return csr;
}

test('new mTLS requests use independently verified P-384/SHA-384 and keep private keys internal', async t => {
    const { service, settings, writes } = fixture(t);
    const first = await service.startSetup('videosite-fixture');
    const firstKey = settings.get('mtls_pending_key');
    await verifyCsr(first.csr, firstKey, first.cn);
    assert.deepEqual(Object.keys(first).sort(), ['cn', 'csr']);
    assert.doesNotMatch(JSON.stringify(first), /PRIVATE KEY/);
    assert.deepEqual(writes, ['mtls_pending_key', 'mtls_pending_cn']);
    assert.equal(await service.outboundIdentity(), null);
    const second = await service.startSetup('');
    assert.match(second.cn, /^videosite-[A-Za-z0-9]{1,12}$/);
    await verifyCsr(second.csr, settings.get('mtls_pending_key'), second.cn);
    assert.ok(firstKey !== settings.get('mtls_pending_key'));
});

test('legacy P-256 stays active during P-384 setup; only matching explicit certificate import promotes it', async t => {
    const legacy = await legacyIdentity();
    assert.equal(new X509Certificate(legacy.cert).publicKey.asymmetricKeyDetails.namedCurve, 'prime256v1');
    const { service, settings, writes } = fixture(t, { mtls_private_key: legacy.key, mtls_cert: legacy.cert,
        mtls_cn: 'legacy-videosite', mtls_enforce: 'true' });
    assert.equal((await service.getStatus()).enforce, true);
    assert.ok((await service.outboundIdentity()).key === legacy.key);
    assert.equal((await service.installCert(legacy.cert)).ok, true, 'existing P-256 renewal remains supported');
    writes.length = 0;
    const pending = await service.startSetup('next-videosite');
    const pendingKey = settings.get('mtls_pending_key'), csr = await verifyCsr(pending.csr, pendingKey, pending.cn);
    assert.deepEqual(writes, ['mtls_pending_key', 'mtls_pending_cn']);
    const active = await service.outboundIdentity();
    assert.ok(active.key === legacy.key && active.cert === legacy.cert.trim());
    assert.equal((await service.getStatus()).enforce, true);
    const before = writes.length;
    assert.deepEqual(await service.installCert(legacy.cert), { ok: false, reason: 'key_mismatch' });
    assert.equal(writes.length, before);
    assert.ok((await service.outboundIdentity()).key === legacy.key);
    const issued = await issue(csr.publicKey, pending.cn);
    assert.equal(new X509Certificate(issued).publicKey.asymmetricKeyDetails.namedCurve, 'secp384r1');
    assert.equal((await service.installCert(issued)).ok, true);
    assert.ok((await service.outboundIdentity()).key === pendingKey);
    assert.equal(settings.get('mtls_pending_key'), '');
    assert.equal(settings.get('mtls_pending_cn'), '');
    assert.equal(settings.get('mtls_enforce'), 'true');
});

test('preparing a new CSR preserves an existing disabled enforcement setting and stored identity', async t => {
    const legacy = await legacyIdentity();
    const { service, settings } = fixture(t, { mtls_private_key: legacy.key, mtls_cert: legacy.cert, mtls_enforce: 'false' });
    await service.startSetup('disabled-fixture');
    assert.ok(settings.get('mtls_private_key') === legacy.key && settings.get('mtls_cert') === legacy.cert);
    assert.equal(settings.get('mtls_enforce'), 'false');
    assert.equal(await service.outboundIdentity(), null);
});
