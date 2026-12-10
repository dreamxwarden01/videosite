'use strict';
// Preserve the original error, but never return an uncertain/open transaction
// to the pool. Used by both the legacy catalog/session path and v2 receipts.
async function transaction(pool, work) {
    const connection = await pool.getConnection();
    let committing = false, destroyed = false;
    const discard = () => { destroyed = true; try { connection.destroy(); } catch { /* already unusable */ } };
    try {
        await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await connection.beginTransaction();
        const result = await work(connection);
        committing = true;
        await connection.commit();
        return result;
    } catch (error) {
        if (committing) discard();
        else { try { await connection.rollback(); } catch { discard(); } }
        throw error;
    } finally { if (!destroyed) connection.release(); }
}
module.exports = { transaction };
