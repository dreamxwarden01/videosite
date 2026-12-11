import { decodeStateUpdate, replaceStateFileLocked, STATE_FILE_MAX_BYTES, STATE_UPDATE_OVERHEAD, StateFileError } from './stateFile.js';
const parts = [];
let input;
try {
    const [file, ...extra] = process.argv.slice(2);
    if (process.platform !== 'linux' || !file || extra.length)
        throw new StateFileError('state_invalid');
    let size = 0;
    for await (const part of process.stdin) {
        const bytes = Buffer.from(part);
        size += bytes.length;
        if (size > STATE_FILE_MAX_BYTES + STATE_UPDATE_OVERHEAD) {
            bytes.fill(0);
            throw new StateFileError('state_invalid');
        }
        parts.push(bytes);
    }
    input = Buffer.concat(parts);
    const update = decodeStateUpdate(input);
    replaceStateFileLocked(file, update.expected, update.bytes);
    process.stdout.write('{"ok":true}\n');
}
catch (error) {
    const code = error instanceof StateFileError && (error.code === 'state_conflict' || error.code === 'state_io_fault') ? error.code : 'state_unavailable';
    process.stdout.write(JSON.stringify({ ok: false, code }) + '\n');
    process.exitCode = 1;
}
finally {
    input?.fill(0);
    for (const bytes of parts)
        bytes.fill(0);
}
