# C4 — Registration Controls

C4 adds a cloud-backend-only public registration foundation on PostgreSQL. It does not add a registration or verification frontend, Desktop/Tauri behavior, an Admin Panel, approval endpoints, general C5 quotas, projects, or any zero-knowledge cryptography.

## Policy and schema

`registration_settings` is a PostgreSQL singleton (`id = 1`) and is the authoritative registration policy. Its validated modes are `open`, `approval`, and `closed`; `max_users` is either `NULL` (unlimited) or a non-negative integer. C4 migration `c4_registration_controls` seeds it as **`closed` with `max_users = NULL`**. A deployment therefore never opens public registration merely by applying the migration.

`GET /api/v1/auth/registration` is intentionally public and returns only the mode plus `registration_enabled` and `requires_approval`. It never exposes capacity, user counts, or remaining slots.

`POST /api/v1/auth/register` accepts a username, email and password along with the language, current document confirmations and a single-use CAPTCHA proof. Its strict schema rejects role, status, verification, and policy marker fields. New public accounts are always `user` / `pending` / unverified, use C2's Argon2id 15–1024 Unicode-character password policy, and save the C2 normalized username/email forms. Email syntax uses the maintained `email-validator` library; identity comparison remains the existing `strip().casefold()` policy, without provider-specific Gmail transformations.

After password validation, a login containing a [reserved name](C6_RESERVED_USERNAMES.md) returns `409 username_reserved`. An existing normalized username returns `409 username_unavailable`. Both prompt the applicant to choose another login. When the username passes these checks, duplicate emails and collisions between a username and an email keep the same `202 {"code":"registration_request_accepted"}` response as a successful request. Duplicates create neither a second user nor another initial email. The `closed` policy takes precedence and returns `403 registration_closed`.

The username response covers pending accounts as well as active ones. It reveals that a name is taken without disclosing account status. Because a new pending account occupies its username immediately, this feedback can indirectly reveal email availability despite the generic email response.

## Signup snapshot, verification, and activation

Each public signup receives server-owned `registration_mode_at_signup` of `open` or `approval`. `NULL` remains the meaning for old/internal accounts. This snapshot controls the completed registration flow even if the global policy changes before verification: OPEN signups remain OPEN after a later CLOSED/APPROVAL change; APPROVAL signups remain pending after a later OPEN/CLOSED change. Existing/internal pending accounts retain C3 verification semantics.

C3's `ev1` token format, SHA-256-only PostgreSQL verifier, expiry, rotation, single-use behavior, trusted public URL construction, and PostgreSQL row locks are reused. Verification and the C4 activation decision occur in one database transaction, so a consumed token cannot leave a public OPEN signup in a partially decided state.

`POST /api/v1/auth/email/verify` returns `email_verified` with typed `account_status` and `activation`:

- OPEN becomes active when capacity permits (`active` / `active`).
- APPROVAL remains pending (`pending` / `approval_required`).
- An OPEN signup at capacity remains pending but verified (`pending` / `capacity_reached`).
- Non-C4 accounts retain their current status (`unchanged`).

Thus **`email_verified = true` does not necessarily mean `status = active`**. Verification never issues a session; an active user later performs normal C2 username/password login.

`max_users` counts only `active` users. Pending, rejected, and blocked users do not count. Lowering it below current active use leaves existing active users unchanged, while blocking later activation transitions. OPEN activation locks the singleton policy row (`SELECT ... FOR UPDATE`), counts active users, and changes the user status in the same transaction. This is the shared-worker, PostgreSQL concurrency boundary that prevents two last-slot verifications from exceeding capacity.

## Delivery and public resend

Production OPEN/APPROVAL registration fails closed with `503 registration_unavailable` if SMTP delivery configuration is absent. No account or token is created in that case. Normal post-commit SMTP failure still does not roll back an already correct account/token transaction, preserving C3's delivery boundary. SMTP credentials and token material are not logged.

CLOSED and unavailable production policy is checked before password hashing or verification-token generation, avoiding avoidable Argon2 work for a publicly known unavailable registration service. OPEN/APPROVAL performs C2's password work before the final locked insert decision for both accepted and duplicate requests, so duplicate detection is still not a cheap identifier probe.

`POST /api/v1/auth/email/verification/request` accepts an email without authentication. Within the public rate limits it returns `202 {"code":"verification_request_accepted"}`. It sends only to a C4 public, pending, unverified registrant. Unknown, verified, active, blocked, rejected, internal, and throttled accounts all receive the same public response and no inappropriate mail. It reuses C3's PostgreSQL per-account 60-second / five-per-hour throttle and row-lock serialization.

The single-process backend uses local single-use ALTCHA challenges and locked
sliding windows of monotonic timestamps. The public paths use no IP, cookies
or device fingerprint for throttling. Issue at most 12 challenges in six
seconds, admit nine proof submissions in five seconds and 12 submissions
without proof (including resends) per minute. Invalid proofs never spend the
12 shared slots per minute for registration and public email. Resends can take
at most six slots. On exhaustion return 429 with Retry-After before account
lookup, password hashing or mail delivery. Windows are shared by all clients,
so a burst can delay other users. Deploy the [registration proxy](../../deploy/vps/registration/README.md)
to limit request sizes, strip forwarding headers and omit these requests from
upstream error logs. Retain the single worker until challenges and limits
can both be shared atomically.

The server validates the required documents and consumes the CAPTCHA proof before checking the proposed login. A retry needs a new proof.

## Deferred boundaries

C7 will add administrative policy changes and approval/rejection actions; C4 adds neither API nor UI for them. C5 will provide broader project, storage, device, and per-user quota frameworks; C4 supplies only `max_users` because it is directly part of activation policy. The account password remains only an authentication credential, never an encryption passphrase, KEK, Account Master Key, or Recovery Key.
