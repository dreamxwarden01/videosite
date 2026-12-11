'use strict';
const crypto = require('node:crypto');
const { createAdmittedFlowCreator } = require('../lib/flowAdmission');
const TTL_MS = 10 * 60 * 1000, OPAQUE = /^[A-Za-z0-9_-]{43}$/, STATE = /^[A-Za-z0-9_-]{8,128}$/;
const SECRET = /^[A-Za-z0-9_-]{43,128}$/, NONCE = /^[A-Za-z0-9_-]{22,128}$/, UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
class OidcFlowUnavailable extends Error { constructor() { super('Authentication flow storage is unavailable.'); this.code = 'oidc_flow_unavailable'; } }
const need = value => { if (!value) throw new OidcFlowUnavailable(); };
function normalizeFlow(value) {
 need(value && typeof value === 'object' && !Array.isArray(value));
 const allowed = new Set(['verifier', 'state', 'nonce', 'returnTo', 'purpose', 'required', 'sessionId', 'subjectId', 'ssoSid', 'startedAt']);
 need(Object.keys(value).every(key => allowed.has(key)) && typeof value.verifier === 'string' && SECRET.test(value.verifier)
  && typeof value.state === 'string' && STATE.test(value.state) && typeof value.nonce === 'string' && NONCE.test(value.nonce)
  && typeof value.returnTo === 'string' && value.returnTo.length <= 512 && value.returnTo.startsWith('/') && !value.returnTo.startsWith('//')
  && !value.returnTo.includes('://') && !/[\\\x00-\x1f\x7f]/.test(value.returnTo));
 const flow = { verifier: value.verifier, state: value.state, nonce: value.nonce, returnTo: value.returnTo };
 if (value.purpose === 'stepup') {
  need(Array.isArray(value.required) && value.required.length > 0 && value.required.length <= 2
   && value.required.every(method => method === 'totp' || method === 'passkey') && new Set(value.required).size === value.required.length
   && typeof value.sessionId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.sessionId)
   && typeof value.subjectId === 'string' && /^[0-9a-f]{32}$/.test(value.subjectId) && typeof value.ssoSid === 'string' && UUID.test(value.ssoSid)
   && Number.isSafeInteger(value.startedAt) && value.startedAt > 0);
  Object.assign(flow, { purpose: 'stepup', required: [...value.required], sessionId: value.sessionId, subjectId: value.subjectId, ssoSid: value.ssoSid, startedAt: value.startedAt });
 } else need(value.purpose === undefined && ['required', 'sessionId', 'subjectId', 'ssoSid', 'startedAt'].every(key => value[key] === undefined));
 return flow;
}
const SAVE = `local old=redis.call('GET',KEYS[1])
if old then
 local ttl=redis.call('PTTL',KEYS[1])
 if old==ARGV[1] and ttl>0 and ttl<=tonumber(ARGV[2]) then return 1 end
 return 0
end
redis.call('SET',KEYS[1],ARGV[1],'PX',ARGV[2])
return 1`;
// A receipt is visible only to retries of this same server-generated consume
// attempt. A second HTTP request has a different attempt and cannot reuse it.
const CONSUME = `local raw=redis.call('GET',KEYS[1])
if not raw then
 local receipt=redis.call('GET',KEYS[2])
 if not receipt then return {0} end
 local ok,value=pcall(cjson.decode,receipt)
 if not ok or type(value)~='table' then return {-2} end
 if value.attempt~=ARGV[2] then return {0} end
 raw=value.raw
 if type(raw)~='string' then return {-2} end
else
 local ttl=redis.call('PTTL',KEYS[1])
 if ttl<=0 or ttl>tonumber(ARGV[3]) then return {-2} end
end
local ok,value=pcall(cjson.decode,raw)
if not ok or type(value)~='table' or value.version~=1 or type(value.flow)~='table' or type(value.flow.state)~='string' then return {-2} end
if value.flow.state~=ARGV[1] then return {-1} end
if redis.call('EXISTS',KEYS[1])==1 then
 local ttl=redis.call('PTTL',KEYS[1])
 redis.call('SET',KEYS[2],cjson.encode({attempt=ARGV[2],raw=raw}),'PX',ttl)
 redis.call('DEL',KEYS[1])
end
return {1,raw}`;
function createOidcFlowStore({ getRedis, now = () => Date.now() } = {}) {
 need(typeof getRedis === 'function' && typeof now === 'function');
 const keys = token => { const hash = crypto.createHash('sha256').update(token).digest('hex'); return ['oidc:flow:{' + hash + '}', 'oidc:flow:{' + hash + '}:consumed']; };
 return {
  async saveFlow(input) {
   try {
    const flow = normalizeFlow(input), createdAt = now(); need(Number.isSafeInteger(createdAt) && createdAt > 0);
    const token = crypto.randomBytes(32).toString('base64url'), raw = JSON.stringify({ version: 1, createdAt, flow }); need(Buffer.byteLength(raw) <= 4096);
    need(await getRedis().eval(SAVE, 1, keys(token)[0], raw, TTL_MS) === 1); return token;
   } catch { throw new OidcFlowUnavailable(); }
  },
  async consumeFlow(token, state) {
   if (typeof token !== 'string' || !OPAQUE.test(token) || typeof state !== 'string' || !STATE.test(state)) return null;
   try {
    const result = await getRedis().eval(CONSUME, 2, ...keys(token), state, crypto.randomBytes(32).toString('base64url'), TTL_MS);
    need(Array.isArray(result) && [0, -1, -2, 1].includes(result[0]));
    if (result[0] === 0 || result[0] === -1) return null;
    need(result[0] === 1 && typeof result[1] === 'string' && Buffer.byteLength(result[1]) <= 4096);
    const stored = JSON.parse(result[1]); need(stored && stored.version === 1 && Object.keys(stored).length === 3
     && Number.isSafeInteger(stored.createdAt) && stored.createdAt > 0 && stored.createdAt <= now() + 30_000);
    const flow = normalizeFlow(stored.flow); need(flow.state === state);
    if (now() - stored.createdAt >= TTL_MS) return null;
    return flow;
   } catch { throw new OidcFlowUnavailable(); }
  },
 };
}
const store = createOidcFlowStore({ getRedis: () => require('./redis').getClient() });
module.exports = { createOidcFlowStore, OidcFlowUnavailable, TTL_MS, saveFlow: createAdmittedFlowCreator(flow => store.saveFlow(flow)), consumeFlow: (token, state) => store.consumeFlow(token, state) };
