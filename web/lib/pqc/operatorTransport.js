import { MAX_SIGNED_CHALLENGE_BYTES } from './schema.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { requirePqc } from './errors.js';
/** Lazy, read-only credential loader. Own copies survive callers clearing their
 * buffers; only explicitly disabled mTLS uses server-authenticated HTTPS alone. */
export function lazyOperatorTransport(load) {
    let prepared, closing, closed = false;
    const ensure = () => prepared ??= (async () => {
        requirePqc(!closed, 'operator_transport_closed');
        const supplied = await load();
        let cert, key;
        try {
            let leaves = [];
            if (supplied.mtls !== false) {
                cert = Buffer.from(supplied.cert);
                key = Buffer.from(supplied.key);
                requirePqc(cert.length > 0 && cert.length <= 65536 && key.length > 0 && key.length <= 16384, 'operator_mtls_unavailable');
                const text = cert.toString('ascii'), blocks = text.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g);
                requirePqc(blocks && blocks.length <= 8 && text.replace(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g, '').trim() === '', 'operator_mtls_unavailable');
                leaves = blocks.map(block => new X509Certificate(block));
                requirePqc(!leaves[0].ca && leaves[0].checkPrivateKey(createPrivateKey(key)), 'operator_mtls_unavailable');
            }
            else
                requirePqc(!('cert' in supplied) && !('key' in supplied), 'operator_mtls_unavailable');
            const routes = new Map();
            for (const origin of supplied.origins) {
                requirePqc(new URL(origin).origin === origin && origin.startsWith('https://'), 'operator_transport_scope');
                routes.set(origin + '/pq-directory/v1/challenge', 'application/json');
                routes.set(origin + '/pq-directory/v1/readiness', 'application/jose');
            }
            const agent = new Agent({ connections: 3, headersTimeout: 5000, bodyTimeout: 10000, maxResponseSize: 65536, connect: { ...(cert && key ? { cert, key } : {}), minVersion: 'TLSv1.2', rejectUnauthorized: true, timeout: 5000 } });
            return { agent, cert, key, leaves, routes };
        }
        catch {
            cert?.fill(0);
            key?.fill(0);
            throw Error('operator_mtls_unavailable');
        }
        finally {
            supplied.dispose();
        }
    })();
    return { async request(url, init) {
            requirePqc(!closed && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'operator_transport_closed');
            const value = await ensure();
            const now = Date.now();
            requirePqc(!closed && value.leaves.every(cert => now >= Date.parse(cert.validFrom) && now < Date.parse(cert.validTo)), 'operator_mtls_unavailable');
            const type = value.routes.get(url), headers = new Headers(init.headers);
            requirePqc(type && init.method === 'POST' && typeof init.body === 'string' &&
                (headers.get('content-type') === type || type === 'application/json' && url.endsWith('/pq-directory/v1/challenge') &&
                    headers.get('content-type') === 'application/jose' && Buffer.byteLength(init.body) <= MAX_SIGNED_CHALLENGE_BYTES) && Buffer.byteLength(init.body) <= 32768, 'operator_transport_scope');
            for (const [name] of headers)
                requirePqc(['content-type', 'accept'].includes(name), 'operator_transport_scope');
            return await undiciFetch(url, { method: 'POST', body: init.body, headers: Object.fromEntries(headers), redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: AbortSignal.any([AbortSignal.timeout(10000), ...(init.signal ? [init.signal] : [])]), dispatcher: value.agent });
        }, close() { closed = true; return closing ??= Promise.resolve().then(async () => { const value = await prepared?.catch(() => undefined); if (value)
            try {
                await value.agent.close();
            }
            finally {
                value.cert?.fill(0);
                value.key?.fill(0);
            } }); } };
}
