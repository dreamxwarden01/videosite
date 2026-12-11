import { canonicalJson } from './canonical.js';
import { compareAndSwapStateFile, readStateFile, StateFileError } from './stateFile.js';
const LIMIT = 9223372036854775807n;
const counter = (value) => typeof value === 'string'
    && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= LIMIT;
/** A missing required floor is an error. Only explicit operator provisioning may
 * create generation zero; application reads never turn absence into legacy trust.
 * A domain validator must enforce the floor's monotonic security semantics.
 */
export class DurableState {
    file;
    binding;
    validate;
    constructor(file, binding, validate) {
        this.file = file;
        this.binding = binding;
        this.validate = validate;
        if (!binding.issuer || !binding.storeId || !['receiver-floor', 'publisher-floor', 'clock-floor', 'readiness'].includes(binding.kind))
            throw new StateFileError('state_invalid');
    }
    encode(generation, value) {
        if (!counter(generation))
            throw new StateFileError('state_invalid');
        return Buffer.from(canonicalJson({ version: 1, ...this.binding, generation, value: this.validate(value) }));
    }
    read() {
        const record = readStateFile(this.file);
        try {
            const raw = new TextDecoder('utf8', { fatal: true }).decode(record.bytes);
            const data = JSON.parse(raw);
            if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1
                || Object.keys(data).length !== 6 || !counter(data.generation)
                || data.issuer !== this.binding.issuer || data.storeId !== this.binding.storeId || data.kind !== this.binding.kind)
                throw new StateFileError('state_invalid');
            const value = this.validate(data.value);
            const canonical = this.encode(data.generation, value);
            try {
                if (!record.bytes.equals(canonical))
                    throw new StateFileError('state_invalid');
            }
            finally {
                canonical.fill(0);
            }
            return { generation: data.generation, value, digest: record.digest };
        }
        catch (error) {
            if (error instanceof StateFileError)
                throw error;
            throw new StateFileError('state_invalid');
        }
        finally {
            record.bytes.fill(0);
        }
    }
    /** This method is reserved for explicit operator initialization. */
    async provision(value) {
        const bytes = this.encode('0', value);
        try {
            await compareAndSwapStateFile(this.file, null, bytes);
        }
        finally {
            bytes.fill(0);
        }
    }
    async compareAndSwap(expectedGeneration, value) {
        if (!counter(expectedGeneration) || BigInt(expectedGeneration) === LIMIT)
            throw new StateFileError('state_invalid');
        const before = this.read();
        if (before.generation !== expectedGeneration)
            return false;
        const bytes = this.encode((BigInt(expectedGeneration) + 1n).toString(), value);
        try {
            await compareAndSwapStateFile(this.file, before.digest, bytes);
            return true;
        }
        catch (error) {
            if (error instanceof StateFileError && error.code === 'state_conflict')
                return false;
            throw error;
        }
        finally {
            bytes.fill(0);
        }
    }
}
