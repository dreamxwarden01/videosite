'use strict';

const ACCESS_JOIN = `LEFT JOIN sso_role_authority a ON a.subject_id=LOWER(CONCAT(
    SUBSTR(HEX(u.user_id),1,8),'-',SUBSTR(HEX(u.user_id),9,4),'-',SUBSTR(HEX(u.user_id),13,4),'-',
    SUBSTR(HEX(u.user_id),17,4),'-',SUBSTR(HEX(u.user_id),21,12)))`;

// A local role is a mirror and can survive revocation. Reuse this predicate
// for roster pages, totals and pickers. It never authorizes a request.
// An unknown legacy sign-in history needs a current grant to be listed.
const DIRECTORY_USERS = `(u.has_signed_in=1 OR (
    a.blocked=0 AND a.role_id=u.role_id AND (a.account_status IS NULL OR a.account_status='active')
))`;

module.exports = { ACCESS_JOIN, DIRECTORY_USERS };
