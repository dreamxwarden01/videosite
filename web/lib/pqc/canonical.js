import { createHash } from 'node:crypto';
import { requirePqc } from './errors.js';
/** Protocol canonical JSON: sorted UTF-16 keys, integers, scalar Unicode only. */
export function canonicalJson(value, limits = {}) {
    const maxBytes = limits.maxBytes ?? 256 * 1024;
    const maxDepth = limits.maxDepth ?? 32;
    const maxNodes = limits.maxNodes ?? 20_000;
    for (const limit of [maxBytes, maxDepth, maxNodes]) {
        requirePqc(Number.isSafeInteger(limit) && limit > 0, 'canonical_limits_invalid');
    }
    const visiting = new Set();
    let nodes = 0;
    function encode(input, depth) {
        requirePqc(++nodes <= maxNodes && depth <= maxDepth, 'canonical_structure_limit');
        if (input === null)
            return 'null';
        if (typeof input === 'string') {
            requirePqc(!/[\uD800-\uDFFF\u0000]/u.test(input), 'canonical_string_invalid');
            return JSON.stringify(input);
        }
        if (typeof input === 'boolean')
            return input ? 'true' : 'false';
        if (typeof input === 'number') {
            requirePqc(Number.isSafeInteger(input) && !Object.is(input, -0), 'canonical_number_invalid');
            return String(input);
        }
        requirePqc(typeof input === 'object' && input !== null && !visiting.has(input), 'canonical_value_invalid');
        visiting.add(input);
        let result;
        if (Array.isArray(input)) {
            requirePqc(Object.getPrototypeOf(input) === Array.prototype && Object.getOwnPropertySymbols(input).length === 0
                && Object.keys(input).length === input.length, 'canonical_array_invalid');
            const values = [];
            for (let index = 0; index < input.length; index++) {
                const property = Object.getOwnPropertyDescriptor(input, String(index));
                requirePqc(property && 'value' in property, 'canonical_array_invalid');
                values.push(property.value);
            }
            result = '[' + values.map(item => encode(item, depth + 1)).join(',') + ']';
        }
        else {
            requirePqc(Object.getPrototypeOf(input) === Object.prototype || Object.getPrototypeOf(input) === null, 'canonical_object_invalid');
            requirePqc(Object.getOwnPropertySymbols(input).length === 0, 'canonical_object_invalid');
            result = '{' + Object.keys(input).sort().map(key => {
                const property = Object.getOwnPropertyDescriptor(input, key);
                requirePqc(property && 'value' in property, 'canonical_accessor_invalid');
                return encode(key, depth + 1) + ':' + encode(property.value, depth + 1);
            }).join(',') + '}';
        }
        visiting.delete(input);
        requirePqc(Buffer.byteLength(result, 'utf8') <= maxBytes, 'canonical_byte_limit');
        return result;
    }
    const result = encode(value, 0);
    requirePqc(Buffer.byteLength(result, 'utf8') <= maxBytes, 'canonical_byte_limit');
    return result;
}
export function canonicalDigest(value, limits) {
    return createHash('sha256').update(canonicalJson(value, limits), 'utf8').digest('hex');
}
