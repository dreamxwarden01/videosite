# videosite

A self-hosted video / course streaming platform — a Node/Express backend and React SPA that
authenticates users as an OpenID Connect **relying party** of
[DreamSSO](https://github.com/dreamxwarden01/dreamsso). Identity (sign-in, registration, MFA,
password reset) lives in the SSO; videosite keeps its own **roles, permissions, and content**
(courses, videos, materials, playback, transcoding).

## Auth model

- Sign-in is the OIDC authorization-code flow to DreamSSO — videosite holds no passwords. A user's
  global identity is the SSO-minted `sub` (UUIDv7), which videosite uses as its own `user_id`.
- A [PQ first run](#pq-first-run) uses a pinned ML-DSA-87 directory and ML-DSA-65
  signing keys. The legacy web wizard publishes an Ed25519 client key at
  `/.well-known/jwks.json`. VideoSite checks permissions on each request.
- Step-up for sensitive admin actions is delegated to the SSO (redirect takeover).
  Each challenge is bound to the initiating local session, user and original SSO
  session. Logging out or replacing that local session requires a new challenge.
  The callback checks the returned subject, SSO session, factor and authentication
  time within the ten-minute flow lifetime, allowing 30 seconds of issuer clock
  skew. The sudo window starts at the factor's authentication time. Restart any
  in-flight step-up begun before these session bindings were introduced.

Role catalogs use persistent versions and immutable delivery records. Signed role
events, login claims and access-state queries are checked against each subject's
stored version so an older response cannot replace newer authorization. Upgrade
DreamSSO's role-event schema and server before upgrading the relying party, and
preserve synchronization metadata with database backups.

### Optional SSO usernames

Roll out this Web version before DreamSSO starts sending profiles without
a username. A role event may contain `name` and `picture` with or without
`preferred_username`. An omitted profile scope supplies none of these
three fields. Email claims still require their own scope.

Migration `059_optional_username` makes the existing username column
nullable and retains its unique index, collation and data. Startup checks
both the migration receipt and the live column. New usernames that are
absent or collide with another subject stay NULL. A conflicting rename
leaves both usernames intact. A new snapshot or login for the original
holder can release the name. A later matching snapshot or login for
the other subject can then fill it. Omitted usernames remain unchanged.
Account identity, access, enrollments and history continue to follow
`sub`. Public profile fields and directory search omit older fallback
names derived from the same subject. The UI supplies a generic label
only when both name fields are absent.

Leave the nullable column and migration receipt in place on rollback.
An older Web version can still write non-null names, but rejects new
username-free profile events and can expose its own fallback names.
Once DreamSSO has begun emitting the new events, keep a compatible Web
build available for recovery, including for queued retries.

### Signed identity updates

Apply `060_identity_snapshots` on every receiver before the sender enables
`account.identity_change`. Both backchannel protocols accept a payload of
exactly `sub`, `profile_revision` and `profile`. The version is a canonical
nonnegative decimal string through 9223372036854775807. At least one scope
must be present. The profile scope includes `name`, `picture` (a filename
belonging to that subject or null) and optionally `preferred_username`.
The email scope carries `email` and `email_verified` together. An explicit
null clears the address. The verification flag is part of the scope
digest and confers no local permission.

Only existing rows with a current grant or a recorded sign-in accept
standalone notifications. A former member can receive a profile change
without regaining access. The notification cannot create a user, modify
roles, record a login or open a session. An unknown subject is ignored.
Deliver the first provisioning grant before subsequent profile changes.

Grants and verified login tokens can carry the same `profile_revision`.
All three sources serialize on the subject's row. The nullable revision
and one digest per scope preserve ordering even across retries. Omitted
scopes are preserved. At the same version a missing scope may be filled,
and a matching snapshot may retry a unique-name collision. Different
content cannot replace a scope already observed at that version. Older
snapshots are ignored. Legacy grants remain creation-only. Unversioned
login claims and old avatar-only events can refresh a legacy row until
its first versioned snapshot. Keep migration 060 and a compatible Web
build when rolling back after enabling this event.

For an operator-approved historical backfill, review the original SSO
issuer, recipient and permitted history first. After reconciling migration
058 evidence, run [signed-in-subjects.sql](scripts/signed-in-subjects.sql)
manually with a read-only account. Export only the single column, without
a header. It includes former users with recorded sign-in evidence and
excludes grants alone, zero markers and unknown history. Keep the output
private and out of logs. The query neither grants access nor imports data.

### Who appears in Users

The directory lists people with a current VideoSite role and people who
completed a VideoSite sign-in at least once. A grant with a profile can
populate the directory before the first sign-in. Removing that grant hides
a new user who never signed in. A grant held for a fresh authority check
becomes visible after confirmation. Previously signed-in users stay listed
with their access status. The same visibility rule applies to user search,
pagination, role counts and enrollment pickers. Existing administrator
level restrictions still apply. Hiding an entry leaves permissions,
enrollments, content and history intact.

Migration `058_user_directory_sign_in` adds the nullable `users.has_signed_in`
column. A new mirror starts at zero. The login callback records one after
the final session and policy checks. During upgrade a completed step-up,
session activity after sign-in or watch progress provides positive evidence
of prior use. A pre-created profile or a session row by itself cannot prove
completion. For older rows without conclusive evidence the marker stays
NULL. A current grant still makes them visible. With neither evidence nor a
current grant, their data remains stored and the directory hides them.
This includes people whose only sign-in evidence has already expired.
The marker never grants access.

Installed servers require both the 058 migration receipt and a readable,
nullable sign-in marker before serving requests or passing the startup
health check. This includes non-PQ deployments. A missing column with an
existing receipt requires schema repair. Do not clear migration history.
Check ALTER and UPDATE on users and SELECT on users, sessions and
watch_progress. Check any column-level grants for the new field on INSERT,
UPDATE and SELECT.

Keep one writer version. Allow the old Web process to drain requests and
complete its final Redis flush during graceful shutdown. On rollback,
leave the marker and receipt in place. Older code can omit the column
but cannot record sign-ins. Each subsequent startup reconciles both NULL
and zero markers against the available SQL evidence before admitting
requests, even when 058 is already recorded.

Activity is normally flushed every 15 minutes. The shutdown drain is
best effort, so check for delayed session and watch-progress writes. If
writes land after startup, rerun the following from the updated Web
container once they reach SQL, before expiring the relevant sessions.

```sh
node scripts/reconcile-user-directory.js
```

The command checks migrations 058 through 060 first, reports only the number of newly confirmed
sign-ins and can be repeated. It does not flush Redis, clear markers,
restore access or reconstruct evidence that no longer exists.

### Signed backchannel v2

`SSO_BACKCHANNEL_PROTOCOL` is an exact process-level `1` or `2` setting (default
`1`). Configure both peers and every serving instance together after checking
the database migration and route policies. The effective value is returned as
`backchannel_protocol` by the existing authenticated `/api/sso/config` endpoint.
The receiver accepts only that version; a v2 transport or verification failure
never falls back to v1. Protocol selection alone leaves signing policy unchanged.
A PQ deployment also needs its pinned directory and persisted trust floors.

Before changing `1` to `2`, drain the old SSO outbox and in-flight deliveries for
this client, resolve or explicitly reconcile old dead letters, and stop every
old-version serving instance. Then enable the coordinated version on both peers.
The v1 non-role completion markers were Redis-only and did not bind payloads;
v2 deliberately does not reinterpret or overwrite them as durable v2 receipts.
An installed v2 process refuses startup if migration 056 or its transactional
receipt table is missing, even though ordinary boot migrations remain lenient.

V2 retains the event URL and form body. HTTP 200 must contain a signed receipt
binding the exact request token, its JTI and the complete ordered event batch.
Unsigned 204/errors cannot settle a delivery. SQL mutations and the durable
receipt's cleanup plan commit together; a second transaction serializes cache
cleanup and records completion. A lost commit response is retried. Role lineage
conflicts retain their protective denial and remain retryable. Avatar prefetch
remains an optional disk cache; its SQL pointer and metadata invalidation are the
confirmed effects. Permission queries use signed POST bodies at
`/backchannel/access-state/v2` and signed complete snapshots; response headers
never supply authority in v2. Existing refresh intervals are unchanged.
One unavailable event does not prevent later batch members from running; the
whole batch still receives no completed receipt until every member succeeds.
For exceptionally large logout groups, SQL session deletion and the terminal SID
fence commit without retaining an oversized cache-cleanup list. Browser session
reads always check SQL, so those leftover cache entries cannot authenticate.

Authenticated permanent rejections remain in `sso_pending_events` with a
`peer_rejected_*` reason. Automatic boot/sync requests do not revive them.
`node scripts/sso-event-recovery.js status` lists bounded delivery metadata,
including superseded peer rejections. Invalid local v2 encoding is also retained
as a terminal diagnostic instead of retrying a catalog forever.
An operator can schedule one current dead event again with
`node scripts/sso-event-recovery.js retry EVENT_ID EXPECTED_REASON --confirm`
after fixing the cause. Both commands require explicit
`SSO_RECOVERY_DATABASE_URL` and `SSO_RECOVERY_TARGET_LABEL`; neither loads `.env`
or falls back to the app database. Retry preserves the event ID, payload and
history and refuses a changed state/reason or obsolete catalog. It does not
change protocol policy, bypass signature checks or clear receiver receipts.

### Session signature provenance

Migration `057_session_signature_evidence` adds nullable SQL evidence for the
verified ID token that created each local session. Existing rows stay NULL
(legacy). Redis activity, access-token renewal and step-up do not change it.
The normal callback stores only verified signature provenance and creates a new
local SID; it never upgrades the authentication label on an existing session.

The session gate requires an explicit trusted provider with issuer, accepted
algorithms, explicitly revoked key IDs, and a current-policy check. The named
legacy composition remains Ed-only until the trusted runtime is installed once,
before serving requests. Under a PQ-only policy, a legacy/Ed session or an
explicitly revoked signing key requires ordinary SSO sign-in again. This removes
only the local session; it does not revoke the SSO master SID, erase users or
reset role authority. A normal retired/unpublished PQ key does not revoke an
existing session. Unknown policy, malformed non-null evidence or unavailable
session storage returns retryable 503 and preserves the existing cookie.

The additive SQL column alone is not a PQ activation. After enforcing the new
session policy, rollback must retain policy-aware code; an older application
would ignore provenance. The immutable baseline SQL snapshot is unchanged;
fresh installs apply migration 057 through the ordinary migration runner.

## R2 deletion and read-only inventory

Course removal commits its storage cleanup plan and the course cascade in one
MariaDB transaction. Cache invalidation runs after commit; a cache failure does
not discard the cleanup plan. Unknown source/output layouts fail before deleting
the course rather than expanding a prefix. Read-through metadata caches are also
invalidated after an uncertain commit response; worker liveness and upload
cancellation effects require confirmed commit. Cleanup deadlines are serialized
as Unix timestamps and converted by the database, so app/database timezone
differences do not change the intended buffer.

The serial deletion reaper checks per-object errors even when a batch returns
HTTP 200, and confirms a prefix is empty before settling its task. Explicit
`NoSuchKey` is idempotent success; other failures stay queued. Transient failures
receive up to five row attempts, then retry after 60 seconds. Permanent failures
stop early and retry after five minutes. A failed row stops the current drain;
other due rows can proceed at the next tick. A failed database acknowledgement
does not replay R2 within that turn. SDK retries remain separate from row attempts.

Structured `r2_deletion` logs record List/Delete attempt duration, HTTP status,
R2 request ID, SDK retry spacing and totals, batch size and per-object error-code
counts. `call_id` joins SDK attempts; `row_id` joins queue attempts. Keys, prefixes
and batches are represented by hashes; request bodies, credentials, signed URLs
and raw provider messages are excluded. These hashes are correlatable pseudonyms,
not anonymization; retain normal access controls on operational logs.
`row_complete` follows database settlement; `phase: db_ack` identifies failed
database acknowledgement separately from an R2 failure.
These logs do not cover the separate Go worker's upload traffic.

`node scripts/r2-orphan-audit.js --help` describes a prefix-only inventory tool.
Supply a complete consistent database snapshot, an explicit temporary read-only
S3 credential file and the intended R2 endpoint/bucket. It only issues paginated
`ListObjectsV2` requests with a delimiter; there is no delete/apply mode. Capture
a second database snapshot after scanning and use `--verify-report` to detect
ownership changes without querying R2 again. Reports distinguish referenced,
active-upload, pending-cleanup, unknown and orphan-candidate prefixes. Candidates
are **not** deletion authorization. Course-level attachment/poster checks do not
identify stale individual files inside an otherwise valid course, and video
prefix checks do not establish segment or job completeness.

Run `npm run test:deletion` for request/retry, queue, transaction and inventory
unit tests. `npm run test:deletion:db` creates and removes a disposable local
MariaDB fixture; `VS_TEST_DOCKER_CONTEXT` defaults to `orbstack` (CI uses `default`).

## Fonts

UI text uses self-hosted Inter with automatic optical sizing, while existing
code fields keep Geist Mono. Noto
Sans SC supplies the default CJK fallback; explicit `zh-Hant`, `zh-TW`, `zh-HK`
and `zh-MO` language tags select Noto Sans TC. The upstream unicode ranges keep
CJK downloads limited to the glyph shards a page needs. Uncovered glyphs use
system fallback. Player subtitle settings and icon families retain their own
font choices.

The active kit lives in `client/public/fonts/ui-inter-32b1c1d253ef89d7`;
its `FONT_MANIFEST.json` records the pinned Inter file and license plus reused
Geist Mono/Noto URLs and hashes. Keep `ui-f62459131c009479` and its OFL notices:
the new stylesheet references those immutable font files directly, avoiding
duplicate CJK downloads. The old kit is retained unchanged. The `/fonts` namespace is
available before installation and authentication, allows GET/HEAD only, and
returns real 404s for missing assets. Its content-versioned URLs are immutable;
font or stylesheet changes need a new directory digest and updated HTML links.
Shaka's UI uses the same font tokens, with its remote Roboto face removed at
build time and its transformed asset bytes included in the vendor URL.

## Layout

| Path | What |
|---|---|
| `routes/`, `services/`, `middleware/` | Express backend — app API, the OIDC RP flow (`lib/oidc.js`), admin, and the transcode-worker API |
| `client/` | React SPA |
| `db/` | schema + migrations (`db/migrations.js`, guarded by `npm run check:db`) |
| `api-schema.json` | OpenAPI for the `/api/*` surface (Cloudflare API Shield); validated by `npm run check:schema` |

## First run

Choose the installation path that matches the SSO deployment. The legacy
token-locked `/install` wizard uses Ed25519. It asks for infrastructure, site
and SSO settings, optional mTLS, then registration and a role catalog check.
A newly provisioned PQ peer uses the operator flow below. In either case,
the operator with the SSO root organization role signs in as superadmin.

### PQ first run

Use the Linux Web image for a **new**, dedicated empty MariaDB database,
a separate Redis namespace, an accessible R2 bucket, and a new private
directory. Keep the ordinary web server stopped throughout enrollment. Run
the commands in the image working directory as the application user. Supply
deployment settings through the process environment for every command. The
installer neither writes an environment file nor generates or replaces an
Ed25519 key.

1. Set the DB, Redis, R2 and three independent application secrets described
   in `.env.example`. Use the HTTPS origin for `R2_ENDPOINT`. Set
   `VIDEOSITE_PQ_INSTALL=1`, `PQC_REQUIRED=1`, `SSO_BACKCHANNEL_PROTOCOL=2`,
   `OIDC_CLIENT_ID`, `SSO_ISSUER` (exact HTTPS origin) and `OIDC_REDIRECT_URI`
   (site origin followed by `/auth/callback`). Optionally supply
   `VIDEOSITE_SITE_NAME` and `SSO_ACCOUNT_PORTAL_URL`. Leave `SSO_INTERNAL`
   unset or equal to the issuer. Choose a lowercase DreamSSO client ID
   with alphanumeric ends. Use letters, digits, hyphens or underscores and
   a maximum length of 64. The RP requires a DNS hostname on HTTPS port 443.
2. Supply the time, private-state, trust and admission mounts described in
   [Required PQ runtime profile](#required-pq-runtime-profile). Keep the
   root-owned admission phase at `attest` and use its operation UUID for
   `PQC_MIGRATION_OPERATION`. Use the existing `node lib/pqOperator.js`
   operator with service `videosite` and that operation. Submit canonical
   JSON on stdin. Use `provision-prepare` with `initial.pqOnly` set to true,
   a new store UUID, the client ID as issuer, site origin, and just the SSO
   as peer. Confirm the SSO anchor through your trusted management channel.
   Install the verified public pins and complete `provision-publish`. Use the
   agreed bootstrap assurance. Keep the same operation, identity and pins throughout.
   Include `expectedPinsDigest` in the top-level publish request and reuse it on retries.
   Compute the 64-character lowercase digest with
   `canonicalDigest(validateRuntimeTrustConfig(approvedPins))` from the approved public
   configuration at review time. Keep the digest separate from the live file.
   A mismatch stops publication before any state is written. Older callers may omit
   the field. Existing installation seals still prevent reinitialization.
3. Run `node scripts/pq-install.js prepare`. It probes Redis and R2, applies
   the baseline and strict migrations, saves a pending identity binding,
   and prints a P-384 public CSR. A retry with the same binding returns the
   pending CSR. An unrelated database or an incomplete schema without a
   matching binding stops setup. Inspect the failed initialization before
   retrying on a separate empty schema.
4. **Optional mTLS**. If the deployment uses client certificates, have the
   intended CA sign the CSR and feed the certificate or chain on stdin to
   `node scripts/pq-install.js certificate`. Import enables mTLS. For standard
   HTTPS, skip this command. A successful install removes the unused CSR
   and encrypted pending key. A failed attempt keeps them for retry.
5. Start `node scripts/pq-install.js directory` on the configured Web port.
   Only local health and approved PQ directory routes are served. Keep the
   listener up through the following steps.

   - In DreamSSO Admin, register the client ID, HTTPS hostname, callback
     `/auth/callback` and events path `/backchannel/events`. Fetch the site's
     **directory root JWKS** at `/pq-directory/v2/jwks` or paste the public
     ML-DSA-87 root from the `provision-prepare` anchor. Paste also works
     offline, before starting the directory listener. Never paste the private
     store or any private key. Confirm the application, origin and fingerprint.
   - Once both services can reach each other, leave the listener running.
     Run `rotation-start` with the VideoSite operator in its container,
     then `rotation-advance` until completion. Verify staged and active
     acknowledgements and run the operator canary. Retry an interrupted
     operation with its existing UUID. DreamSSO verifies the signed exchange
     automatically. Manual refresh is optional.
6. Run `node scripts/pq-install.js finish` in the same container while the
   VideoSite admission remains at `attest`. It requires both policy floors
   at `pq_only`, active signing and a verified v2 completion receipt for
   the current role catalog. A failed or unsigned response leaves the
   installation pending. Correct the problem and retry. After confirmed
   success, stop the directory process, complete the normal operator release
   and start `node server.js`. Remove only the temporary
   `VIDEOSITE_PQ_INSTALL` switch. Keep the required profile, pins, admission,
   key state and deployment environment.

On each subsequent boot a native installation checks its immutable client ID,
site origin, issuer, store ID and both directory anchors against the sealed
database record, then checks both local policy floors and signing readiness.
No peer request is needed. Display name changes, new operation IDs and routine
signing key rotations do not change the binding. Native instances advertise
`/pq-directory/v1/jwks` and return 404 for the legacy key URL. Migrated
instances retain their compatibility endpoint.

The fresh install regression runs in `npm run test:sso-roles:db` using
separate disposable databases for HTTPS and mTLS. `npm run test:mtls` also
exercises both modes over loopback with generated test certificates. The browser wizard stays
closed throughout the required PQ profile.

## Deploy

Role-sync regressions can be run independently of an installed application:

```sh
npm run test:sessions        # Session authority, logout and step-up callback tests
npm run test:sso-roles       # Protocol and HTTP tests; database tests require a fixture
npm run test:sso-roles:db    # Complete suite with disposable MariaDB and Redis
```

The database runner creates generated credentials, publishes loopback-only ports
and removes its containers afterward. It uses the `orbstack` Docker context by
default; set `VS_TEST_DOCKER_CONTEXT=default` for a standard Docker installation.
The web image workflow runs this suite before publishing.

Ships as `ghcr.io/dreamxwarden01/videosite-web` (built from `main`). Secrets, certs, and real user
data are git-ignored and must never be committed. Three crypto keys carried from the original
deployment — `SETTINGS_SECRET_ENCRYPTION_KEY`, `MFA_ENCRYPTION_KEY`, `SESSION_SECRET` — have **no
rotation path yet**; don't regenerate them (they sign existing sessions and decrypt sealed settings /
MFA at rest).

### Required PQ runtime profile

The runtime uses the operator-installed public trust map at
`/pq-trust/anchors.json` and service-owned private state under `/private-pq`.
`PQC_TRUST_FILE` and `PQC_STATE_DIRECTORY` can select explicit absolute paths;
`PQC_REQUIRED=1` also requires the profile. Presence of either default trust or
private-store file selects the required profile. Missing, inaccessible or corrupt
required state never falls back to legacy keys or reopens installation.

This profile requires `SSO_BACKCHANNEL_PROTOCOL=2`, a valid existing
`SETTINGS_SECRET_ENCRYPTION_KEY`, and a baked `PQC_BUILD_ID`. The startup identity
uses `OIDC_CLIENT_ID`, `SSO_ISSUER` and the HTTPS `OIDC_REDIRECT_URI` ending in
`/auth/callback`; the later SQL-loaded identity/origin must match. Startup does
not generate keys or contact another service. Legacy installations without PQ
configuration retain their explicitly selected legacy behavior.

The deployment supplies a root-owned, current-boot time-readiness record at
`/pq-host-time/ready.json`. Coordinated activation also supplies the root-owned
admission record at `/pq-migration/admission.json` and its
`PQC_MIGRATION_OPERATION`. While held, business requests and background domain
work stay paused; local health and the required machine protocol remain available.
Missing or invalid required admission/time records do not authorize startup or
release.

While held, `/healthz` reports local trust initialization independently of peer
availability and business startup. After release, it stays unavailable until
deferred startup finishes; it does not certify that every business request can
succeed. The directory handlers run before body parsers, installation and
browser authentication. Keep these paths distinct.

| Resource | Purpose |
|---|---|
| GET `/pq-directory/v2/jwks` | Long-lived public ML-DSA-87 directory root for registration. |
| GET `/pq-directory/v1/jwks` | Active and retiring ML-DSA-65 business public keys. |
| GET `/.well-known/jwks.json` | Legacy public keys on compatible installations only. |
| POST `/pq-directory/v1/challenge` | Original JSON challenges and authenticated per-client challenges with content type `application/jose`. |
| POST `/pq-directory/v1/readiness` | Signed readiness requests and replies. |

Use the registered HTTPS hostnames. Local DNS may resolve them to private
addresses. The TLS certificate must still match the hostname and chain to a
trusted CA. Directory requests, operator commands and attestation follow the
existing **Enable mTLS** setting. With mTLS enabled, a missing, mismatched or
expired client identity blocks requests. No certificate-free retry is sent.
Both modes require the signed protocol for business traffic.

Allow both challenge formats through the edge. Preserve the content type
and request body. A browser challenge or redirect cannot complete
a directory exchange. The v2 wire format retains the protected POST paths.
Legacy JSON replies share an anonymous allowance within the v1 total.
They consume neither a verified peer's allowance nor the v2 budget.
Each authorized peer receives its own policy. Once a verified per-client
directory has been accepted, that relationship cannot fall back to the
old protocol. Keep both the directory state and the trust files across
upgrades and restores. A normal business-key rollover preserves the root.

The SSO settings page exposes the root URL and a public JWKS copy action for
PQ installations. A change to this root needs separate approval. Graceful
shutdown closes directory clients and drains private-state writers within
the existing application stop budget.

The existing administrator key controls show the current PQ key and its actual
rotation phase. Rotation uses a stable operation UUID so an uncertain result can
be retried without starting another operation. Legacy key initialization remains
unavailable while PQ-managed. A declared legacy signing selection can still use
the old key; no missing PQ state or verification failure can make that selection.


### Browser login flow storage

Login and step-up cookies contain only an opaque random identifier. Nonce, PKCE
verifier, state, return destination and step-up identity bindings are stored in
Redis for ten minutes. State and cookie identifier must match before one atomic
consume; a wrong state leaves the flow intact. An internal consume-attempt receipt
handles a retried Redis command without allowing a second HTTP callback to reuse
the flow or extending its expiry.

Storage failures return retryable 503 and preserve existing flow cookies. Old
unsigned JSON flow cookies are not accepted after upgrade; unfinished logins
from the previous build must restart. Successful login still creates a fresh
local session, and step-up retains its original user/local-session/master-session
binding.
