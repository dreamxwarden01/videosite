import { canonicalJson } from './canonical.js';
import { parseOperatorRequest, executeOperator, safeOperatorError, OPERATOR_MAX_INPUT_BYTES, OPERATOR_MAX_OUTPUT_BYTES } from './operatorCli.js';
export async function readOperatorInput(input = process.stdin) {
    return new Promise((resolve, reject) => {
        let bytes = 0;
        const parts = [];
        const cleanup = () => { clearTimeout(timer); input.off('data', data); input.off('end', end); input.off('error', error); };
        const error = () => {
            cleanup();
            for (const part of parts)
                part.fill(0);
            // Removing listeners alone leaves a flowing stdin pipe keeping the CLI alive.
            input.pause();
            if (input === process.stdin)
                process.stdin.destroy();
            reject(Error('operator_input_unavailable'));
        };
        const data = (part) => { const value = Buffer.from(part); bytes += value.length; if (bytes > OPERATOR_MAX_INPUT_BYTES) {
            value.fill(0);
            error();
            return;
        } parts.push(value); };
        const end = () => { cleanup(); const joined = Buffer.concat(parts); try {
            resolve(new TextDecoder('utf8', { fatal: true }).decode(joined));
        }
        catch {
            reject(Error('operator_input_invalid'));
        }
        finally {
            joined.fill(0);
            for (const part of parts)
                part.fill(0);
        } };
        const timer = setTimeout(error, 5000);
        timer.unref();
        input.on('data', data);
        input.once('end', end);
        input.once('error', error);
    });
}
/** Only the application-owned launcher can choose a service or factory. */
export async function runOperatorMain(service, factory) {
    try {
        if (process.argv.length !== 2)
            throw Error('operator_arguments_invalid');
        const request = parseOperatorRequest(await readOperatorInput(), service), application = await factory(request);
        const result = await executeOperator(request, application), output = { version: 1, ok: true, operationId: request.operationId, service, command: request.command, result };
        process.stdout.write(canonicalJson(output, { maxBytes: OPERATOR_MAX_OUTPUT_BYTES }) + '\n');
    }
    catch (error) {
        process.stdout.write(JSON.stringify({ version: 1, ok: false, error: safeOperatorError(error) }) + '\n');
        process.exitCode = 1;
    }
}
