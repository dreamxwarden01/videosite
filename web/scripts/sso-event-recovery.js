'use strict';
// Explicit operator action only; no dotenv or runtime DB fallback. Status output
// excludes payloads, JWTs, session IDs and key material. retry preserves history.
const mysql = require('mysql2/promise');
const { inspectDeadEvents, retryDeadEvent } = require('../services/ssoEventRecovery');
async function main() {
    const label = process.env.SSO_RECOVERY_TARGET_LABEL;
    const target = process.env.SSO_RECOVERY_DATABASE_URL;
    if (typeof label !== 'string' || !label.trim() || label.length > 100 || /[\x00-\x1f\x7f]/.test(label) || !target) throw Error('explicit_target_required');
    const url = new URL(target);
    if (url.protocol !== 'mysql:' || !url.hostname || !url.username || !/^\/[A-Za-z0-9_$-]+$/.test(url.pathname)) throw Error('invalid_target');
    const args = process.argv.slice(2), action = args[0];
    if (!(action === 'status' && args.length === 1) && !(action === 'retry' && args.length === 4 && args[3] === '--confirm')) throw Error('invalid_arguments');
    const pool = mysql.createPool({ host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password), database: url.pathname.slice(1), connectionLimit: 1, connectTimeout: 5000 });
    try {
        const result = action === 'status' ? await inspectDeadEvents(pool) : await retryDeadEvent(pool, args[1], args[2]);
        process.stdout.write(JSON.stringify({ target: label, checked_at: new Date().toISOString(), action, result }) + '\n');
    } finally { await pool.end(); }
}
main().catch(() => { console.error('SSO event recovery unavailable. Verify the explicit target, command and current event state.'); process.exitCode = 1; });
