import { createKeyControlRequest, readKeyControlToken, verifyKeyControlResponse } from './keyControl.js';
import { requirePqc } from './errors.js';
export async function relayKeyControl(input) {
    const origin = new URL(input.origin);
    requirePqc(origin.protocol === 'https:' && origin.origin === input.origin && !origin.username && !origin.password, 'key_control_origin_invalid');
    const request = await createKeyControlRequest(input);
    const response = await input.transport(input.origin + input.path, { method: request.method, redirect: 'manual', credentials: 'omit',
        headers: request.method === 'GET' ? { authorization: 'Bearer ' + request.token, accept: 'application/jose' }
            : { 'content-type': 'application/json', accept: 'application/jose' },
        ...(request.method === 'POST' ? { body: JSON.stringify({ token: request.token }) } : {}), signal: AbortSignal.timeout(10_000) });
    const token = await readKeyControlToken(response), policy = await input.verification();
    return verifyKeyControlResponse(token, request, { policy });
}
