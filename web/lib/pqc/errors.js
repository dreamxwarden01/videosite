export class PqcValidationError extends Error {
    code;
    constructor(code) {
        super('Post-quantum trust data could not be validated.');
        this.code = code;
        this.name = 'PqcValidationError';
    }
}
export function requirePqc(value, code) {
    if (!value)
        throw new PqcValidationError(code);
}
