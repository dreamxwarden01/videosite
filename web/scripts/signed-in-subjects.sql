-- Operator-only evidence export for the historical SSO notification audience.
-- Confirm the intended issuer, relying party, and history before use. Verify
-- migration 058 and reconcile delayed sign-in evidence before taking a snapshot.
-- Run manually with read-only access. Treat the result as private identifiers.
-- Send it only to the approved importer for this relying party. No headers.
SELECT LOWER(CONCAT(
    SUBSTRING(HEX(user_id), 1, 8), '-',
    SUBSTRING(HEX(user_id), 9, 4), '-',
    SUBSTRING(HEX(user_id), 13, 4), '-',
    SUBSTRING(HEX(user_id), 17, 4), '-',
    SUBSTRING(HEX(user_id), 21, 12)
)) AS sub
FROM users
WHERE has_signed_in = 1
ORDER BY user_id;
