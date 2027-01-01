'use strict';

// After a rollback or delayed activity flush, replay SQL evidence only.
// Do not start any app service, flush Redis twice, or print user details.
require('dotenv').config({ quiet: true });
const { getPool, closePool } = require('../config/database');
const { reconcileUserDirectory } = require('../db/userDirectoryMigration');

async function main() {
    try {
        if (!process.env.DB_HOST || !process.env.DB_NAME) throw new Error();
        const count = await reconcileUserDirectory(getPool());
        console.log(JSON.stringify({ updated: count }));
    } finally {
        await closePool();
    }
}
main().catch(() => {
    console.error('User directory reconciliation failed. Check database access and migrations 058 through 060.');
    process.exitCode = 1;
});
