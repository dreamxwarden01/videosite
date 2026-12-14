'use strict';

// Operator-only, fresh installations. Settings are supplied by the deployment.
// Do not import the application server or write an environment file here.
const { createMigrationAdmission } = require('../lib/pqc/migrationAdmission.js');
const { configuredTrustPaths, loadRuntimeTrustConfig } = require('../lib/pqc/runtimeConfig.js');
const { canonicalDigest } = require('../lib/pqc/canonical.js');
const { readOperatorInput } = require('../lib/pqc/operatorMain.js');
const { createPqBootstrap } = require('../services/pqRuntime');
const { s2sFetch } = require('../services/s2sFetch');
const { closePool } = require('../config/database');
const redis = require('../services/redis');
const oidc = require('../lib/oidc');
const { installationPlan, requirePolicy, prepare, certificate, readPending, requireCertificate,
    finish, withDatabase } = require('../services/pqInstall');

async function probe() {
    const env = process.env;
    await redis.testConnection({ host: env.REDIS_HOST, port: env.REDIS_PORT, password: env.REDIS_PASSWORD, db: env.REDIS_DB });
    const { S3Client, HeadBucketCommand } = require('@aws-sdk/client-s3');
    const client = new S3Client({ region: 'auto', endpoint: env.R2_ENDPOINT,
        credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY } });
    try { await client.send(new HeadBucketCommand({ Bucket: env.R2_BUCKET_NAME })); }
    finally { client.destroy(); }
}

function directoryApp(bootstrap, admission) {
    const app = require('express')();
    app.disable('x-powered-by');
    app.use(async (req, res) => {
        if (admission.status().phase !== 'attest') return res.status(503).end();
        if (admission.handle(req, res)) return;
        return bootstrap.middleware(req, res, () => res.status(404).end());
    });
    app.use((_error, _req, res, _next) => res.status(503).end());
    return app;
}

async function serve(bootstrap, admission) {
    const server = directoryApp(bootstrap, admission).listen(Number(process.env.PORT || 3000));
    await new Promise((resolve, reject) => {
        const stop = () => {
            clearInterval(timer);
            server.close(error => error ? reject(error) : resolve());
            server.closeAllConnections();
        };
        const timer = setInterval(() => { if (admission.status().phase !== 'attest') stop(); }, 500);
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        server.once('error', error => { clearInterval(timer); reject(error); });
    });
}

async function main() {
    const env = process.env, command = process.argv[2];
    if (process.argv.length !== 3 || !['prepare', 'certificate', 'directory', 'finish'].includes(command))
        throw Error('pq_install_invalid_command');
    const admission = createMigrationAdmission('videosite');
    const assertHeld = () => {
        if (!admission.enabled || admission.status().phase !== 'attest') throw Error('pq_install_hold_required');
    };
    assertHeld();
    const pins = loadRuntimeTrustConfig(configuredTrustPaths(env).file);
    const plan = installationPlan(env, pins);
    let runtime;
    const bootstrap = createPqBootstrap({
        transport: (url, init) => s2sFetch(url, init, true),
        installCrypto: (active, expected) => { oidc.installPqRuntime(active, expected); runtime = active; },
    });
    try {
        await bootstrap.start();
        if (runtime.trustConfigDigest !== canonicalDigest(pins)) throw Error('pq_install_identity_mismatch');
        await requirePolicy(runtime, plan.peer, false);
        const pem = command === 'certificate' ? await readOperatorInput() : null;
        const result = await withDatabase(env, async db => {
            assertHeld();
            if (command === 'prepare') return prepare(db, plan, assertHeld, probe);
            if (command === 'certificate') return certificate(db, plan, assertHeld, pem);
            requireCertificate(await readPending(db, plan));
            await redis.connect();
            await require('../services/cache/settingsCache').invalidate();
            await oidc.loadConfig({ strict: true });
            assertHeld();
            if (command === 'finish') return finish({ db, plan, runtime, assertHeld,
                publish: () => require('../services/installVerify').verifyAndPublish({ pqInstall: true }) });
        });
        if (command === 'directory') await serve(bootstrap, admission);
        else process.stdout.write(result.csr ? result.csr.trimEnd() + '\n' : JSON.stringify(result) + '\n');
    } finally {
        admission.stop();
        try { await bootstrap.close(); }
        finally { await Promise.all([redis.quit(), closePool()]); }
    }
}

if (require.main === module) {
    // Keep diagnostics and dependency logs out of the public CSR stream.
    console.log = console.error = console.warn = () => {};
    main().catch(error => {
        process.exitCode = 1;
        const code = /^pq_install_[a-z_]+$/.test(error?.message) ? error.message : 'pq_install_unavailable';
        process.stderr.write(code + '\n');
    });
}
module.exports = { directoryApp };
