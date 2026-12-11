'use strict';
const crypto = require('node:crypto');
// Router-only fixture. Real Lua/TTL/transport behavior is tested separately.
function flowFixture() {
 const records = new Map(); let saveFailure = false, consumeFailure = false;
 return { records, failSave(value = true) { saveFailure = value; }, failConsume(value = true) { consumeFailure = value; },
  service: {
   async saveFlow(flow) { if (saveFailure) throw Error('synthetic-storage-detail'); const token = crypto.randomBytes(32).toString('base64url'); records.set(token, structuredClone(flow)); return token; },
   async consumeFlow(token, state) { if (consumeFailure) throw Error('synthetic-storage-detail'); const value = records.get(token); if (!value || value.state !== state) return null; records.delete(token); return structuredClone(value); },
  },
 };
}
module.exports = { flowFixture };
