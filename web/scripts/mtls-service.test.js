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
async function issue(publicKey, name, server = false) {
    const keys = await issuer;
    const cert = await x509.X509CertificateGenerator.create({ subject: [{ CN: [name] }], issuer: 'CN=RSA test issuer',
        publicKey, signingKey: keys.privateKey, signingAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        notBefore: new Date(Date.now() - 60000), notAfter: new Date(Date.now() + 86400000),
        extensions: [new x509.BasicConstraintsExtension(false),
            new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
            new x509.ExtendedKeyUsageExtension([server ? x509.ExtendedKeyUsage.serverAuth : x509.ExtendedKeyUsage.clientAuth]),
            ...(server ? [new x509.SubjectAlternativeNameExtension([{ type: 'dns', value: name }])] : [])] });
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

test('status defaults off and retains the saved opt-out control when active material is broken', async t => {
    const { service, settings } = fixture(t);
    assert.deepEqual(await service.getStatus(), { state: 'not_configured', enforce: false, pending: false });
    assert.equal(await service.outboundIdentity(), null);
    const legacy = await legacyIdentity();
    for (const [cert, key] of [[null, null], ['damaged', legacy.key], [legacy.cert, 'damaged']]) {
        settings.set('mtls_enforce', 'true');
        settings.set('mtls_cert', cert);
        settings.set('mtls_private_key', key);
        const status = await service.getStatus();
        assert.deepEqual(Object.keys(status).sort(), ['enforce', 'state']);
        assert.equal(status.state, 'unavailable');
        assert.equal(status.enforce, true);
        await assert.rejects(service.outboundIdentity(), /client_identity_unavailable/);
        assert.equal((await service.setEnforce(false)).ok, true);
        assert.equal((await service.getStatus()).enforce, false);
        assert.equal(await service.outboundIdentity(), null);
        assert.equal((await service.setEnforce(true)).ok, false);
        assert.ok(settings.get('mtls_cert') === cert && settings.get('mtls_private_key') === key);
    }
});

test('an enabled broken identity cannot become an HTTPS-only request', async t => {
    const { service, settings } = fixture(t, { mtls_enforce: 'true' });
    await assert.rejects(service.outboundIdentity(), /client_identity_unavailable/);
    const legacy = await legacyIdentity();
    settings.set('mtls_cert', legacy.cert);
    settings.set('mtls_private_key', (await legacyIdentity()).key);
    await assert.rejects(service.outboundIdentity(), /client_identity_unavailable/);
    settings.set('mtls_private_key', legacy.key);
    const cert = new X509Certificate(legacy.cert);
    const now = t.mock.method(Date, 'now', () => Date.parse(cert.validFrom) - 1);
    await assert.rejects(service.outboundIdentity(), /client_identity_unavailable/);
    now.mock.mockImplementation(() => Date.parse(cert.validTo));
    const expired = await service.getStatus();
    assert.equal(expired.expired, true);
    assert.equal(expired.enforce, true);
    await assert.rejects(service.outboundIdentity(), /client_identity_unavailable/);
    settings.set('mtls_enforce', 'unexpected');
    await assert.rejects(service.outboundIdentity(), /client_identity_unavailable/);
});

test('runtime, operator and attestation follow mTLS over trusted HTTPS with local DNS', async t => {
    const dns = require('node:dns'), tls = require('node:tls'), https = require('node:https');
    const { once } = require('node:events'), { createCipheriv, randomBytes, KeyObject } = require('node:crypto');
    const { operatorTls } = require('../lib/operatorTls');
    const { lazyOperatorTransport } = require('../lib/pqc/operatorTransport.js');
    const { operatorTransport } = require('../lib/ops/attestationRuntime.js');
    const { settings } = fixture(t);
    const { s2sFetch } = require('../services/s2sFetch');
    t.after(() => { delete require.cache[require.resolve('../services/s2sFetch')]; });

    const host = 'sso.local.invalid', keys = await issuer;
    const ca = (await x509.X509CertificateGenerator.createSelfSigned({
        name: 'CN=RSA test issuer', keys, signingAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        notBefore: new Date(Date.now() - 60000), notAfter: new Date(Date.now() + 86400000),
        extensions: [new x509.BasicConstraintsExtension(true, undefined, true)],
    })).toString('pem');
    const endpoint = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify']);
    const received = [];
    const key = KeyObject.from(endpoint.privateKey).export({ format: 'pem', type: 'pkcs8' });
    const server = https.createServer({ ca, key, cert: await issue(endpoint.publicKey, host, true),
        requestCert: true, rejectUnauthorized: false }, (req, res) => {
        received.push(req.socket.authorized);
        req.resume();
        res.end('ok');
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.mock.method(dns, 'lookup', (name, options, done) => {
        assert.ok(name === host || name === 'wrong.local.invalid');
        if (options.all) done(null, [{ address: '127.0.0.1', family: 4 }]);
        else done(null, '127.0.0.1', 4);
    });
    const saved = tls.getCACertificates();
    tls.setDefaultCACertificates([ca]);
    t.after(() => tls.setDefaultCACertificates(saved));
    const origin = 'https://' + host + ':' + server.address().port, route = origin + '/pq-directory/v1/challenge';
    const request = { method: 'POST', body: 'probe', headers: { 'content-type': 'application/jose' }, redirect: 'manual' };
    await assert.rejects(s2sFetch(route.replace(host, 'wrong.local.invalid'), request),
        error => error.cause?.code === 'ERR_TLS_CERT_ALTNAME_INVALID');

    const kek = randomBytes(32), iv = randomBytes(16), client = await legacyIdentity();
    const cipher = createCipheriv('aes-256-gcm', kek, iv);
    const encrypted = Buffer.concat([cipher.update(client.key), cipher.final()]);
    const sealed = ['enc', 'v1', iv.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted.toString('hex')].join(':');
    const run = async data => {
        const load = () => operatorTls(data, kek, [origin]);
        const operator = lazyOperatorTransport(load);
        const identity = load();
        let attestation;
        try {
            attestation = operatorTransport(identity.origins, identity.cert, identity.key, identity.mtls);
            identity.dispose();
            for (const send of [s2sFetch, operator.request, attestation.request])
                assert.equal(await (await send(route, request)).text(), 'ok');
        } finally {
            identity.dispose();
            await Promise.all([operator.close(), attestation?.close()]);
        }
    };
    await run({});
    settings.set('mtls_enforce', 'true');
    settings.set('mtls_cert', client.cert);
    settings.set('mtls_private_key', client.key);
    await run({ mtls_enforce: 'true', mtls_cert: client.cert, mtls_private_key: sealed });
    settings.set('mtls_private_key', 'invalid');
    await assert.rejects(s2sFetch(route, request), /client_identity_unavailable/);
    assert.throws(() => operatorTls({ mtls_enforce: 'true' }, kek, [origin]));
    assert.throws(() => operatorTls({ mtls_enforce: 'true', mtls_cert: client.cert, mtls_private_key: sealed }, randomBytes(32), [origin]));
    settings.set('mtls_enforce', 'false');
    await run({ mtls_enforce: 'false', mtls_private_key: 'invalid' });
    assert.deepEqual(received, [false, false, false, true, true, true, false, false, false]);
});
