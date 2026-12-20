# Password reset by one-time email link — design notes

**Ticket:** `UL-754` in the project tracker  
**Status:** proposed for review together with the implementation plan

## Intent

Let a user who forgot their password start recovery from the login page, receive a one-time reset link at their account address, choose a new password, and sign in with it. The reset must end every existing session without weakening two-factor authentication or leaking whether an address is registered.

This is a security-sensitive account-recovery flow. The implementation should reuse the proven shapes of email-link sign-in (UL-458), registration email confirmation (UL-158), password validation at registration, and session revocation in 2FA management rather than inventing a parallel mechanism.

## Goals

- Public `POST /api/auth/password-reset/request` accepts an email address and always answers the same `202` for a well-formed address, registered or not, active or deactivated.
- Public `POST /api/auth/password-reset/confirm` accepts the link token, a new password and its confirmation; success changes the password once.
- Reset tokens are cryptographically random 256-bit values, stored only as SHA-256 hashes, valid for 30 minutes by default, single-use, and superseded by a newer request.
- The emailed link is `/reset-password#<token>`; opening it only renders the form. The token leaves the browser only in the explicit confirm POST.
- A successful reset writes the new Argon2id hash, verifies a previously unverified email address, revokes all live web and native sessions, deletes unfinished two-factor login challenges, and disconnects the revoked sessions' sockets after the commit.
- Existing enabled 2FA, including recovery codes, survives the reset of an account with a confirmed address and is required on the next password sign-in. Platform administrators receive no bypass.
- An address that was never confirmed is the exception: whoever registered it may not own it, so 2FA, recovery codes and passkeys set up before the reset are removed (decision 6, step 7).
- A started, still pending 2FA recovery (UL-486) is cancelled by the reset; 2FA stays on (decision 11).
- A passwordless account (`password_hash = '!'`) can gain a password through the same flow.
- The reset-letter issuing service is callable directly by the future admin support flow of UL-568.
- `/forgot-password` and `/reset-password` stop being stubs in English and Russian, in both themes and at mobile width.

## Non-goals

- No recovery of a lost authenticator or lost recovery codes: UL-486 owns that scenario.
- No admin support UI or admin-triggered reset: UL-568 consumes the reusable service later.
- No native mobile screens; they are split separately under the web-first rule.
- No passkey or external-account revocation. The ticket deliberately revokes sessions and changes the password while preserving other account credentials; broader account-compromise cleanup is outside this slice.
- No audit-log schema or platform-admin action in this ticket.

## Constraints

- Contracts first in `packages/contracts`; generated web clients are regenerated with `pnpm gen:api` and committed. There is no `pnpm gen:mobile` script in this repository: the ticket's mention of it is stale, and the mobile repository regenerates its clients from `main` by the repository rule.
- Prisma and SQL stay in repositories and migrations. The token table is created with `pnpm db:new`; the one-live-token partial unique index is added in SQL because Prisma cannot express it.
- Every API error code is added to `ERROR_MESSAGES` and to both web error dictionaries.
- Logs, telemetry and notification letters never contain the raw token, the new password, or the recipient address.
- Integration tests use the existing real Postgres/Redis stand; browser tests use the real Mailpit flow without timer sleeps.

## Decisions

### 1. One auth submodule owns the flow

`apps/api/src/modules/auth/password-reset/` gets a controller, service and repository, registered in `AuthModule`. The controller only adapts HTTP. The service owns rate limits, password policy, token issuing, mail and post-commit socket disconnection. The repository owns every Prisma/SQL statement and the transaction that consumes a token.

`PasswordResetService.issueForUser(user, context): Promise<boolean>` is the reuse point for UL-568. It does no public rate limiting and no email lookup: the admin flow will already have chosen the user. It throws `503 auth.password_reset_unavailable` when the mail transport is disabled, writes a fresh superseding token for an active user, sends the letter, and returns whether the transport accepted it. Public self-service uses the same method after its own lookup and rate limits.

### 2. The token table mirrors email verification, with request metadata

`password_reset_tokens` columns:

- `id uuid primary key default uuidv7()`
- `user_id uuid not null references users(id) on delete cascade`
- `token_hash text not null unique`
- `request_ip text null`
- `request_user_agent text null`
- `created_at timestamptz(3) not null default now()`
- `expires_at timestamptz(3) not null`
- `used_at timestamptz(3) null`
- `superseded_at timestamptz(3) null`

Indexes: `(user_id, created_at)` for support inspection and a partial unique index on `user_id` where `used_at is null and superseded_at is null`, enforcing at most one live token per user.

Tokens reuse the existing `generateLinkToken`/`hashLinkToken` helpers: 32 random bytes as unpadded base64url (43 characters, 256 bits), with only the hex SHA-256 stored. A high-entropy token needs no salt or HMAC, exactly as in sign-in links and email verification.

### 3. New settings follow the existing access/rate-limit registry

- `access.password_reset_ttl_minutes`, category A, `DB+ENV`, integer 5–120, default `30`.
- `rate_limits.password_reset`, category G, `DB+ENV`:
  - `requestPerEmail`: 3 per 15 minutes and 10 per day;
  - `requestPerIp`: 10 per 15 minutes and 50 per day;
  - `confirmPerIp`: 30 per 15 minutes.

The request limits mirror email-link letters. Confirm has only an IP bucket: the 256-bit token itself is unguessable, but confirmation does breach checking and Argon2id hashing and therefore should not be unlimited. The limits live in Redis and are shared by all replicas.

### 4. HTTP contract

Request body: `{ email }`. Response: `202 { expiresInMinutes }` for every well-formed address. `expiresInMinutes` is the configured TTL, as in email-link sign-in.

Confirm body: `{ token, password, confirmPassword }`. Success: `200 { status: "password_reset" }`.

Errors:

- malformed fields: `400 validation.failed`;
- unknown, expired, used or superseded token: one uniform `410 auth.password_reset_invalid`;
- too many letters: `429 auth.too_many_password_reset_requests` with `retryAfterSeconds` and `Retry-After`;
- too many confirm attempts: `429 auth.too_many_password_reset_attempts` with the same retry shape;
- mail transport disabled on request: `503 auth.password_reset_unavailable`;
- Redis or another infrastructure failure keeps the existing generic `503 service.unavailable`.

The choice of `410` for every dead token is deliberate and uniform; unlike email verification there is no separate “already used” state, because the ticket requires one indistinguishable failure.

### 5. Anti-enumeration is stronger than immediate mail-failure feedback

The request route checks the transport switch and rate limits, starts account lookup/token issuing/letter sending after the response, pads the response to at least 400 ms, and returns the same body for every address. This follows UL-458. Unknown and deactivated accounts receive no letter.

“Mail unavailable” means `MAIL_TRANSPORT=disabled`; that is knowable before the answer and produces the dedicated 503. An SMTP/provider failure after the answer cannot be reported without either delaying the response or making the timing depend on account existence. The live token remains usable if the letter does arrive later, and the user can request a replacement.

### 6. Consume is one conditional write inside the user-row lock order

The service checks that the token is usable before breach validation and Argon2 hashing, so a dead token answers `410` whatever the password is and costs no hashing; this precheck is never authoritative. The repository's consume transaction remains the single atomic decision:

1. finds the token row by hash with its user;
2. locks the user row `FOR UPDATE` and refuses a deactivated user;
3. re-reads the token state after the lock;
4. marks it used with one conditional `UPDATE ... WHERE used_at IS NULL AND superseded_at IS NULL AND expires_at > clock_timestamp()`;
5. revokes every unexpired unrevoked session of the user and returns their ids;
6. deletes unfinished two-factor login challenges, supersedes a live emailed sign-in link and cancels a started 2FA recovery (decision 11);
7. for a never-verified address, runs `claimEmailOwnership` (the UL-468 pre-hijacking sweep): the address becomes verified, and two-factor state and passkeys planted before are removed;
8. writes the new password hash.

The user row is always locked before token writes, the same order as issuing, so issue/confirm races cannot deadlock. Of two parallel confirms exactly one conditional update wins; the loser re-reads the spent row and receives the same uniform invalid-link error. All session revocation and challenge deletion commit or roll back with the password write.

2FA rows of a verified account are not touched. In particular `totp_secret_encrypted`, `totp_enabled_at`, `totp_last_step`, `totp_generation` and `two_factor_backup_codes` survive. Password login already binds session creation to the verified password hash and 2FA generation, so an in-flight old-password login cannot add a session after the reset commit. The same holds for an account with 2FA (UL-811): the login challenge is inserted under the user-row lock and only while the stored hash is still the one that was verified; otherwise the sign-in answers as for a wrong password. Email-link and provider sign-ins carry no password hash and are not compared.

### 7. Password policy is shared with registration

A small `PasswordPolicyService` wraps the existing registration rules: the zod floor, the current `security.password_min_length` setting, optional breach checking through `PasswordBreachService`, and the exact validation-issue shape for `password`. Registration is refactored to use it; reset uses the same service. Both still hash with Argon2id only after validation.

### 8. Two letters, neither of which leaks secrets

`password-reset` carries intro, button, expiry, ignore advice, plain text and HTML in English and Russian. Its URL is `${APP_PUBLIC_URL}/reset-password#${token}`.

After a successful confirm, a best-effort `password-changed` notice is sent in the recipient language. It may include time and coarse browser/OS parsed from the confirm request's user agent, but never the token, password, full secret-bearing URL or recipient in logs. A failure to send the notice does not fail the reset. When the reset cancelled a started 2FA recovery and 2FA is still on, the same notice says so; there is no separate letter.

### 9. Web flow is explicit and fragment-only

`/forgot-password` is a small auth card with one email field. A successful request always shows the same “check your email” state and the configured lifetime; it does not say whether the account exists. Rate-limit, unavailable, network and server failures have distinct accessible alerts.

`/reset-password` reads the fragment after hydration with a `takeResetToken` helper modeled on email-link's helper, immediately removes it with `history.replaceState`, and keeps it only in component state. Missing or malformed fragments and a `410` confirm response render the same dead-link state with a path to request a new letter. The form uses the shared contract schema, password visibility toggles, server field-issue mapping, and a success state with a explicit link to login. Reset does not create a session by itself.

`routes.resetPassword()` loses its token query parameter. The generated hooks are expected as `useAuthRequestPasswordReset` and `useAuthConfirmPasswordReset` from operation ids `Auth_requestPasswordReset` and `Auth_confirmPasswordReset`.

### 10. Tests prove the security invariants, not only the happy path

The integration spec captures every log line and letter and asserts that no line or notification contains the token, password or address. It covers timing/body uniformity, deactivated accounts, expiry, reuse, superseding, parallel confirm, passwordless accounts, session/refresh revocation, 2FA preservation, platform-admin 2FA, password verification of a previously unverified address, rate limits and `Retry-After`. Socket disconnection is unit-tested at the service boundary and integration-tested across the two replicas with the Redis Streams adapter.

Browser tests cover the full Mailpit flow once without 2FA and once with 2FA. They use accessible locators and catalog text, never hard-coded UI copy.

### 11. A reset cancels a started 2FA recovery

Decided by the lead on 2026-12-20 (UL-811, item 2). A 2FA recovery needs only the first factor to start and turns 2FA off after a delay. Whoever knew the old password may have started it, so a reset that kept it would let that request disable 2FA after the owner had secured the account.

The reset's own transaction, under the user-row lock, moves every live recovery of the user (`PENDING`, and `DRAFT`, which the worker would activate later) to `CANCELLED`, the state the letter's cancel link uses, and writes the same `two_factor.recovery_cancelled` audit row with the reason `password_reset`. Completion and activation lock the user row before the recovery too, so a worker and a reset that meet are serialized: a recovery that completed first stays completed, and one that comes second finds a cancelled row and does nothing. The old cancel link answers "already cancelled". After the commit the delayed jobs are removed, best effort: a job that stays does nothing on a cancelled row.

2FA stays on. An owner who really lost the second factor signs in with the new password and starts a new recovery, with the full delay again.

## Alternatives considered

- **Keep a started 2FA recovery through the reset:** an owner who lost both the password and the second factor would not wait twice, but a recovery started by someone else would still turn 2FA off.

- **Put the token in the query string**, as the current `routes.resetPassword(token)` helper suggests: rejected because query strings reach access logs, analytics and `Referer`; the ticket explicitly chooses the fragment.
- **Return distinct “used” and “expired” errors**, as email verification does: rejected because this ticket explicitly requires a uniform failure for unknown, used, expired and superseded tokens.
- **Do not rate-limit confirm because tokens are unguessable:** simpler, but confirm is expensive (breach check plus Argon2id) and public; a modest IP limit follows the email-link shape without weakening security.
- **Revoke passkeys and external accounts too:** broader account-compromise cleanup, but the ticket only requires password/session revocation and explicitly preserves 2FA. Removing unrelated sign-in credentials would surprise users and belongs in a separate decision.
- **Create the first post-reset session automatically:** convenient, but it would make the reset link a bearer sign-in credential and complicate 2FA. The ticket instead preserves the second-factor requirement at the next login.
- **Implement mobile screens in the same PR:** rejected by the repository's web-first rule and by the ticket's own dependency note.

## Left to the builder

- Exact wording of English and Russian UI/mail copy, within the states and secrets rules above.
- Exact markup details inside the existing auth-card visual pattern, as long as accessibility, both themes and mobile width hold.
- Small TypeScript inference details around Prisma transactions, as long as the public interfaces in the plan hold.
