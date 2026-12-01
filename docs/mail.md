# Mail

The api sends mail through one module, `apps/api/src/core/mail` (UL-458). Today it sends the
sign-in letter of passwordless sign-in; email confirmation (UL-158) reuses the same module. Code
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
  invite path carries the invite token and link paths and queries reach access logs. The web
  checks it once more before following it.
- The letter has a link `APP_PUBLIC_URL/login/link#<token>` and a 6-digit code. The token sits in
  the URL **fragment**, which browsers never send to a server, so it reaches no access log
  (Traefik logs paths and queries), no `Referer` and no analytics. The page reads it, removes it
  from the address bar and spends it only when the user presses **Sign in** (`POST
/api/auth/email-link/verify {token}`), so a mail scanner that opens links cannot use it.
- The code goes to the same route as `{email, code}`.
- Both start an ordinary session (access token + refresh cookie, the same `SessionIssuer` as the
  password login) and mark the address verified.
- Storage: `sign_in_links` keeps the token's sha256 and an HMAC of the code bound to the link id
  (key derived from `JWT_REFRESH_SECRET`), never the raw values. Codes are compared in constant
  time. One live link per user: a new request supersedes the previous one (partial unique index).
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
  link. The password login still works.
