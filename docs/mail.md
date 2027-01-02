# Mail

The api sends mail through one module, `apps/api/src/core/mail` (UL-458). Today it sends the
sign-in letter of passwordless sign-in; email confirmation (UL-158) and the two-factor notices
of enabling, disabling and recovery-code reissue (UL-485) reuse the same module. The notices are
sent independently of the answer, which does not wait for them, so either may arrive first; a lost
letter changes nothing, the factor change stands.
Code
that needs mail renders a template (`core/mail/templates/*`, English and Russian, plain text and
simple HTML) and calls `MailService.send(kind, message)`. The template's language is the
recipient's, from `letterLocale(savedLocale, acceptLanguage)` (UL-451; the rule is in
[i18n.md](i18n.md#letters)).

## Transports

`MAIL_TRANSPORT` picks how letters leave the api:

| Value      | Where                         | What happens                                                                               |
| ---------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| `resend`   | servers                       | Resend's HTTP API (`POST https://api.resend.com/emails`) with `RESEND_API_KEY`.            |
| `smtp`     | local development             | Any SMTP server from `SMTP_URL`; locally Mailpit from `compose.yaml`.                      |
| `log`      | development, tests            | Nothing is sent; one log line per letter, without recipient, subject or body.              |
| `disabled` | servers before mail is set up | Nothing is sent; email sign-in answers `503 auth.email_link_unavailable`, the web says so. |

`SMTP_URL` may carry nodemailer options as query parameters; `debug` and `logger` are dropped,
because they would print letters (and sign-in codes) to the log.

Empty means: `resend` when `RESEND_API_KEY` is set, `smtp` when `SMTP_URL` is set, otherwise `log`.

**Production refuses to start** (env validation, `apps/api/src/core/config/env.ts`) when:

- nothing is configured and `MAIL_TRANSPORT` is not set: a server must decide, because `log` would
  drop sign-in letters silently while the api looks healthy;
- `MAIL_TRANSPORT=log`;
- `resend` without `RESEND_API_KEY` or `MAIL_FROM`, or `smtp` without `SMTP_URL` or `MAIL_FROM`;
- `resend` or `smtp` without `APP_PUBLIC_URL` (links would point at localhost).

`compose.prod.yml` passes `MAIL_TRANSPORT=${MAIL_TRANSPORT:-disabled}`, so a stack whose `.env` has
no mail settings yet starts with email sign-in switched off rather than failing.

Other variables:

- `MAIL_FROM` — the sender, e.g. `Product <noreply@mail.example.com>`.
- `APP_PUBLIC_URL` — the web origin letters link to (no query or fragment; the api refuses one). Links are built from it only, never from the
  request's `Host` header (no host-header injection). Empty outside production means
  `http://localhost:3000`.

## Local development

`pnpm services:up` starts Mailpit with the other services. `.env.example` sets
`SMTP_URL=smtp://127.0.0.1:51025`, so `pnpm dev` sends every letter there; read them at
<http://127.0.0.1:58025>. Nothing leaves the machine. The two-replica stand
(`docker compose --profile realtime up`) sends to the same Mailpit and links to Traefik on
`TRAEFIK_PORT`.

Without Mailpit and without `SMTP_URL`, the api uses `log`: you see that a letter would have gone
out, but not its link or code (they are credentials). Start Mailpit to sign in by email locally.

## Servers (Resend)

Not set up yet; the lead does it in a separate step. What a stack needs:

1. A sending domain in Resend for the product's domain (a subdomain such as `mail.<domain>` keeps
   the apex reputation separate). Resend shows the DNS records to add at the DNS provider:
   - DKIM: a `TXT` record `resend._domainkey.<sending domain>`;
   - SPF / return path: an `MX` and a `TXT` (`v=spf1 include:amazonses.com ~all`) on
     `send.<sending domain>`;
   - DMARC (recommended): `TXT _dmarc.<domain>` with at least `v=DMARC1; p=none;` to start.
     Wait until Resend marks the domain verified.
2. An API key with **Sending access** limited to that domain.
3. In each stack's `.env` (staging and production, mode 600):

   ```dotenv
   MAIL_TRANSPORT=resend
   RESEND_API_KEY=re_...
   MAIL_FROM=Product <noreply@mail.<domain>>
   APP_PUBLIC_URL=https://app.<domain>   # staging: its own host
   ```

4. Redeploy and send one test letter by requesting a sign-in link for your own address.

Resend's free plan has a daily quota and answers `429` above it; the per-address and per-IP limits
below keep one person or one client from spending it.

## Apple private relay addresses (UL-522)

A person who signs in with Apple and picks "Hide My Email" gets an account under an address such
as `x7k2abc@privaterelay.appleid.com`. Apple forwards mail to it **only from registered senders**:
everything else bounces, so sign-in links, email confirmation and notifications would never arrive.

Before Sign in with Apple goes live, in the Apple Developer account go to Certificates, IDs &
Profiles → Services → Sign in with Apple for Email Communication and register:

- the sending domain of the Resend transport (the domain of `MAIL_FROM`), and
- the `MAIL_FROM` address itself.

The domain must pass SPF (and DKIM, which Resend sets up). An account that only has a relay address
and later loses its Apple link can recover only through mail, which is one more reason the
registration is required, not optional.

## What is logged

`Mail sent kind=sign-in-link transport=resend ms=…` or `Mail failed kind=… reason=status 403
validation_error`. Never the recipient, the subject (it carries the code) or the body. Resend's
error `message` can quote the address, so only its error `name` is kept. The sign-in service logs
user and link ids, never the token, the code or the address.

## Passwordless sign-in (UL-458)

- `POST /api/auth/email-link {email, next?}` → always `202 {expiresInMinutes: 15}`, registered
  address or not. Only the rate limits run before the answer (padded to at least 400 ms); the
  account lookup, issuing the link (which locks the user row) and the letter all run after it, so
  neither the body nor the timing tells whether the address exists. An unknown or deactivated
  address gets no letter. `next` is an optional in-app path (`/invite/abc`). The api checks it
  with the same rule as the web's `routes.afterLogin`, keeps it in `sign_in_links.next_path` and
  returns it from verify (by link or by code); it is never put into the emailed URL, because an
  invite path carries the invite token and link paths reach access logs (queries reach the api's
  own log and the proxy in front of the server). The web checks it once more before following it.
- The letter has a link `APP_PUBLIC_URL/login/link#<token>` and a 6-digit code. The token sits in
  the URL **fragment**, which browsers never send to a server, so it reaches no access log
  ([Traefik's log](prod-compose.md#traefiks-access-log) keeps the path only once recreated), no `Referer` and no
  analytics. The page reads it, removes it from the address bar and spends it only when the user
  presses **Sign in** (`POST /api/auth/email-link/verify {token}`), so a mail scanner that opens links cannot use it.
- The code goes to the same route as `{email, code}`.
- Both start an ordinary session (access token + refresh cookie, the same `SessionIssuer` as the
  password login) and mark the address verified.
- Storage: `sign_in_links` keeps the token's sha256 and an HMAC of the code bound to the link id
  (key derived from `JWT_REFRESH_SECRET`), never the raw values. Codes are compared in constant
  time. One live link per user: a new request supersedes the previous one (partial unique index).
  The row also holds `request_ip` and `request_user_agent`, so it goes a day after the link
  expires: with the user's next request, or with the worker's hourly `auth.expired-links-sweep`.
- Single use, 15 minutes. Any refusal (unknown, expired, used, superseded, wrong code) is the same
  `400 auth.email_link_invalid`.
- Limits (Redis, shared by all replicas): per address 3 letters / 15 min and 10 / day; per IP
  10 / 15 min and 50 / day; verify 30 tries / 15 min per IP. A link's code dies after 5 wrong
  tries (its link still works); a user's codes stop being checked after 15 wrong tries in 24 h.
  Checking a code, counting a wrong one and spending the link happen in one transaction that
  locks the user row, so parallel guesses cannot slip past these limits.
  Above a limit: `429` with `retryAfterSeconds` and `Retry-After`.
- Accepted risk (as in the tracker's ADR 0021): anyone who knows an address can spend its letter
  limit, so its owner may get no letter for up to a day, and each request cancels the owner's live
  link. The first email-link sign-in into an account whose address was never confirmed makes it
  passwordless (see the sweep under email confirmation); a confirmed account keeps its password.

## Email confirmation (UL-158)

- Registration issues the first token in the account's own transaction and sends the letter after
  the commit when the client still has first-letter budget. That budget is the same per-IP quota
  as resends (10 / 15 min and 50 / day): above it the account is still created, but no first token
  or letter is made; the owner can sign in and resend when the window moves on. A mail failure
  never breaks the signup, because the user can resend. The letter has
  a link `APP_PUBLIC_URL/verify-email#<token>` — the fragment again, so the token reaches no
  access log — and the page spends it only when the user presses **Confirm**, against scanners.
  Unlike the sign-in link the token opens no session, so it lives longer: 24 hours.
- `POST /api/auth/verify-email {token}` spends it once: `200` on the first use, `409` when the
  link was used before (the address is already confirmed, so the client sends the person to sign
  in), `410` when it expired, was superseded by a resend or never existed. The route is not rate
  limited: the token has 256 bits and the lookup is an indexed read. Concurrent spends are
  serialised on the user row, so the loser is the documented `409`, not a misleading `410`.
  Confirming marks `users.email_verified_at` (the column of UL-458, which email sign-in also
  sets) in the same transaction.
- `POST /api/auth/verify-email/resend` needs a session but not a confirmed address — it is the
  way out for the very person the gate holds. The letter goes to the account's own address, so
  the answer tells nothing a stranger could use and no padding is needed. A resend supersedes the
  previous token (partial unique index, one live token per user) and drops tokens expired for
  over a day. `202 {resendAfterSeconds: 60}`.
- Limits (Redis, shared by all replicas): per account 3 letters / 15 min and 10 / day; per IP
  10 / 15 min and 50 / day. Registration's first letter spends the same per-IP windows. Above a
  limit: `429` with `retryAfterSeconds` and `Retry-After`.
- Until the address is confirmed the api answers `403 auth.email_not_verified` on every
  authenticated route but the profile and the resend, and the realtime handshake is refused the
  same way — without this the confirmation would be cosmetic, one curl away. The check reads the
  user row fresh on every request.

  Confirming from the registration letter only verifies the address: the password and the
  existing sessions stay (decision UL-468). That letter reaches only the mailbox owner and says to
  ignore it if they did not register, so pressing **Confirm** affirms this very registration.
  The pre-hijacking sweep belongs to the other proof: the first email-link sign-in (UL-458) into
  an account whose address was never confirmed. There the owner proves the mailbox without having
  confirmed the registration, so access that may have been planted by whoever registered the
  address ends in the same transaction: the password is replaced by the unusable sentinel hash,
  all existing sessions are revoked and the stored consent is deleted, since somebody else may have
  given it (UL-759); the fresh passwordless session is created after the sweep. An email-link sign-in
  into an already confirmed account sweeps nothing. A password login
  that verified the old hash just before that sweep is refused rather than allowed to add a
  session after it (the session is written only while the hash is unchanged, under the user-row
  lock), and the access-token check reads the session and its user in one statement, so a swept
  session never passes with the freshly verified profile.

  The web's session gate sends unverified accounts to `/verify-email` and saves the in-app path
  they were going to (for example an invite) in local storage. That continuation is never put
  into the emailed URL or logs; after confirmation the sign-in button passes it as the validated
  `next` of the login page (password or email link), and it is removed once a sign-in uses it.
  The confirmation screen restores an unverified session after a reload and asks the profile
  again when the tab regains focus; once the profile reports the address confirmed, the screen
  continues to the saved destination on the same session.

- Accounts that existed before UL-158 are confirmed by its migration
  (`20261202183000_email_verifications` sets `email_verified_at` to the migration time where it
  was empty): nobody had been asked to confirm, and the gate must not lock them out on deploy.
- The gate needs a working mail transport: with `MAIL_TRANSPORT=disabled` a new account can
  register but never confirm by that route (the resend answers `503`). Production must run
  `resend` before this ships.
- Storage: `email_verifications` mirrors `sign_in_links` — the sha256 of the token, never the raw
  value; `request_ip` for support. The token needs no HMAC: it is high-entropy, unlike the
  6-digit code.

## Password reset (UL-754)

- `POST /api/auth/password-reset/request {email}` → always `202 {expiresInMinutes}` for a
  well-formed address, registered or not, and the answer is padded to at least 400 ms, so neither
  the body nor the timing reveals whether the address exists. Only an active account gets the
  letter: unknown and deactivated addresses are answered the same way but mailed nothing. Without
  a mail transport the route answers `503 auth.password_reset_unavailable` before the rate
  limits, because a reset that cannot mail anyone is useless input for the limiter.
- The letter (kind `password-reset`) has a link `APP_PUBLIC_URL/reset-password#<token>`. The
  token sits in the URL **fragment**, which browsers never send to a server, so it reaches no
  access log, no `Referer` and no analytics. The page reads it once, removes it from the address
  bar and keeps it in memory only.
- Storage: `password_reset_tokens` keeps the token's sha256, never the raw value, plus
  `request_ip` and `request_user_agent` for support. One live token per user (partial unique
  index): a new request supersedes the previous one in one transaction that locks the user row,
  and rows expired for more than a day are deleted then, or by the worker's hourly
  `auth.expired-links-sweep`. Single use, `access.password_reset_ttl_minutes`
  minutes (default 30, 5–120).
- `POST /api/auth/password-reset/confirm {token, password, confirmPassword}` spends the token in
  one transaction that locks the user row: the conditional `UPDATE … WHERE used_at IS NULL`
  decides exactly one winner even for parallel confirms. The same transaction writes the new
  Argon2id hash (the password goes through the same policy as registration: length from the
  settings, breach check), revokes **every** session of the account, deletes unfinished two-factor
  login challenges and cancels an emailed sign-in link not used yet. It also cancels a started
  two-factor recovery (UL-811), so a request made with the old password cannot turn two-factor
  authentication off later; the owner can start a new one. A sign-in without a password
  that is at its second factor spends its challenge in the session's own transaction, so it cannot
  finish after the reset. Two-factor
  authentication, passkeys and linked external accounts of a confirmed account survive; a
  passwordless account (`password_hash = '!'`) simply gains a password. An address that was never
  confirmed becomes confirmed, and the pre-hijacking sweep of the first email-link sign-in (see
  email confirmation) runs first: two-factor state, passkeys and the consent recorded before are removed. After the
  commit the api disconnects the account's sockets and mails the `password-changed` notice (it names the passkeys and linked accounts that remain), which
  carries no secret and no token; it says so when the reset cancelled a two-factor recovery
  and two-factor authentication is still on.
- Any refusal (unknown, expired, used, superseded token) is the same uniform
  `410 auth.password_reset_invalid`, checked before the password policy; the web shows the
  dead-link state for it.
- Limits (Redis, shared by all replicas, `rate_limits.password_reset`): per normalized address
  3 letters / 15 min and 10 / day; per IP 10 letters / 15 min and 50 / day; confirms 30 tries /
  15 min per IP. Above a limit: `429` with `retryAfterSeconds` and `Retry-After`. The per-address
  scope means anyone who knows an address can spend its letter limit — the same accepted risk as
  passwordless sign-in.

## Re-authentication code (UL-484)

Enabling 2FA (`POST /api/auth/two-factor/setup` and `/confirm`) needs a session that proved its
owner within the last 10 minutes (`@RequireRecentAuth()`); otherwise `403 auth.reauth_required`.
The window lives on the server-side session row (`sessions.reauthenticated_at`, `reauth_method`)
and does not slide.

- `GET /api/auth/reauth` → `{method, expiresAt}`: `password` for an account with a password,
  `email_code` for a passwordless one (email link, GitHub, Google, Apple; `password_hash = '!'`).
- `POST /api/auth/reauth/code` mails a 6-digit code (letter kind `reauth-code`) to the profile
  address of a passwordless account; `409 auth.reauth_method_unavailable` for an account with a
  password. The letter names what was asked and carries a "this was not me" link to the security
  settings. One live code per session: `sessions.reauth_code_hash` is an HMAC of
  `<session id>:<code>` under a key derived from `JWT_REFRESH_SECRET`, never the code. Single use,
  10 minutes, dead after 5 wrong guesses. At most one letter a minute and 10 a day per account. Without a mail transport the route answers `503 auth.reauth_code_unavailable`.
- `POST /api/auth/reauth {password}` or `{code}` opens the window. A wrong proof is
  `403 auth.reauth_invalid`; 5 failures per 15 minutes per account, then `429
auth.too_many_reauth_attempts` with `Retry-After`. Successes are given back to the window they were counted in (a generation per window), so only failures count.
- Every proof, right or wrong, is journaled as `auth.reauth` (`meta: {outcome, method}`, outcome `success`, `failure`,
  `throttled` or `session_gone`; IP,
  session); enabling 2FA as `two_factor.enable`. The UL-485 notice still follows the enable.

## Spent daily limit of sign-in codes (UL-936)

Twenty wrong authenticator codes in a day, each after a right first factor, spend the account's
daily limit (UL-924). The first refusal of that window writes one `two_factor.sign_in` journal row
(`meta: {outcome: throttled}`, actor: the system) and sends the owner one letter, kind
`two-factor-sign-in-limit`: what happened, when (UTC) and what to check. It carries no code, no IP
address and no device, and its one link opens the security settings.

- Once per window for all replicas: a mark in Redis that expires just after the window. When Redis
  does not say whether the mark was there, nothing is sent: a missing letter is better than one
  per attempt.
- The `429` waits for neither the journal nor the mail, and a failure of either changes nothing for
  the sign-in or the limit. A lost letter is not sent again in that window.
- Recovery codes still work then, and using one sends nothing.
