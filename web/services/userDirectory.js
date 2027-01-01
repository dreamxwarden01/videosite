'use strict';

const ACCESS_JOIN = `LEFT JOIN sso_role_authority a ON a.subject_id=LOWER(CONCAT(
    SUBSTR(HEX(u.user_id),1,8),'-',SUBSTR(HEX(u.user_id),9,4),'-',SUBSTR(HEX(u.user_id),13,4),'-',
    SUBSTR(HEX(u.user_id),17,4),'-',SUBSTR(HEX(u.user_id),21,12)))`;

// A local role is a mirror and can survive revocation. Reuse this predicate
// for roster pages, totals and pickers. It never authorizes a request.
// An unknown legacy sign-in history needs a current grant to be listed.
const CURRENT_GRANT = `a.blocked=0 AND (a.account_status IS NULL OR a.account_status='active')`;
const DIRECTORY_USERS = `(u.has_signed_in=1 OR (a.role_id=u.role_id AND ${CURRENT_GRANT}))`;

// Older versions mirrored a missing or colliding username as u_<own sub>,
// sometimes with a 14-hex random suffix. Hide only those exact forms, including
// from old Redis rows. A lookalike owned by another subject stays visible.
function visibleName(value, hex) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const legacy = 'u_' + hex;
    if (value === legacy || (value.length === 49 && value.startsWith(legacy)
        && /^_[a-f0-9]{14}$/.test(value.slice(34)))) return null;
    return value;
}

function visibleProfile(row, id = row.user_id) {
    const hex = Buffer.isBuffer(id) ? id.toString('hex') : id;
    row.username = visibleName(row.username, hex);
    row.display_name = visibleName(row.display_name, hex) || '';
    return row;
}

// Apply the same rule before SQL filtering and pagination. Binary comparisons
// keep case-insensitive collations from hiding legitimate lookalikes.
function directoryField(column) {
    return `CASE WHEN CAST(LEFT(${column},34) AS BINARY) = CAST(CONCAT('u_', LOWER(HEX(u.user_id))) AS BINARY)
        AND (CHAR_LENGTH(${column})=34 OR (CHAR_LENGTH(${column})=49
            AND RIGHT(${column},15) REGEXP '^_[0-9a-f]{14}$'
            AND CAST(${column} AS BINARY)=CAST(LOWER(${column}) AS BINARY)))
        THEN NULL ELSE NULLIF(REGEXP_REPLACE(${column}, '^[[:space:]]+|[[:space:]]+$', ''), '') END`;
}
const DIRECTORY_NAME = directoryField('u.display_name');
const DIRECTORY_USERNAME = directoryField('u.username');

// Sort by the rendered name, excluding the generic label. Unnamed rows
// always follow named rows, with a deterministic tie-breaker for pagination.
const LABEL = `COALESCE(${DIRECTORY_NAME}, ${DIRECTORY_USERNAME})`;
function directoryOrder(dir = 'ASC') {
    const order = dir === 'DESC' ? 'DESC' : 'ASC';
    return `(${LABEL} IS NULL) ASC, ${LABEL} ${order}, u.user_id ${order}`;
}

module.exports = { ACCESS_JOIN, CURRENT_GRANT, DIRECTORY_USERS, DIRECTORY_NAME, DIRECTORY_USERNAME, directoryOrder, visibleName, visibleProfile };
