import { requirePqc } from './errors.js';
const profiles = Object.freeze({
    sso: Object.freeze(['oidc-id-token', 'oidc-access-token', 'event-envelope', 'event-receipt', 'access-state-reply', 'verdict', 'key-control']),
    account: Object.freeze(['client-assertion', 'event-receipt', 'key-control']),
    videosite: Object.freeze(['client-assertion', 'event-envelope', 'event-receipt', 'access-state-query', 'key-control']),
    dreamproxy: Object.freeze(['client-assertion', 'event-envelope', 'event-receipt', 'access-state-query', 'key-control']),
});
/** The application composition supplies a source literal. Never select this
 * profile using an HTTP field, token claim or mutable environment setting. */
export function requiredSigningPurposes(profile) {
    requirePqc(Object.hasOwn(profiles, profile), 'service_profile_invalid');
    return profiles[profile];
}
