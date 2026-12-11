import { randomUUID } from 'node:crypto';
import { AttestationError, need, uuid, hash, canonical } from './attestation.js';
export const MAX_FRAME = 1024 * 1024, MAX_TOTAL = 16 * 1024 * 1024, MAX_TIME = 110000;
const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function members(v, keys) { need(Object.keys(v).sort().join(',') === keys.sort().join(','), 'invalid_request'); }
/** Private bounded pipe protocol, not an HTTP endpoint. stdout is exclusively
 * private protocol frames; callers must capture it and never forward/log it. */
export class PrivateFrames {
    input;
    output;
    iterator;
    pending = Buffer.alloc(0);
    total = 0;
    sequence = 0;
    constructor(input, output) {
        this.input = input;
        this.output = output;
        this.iterator = input[Symbol.asyncIterator]();
    }
    async read() {
        for (;;) {
            const newline = this.pending.indexOf(10);
            if (newline >= 0) {
                need(newline > 0 && newline <= MAX_FRAME, 'scope_limit');
                const raw = this.pending.subarray(0, newline);
                this.pending = this.pending.subarray(newline + 1);
                let row;
                try {
                    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
                    row = JSON.parse(text);
                    need(canonical(row) === text, 'invalid_request');
                }
                catch {
                    throw new AttestationError('invalid_request');
                }
                need(object(row), 'invalid_request');
                const value = row;
                need(value.seq === ++this.sequence, 'invalid_request');
                return value;
            }
            need(this.pending.length <= MAX_FRAME, 'scope_limit');
            const next = await this.iterator.next();
            need(!next.done, 'invalid_request');
            const chunk = Buffer.from(next.value);
            this.total += chunk.length;
            need(this.total <= MAX_TOTAL, 'scope_limit');
            this.pending = Buffer.concat([this.pending, chunk]);
        }
    }
    async write(row) { const raw = JSON.stringify(row) + '\n'; need(Buffer.byteLength(raw) <= MAX_FRAME, 'scope_limit'); await new Promise((resolve, reject) => this.output.write(raw, error => error ? reject(error) : resolve())); }
    stop() { this.input.destroy(); }
}
export async function runAttestationCli(service, factory, input = process.stdin, output = process.stdout) {
    const frames = new PrivateFrames(input, output);
    let env, init, seq = 0, closed = false;
    const timer = setTimeout(() => frames.stop(), MAX_TIME);
    timer.unref();
    const fixed = (row, command, extra = []) => { members(row, ['seq', 'command', 'operationId', 'attemptId', ...extra]); need(row.command === command && row.operationId === init?.operationId && row.attemptId === init?.attemptId, 'invalid_request'); seq = Number(row.seq); };
    const reply = (value) => frames.write({ seq, operationId: init?.operationId ?? null, attemptId: init?.attemptId ?? null, ok: true, value });
    try {
        const first = await frames.read();
        members(first, ['seq', 'command', 'operationId', 'attemptId', 'startedAt', 'participant']);
        need(first.command === 'init' && uuid(first.operationId) && uuid(first.attemptId) && Number.isSafeInteger(first.startedAt) && Number(first.startedAt) > 0 && Date.now() - Number(first.startedAt) >= 0 && Date.now() - Number(first.startedAt) <= 30000 && object(first.participant), 'invalid_request');
        seq = Number(first.seq);
        init = { operationId: first.operationId, attemptId: first.attemptId, startedAt: Number(first.startedAt), participant: first.participant };
        env = await factory(init);
        await env.assertLive();
        need(hash(env.identity) === hash(init.participant), 'scope_mismatch');
        await reply({ stage: 'ready', identity: env.identity });
        const start = await frames.read();
        fixed(start, 'begin_scope');
        await env.assertLive();
        let sealed = false, cursor = 0;
        const evidence = [];
        const result = await env.scope(async (view) => {
            await reply({ stage: 'scope_open', inventory: view.inventory ?? null });
            for (;;) {
                const row = await frames.read();
                const command = row.command;
                await env.assertLive();
                if (command === 'catalog') {
                    fixed(row, 'catalog');
                    need(service !== 'sso' && !sealed && typeof view.catalog === 'function' && evidence.length === 0, 'invalid_request');
                    const eventId = randomUUID(), token = await env.proofs.signCatalog(await view.catalog(), eventId);
                    evidence.push({ catalogTokenHash: hash(token), eventId });
                    await reply({ eventId, token });
                }
                else if (command === 'catalog_compare') {
                    fixed(row, 'catalog_compare', ['issuer', 'eventId', 'token']);
                    need(service === 'sso' && !sealed && ['videosite', 'dreamproxy'].includes(String(row.issuer)) && uuid(row.eventId) && typeof row.token === 'string', 'invalid_request');
                    const proof = await env.proofs.verifyCatalog(row.token, String(row.issuer), String(row.eventId));
                    const value = await view.compare(proof);
                    evidence.push({ digest: proof.digest, evidence: proof.evidence });
                    await reply({ comparisonDigest: hash(value) });
                }
                else if (command === 'compare_access') {
                    fixed(row, 'compare_access');
                    need(service !== 'sso' && !sealed && view.inventory && typeof view.page === 'function' && cursor < view.inventory.count, 'invalid_request');
                    const ids = view.page(cursor), query = await env.proofs.signQuery(ids), token = await env.access(query), proof = await env.proofs.verifyAccess(token, query, ids);
                    await view.compare(proof);
                    cursor += ids.length;
                    evidence.push({ digest: proof.digest, evidence: proof.evidence });
                    await reply({ compared: ids.length, total: cursor, complete: cursor === view.inventory.count });
                }
                else if (command === 'seal_scope' || command === 'release_check') {
                    fixed(row, command);
                    need(command === 'seal_scope' ? !sealed : sealed, 'invalid_request');
                    const receipt = await view.seal();
                    sealed = true;
                    await env.assertLive();
                    await reply({ stage: 'held', receipt, evidenceDigest: hash(evidence) });
                }
                else if (command === 'close') {
                    fixed(row, 'close');
                    need(sealed, 'invalid_request');
                    await env.assertLive();
                    return;
                }
                else
                    throw new AttestationError('invalid_request');
            }
        });
        await env.assertLive();
        await env.close();
        closed = true;
        await reply({ stage: 'committed', receipt: result, evidenceDigest: hash(evidence) });
        return true;
    }
    catch (error) {
        if (env && !closed)
            try {
                await env.close();
            }
            catch { /* Fixed failure below. */ }
        try {
            await frames.write({ seq, operationId: init?.operationId ?? null, attemptId: init?.attemptId ?? null, ok: false, code: error instanceof AttestationError ? error.code : 'operator_unavailable' });
        }
        catch { /* Broken private pipe. */ }
        return false;
    }
    finally {
        clearTimeout(timer);
        frames.stop();
    }
}
