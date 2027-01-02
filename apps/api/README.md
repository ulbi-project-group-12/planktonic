# @app/api

The api of this project: NestJS 12 as native ESM, compiled with `tsc`, with zod-validated config,
Prisma 7 on Postgres and terminus health endpoints. The multi-stage `Dockerfile` ships `dist`
plus production dependencies as a non-root image.

## Running locally

Run these commands from the repo root after installing dependencies and copying
`.env.example` to `.env`:

```sh
pnpm services:up
pnpm db:migrate
pnpm --filter @app/contracts build
pnpm --filter @app/api generate
pnpm db:seed
```

`generate` writes the Prisma client to `src/generated/prisma` (git-ignored), which the seed
imports. `@app/contracts` is read from its built `dist/index.js` at runtime. Turbo builds
contracts and runs `generate` before `dev`, `build` and `test`; `db:seed` runs `generate` itself,
but the commands below that call vitest directly do not.
`pnpm db:seed` (`prisma db seed`, run by `tsx`) upserts the development fixtures: two users with
the documented dev-only passwords, workspace `dev` (`owner@users.invalid` is the owner,
`member@users.invalid` a member), project `DEV`, both users' project memberships and one test
channel, `00000000-0000-7000-8000-000000000001`. The credentials are in the root README's
[Development seed data](../../README.md#development-seed-data). The seed runs only with
`NODE_ENV` unset, empty, `development` or `test`.

Then `pnpm dev` (web, api and the [worker](#background-jobs-bullmq)) or
`pnpm --filter @app/api dev` (api only) runs it in watch mode on http://127.0.0.1:3001/api. With the api running, try the messages endpoints:

```sh
curl -X POST -H 'content-type: application/json' \
  -d '{"clientMsgId":"019a8f00-0000-7000-8000-000000000004","body":"hello"}' \
  http://127.0.0.1:3001/api/channels/00000000-0000-7000-8000-000000000001/messages
curl http://127.0.0.1:3001/api/channels/00000000-0000-7000-8000-000000000001/messages
```

`GET` returns one page, oldest first, as `{ messages, hasMore }` (UL-130):

- no query: the newest `limit` messages; `hasMore` means older ones exist;
- `?afterSeq=<seq>`: the first `limit` messages with a greater `seq` (the client's catch-up after
  a reconnect); `hasMore` means it fell more than a page behind, and the client then reloads the
  newest page instead of paging forward;
- `?limit=` is `1..100`, default `100`. Both values are digits only (`1e2` or ` 7` are a 400),
  and `afterSeq` must fit a Postgres `bigint`. `hasMore` comes from reading one row past the page,
  not from a second query.

`POST` is idempotent (UL-126). `clientMsgId` is a UUIDv7 the client makes once per message and
sends again on every retry. A retry with a key the author already used returns the stored
message: same `id` and `seq`, `201` again, and nothing new is saved. The stored message wins
even if the retried `body` differs, unless it went out as a scheduled message with another text
(below). The channel's `last_seq` does not move, because the
conflicting insert rolls back the transaction that took the number. Reusing a key in another
channel is a client bug and returns `409`. Run the `POST` above twice to see it.
`MessagesService.create` also returns `created` (`true` for the insert, `false` for a retry),
so the `message:new` broadcast (UL-127) goes out once.

A scheduled message (UL-201) goes through the same `create` with its own `clientMsgId`, so two runs
of its job make one message. The insert's transaction also marks it sent, only while it is still the
version its sender claimed: a sender that froze and lost its claim publishes nothing (UL-590).

After a lost answer a client may send the same text as an ordinary message under the key of the
scheduled one (UL-1039). The edited text of either must not vanish then (UL-1051). `messages` does not
keep the text a message was sent with, so the two are compared while it is still there: the insert of
the message settles the scheduled one in its transaction, and a scheduled one stored later is settled
as it is stored. The same text is `SENT`; an edited one is `FAILED` with
`scheduled_message.already_sent`, and gets a new key when its author moves it or sends it now. The
other way round, an ordinary send whose key went out as a scheduled message with another text is
answered `409 message.client_msg_id_reused`, unless the message has the sent text by now
([ADR-0012](../../docs/adr/0012-reused-key-of-a-scheduled-message.md)).

`PATCH /api/channels/:channelId/messages/:messageId` edits one of the caller's own messages
(UL-195). The body carries the `version` the client read; the update is atomic on
`(id, channelId, authorId, version)`, so a concurrent edit returns `409 message.version_conflict`
instead of overwriting it. A missing or inaccessible message is `404`; editing a message the caller
did not author is `403 message.edit_forbidden`. A successful edit increments `version`, fills
`editedAt` and updates `body`/`bodyText` without touching `seq` or `channels.last_seq`.

`GET /api/workspaces/:slug/search/messages?q=` searches the messages of the channels the caller
may read in the workspace (UL-363, STACK §6). `bodyText` is the body without Markdown markup and
link addresses (`messagePlainText`, written on send and edit, cleared on delete); Postgres
generates `search_tsv` from it (`to_tsvector('russian', …)`, which stems Russian words with the
Russian stemmer and Latin ones with the English stemmer) and indexes it with GIN. The query in
`search.repository.ts` filters by `channel_id = ANY(readable channels)` and `deleted_at IS NULL`
first, then matches `websearch_to_tsquery('russian', q)` and ranks by `ts_rank_cd`. Pages go by an
opaque `cursor` (the rank and id of the previous page's last hit). Messages sent before UL-363 are
searchable right after the migration; `pnpm --filter @app/api db:backfill:body-text` re-projects
their `bodyText` (idempotent, safe next to a running app).

A search is limited three ways (UL-907), so it cannot take the database away from the rest of the app:

- **Time.** Its search queries (full text, similarity, the second highlight) share 3 s
  (`SEARCH_LIMITS` in `core/prisma/search-limits.ts`). Each runs in a transaction whose
  `statement_timeout` is what is left. Past it the answer is `422 search.timeout`, never an empty
  page, and `search_timeouts_total` counts it. It is not a 5xx, because the web repeats those by
  itself. The lookups before and between them (workspace, access, names in mentions) have no time
  limit of their own, so the whole request can take longer.
- **Connections.** Those queries run on `SearchPrismaService`, a pool of 3 per process. Only
  `SearchRepository` uses it; access checks and names stay on the pool of the app. No free connection
  within 1 s is `429 request.rate_limited`.
- **Rate.** The policy `search`: 10 per 5 s and 30 per minute for one user, every page counted. A
  support session counts for its administrator, not for the person, and a refusal is journaled
  (ADR-0007 §7.10). `@RateLimit` does both for any route.

A search the browser has cancelled still runs in Postgres until it ends or its time is up: Prisma has
no way to cancel a statement.

Rows that existed before the migration got their own `id` as the key.

Two compiled replicas behind Traefik start only with the compose profile `realtime`:
`docker compose --profile realtime up -d --build`, then http://127.0.0.1:58080/api/health
(`TRAEFIK_PORT`). See the [root README](../../README.md#api-replicas-and-traefik-ul-123).

## Limits on changes and creation (UL-920)

Per user, in Redis, shared by the replicas; the numbers and reasons are in
`core/rate-limit/rate-limit.policies.ts`. Over a limit the answer is `429 request.rate_limited`
with `retryAfterMs`; nothing is stored or sent.

| Policy              | Routes                                                                 |
| ------------------- | ---------------------------------------------------------------------- |
| `message.change`    | delete a message or reply, add or take back a reaction, pin, unpin     |
| `conversation.open` | `POST …/direct-messages`                                               |
| `invite`            | workspace invitation, private channel invitation, add a project member |
| `create`            | group conversation, channel, project, an attempt at a workspace        |
| `workspace.create`  | a workspace whose slug is free; a taken or invalid one spends nothing  |
| `schedule`          | create or change a scheduled message                                   |
| `push.test`         | `POST /api/push/test`                                                  |

A route with an idempotency key (group conversation, scheduled message) counts after the lookup of
the stored one, so a retry is answered and costs nothing.

Two caps, both counted under a lock of their own: a channel holds 100 pins
(`409 pin.limit_reached`), a person has 100 pending scheduled messages
(`409 scheduled_message.limit_reached`). Rows above a cap stay.

## Layout

```
src/main.ts               bootstrap: binds API_HOST:API_PORT and the metrics listener
src/app.module.ts         root module: ConfigModule, PrismaModule, feature modules
src/worker.ts             worker bootstrap: WorkerModule as an application context, no HTTP
src/worker.module.ts      worker root module: the BullMQ processors
src/app.setup.ts          configureApp(): global prefix `api`, shutdown hooks (also used by e2e)
src/core/config/          env schema (zod) and validation
src/core/logging/         pino JSON logging: request record, requestId, redaction
src/core/metrics/         Prometheus registry, HTTP histogram, separate metrics listener
src/core/prisma/          PrismaService, PrismaHealthIndicator, global PrismaModule, the search pool
src/core/queue/           BullMQ: QueueModule, queue names, the processor base class
src/core/realtime/        Redis Streams IoAdapter and Redis connection lifecycle
src/modules/realtime/     Socket.IO gateway and server-managed debug room
src/modules/<feature>/    feature modules: controller, service, repository, specs
src/generated/prisma/     generated Prisma client (git-ignored)
prisma/                   schema.prisma and migrations/
prisma.config.ts          Prisma CLI config
test/                     app-level e2e specs (*.e2e-spec.ts)
```

ESM rule: relative imports end in `.js` (`./app.module.js`), as Node resolves them at runtime.

## Layering

STACK §3.1 layering, enforced by the `nest()` ESLint preset (`packages/config/README.md`) at
`--max-warnings=0`. File names decide the role:

- `*.controller.ts` and gateways are adapters: they call services and never touch Prisma.
- `*.service.ts` holds the business rules: it calls repositories and other services.
- `*.repository.ts` is the only place for Prisma queries and raw SQL, next to `src/core/prisma`.

A database health ping goes controller → service → an indicator in `src/core/prisma`, as
`modules/health` shows.

## Access checks

`AccessService` (`src/core/access`) is the one place that decides channel access (ADR-0002):

- **Read**: `assertCanRead(user, channelId)` answers 404 for a channel the caller may not see, so
  its existence does not leak. Lists filter by the same rule in SQL (`readableBy`).
- **Write** (new messages today; edits, reactions, threads and uploads later): reading plus an
  active channel. A write path checks it twice: `can(user, 'channel.message.send', { channel })`
  before its transaction (403 `message.send_forbidden`), then `canSendMessageFacts` on the facts it
  re-reads inside the transaction under row locks (channel `FOR NO KEY UPDATE` first, memberships
  `FOR SHARE`), so a removal or an archive cannot slip between the check and the write. There is
  no separate `assertCanWrite`: a write path takes this pair and passes its own error code.
- **Manage** (rename, describe, archive, invite, remove members): `can(user, 'channel.manage')`,
  re-checked inside the transaction with `canManageChannel` the same way.
- **Direct messages** (UL-181): a `DM` is a channel without a project whose two `channel_members`
  are its only readers; workspace admins and owners do not see it. `dm_key` (workspace id plus the
  two sorted user ids) is unique, so `POST /api/workspaces/:slug/direct-messages` returns the same
  channel to both people, also when both open it at once: the loser of the insert race reads the
  winner in a new transaction. Writing to a DM also needs the other participant to be active and
  still in the workspace; without them the history stays readable. A DM is never manageable
  (`PATCH` answers 403), and invites and the roster answer 404 for it.

## Who may register (UL-962)

Three admin settings decide whether an account is created, in every way to create one (the form,
GitHub, Google, Apple):

| Setting                         | Value          | Effect                                                      |
| ------------------------------- | -------------- | ----------------------------------------------------------- |
| `access.registration_mode`      | `open`         | anyone registers (the default)                              |
|                                 | `invite_only`  | only with a workspace invitation that can still be accepted |
|                                 | `closed`       | nobody registers, an invitation does not help               |
| `access.email_domain_allowlist` | `[]` or a list | only these domains register; an empty list allows all       |
| `access.email_domain_denylist`  | `[]` or a list | these domains do not register; wins over the allowed ones   |

- **People with an account are never asked.** They sign in and accept invitations in every mode, also
  when the settings cannot be read.
- **Domains match exactly**, also for an invited person: `mail.example.com` is not `example.com`. They are
  compared in lower case and punycode, as the admin stores them. The address is the one the account
  gets; an Apple private relay address has the relay's domain.
- **The invitation** travels as `inviteToken` in the body. The browser start of GitHub is a link, so
  there it is the cookie `registration_invite` of `/api/auth/github`, never the address. Only its
  SHA-256 is stored with the flow. Registering does not spend it: the person accepts it afterwards.
- **Refusals**: 403 `auth.registration_closed`, `auth.registration_invite_required` (one answer for a
  missing, unknown, revoked, used and expired invitation), `auth.email_domain_not_allowed`. They are
  decided before any look at the accounts, so they do not tell whether an address is registered.
  Settings that could not be read for a minute answer 503 and create nothing.
- **Races**: the transaction that creates the account asks again. An invitation revoked before that
  gives no account; a later revocation waits, and the account stays. A changed setting holds for
  every account whose transaction starts after the replica read it: under 2 s when the Redis
  message about the change arrives, otherwise when the replica reads the settings again, by default
  within 30 s and never later than 60 s.
- **Who made the invitation**: removing that person from the workspace revokes their unused links. While
  they are blocked on the server, their links neither register nor let anyone into the workspace; a
  block is not waited for like a revocation. A person who only lost the right to invite (a lower role)
  keeps working links until someone revokes them.
- **The public route** `GET /api/auth/sign-in-options` names the mode for the screens, never the
  domains. More fields come later, so a client ignores one it does not know.
- **The web** keeps the mode for 15 s and only picks what to show: a note instead of the form and the
  provider buttons when registration is closed, or needs an invitation this browser does not keep. It
  shows the form when it does not know the mode. A browser keeps an opened invitation for a day,
  then the link has to be opened again.
- **If the admin is out of reach**, a variable locks a setting: `SETTING_ACCESS__REGISTRATION_MODE=open`
  and a restart.

`RegistrationPolicy` (`src/modules/auth/registration-policy.ts`) is the one place that decides. It
hands out a `RegistrationPermit`, and a repository inserts an account only with one. A test lists the
files that insert a user and fails on a new one.

## Environment

`src/core/config/env.ts` validates the environment with zod at startup. A failure names the
variable and the rule, never the value, and the process exits 1.

| Variable                                                                      | Rule                                                                                                                                                                                                                                | Default                                                   |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `NODE_ENV`                                                                    | `development`, `test` or `production`                                                                                                                                                                                               | `development`                                             |
| `API_PORT`                                                                    | integer 1–65535                                                                                                                                                                                                                     | `3001`                                                    |
| `API_HOST`                                                                    | interface to bind; image: `0.0.0.0`                                                                                                                                                                                                 | `127.0.0.1`                                               |
| `API_METRICS_ENABLED`                                                         | `true` or `false`: metrics listener; image: `true`                                                                                                                                                                                  | `false`                                                   |
| `API_METRICS_PORT`                                                            | integer 1–65535; not `API_PORT` while metrics are on                                                                                                                                                                                | `9464`                                                    |
| `API_METRICS_HOST`                                                            | metrics interface to bind; image: `0.0.0.0`                                                                                                                                                                                         | `127.0.0.1`                                               |
| `WORKER_METRICS_PORT`                                                         | worker's metrics port (UL-258); same switch and host as above                                                                                                                                                                       | `9465`                                                    |
| `API_LOG_LEVEL`                                                               | pino level name or `silent` (the default in tests)                                                                                                                                                                                  | `info`                                                    |
| `API_BEHIND_TRAEFIK`                                                          | `true`: behind Traefik; alone, trusts one Docker-network proxy                                                                                                                                                                      | `false`                                                   |
| `API_TRUSTED_PROXIES`                                                         | proxies that may name the visitor: IPs, CIDRs, `uniquelocal`…                                                                                                                                                                       | unset (`loopback,uniquelocal` behind Traefik)             |
| `API_TRUSTED_PROXY_HOPS`                                                      | integer 1–10: at most this many trusted proxies                                                                                                                                                                                     | `1`; the server sets `3`                                  |
| `SENTRY_DSN`                                                                  | http(s) DSN of the GlitchTip `api` project ([Errors](#errors))                                                                                                                                                                      | off                                                       |
| `SENTRY_ENVIRONMENT`                                                          | environment the events are filed under                                                                                                                                                                                              | `NODE_ENV`                                                |
| `DATABASE_URL`                                                                | `postgres://` or `postgresql://` URL                                                                                                                                                                                                | required                                                  |
| `REDIS_URL`                                                                   | Redis connection URL (`redis://` or `rediss://`)                                                                                                                                                                                    | required                                                  |
| `JWT_ACCESS_SECRET`                                                           | at least 32 characters, signs access tokens                                                                                                                                                                                         | required                                                  |
| `JWT_REFRESH_SECRET`                                                          | at least 32 characters, not the access secret                                                                                                                                                                                       | required                                                  |
| `TWO_FACTOR_ENCRYPTION_KEYS`                                                  | comma-separated `v<N>:<base64>` 32-byte keys, first current                                                                                                                                                                         | required in production; unset elsewhere: 2FA answers 503  |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_ROOM_PREFIX` | Voice rooms (UL-441): LiveKit server (`ws://`/`wss://`), the key pair that signs join tokens (secret ≥ 32 chars) and the environment prefix of room names (`staging` → `staging:ch_<id>`; lowercase letters, digits, `-`, up to 32) | all four or none; unset: `POST …/voice/token` answers 503 |
| `VOICE_ACCESS_PROTOCOL`                                                       | Voice access identity and revocation protocol (UL-767, ADR-0010): `legacy` (v1, bare user id identity) or `generation` (v2, `v2:<userId>:<generation>` identity and dual generation + bare removal). Shared by api and worker       | `legacy`                                                  |
| `GITHUB_APP_ID`                                                               | numeric App ID ([GitHub App](#github-app-for-development))                                                                                                                                                                          | all three or none; none: GitHub answers 503               |
| `GITHUB_APP_PRIVATE_KEY`                                                      | the App's PEM RSA key, multi-line or one line with `\n`                                                                                                                                                                             | all three or none                                         |
| `GITHUB_APP_WEBHOOK_SECRET`                                                   | at least 32 characters: `openssl rand -hex 32`                                                                                                                                                                                      | all three or none                                         |
| `GITHUB_APP_CLIENT_ID`                                                        | the App's Client ID: connecting a repository (UL-313)                                                                                                                                                                               | both or none; none: connecting answers 503                |
| `GITHUB_APP_CLIENT_SECRET`                                                    | a client secret of the App                                                                                                                                                                                                          | both or none                                              |
| `FILE_DOWNLOAD_URL_TTL_SECONDS`                                               | Lifetime of a file download link, 1–300 s (the e2e stand uses 5)                                                                                                                                                                    | `120`                                                     |
| `REALTIME_DEBUG`                                                              | `true` or `false`: diagnostic room and ping endpoint                                                                                                                                                                                | `false`                                                   |
| `QUEUE_DEBUG`                                                                 | `true` or `false`: `POST /api/debug/queue/ping` (worker check)                                                                                                                                                                      | `false`                                                   |
| `WORKER_SHUTDOWN_TIMEOUT_MS`                                                  | worker: ms to wait for active jobs after SIGTERM (1000–600000)                                                                                                                                                                      | `25000`                                                   |
| `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `AI_CHAT_MODEL`                          | worker only (`worker-env.ts`, UL-382): any OpenAI-compatible endpoint, its key and the default chat model; all three or none. The api's schema drops them                                                                           | off (AI disabled)                                         |
| `AI_KEYS_ENCRYPTION_KEYS`                                                     | key ring of the access keys workspaces store (UL-537): the format of `TWO_FACTOR_ENCRYPTION_KEYS`, no key in common with it                                                                                                         | unset: no own provider, `503` on a save                   |
| `AI_BYOK_ALLOWED_HOSTS`                                                       | comma-separated `host[:port]` of own AI providers that may be internal or without https; with http the key and the texts travel unencrypted                                                                                         | unset: public https only                                  |
| `EMBED_BASE_URL`, `EMBED_API_KEY`, `AI_EMBED_MODEL`, `EMBED_DIM`              | worker only (UL-387): an OpenAI-compatible embedding endpoint, its key, the model (`bge-m3`) and its vector size, which must be 1024; all four or none                                                                              | off (nothing is indexed)                                  |
| `AI_EMBED_BATCH_SIZE`, `AI_SHARED_EMBED_TPD`, `AI_SHARED_EMBED_RPM`           | worker only (UL-387): texts per request (1–100), tokens per UTC day (at least 100000 and 2500 per text of a batch) and requests per minute                                                                                          | `10`, `9000000`, `300`                                    |
| `MOBILE_MIN_VERSION_IOS`                                                      | `major.minor.patch`: lowest iOS app version served, else 426                                                                                                                                                                        | `0.0.0` (no minimum)                                      |
| `MOBILE_MIN_VERSION_ANDROID`                                                  | `major.minor.patch`: lowest Android app version served                                                                                                                                                                              | `0.0.0` (no minimum)                                      |
| `MOBILE_STORE_URL_IOS`                                                        | `https://` App Store page sent with the 426                                                                                                                                                                                         | none                                                      |
| `MOBILE_STORE_URL_ANDROID`                                                    | `https://` Google Play page sent with the 426                                                                                                                                                                                       | none                                                      |
| `VAPID_PUBLIC_KEY`                                                            | base64url P-256 public key (`npx web-push generate-vapid-keys`)                                                                                                                                                                     | none: web push off (all three VAPID variables or none)    |
| `VAPID_PRIVATE_KEY`                                                           | the matching base64url private key; a secret                                                                                                                                                                                        | none                                                      |
| `VAPID_SUBJECT`                                                               | `mailto:` address or `https://` URL the push services may contact                                                                                                                                                                   | none                                                      |

An empty value counts as unset. `TWO_FACTOR_ENCRYPTION_KEYS` writes new 2FA secrets with its first
key and reads every listed version; the legacy singular `TWO_FACTOR_ENCRYPTION_KEY` is still
accepted alone as `v1` for migration, but setting both is a startup error. Rotation is documented
in [docs/two-factor-key-rotation.md](../../docs/two-factor-key-rotation.md). In development the api
reads the repo-root `.env` only, found from the module's location rather than the current
directory, so it works however the api is started.
There is no per-package `.env`: the api and the Prisma CLI always read the same file. Under
`NODE_ENV` `test` or `production` it reads no env file, only the process environment. The root
README lists every variable.

Host development and Prisma CLI commands use `DATABASE_URL` from the root `.env`, normally
pointing to `127.0.0.1:55432`. Compose explicitly sets the Docker API's `API_HOST=0.0.0.0`,
`API_PORT=3001` and `DATABASE_URL` using the `POSTGRES_*` credentials and `postgres:5432`.
The Docker API runs with `NODE_ENV=production`; it does not load `.env` itself or use the
host's `DATABASE_URL` and `API_PORT` values.

The API uses `REDIS_URL` to connect to Redis Streams for cross-instance Socket.IO event delivery.
In Docker Compose, the API replicas use `redis://redis:6379`, while host-based development and
integration tests connect through `redis://127.0.0.1:56379`.

The Redis Streams adapter is configured before the HTTP server starts. Socket.IO uses the
`/socket.io` path, which is not affected by the global `/api` prefix. Connection State Recovery
remains disabled; missed messages will be retrieved through REST.

Every socket is authenticated in the handshake (UL-184). The client sends its access token as
`auth: { token }` (`SocketHandshakeAuth` in `@app/contracts`), and the gateway's `server.use()`
middleware checks it with `AccessTokenVerifier`, the same check the REST `AuthGuard` runs:
signature and expiry, a live session, an active account. A refused handshake reaches the client as
`connect_error` with `data.code`: `auth.unauthorized` (no token, or it is invalid, expired or
revoked) or `service.unavailable` (the check or the room join failed; not a verdict on the token).
The token is checked at the handshake (and once more right after the socket is registered, see
below), so a connected socket outlives its 15-minute token while its session stays live. A revoked
session or a removed member gets no later channel events (ADR-0006), and a revoked session's sockets
are disconnected.

Rooms are assigned on the server only, in the same middleware: `user:{id}` and `session:{id}`
(names from `core/realtime/rooms.ts`, ids lower-cased). They follow from who the socket is, never
from what it may read, so they never change while the socket lives. There is no client `join`
event. `RealtimeService` is the emitter that services and controllers use; the gateway only binds
the Socket.IO server, authenticates and assigns rooms. While `REALTIME_DEBUG=true` (always under
`NODE_ENV=test`) every socket joins the diagnostic room `debug`, and `POST /api/debug/realtime/ping`
broadcasts `debug:ping` with the sender's `instanceId` to it (202 with the same payload). While it
is off the endpoint answers 404 and sockets join no debug room. The compose profile `realtime`
turns it on; a deployment leaves it unset.

Channel events go to the live sessions of the channel's readers, not to a channel room
([ADR-0006](../../docs/adr/0006-channel-event-delivery.md) and its amendment):
`RealtimePublisher.publishToChannel` reads, after the sender's commit, the sessions that are
neither revoked nor expired of the active users who may read the channel
(`AccessService.listReaderSessionIds`, the rule of ADR-0002 §4) and emits once to their
`session:{id}` rooms. Access changes and session revocations therefore need no room changes, and no
stale room, late join, missed disconnect or lost Redis publish can put a channel in front of a user
who lost access or a session that was revoked. The boundary is the recipient query: a change that
commits before it removes the user or session from that event and every later one; an emit whose
recipients were already read just before the change commits still goes out, once, to the list it
read, as a `GET` that ran just before would have. What else follows such a change:

- removal from a private channel (`ChannelsService.removeMember`) and from the workspace
  (`WorkspaceService.removeMember`) send `channel:removed { channelIds }` to the user's room, so
  their open tabs drop the channels. For the workspace it lists only channels the user could read
  before the removal. It is a UI hint; access does not depend on it;
- a change of someone's channel role (`ChannelsService.updateMemberRole`, UL-464) sends
  `channel:changed { workspaceSlug, channelId }` to that user's room, so their open tabs refetch
  the channel and its roster and the admin controls follow the new role. Nothing is sent when the
  role was already the requested one;
- a committed `PATCH` of a channel (`ChannelsService.updateChannel`, UL-465) sends
  `channel:updated { workspaceSlug, channelId }` through `publishToChannel`, so every reader's open
  tabs refetch the channel and the workspace's channel lists: a rename, a new description and the
  archive (which disables the composer) show without a reload. Nothing is sent for a refused or
  failed patch;
- a committed pin or unpin (`PinsService`, UL-249) sends `pin:added { pin }` or
  `pin:removed { channelId, messageId }` through `publishToChannel`, so every reader's open tabs
  update the pinned marks and the "Pinned" panel. A repeated pin or an unpin of a message that is
  not pinned sends nothing; a deleted message loses its pin with `message:deleted` alone;
- what a support session must not see even in a `PUBLIC` channel goes through `publishToPeople`
  (UL-330) instead: the same readers without the support sessions, and, for the data of a connected
  repository, nobody once the channel is not its notification channel any more. Today that is
  `message:new` of a pull request message and `pin:added` of one (it can be pinned in a former channel
  too; the next read of the pins shows it);
- a pull request linked to tasks changed (UL-333): after the commit `TaskPullRequestsNotifier` sends
  `task:pull-requests:changed { workspaceSlug, projectKey, taskKeys }` through `publishToUsers`, once
  per event for all its tasks, to those `listRepoViewerIds` names at that moment. It carries no pull
  request data: an open card reads `GET …/tasks/:taskKey/pull-requests` again, which answers a reader
  without the repository with an empty list. A check or a review that changes nothing on the card
  sends nothing. A link a person makes or takes back (UL-334) sends it from the api. A disconnect and a change of the visibility or the notification channel send it with
  `taskKeys: null`, to those who saw the repository before and those who see it now: their open cards
  drop the list first. So does the retry of a `pull_request` event, which cannot know any more whose
  link the first attempt took away, to those who see the repository. The signal goes after the
  channel message, so its failure does not hold that back. A signal that is lost is made up for by the read after a reconnect;
- a new direct message sends `direct-messages:changed { workspaceSlug, channelId }` through
  `publishToChannel` of that DM, so only its two participants get it and refetch their DM list
  and that DM. Removing a member from the workspace and their joining back (an accepted invite)
  send the same event for each of their DMs there after the commit: it reaches the other
  participant (and the member, once they are back), whose open DM swaps the composer for the
  read-only notice or back without waiting for a refetch;
- logout and refresh-token reuse revoke the session and disconnect its `session:{id}` sockets (this
  replica at once, the others through the adapter), also when a logout or refresh presents a token
  of a session already revoked for that user (an earlier cleanup may have died or failed); the
  reconnect is refused. This is cleanup: a socket the disconnect misses gets
  no channel event anyway, and every replica checks the sessions of its own open sockets with one
  query each `SESSION_CHECK_MS` (15 s, UL-810) and disconnects the ended ones, expired ones too, so
  its `user:{id}` events stop as well. Socket.IO registers a socket only after the middleware, where a
  disconnect cannot reach it yet, so the gateway checks the session once more in its `connection`
  handler and disconnects the socket if it ended meanwhile.

What a request waits for and what it does not: `POST /api/channels/:id/messages` waits for the one
reader-sessions query (an indexed join) before it answers; the emit itself, like every other emit,
disconnect and `channel:removed`, is handed to the adapter without waiting. A failed reader lookup
drops that one event with an error log. The adapter's publish client has no offline queue
(`core/realtime/realtime.setup.ts`): during a Redis outage an emit fails at once and is dropped
(the adapter swallows the error; only its `debug` output shows it) rather than delivered minutes
later to recipients chosen before the outage. Delivery is at most once. The client heals a gap
when a later `seq` skips one or the socket reconnects; when the dropped event was the last one on
a socket that stayed connected, nothing reveals it, so an open feed also reads its newest page
again when its tab becomes visible or focused and every 60 s while visible
(`FEED_RECOVERY_INTERVAL_MS`, apps/web README).

The stream is bounded (UL-906, ADR-0006): the constants in `redis-streams.adapter.ts` set `maxLen`
to about 1000 entries, `readCount` to 100 and the stream's name. A replica that falls further behind
than that (a long stall, a lost Redis connection) loses the trimmed entries, and Redis reports
nothing. `StreamLapWatch` notices it (a full batch whose starting offset is no longer in the stream),
counts it in `realtime_stream_lapped_total` and closes the sockets this replica had at that moment,
spread over at most 10 s; the clients reconnect and catch up over REST. Two drops are at least 30 s
apart, and the pause doubles up to 5 minutes while the laps go on; 5 minutes without a lap make it
short again.

On shutdown `RedisConnectionLifecycle` closes the publishing client within 5 seconds and destroys
it after that. It also tracks the adapter's read and sub duplicates and destroys any still open
once the publisher is done, so shutdown never waits on Redis longer than that deadline, even when a
duplicate is still connecting to an unreachable Redis.

## GitHub App for development

The GitHub integration (phase 10, architecture §8) talks to GitHub as a **GitHub App**:
`src/modules/github`, `GithubAppService` on `@octokit/app`. Every developer registers their own
test App on their own account and installs it on an empty repository: there is no shared App
secret in the repository or in CI. The production App is the lead's (UL-321).

### Why an App, not an OAuth app or a personal token

- **The installer picks the repositories.** An App is installed on chosen repositories and sees
  nothing else. OAuth's `repo` scope and a classic personal token open every private repository
  the user can read.
- **Fine-grained, read-only permissions** (below), fixed by the App, not by whoever connects it.
- **It does not belong to a person.** Tokens are minted for the installation, so the integration
  keeps working when the member who connected the repository leaves the project.
- **Short-lived credentials.** The api signs a JWT with the App's private key (valid at most
  10 minutes) and exchanges it for an installation token (1 hour) through
  `POST /app/installations/{id}/access_tokens`. `@octokit/app` issues, caches and renews those
  tokens itself: `GithubAppService.getInstallationOctokit(installationId)` returns a ready client,
  and the api keeps no token cache of its own.
- **One webhook for every installation**, signed with the App's webhook secret.

### Permissions and events

Repository permissions, **read-only**, nothing else (everything not listed stays "No access"):

| Permission    | Access    | Why                                               |
| ------------- | --------- | ------------------------------------------------- |
| Pull requests | Read-only | PR state, title, branch, reviews                  |
| Checks        | Read-only | CI results of a PR (`check_suite`)                |
| Metadata      | Read-only | mandatory for every App; repository names and ids |

Subscribe to these events (architecture §8 "Events"):

- **Pull request**: opened, reopened, edited, ready_for_review, converted_to_draft, synchronize,
  review_requested, closed (`merged: true` means merged);
- **Pull request review**: submitted;
- **Check suite**: completed.

`installation` and `installation_repositories` (an App is uninstalled or loses a repository) are
delivered to every App without a checkbox; the integration uses them to disconnect.

### Register your test App

1. Create an empty repository on your own account (private is fine), e.g. `gh-app-sandbox`.
2. GitHub → **Settings → Developer settings → GitHub Apps → New GitHub App**:
   - **GitHub App name**: unique on GitHub, e.g. `<your-login>-dev-app`;
   - **Homepage URL**: this repository's GitHub page;
   - **Callback URL**: `<APP_PUBLIC_URL>/api/github/connect/callback` (locally
     `http://localhost:3000/api/github/connect/callback`); **Request user authorization (OAuth)
     during installation**: off, since GitHub then returns without our `state`;
   - **Setup URL**: `<APP_PUBLIC_URL>/api/github/connect/installed`, with **Redirect on update** on;
   - **Webhook → Active**: on, with a [smee.io](https://smee.io) channel URL as **Webhook URL**
     (see [Webhook](#webhook) for forwarding it to your local api);
   - **Webhook secret**: `openssl rand -hex 32`, and keep the value for `.env`;
   - **Permissions** and **Subscribe to events**: exactly the tables above;
   - **Where can this GitHub App be installed?**: Only on this account.
3. **Create GitHub App**. On its page note the **App ID** (a number) and the **Client ID**, and
   press **Generate a new client secret**.
4. **Private keys → Generate a private key**: GitHub downloads a `.pem` file once. Keep it out of
   the repository (e.g. `~/.config/github-app/dev.pem`).
5. **Install App** → your account → **Only select repositories** → the empty repository. The
   number at the end of the installation page URL (`…/settings/installations/<id>`) is the
   installation id the integration stores per project.

### Put it in `.env`

In the repo-root `.env` (git-ignored; `.env.example` lists the names with empty values):

```dotenv
GITHUB_APP_ID=123456
GITHUB_APP_WEBHOOK_SECRET=<the value from step 2>
GITHUB_APP_CLIENT_ID=<the Client ID from step 3>
GITHUB_APP_CLIENT_SECRET=<the client secret from step 3>
GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----
...
-----END RSA PRIVATE KEY-----"
```

The key may also sit on one line with `\n` escapes, which is how a CI secret or a single-line
env file usually carries it:

```bash
printf 'GITHUB_APP_PRIVATE_KEY="%s"\n' "$(awk '{printf "%s\\n", $0}' ~/.config/github-app/dev.pem)" >> .env
```

The api normalizes both forms. The first three variables or none (the client id and secret are
optional, both or none, and need the three): a partial set, a value that is not an
RSA private key, a non-numeric App ID or a webhook secret under 32 characters stop the api at
startup with the variable's name, never its value. With none set the integration is off and its
endpoints answer 503. The key is never logged: pino redacts `privateKey` and `secret` fields
([Logs](#logs)), and error reports cut any PEM block ([Errors](#errors)).

### Connecting a project

`modules/github/connect` (UL-313) lets a project admin prove which installations they can reach.
The `installation_id` GitHub puts into its return addresses can be written by anyone, so it is
never read; GitHub is asked with the person's own token instead.

1. `POST …/projects/:key/github/connect` (`project.repo.manage`) stores a one-time `state` in Redis,
   sets a nonce cookie and returns the GitHub address (PKCE).
2. `GET /api/github/connect/callback` is a browser navigation without a session (access tokens are
   bearer tokens). It checks the cookie, then spends the state, keeps the code in Redis and returns the
   browser to the project page with a one-time ticket in the fragment.
3. `POST …/github/connect/complete` spends the ticket: same person, same project, still allowed to
   manage it. Only then is the code exchanged. The right to manage is checked again, under row
   locks, in the transaction that saves the installations. The user token is dropped after the two
   lists are read; ids and names of the repositories they administer stay in Redis for 15 minutes.
4. No installation yet: step 3 answers with the App's installation page. GitHub then calls the Setup
   URL (`GET /api/github/connect/installed`), which starts step 2 again, once.

Everything one request asks GitHub shares a 20-second deadline. An installation that is closed to
the person (403 or 404, e.g. an organization's IP allow list) is skipped and `truncated` is set.

`GET …/projects/:key/github` shows those repositories to that admin only. Once a repository is
connected, it shows it to those who manage the connection and to the members who pass
`AccessService.canSeeRepo`; every other member gets `disconnected`, as without a repository.

**Choosing the repository** (UL-314, `project-repos.*`). `PUT …/github/repository` takes one of those
repositories and a channel for the notifications. The installation is asked, with a token for that
repository alone, whether it still has it; the token is not stored. A project has one repository
and a repository one project (`project_repos`, two unique indexes). `PATCH …/github` changes the
channel, `DELETE …/github/repository` disconnects. Both `PUT` and `PATCH` take `visibility`, who sees
the repository: `CHANNEL` (default), the readers of the notification channel, or `PROJECT`
([ADR-0011](../../docs/adr/0011-repository-visibility.md)). `PATCH` also takes `rules`, the switches
of the automatic moves below (`prOpenedToReview` and `prMergedToDone`, both on unless stored off, and
`reviewRequestedToReview`, off unless stored on): those
it names are written over the stored ones under the row lock. A `PATCH` with `visibility` or `rules`
names the repository they were chosen for (`repoId`) and gets 409 when another one is connected by
then. `GET` gives those who manage the connection `rules` and `ruleTargets`, the column each move
goes to, or null when the project has none. An api from before UL-316 drops `rules` from a `PATCH`
(204 when it carries another field), so read the rules back after a deploy. It neither shows nor
changes stored rules, while its worker may follow them: reset them before a rollback below UL-316,
with `UPDATE project_repos SET rules = '{}';` (every rule at its default again). An api from before
UL-204 ignores `reviewRequestedToReview` in a `PATCH` (400 when it is the only switch) and keeps the
stored one. The connection outlives its channel and the
person who made it.

Lock order of every transaction that touches `project_repos`: the caller's memberships, the project
(only when connecting), the `project_repos` row, then the rows that hang on it, and the channel last.
A change of the notification channel and the message of a pull request (UL-330, below) both take the
`project_repos` row before a channel, so one waits for the other. A person's send, an edit, a delete
and an archive take a channel and none of the rows before it.

### Webhook

GitHub posts every event to `POST /api/github/webhooks` (`GithubWebhookController`, UL-317). The
route is public to the session guard, since GitHub has no session, and trusts only the
signature: `X-Hub-Signature-256` is the HMAC-SHA256 of the raw request body under
`GITHUB_APP_WEBHOOK_SECRET`, compared in constant time (`webhook-signature.ts`). The api is
created with `rawBody: true` (main.ts) for that, so the check runs over the bytes GitHub signed,
never a re-serialized JSON; the legacy SHA-1 `X-Hub-Signature` is ignored. A missing, malformed or
wrong signature, or a body changed in transit, gets 401 before anything is parsed or stored; a
signed request without `X-GitHub-Event`, `X-GitHub-Delivery` or a JSON object body gets 400. The
signature header is redacted from logs ([Logs](#logs)). Without the `GITHUB_APP_*` variables the
route answers 503.
In the production stack Traefik limits this path per sender ([runbook](../../docs/prod-compose.md#refused-and-lost-deliveries)).

This route alone takes a body of up to 2 MB (UL-322): a pull request with a long description is
larger than the 100 kB of every other route, and GitHub does not send a refused event again. The
memory for it is bounded (`webhook-body.ts`, which has the sums). Refused before the body is read:
no App on this stack (503), no well-formed signature header (401), not `application/json` or
compressed (415), a `Content-Length` above the limit (413; a body without one stops at the limit).
At most 32 bodies are held at a time per process, each sent within 10 seconds; one more gets 503 and
a warning in the log, and has to be redelivered by hand. The body is read as bytes and parsed only
once its signature is right.

A genuine delivery is recorded and queued, and the route does nothing else, so GitHub gets its
answer well inside its 10-second limit (UL-318, `GithubDeliveryService`):

- the row goes into `github_deliveries` with `INSERT … ON CONFLICT DO NOTHING` on the delivery id
  (`X-GitHub-Delivery`, the same on every redelivery), status `PENDING`, payload included;
- the job goes to the `github.webhook` queue as `{ deliveryId, event, steps }` with job id
  `gh-<deliveryId>` (BullMQ 6 refuses a custom id with one `:`, so not `gh:` as architecture §10
  writes), 5 attempts with exponential backoff; the worker reads the payload from the row
  (UL-319);
- **202** for new work; **200** for a redelivery of a delivery that is already queued or
  `DONE` or `IGNORED`, with no new row and no new job, also when two arrive at once; a manual
  redelivery of a `FAILED` delivery goes back to `PENDING` and is queued again (202). The row is kept
  for 30 days after it was settled, and GitHub redelivers for 3 days;
- **503** when Redis is unreachable: the row stays `PENDING` and GitHub shows the delivery as
  failed. GitHub does not retry by itself; its manual redelivery then queues it, since a `PENDING`
  row is always queued again under the same job id (a no-op while the job exists).

The worker settles each delivery (UL-319, `GithubWebhookProcessor` in `GithubWorkerModule`,
imported by `WorkerModule` only):

- **`IGNORED`**: the event or action is not in architecture §8 "Events"
  (`HANDLED_GITHUB_EVENTS` in `github-events.ts`), or a handler threw `GithubDeliveryIgnored`: the
  repository is not connected to a project;
- **`DONE`**: every handler of the event and action succeeded (a listed event with no handler
  yet is `DONE` too);
- **`FAILED`**: the job's last attempt failed (5 attempts, exponential pauses), or a handler threw
  BullMQ's `UnrecoverableError`; the row keeps `last_error` and `attempts`. An earlier failure
  stays `PENDING` and BullMQ retries it.

A handler of an event is a provider marked `@HandlesGithubEvent('pull_request', ['closed'])`
(actions optional) that implements `GithubEventHandler.handle(delivery)`; list it in
`GithubWorkerModule` (or a module imported there) and `GithubEventRouter` finds it, without a
change to the processor. A handler of an event or action §8 does not list stops the worker at
startup. A retry runs every handler of the delivery again, so handlers must be idempotent. The
message of an error is logged and stored in `last_error`: throw one that does not quote the payload.

**Deploys.** A deploy replaces the api before the worker, and an old worker would settle a delivery
`DONE` without the steps it does not know. So a job carries the api's `GITHUB_EVENT_STEPS`, and a
worker with a lower number puts it back every 15 seconds until a newer worker takes it, also after
the worker alone is rolled back. A newer worker that begins an older job raises the job's number, and a
redelivery that replaces an ended job keeps the greater one; if queueing fails after the ended job was
removed, the number goes with it, and the next redelivery queues with that of the running api. An api
from before UL-328 does not keep it: after a rollback to one, redeliver `FAILED` deliveries only once
the newer version is back.
Every change that adds a handler or a step raises the number by one. Workers from before UL-322 do
not know the rule. **On a stack that has no GitHub App yet, first bring every api and worker replica
to a version with UL-322, and only then set the `GITHUB_APP_*` variables.** An api rolled back to a
version from before UL-322 refuses webhook bodies above its 100 kB with 413 and stores nothing:
redeliver those by hand in the App's settings on GitHub once the newer api is back. **The same holds
for UL-334: set the variables only once the running version and the one a rollback would bring back
both have it (`GITHUB_EVENT_STEPS` of at least 12)**, since a job queued with a lower number lets an
older worker take the record of a paste for one it has seen, and its move is lost. After a full
rollback, jobs a newer api queued stay in the queue until a worker with their steps runs again. An
older worker that handles an edit itself updates the record without the newer steps and settles it;
that is not repeated later. So a step should work from the whole event, not from what changed,
wherever it can: then the next applied event of the pull request sets it right, as with the links to
tasks. An automatic move is the exception: one that an older worker did not make is never made up
for, since a person may have placed the card meanwhile; move it by hand. Check results
that an older worker settled count with the next applied event of the pull request (UL-1033). A
review carries one fact, so no later event does that for it: settled by a worker from before UL-323
(`DONE` or `IGNORED`, `applied_at` empty), it is lost, and an approval dismissed meanwhile still
shows. After the newer version is back, set them to `FAILED` and redeliver them in the App's
settings on GitHub, which keeps deliveries for three days. Their order does not matter:

```sql
UPDATE github_deliveries SET status = 'FAILED'
WHERE event IN ('pull_request_review', 'check_suite') AND status IN ('DONE', 'IGNORED')
  AND applied_at IS NULL
  AND received_at > '<start of the rollback>' AND received_at < '<newer version back>';
```

**Pull requests** (UL-322, `pull-requests/`). Every `pull_request` event carries the whole pull
request, so each one brings the record in `pull_requests` (one row per repository and number) up to
date by itself. An event belongs to the project whose `project_repos` row has both its
`repository.id` and its `installation.id`. GitHub promises no order: an event older than the record
(`updated_at`) changes nothing. That time has whole seconds, so events of one second are told apart
by what cannot have happened (`nextSnapshot`): nothing precedes `opened`, a merge is final, only
`reopened` opens a closed pull request. Otherwise the later arrival wins. A delivery is marked
(`applied_at`) in the transaction that applied it, so its retry only finishes the steps after that,
unless the record is older than the event (made anew after a reconnect). The repository's name and
privacy follow the newest event in the same transaction (`project_repos.github_updated_at`). Locks:
the `project_repos` row, so the events of one repository go one after another, then the pull
request's row, then the tasks it is linked to, then the column they move to.

**Links to tasks** (UL-325, `task_pull_requests`). In the same transaction the pull request is linked
to the tasks its title, branch and description name now (`pr-task-links.ts` says which keys count and
which let it move the task); a key that is gone from the text takes its link with it. Only tasks of
the project the repository is connected to are looked up. This runs with every event that is applied,
not only `edited`: a push that overtakes an edit carries the edited text, and the edit itself is then
too old to be applied. The description is read from the event and not kept in `pull_requests`; the
delivery's stored payload has it, as before. At most 50 existing tasks are linked by the text, mere
mentions being dropped first. A task created after the pull request is linked by its next applied
event (an `IGNORED` one, such as `labeled`, links nothing). An event never removes a link with `manual` set. Lock order for every
writer of these links: the caller's memberships (a person's request only), `project_repos`, the pull request, all its tasks in one statement by id
(`FOR UPDATE`), then the links. Nothing deletes a project or a task today; code that does must take
the same order.

**Links made by hand** (UL-334, `manual-links.repository.ts`).
`PUT …/tasks/:taskKey/pull-requests { url }` links a pull request by its address, for whoever may
write the task and sees the repository. A reader who may not write the task gets 403
`task.write_forbidden`; who does not see the repository gets 409 `github.not_connected`, as without
one. The link has `manual` set, and `source = MANUAL` with `drives = false` unless the text names
the task as well, so it moves nothing. `DELETE …/pull-requests/:pullRequestId` (the `id` of the
list) takes back only that: a link the text supports loses `manual` and stays. Both answer 204 also
when nothing had to change: a request about a repository that was replaced since finds no record and
touches nothing.

- The address is parsed and never requested (`pull-request-url.ts`). Its `owner/name` must be the
  stored name of the connected repository, whatever the case. After a rename or a transfer the old
  address keeps working, and the new one works from the repository's next applied event on.
- A pull request without a record is asked from GitHub once, between two transactions, with 10 s for
  the whole: a token for the repository's stored id alone (`pull_requests: read`), then the pull
  request under the name GitHub gives for that id now. So a new repository under a former name is
  never read. No number is 404, any failure 502, and 503 while the GitHub App is not configured.
- The answer is stored as an event would store it, with the links of its text, the reviewers and
  the stored check results; earlier reviews are not asked for. It moves no task and posts no message.
- `moves_at` of such a record is the epoch: no event of it has been seen. Its first event is then
  treated as first sight (`placeEvent`), as if nobody had pasted the address, even when it is older
  than GitHub's answer: that answer may hold the very change the event is about. Three exceptions:
  the end (close or merge) of one that was stored open is judged as that of any open pull request,
  since it has held its tasks back since the paste; another event than `closed` that shows a merge
  is judged against the record as well, since a key it adds may be from after the merge; and an
  event older than both the record and the connection changes nothing. A worker from before UL-334
  does not know the mark, hence step 12 of `GITHUB_EVENT_STEPS`.
- After a change `task:pull-requests:changed` goes out. The limit is `github.pr_link`, counted before
  the repository is looked at.

**The move to review** (UL-326, `pull-request-rules.ts`, `automatic-moves.repository.ts`). When a pull
request becomes ready (open and not a draft), the tasks it drives go from a To do or In progress
column to the end of the first Review column, unless `rules.prOpenedToReview` is off. So does a task
whose key is added to a ready pull request. It happens in the transaction of the event, which holds
the tasks; the column is locked after them. The history gets one event by `GITHUB` with the delivery
and the pull request, and after the commit the boards get `task:moved` and `task:updated`.

- The move follows from what changed in the record, not from the action, so an event that overtakes
  `ready_for_review` moves the task and later pushes do not.
- A pull request seen for the first time moves its tasks only if the event is its opening, or if it
  was created after the repository was connected.
- Nothing from before the connection moves a task (`updated_at`, `merged_at`): a delivery can wait
  while the repository is disconnected and connected again, to this or another project.
- A person has the last word: a task taken back out of Review or Done after the event reached us
  stays, however long the delivery waited. An event that reached us more than a minute after its
  `updated_at` (GitHub does not send a lost one again by itself) counts from `updated_at`. An event that only reveals an earlier change gives way to
  every such step since the record's last event (on first sight, since the pull request was created).
- `pull_requests.moves_at` tells whether an older worker wrote the record since the last decision. If
  so, a key that looks new may be an old one and moves nothing. The same for a record from before
  UL-326: a key added by its first event after the deploy does not move the task.
- A switch counts as it is when the worker processes the event, not when GitHub sent it: an event
  that waits in the queue follows a switch turned meanwhile. Turning a rule on moves nothing by
  itself, and an event already processed with it off is not looked at again.
- One delivery moves a task once (`task_events_task_delivery_key`). A retry after the commit moves
  nothing and sends the socket events again, with the card as it is by then.
- Without a Review column nothing moves; a warning is logged.

**The move on a review request** (UL-204, the same files and the same path), off unless
`rules.reviewRequestedToReview` is on. When an applied event adds a person to those asked for a review
of a ready pull request, the tasks it drives go from a To do or In progress column to Review. It helps
where the opening did not move them: that rule was off, or the task was taken back since. So does a
reopening, while a person or a team is still asked.

- The list of people decides, not the action: a push that overtakes `review_requested` moves the task,
  and the late event then moves nothing. Neither does a removal, a late push after a review or a repeat.
  Another person asked, or the same one asked again after their review, is a new request.
- An event of the same second as the record counts a name only if it is `review_requested`: a push of
  the second of a removal brings the name back. So one that overtakes its request, when the record is
  of that second already, leaves the request without a move.
- A team is not kept, so a request to a team alone moves nothing until a reopening.
- A bot asked for a review counts as a person. One that is asked again after each push can move a card
  again each time.
- A draft moves nothing, and neither does getting ready with the people already asked, also when
  `ready_for_review` is the first event seen. Nor does a key added later.
- First sight, a change from before the connection and a person's later step are treated as for the
  move to review. With both rules on, an opening with reviewers moves the task once, with one event.
- The way back below undoes this move too: it runs while either of the two switches is on.
- A request again that is processed before the review it follows adds nobody and is not made up for.

**The move to done** (UL-327, the same files and the same path). When a pull request is merged, or
closed without a merge, the tasks it drives go from any other column to the end of the first Done
column, if no pull request that drives the task is open (a draft is) and at least one is merged.
`rules.prMergedToDone` switches it off.

- The other pull requests are read after the task is locked, and the record of this one is written
  before that. So of two merges at once the later one sees both, and the task moves once.
- Only a merge or a close asks for the move. Checks, reviews, a key added to a merged pull request and
  a key taken out of the last open one do not: such a task is moved by hand. A key counts as added
  after the merge or the close when another event than `closed` brings both at once.
- A pull request first seen after its merge moves its tasks if it was merged after the repository was
  connected (`merged_at`).
- A task a person took out of Done after the merge (`merged_at`, not the arrival of the event) stays;
  the next merge moves it. A step from Review to In progress does not count; the merge still finishes
  the task. GitHub's clock and ours can differ, and its times are whole seconds, so a step within that
  difference of the merge can count for the wrong side. A close without a merge never moves a task that a person has ever taken out of
  Done: it only ends the work that followed.
- A pull request we have no record of, such as one from before the connection without an event since,
  cannot hold the task back. Nor can one that was reopened before the merge while its `reopened` comes
  after it: the task is done then and stays there, since no automatic move takes a task out of Done.

**The way back** (UL-328, the same files and the same path) is the only automatic move backwards. When
the last open pull request that drives a task is closed without a merge and none is merged, the task
goes from Review to the end of the first In progress column. It undoes a move to review, so it is off
only when both `rules.prOpenedToReview` and `rules.reviewRequestedToReview` are.

- It undoes GitHub's own step only: the latest `STATUS` event of the task must be by GitHub. A task a
  person has put in Review, before or after GitHub did, stays there.
- That event must still name its pull request. After a disconnect it does not, and pull requests we
  have no record of any more may be open: the task stays and is moved by hand.
- The other pull requests are read after the task is locked, as for the move to done, so of two closes
  at once the later one moves the task, once.
- A pull request first seen closed, a key taken out of the last open one and a close that an older
  worker recorded move nothing, nor does a key added after the close, even if that edit comes first. A
  revert only links its task, so it moves nothing either.
- `reopened` is the move to review again. With only `rules.reviewRequestedToReview` on, that is so
  while a person or a team is still asked. With nobody asked, a task the close took back stays until a
  new person is asked, and one stays in Review when the reopening reached us before the close.
- When another pull request was reopened before this close and its `reopened` comes after it, the task
  goes back and returns to Review with that event. When a close and a reopening of one second come
  swapped, it returns with the first event of that pull request from a later second. In both cases it
  stays in progress if the pull request is a draft by then.
- A pull request we have no record of, such as one from before the connection without an event since,
  cannot hold the task in Review.

**The message in the notification channel** (UL-330, UL-331, `pull-request-message*.ts`). An open pull request (a
draft too) has one message in the channel the connection names: `messages.kind = GITHUB`, linked through
`pull_request_messages`. It is written in a transaction of its own after the one of the event. Locks:
the `project_repos` row, the pull request's row, the channel (its `last_seq`), then the messages it has in
former channels, in the order in which a deletion takes a channel and its message. The first one lets
the deliveries of a repository through one at a time, so two of them never both find the message missing.

- The state decides, not the action: any event of an open pull request without a message posts it, so
  `edited` before `opened`, a reopening and the next event after a missed one all do. One first seen
  closed gets none.
- No channel, or an archived one: no message, and the delivery is `DONE`. After a change of the channel
  the next event posts a message in the new one, and the old message stays where it is; when the first
  channel is chosen again, its message is the current one again. A repository that
  is disconnected and connected again announces its open pull requests anew, as their records are new,
  with their next event: a delivery that reached us before the connection posts nothing.
- Once somebody has deleted a message of a pull request, in whichever channel, no other is posted. A
  message that is live in the current channel stays.
- _It follows the pull request_ (UL-331). The text says everything `PullRequestSummary` holds: title,
  author, link, state, checks, review and how many people are asked for one. After every event of the
  pull request, a review or a finished check suite the worker builds the text from the record and
  compares it with the stored one. If they differ, `body`, `body_text` and `version` (+ 1) change in one
  statement, and `message:updated` goes out after the commit. If not, nothing is written or sent. So a
  repeated or late delivery changes nothing, and twenty checks of one push change the message when
  their common result does. **A new field of the summary must get words in `pullRequestMessageBody`**,
  or clients would not hear of its changes.
- An update leaves `edited_at` empty and takes no `seq`, so nothing becomes unread. Only the message in the
  current channel changes, a closed pull request's too, but not in an archived channel: the first event
  after it is unarchived makes up for that. A pull request merged or closed meanwhile may get no other
  event: the stored text then keeps saying "Open", while the card (`pullRequest`) is right. A review or a
  check posts a missing message as any event does.
- `author_id` needs a person, so it names a stand-in: who connected the repository, else a project admin,
  else a workspace owner; active members only. With none of them there is no message and a warning is
  logged. Nobody can edit the message (403); the stand-in and the moderators of the channel can delete
  it. It mentions nobody and sends no push.
- _The event._ `message:new` goes out after the commit. If the worker stops in between, the message is in
  the history but no open client is told: it shows when a client next reads the channel. The retry of
  the delivery sends the event again, and clients ignore one they have. The same for `message:updated`:
  a retry sends it for a message that ever changed, as it is by then. There is no retry when only the
  publish was lost (Redis was down); then the next read has to show it.
- _Who sees it._ The message is read like any other of its channel, and those readers pass `canSeeRepo`
  while it is the notification channel (ADR-0011). `pullRequest`, the state as it is now, comes with
  the history, the thread root, `message:new` and `message:updated`, only there and only for them: not in a former
  channel, a pin, a saved message or a forwarded copy. A support session gets neither `pullRequest` nor
  the text: a fixed line stands in for it (`support-view.ts`), and its search does not find these
  messages. A copy that a person forwarded is that person's message.
- Full-text search finds the message; the AI index leaves it out (it takes people's messages only).

**Switching the App on, and rollback.** An api from before UL-330 cannot read a page of a channel that has
such a message: its Prisma client throws on the unknown kind `GITHUB`. So set the `GITHUB_APP_*`
variables on a stack only when both the running version **and the one a rollback would return to**
contain UL-330. No such message can exist before that: without the variables the webhook route answers
503 and queues nothing, and no repository can be connected. The worker does not look at the variables
itself, so taking them away does not stop deliveries that are queued already. Once a message exists, do
not roll back below UL-330. Before a rollback to such a version **remove the worker first**
(`docker compose rm -sf worker`; `scripts/deploy.sh` would start a stopped one again), since a deploy
replaces the api before it. Then roll back only if
`SELECT count(*) FROM messages WHERE kind = 'GITHUB'` gives 0; otherwise stay on this version and bring
the worker back with `docker compose up -d --no-deps worker`. UL-331 adds nothing an api or a worker with
UL-330 cannot read. A worker with UL-330 (a rollback, or the time of the deploy) leaves the text as it is,
and the first event that the newer worker handles brings it up to date. A pull request without another
event, one merged meanwhile for example, keeps the older text; `pullRequest` is right at every read.

**Reviews, review requests and checks** (UL-323, `pull-request-status.ts`). Three streams without a
common order write one record, so their rules give the same result in any order and when an event is
applied twice, as long as the pull request has a record. Exceptions are named below.

- _Verdicts_ (`pull_request_review`): the last approval or request for changes of each person; of one
  second, the review with the higher id. A comment changes no verdict. A dismissed review is kept as
  dismissed, so its own late `submitted` does not bring it back. One request for changes outweighs
  every approval (`review_state`). It is for display only: on a public repository anybody's approval
  counts, so no automation and no access may be built on it.
- _Checks_ (`check_suite`, `completed`): a result is kept under its own commit, also when that is not
  the head yet, for the head and three more commits; not so for a fork (below). `ci_state` follows from the suites of `head_sha`
  alone and is worked out again with every applied event. The worst suite decides: a failure, then a
  cancelled or unknown result (`NEUTRAL`), then a pass. A suite names its pull requests; those of a
  fork are found by the commit.
- _Requests_ (`pull_request_review_requests`): the list of the newest `pull_request` event, without
  those who have reviewed since. Lists of one second are joined, because asking several people at once
  makes several events; if one of them takes a request back and an older one arrives after it, the
  request shows until the next event. Teams are not stored.

**The notification of a review request** (UL-346, `review-request-notifications.repository.ts`). An
event `review_requested` for a person writes one `review_requested` notification for the member whose
linked account has that numeric id, as the last step of the event's transaction, after every lock of
the handler. It reads the requests as they are after the event, so the order of events does not
matter, and it runs for an event older than the record too. The dedupe key
`review:<pullRequestId>:<headSha>` absorbs redeliveries and retries. The row keeps ids only; who
sees the repository is asked before it is written and at every read. The rules:
[docs/notifications.md](../../docs/notifications.md#review_requested). `notification:new` goes out
after the commit. A worker from before UL-346 would finish such an event without the notification,
hence step 13 of `GITHUB_EVENT_STEPS`.

At most 100 reviewers per pull request and 100 suites per commit are kept, requests for changes and
failures first. A record at the limit may have lost one, so it never says `APPROVED` or `SUCCESS`.

A review or a result of a pull request without a record is dropped (`DONE`): neither event can make
the record, and an event asks nothing from GitHub's REST API. A fork's suite names no pull request, so its
result is dropped too when it comes before the push it is for. Reviews from before the record stay
lost; results do not:

_Results that came earlier_ (UL-1033, `stored-results.ts`). Every applied `pull_request` event also
reads the stored `check_suite` deliveries of the head commit, of the same repository and installation
and in any status, and merges them by the rules above, under the lock of `project_repos`. So a check
that failed before the pull request was opened counts, as does a fork's result from before its push
and those of a commit that was forgotten (beyond the head and three more) and is the head again. The
partial index `github_deliveries_check_suite_commit_idx` finds them. A result that comes for a commit
at its 100 suites reads them too, since its suite may have been cut with a later result.

- The newest 200 deliveries of the commit are read. At that limit, or when a stored result cannot be
  parsed, the commit gets a suite `0` with the conclusion `unread`, and `ci_state` is never `SUCCESS`.
  That suite stays: a later version that can parse the result still shows `NEUTRAL` until the head
  is a new commit.
- Only what is stored counts. The deliveries of a commit are deleted 30 days after the newest of them
  was settled (`retention.sweep`), in one statement or not at all, so an
  old failure is never lost next to a pass that is kept.
  After that a pull request opened on this commit shows no checks, or `SUCCESS` from a suite that
  runs later; a record keeps the results it has. The same for
  a delivery that never reached us, and for one that came through an earlier installation.

`SUCCESS` also says nothing about suites still running. The locks are the same: `project_repos`,
then the pull requests by id. A worker from before UL-323 that handles a push, after a rollback or
while a deploy runs both, moves `head_sha` and leaves `ci_state` as it was, until the pull request's
next event.

### Webhooks locally

Three ways to get deliveries into a local api (`pnpm dev`, port `API_PORT`):

1. **Fixtures** (no GitHub at all): `pnpm --filter @app/api webhook:send <fixture>` signs a stored
   delivery with your `GITHUB_APP_WEBHOOK_SECRET` and posts it
   ([`test/fixtures/github-webhooks`](test/fixtures/github-webhooks/README.md); `--list` names
   them, `--new-delivery` makes a resend a new delivery instead of a redelivery).
2. **smee.io** (live deliveries of your test App): open a channel on https://smee.io, put its URL
   in the App's **Webhook URL**, and forward it:

   ```bash
   npx smee-client --url https://smee.io/<channel> --target http://127.0.0.1:3001/api/github/webhooks
   ```

   smee passes the body and the `X-Hub-Signature-256` header through, so the signature check
   runs as in production. A channel URL is public: anyone who has it sees your deliveries, so use
   it with a test repository only.

3. **`gh webhook forward`** (a repository's own webhook, not the App's): needs admin rights on
   the repository and the `gh-webhook` extension (`gh extension install cli/gh-webhook`):

   ```bash
   gh webhook forward --repo=<you>/<sandbox> --events=pull_request,pull_request_review,check_suite \
     --url=http://127.0.0.1:3001/api/github/webhooks --secret="$GITHUB_APP_WEBHOOK_SECRET"
   ```

   These are repository webhook deliveries: they carry no `installation`, so they check the
   route, not the installation lookups of later handlers. (Not tried in this repository yet.)

GitHub's **Recent Deliveries** on the App's **Advanced** page shows every delivery and can
redeliver it (same `X-GitHub-Delivery`: a duplicate for the api unless it failed).

## Background jobs (BullMQ)

Heavy and delayed work runs in BullMQ 6 jobs (UL-254, STACK §10), outside the request. The api and
the worker are two entry points of one Nest codebase:

- `src/main.ts` starts `AppModule`: HTTP, Socket.IO, Swagger. It only **enqueues**: its queues
  come from `QueueModule.forFeature(name)`, and no processor is a provider there.
- `src/worker.ts` starts `WorkerModule` with `NestFactory.createApplicationContext`: no HTTP port,
  no sockets, its own Redis connections. Every processor is a provider of `WorkerModule` only.
  `@nestjs/bullmq` starts a BullMQ Worker for each `@Processor` provider of the running app, so
  the api never takes a job; `src/worker.module.spec.ts` checks the split.

`pnpm dev` runs the worker next to the api (Turbo task `dev:worker`, its own process and its own
`dist-worker/` build, so the two watchers never delete each other's output). In Docker it is the
`worker` service of the compose profile `realtime`: the api image with `node dist/worker.js`.

**Redis.** Queues live in the database of `REDIS_URL`, under BullMQ's `bull:` prefix
(`core/queue/queue-connection.ts`). The api's connection has the offline queue off, so once it has
connected, `add()` fails at once while Redis is unreachable instead of holding the request. With
the offline queue off, a QUIT to a lost Redis fails too, so on shutdown such a queue drops its
socket instead (`core/queue/queue-shutdown.ts`) and `app.close()` still succeeds. The worker keeps
BullMQ's defaults (offline queue on, `maxRetriesPerRequest: null`): an outage pauses it, and it
resumes after the reconnect. Every job keeps BullMQ's defaults (one attempt) unless its `add()`
says otherwise.

Finished jobs are trimmed by `DEFAULT_JOB_OPTIONS`: at most 1000 completed ones, none older than a
day; at most 1000 failed ones per queue (10 000 for `ai.generate`, whose jobs count their repairs),
none older than 14 days. BullMQ has no timer for this: it applies the limits when the next job of
the same queue finishes with the same status. So on an idle queue (or one where nothing fails any
more) old jobs stay in Redis past those limits until the next completion or failure. A job carries
the limits it was added with: one queued before the deploy of UL-906 trims by age only, and the
first job added after it that fails applies the count to every failed job of its queue.

**No worker running.** A job stays `waiting` in Redis and runs once a worker starts
(`test/integration/queue.int-spec.ts` checks both).

**A new queue:**

1. name it in `core/queue/queue-names.ts` (`<area>.<job>`, never a `:`);
2. enqueue from an api module that imports `QueueModule.forFeature(QUEUES.x)` and injects
   `@InjectQueue(QUEUES.x) queue: Queue`; set the job's attempts, backoff, `jobId` (idempotency),
   `priority` and `delay` in `add()`;
3. write the processor: `@Processor(QUEUES.x)` on a class that extends `QueueProcessor`
   (`core/queue/queue-processor.ts`, it logs failed attempts and Worker errors) and implements
   `process(job, token)`;
4. list the processor in `WorkerModule` providers and add the queue to its `forFeature`.

Worker options such as `concurrency` or a queue-wide `limiter` go in `@Processor(name, options)`.
A processor that must postpone a job without spending an attempt (for example a provider-wide
rate limit kept in Redis) calls `job.moveToDelayed(timestamp, token)` and throws BullMQ's
`DelayedError`. Repeated jobs use `upsertJobScheduler`: BullMQ 6 removed the `repeat` option.
Processors are never sandboxed (forked): a forked processor has no Nest DI.

**Voice access revocation (UL-767, ADR-0010).** Membership removals write
`voice_access_revocations` rows and `voice.access_revoke_requested` outbox rows in the same
transaction as the membership delete (the api never calls LiveKit from membership paths and never
keeps in-process removal retries). Pending rows are deduplicated per `(channel_id, user_id, generation)`
by the partial unique index `WHERE completed_at IS NULL` under `voice_access_states` `FOR UPDATE`
locks: narrower removals followed by wider ones while a row is still pending share it and never hit
`P2002`, whereas a completed row never blocks a fresh revocation after a re-grant without rotate
(old API on stage 1). `Outbox.processedAt` means only "enqueued by the relay"; the worker-only
`VoiceRevocationProcessor` on queue `voice.access` (concurrency 3) calls LiveKit `removeParticipant`
(3 s RPC timeout) and sets `completedAt` only after every required RPC succeeds or answers 404
`not_found` — the `completed_at` write itself runs inside the locked bare transaction under the
same state `FOR UPDATE` lock, so `record` never races a half-written completion. A revocation
of either protocol first removes `v2:<userId>:<generation>` with no lock held and removes legacy bare identity only when
`AccessService.canReadChannelFacts` is `false` on facts read while it holds the state `FOR UPDATE`
(its only lock, so message sends never wait for LiveKit); after a successful bare RPC it holds the lock until the DB clock passes `cutoff + 0.1` s (`pg_sleep`)
before writing `completed_at` and releasing locks, so old tokens (`nbf < cutoff`) are revoked while
every token signed after lock release (`nbf >= cutoff`) is not — a re-added user's permitted bare
call (including after rollback to `legacy`) is never disconnected or left with a revoked token.
v1 skip-or-remove is likewise decided **only** on `canReadChannelFacts` under that lock, never on an external `assertCanRead`
that could go stale before lock acquisition. An ended
session ends its call the same way (UL-1098): `session_id` names the session a generation was signed for,
`VoiceRevocationService.recordSessions` (all sessions: `recordAllSessions`) is the last step of the
transaction that ends sessions, after the lock on the user's row, and in `legacy` the worker reads the
generation of the connected participant from its attribute and looks again every 15 s, later every 60 s,
until the ended session's tokens have expired (`VoiceWatch`: 11 minutes with the same participant, 12 hours
at most). While voice is off (empty `LIVEKIT_*`) nothing is
recorded or executed, open rows wait, and generations still rotate. Because locks serialize only lock-aware writers,
rollout and code rollback must **never run a UL-767 voice worker while pre-UL-767 api replicas are
live**: migrate → all UL-767 api in `legacy` while old workers leave voice outbox rows pending in
Postgres → terminate all pre-UL-767 api pods → start new UL-767 workers in `legacy` → LiveKit pause (always) → 0 open revocations → switch `generation` on all api and workers. Rollback on UL-767 code flips only `VOICE_ACCESS_PROTOCOL`
to `legacy` on api and worker; a removal after that still ends a running v2 call. A pre-UL-767 code
rollback removes new workers and stops LiveKit **before** old api runs, and starts LiveKit no sooner than
12 minutes after the last UL-767 api is gone: the old code cannot end v2 calls or run open revocations.
Full runbook: `docs/prod-compose.md` ("Voice (LiveKit)"); its rules: ADR-0010 §8. Normal jobs have 5
attempts with exponential backoff (2 s base); a Job Scheduler (`voice-access-revocation-recovery`,
every 30 s, re-registered every 5 min) recovers `failed`, completed-but-unacknowledged and `unknown`
jobs older than 60 s from Postgres without a terminal repair cap, so app Redis loss (BullMQ jobs and
scheduler entries) is healed from Postgres. Losing LiveKit's own separate, non-persistent Redis (its
token revocation list) is not healed from Postgres: old-token refusal after such a loss is bounded
by the 10-minute token TTL. See `docs/prod-compose.md` ("Voice (LiveKit)") for the `legacy` →
`generation` rollout and rollback order.

**Realtime events from a job (UL-259).** The worker has no sockets, but a processor injects
`RealtimePublisher` as an api service does: `publish(userRoom(id), event, payload)` or
`publishToChannel(channelId, event, payload)` (`publishToPeople` leaves out support sessions). In the
worker it publishes the event to the Redis
channel `rt:relay`; every api replica subscribes to it, parses the message (a personal
`user:`/`session:` room or a channel id, an event of `SERVER_TO_CLIENT_EVENT_SCHEMAS` in
`@app/contracts`, a payload of that event's schema) and emits it to its own sockets only
(`server.local`), so each client gets it once. A channel event is resolved to the readers'
sessions on each replica. Delivery is at most once, like every realtime event: a replica that is
restarting misses it, and the client heals the gap.

**The AI provider's limits (UL-539).** `modules/ai/provider-gate.ts` counts every model call in
Redis against `ai.shared_limits` (per minute and per UTC day; background jobs get a share of
both). Over a limit, or after the provider's 429, an `ai.generate` request stays `QUEUED` with a
queue position and its job moves to the delayed set without spending an attempt. A spent day makes
a new interactive `POST /ai/requests` answer 429 `ai.quota_exhausted`. Keys are `ai:gate:<key>:*`.
The embedding key `embed:shared` (UL-387) has limits of its own, from `AI_SHARED_EMBED_RPM` and
`AI_SHARED_EMBED_TPD`, and its day window counts tokens: a call reserves an estimate, which the
provider's usage then corrects. So the fifth of the day kept for people is a reserve by estimate: a
background call that costs more than its estimate can take some of it, and after that background
calls are refused until the next UTC day.
A handler must let `ProviderGateBusyError` through, and the whole job runs again after it, so a
handler that makes several model calls must keep what it already has.

**A long pause, turns and the release (UL-848).** A 429 whose `Retry-After` is over 5 minutes counts as
a spent day: besides the pause itself the gate notes the key as used up until midnight UTC
(`ai:gate:<key>:out:<day>`). Until then a new interactive request is refused with 429
`ai.quota_exhausted`, one that already waits ends with `ai.queue_timeout` after its 10 minutes, and
user actions, background jobs and index jobs sleep on, in steps of at most 10 minutes.

- **Turns.** Requests refused for the minute do not all wake when the next one opens: each wakes in the
  window its place in the line gives it (with 20 a minute the 25th wakes one window after the 5th), a
  little after the one before it. The place is a guess of when to ask; the gate still decides. A
  request at its first start that finds more waiting ahead than there are calls left joins the line,
  once. Standup summaries and index jobs keep the plain wake-up with jitter.
- **Release.** When the provider's pause was a mistake, a platform admin in Admin Mode sends
  `POST /admin/ai/gate/release` with `{ key, reason }`, `key` being `chat:shared` or `embed:shared`. It
  ends the pause and the spent day the provider named and wakes the jobs that sleep for that key: a
  request notes in its job which gate it waits for. The counters stay: a day we spent ourselves is
  opened by a higher limit only. In a real outage the jobs ask again and the first 429 pauses the key
  once more. The journal has the request before Redis is touched, and then what came of it
  (`docs/platform-admin.md`).
- **Limits.** Raising anything in `ai.shared_limits` wakes the jobs that wait for the chat key at once;
  lowering wakes nobody. It does not end a pause of the provider. Limits that come from the
  environment (`SETTING_AI__SHARED_LIMITS`, `AI_SHARED_EMBED_*`) need a restart; a job asleep for
  a day then asks at its next step, within 10 minutes. Only a request that waits for the embeddings
  (a question) sleeps until the day or the pause ends or its own 10-minute limit is over, when it ends
  with `ai.queue_timeout`, unless the key is released.
- **Cancels.** A cancelled request leaves its place to those behind it: 10 seconds later, once for all
  cancels of that time in one api process, the waiting requests wake and get new places. Not during a
  pause or on a spent day, when places decide nothing.
- **No lost wake-up.** All three add 1 to `ai:gate:<key>:epoch` before they look for sleeping
  jobs. A job reads it before it asks the gate and again once it sleeps, and wakes itself when it
  changed: use `sleepAtGate` for any new job that waits for the gate.

**Token budgets and the ceiling of a prompt (UL-386).** `ai.token_budgets` limits the tokens of one
user (300,000) and of one workspace (3,000,000) per UTC day; `null` is no limit, and the variable
`SETTING_AI__TOKEN_BUDGETS` (JSON) locks both. A new `POST /ai/requests` reserves one full prompt and
one full answer of its kind (13,000 tokens for `TASKS`, 10,000 for the others) in both counters in one
Redis step, before anything is stored; without room it answers 429 `ai.token_budget_exhausted` or
`ai.workspace_token_budget_exhausted` with `resetAt`, without Redis 503. When the request ends, its
reservation (`ai:budget:r:<request id>`) is replaced with the tokens of its row, in the day it was made
in, by whoever ended it from `QUEUED` and otherwise by its run. A request that never reached a model
costs nothing; one whose cost nobody told us (no `usage`, our time limit, a cancel during the call)
costs at least the reservation; should Redis not take that note, the row itself counts a whole
reservation as `tokens_in`. One that nobody settles (a crash, a worker without UL-386) stays
charged until its day ends. The embedding of a question is not in these budgets, only in
`AI_SHARED_EMBED_TPD`. `ai-context-budget.ts` holds the
ceilings of one call: `AiProvider` sends no prompt over 7,000 tokens (three characters each, all of it
counted) and asks for at most 6,000 of output. A handler chooses with `fitRendered` what fits, by the
size of the text as it is sent.

**The daily number of requests (UL-1074).** `ai.user_limits` limits how many requests one user (50) and
one workspace (500) may ask per UTC day; 0 lets nobody ask, and `SETTING_AI__USER_LIMITS` (JSON) locks
both. The Redis step that reserves the tokens counts the request too, in `ai:requests:*`, so a refusal
by one limit leaves nothing counted in the other. Over it `POST /ai/requests` answers 429
`ai.daily_requests_exhausted` or `ai.workspace_daily_requests_exhausted` with the same `resetAt`. Every
request that was stored counts, in the day it was asked, also one that was cancelled or failed. A
repeat of a `clientRequestId` whose request is still stored (30 days after its end), and a request that was refused or could not be stored, do not. It counts
requests, not calls: a second attempt or another model of the chain is one more call to the provider.

**The model chain (UL-548).** Handlers call `AiModelChain.chat`, not `AiProvider`. It asks the
`ai_models` that are switched on, free and able to return structured output, by `priority`, at most
3 in one run: a job that runs again counts anew, and may reach models the first run did not.
`AiRequest.model` is the one that answered, the tokens are those of all tries, also of a run that
went back to the queue. With no such model, or when `OPENAI_BASE_URL` is not OpenRouter's, whose
catalog `ai_models` holds, the call goes to `AI_CHAT_MODEL` alone and nothing below applies. What a
failure does:

| Failure                                                                                          | What happens                                            |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| 429 that names the model's own provider (`error.metadata.provider_name`, `provider_code`, `raw`) | its breaker opens at once; next model in the same job   |
| any other 429, or no free slot                                                                   | our key's limit: the job waits, no other model is asked |
| 5xx, 408, a lost connection                                                                      | counted by the breaker; next model                      |
| 404, or a 400 that says this id "is not a valid model ID": no such model, or nobody runs it      | out for 6 h (the catalog sync's interval); next model   |
| 403 of the model's own moderation (`provider_name` with `reasons` or a policy `error_type`)      | next model; the breaker hears nothing                   |
| our own timeout, the body included                                                               | counted; the job's second attempt is left               |
| an answer that is empty or not the JSON asked for                                                | one more try on the next model, then final              |
| any other 400 or 403, 401, 402, `insufficient_quota`, a truncated answer, a cancel, lost access  | the call fails; no other model                          |

The breaker of a model (`ai:breaker:<provider>:<model id>:*` in Redis, shared by all workers) opens
after `ai.breaker.failureThreshold` failures within 5 minutes, for `cooldownSeconds`, or for the
`Retry-After` of an upstream 429. Then one job may try the model: a success closes the breaker, a
failure opens it for twice as long. No time passes 15 minutes, or 30 after an upstream 429, the first
one and a longer `Retry-After` included; only a longer `cooldownSeconds` does. A call that began
before the breaker opened changes nothing in it when it ends. When every model is held back, the
first open one is tried anyway (one that answered 404 only when all did). One that another job is
trying is never asked: when no other is left, the job waits.

When the breaker cannot be read, the models are asked in order. This helps only while the gate still
answers: it uses the same `REDIS_URL` and is asked before every run, so without Redis no model is
called at all.

A failure counts the same wherever it comes: in the status, in the body of a 200 (`error`, or
`finish_reason: "error"`, where a 429 is always the upstream's), or as a body that breaks off. What a
body that broke off cost is not known, so the request keeps at least its reservation. A bad answer is
final after its second try, because another attempt would pay for the same one again.

The live answers of 2027-01-01 gave the 400 and the 404. The moderation 403 and the error inside a 200
are read as OpenRouter documents them. A moderation refusal never opens a breaker: one person's text
would take the model away from everybody. When it is all that the models answered, the request ends.

When upstream 429s are all a job got, it waits for the first breaker to end as it does for our key's
limit: until 30 minutes after the request was made (10 for an interactive one), then it fails
without a second attempt. Each call may take 180 s, or what the run has left less 10 s (what the
handler did before counts), so that a model that hangs is counted and the job keeps its second
attempt. No further model is asked when less than 60 s of the run are left, or when the gate has no
slot after a failure of another kind: that failure then ends the call. A pause of our key makes the
job wait after such a failure too, except after a bad answer.

While such a wait lasts, `etaMs` of a waiting request is at least the time until the first model may be
tried (`AiModelRest`, also for a request whose turn has not come) and until its own job wakes, which no
recovery of a model brings forward. Without Redis there is no such addition. An interactive request is
never told more than is left of its 10 minutes in the queue, whatever it waits for: it ends
`ai.queue_timeout` then.

The own provider of a workspace gets one call and never falls back ("Own AI provider of a workspace").

**The AI search index (UL-387).** An `ai.index` job cuts the messages of a public or private channel
into windows of up to 20, 10 apart by `seq`, and embeds their text. A window gives one row of
`ai_chunks`, or several when its text is over 4000 characters: `(window_seq, part)` names a row, and a
reader of the index must expect every part. A row whose `content_hash` is stored is not sent again, so
a retry or a second run only does what is missing, the texts the provider refused included.

**A change of the model or its endpoint.** `ai_chunks.model` holds `AI_EMBED_MODEL` and a short hash of
`EMBED_BASE_URL` (`storedModelName`), as another endpoint may give other vectors under the same name.
The content hash covers it, and a search must filter by it (`AiEmbedder.model`, also in the result of
`embed`). So after a change of either variable a run sends the whole channel again, and a job that was
under way starts from the beginning. That is paid for also when the new address leads to the same
model. A provider that changes the vectors behind the same address and name cannot be noticed here:
raise `AI_CHUNK_TEXT_VERSION` then, and the next run for a channel sends all of it again.

Stop the workers with the old settings before the run. One that still works can write its vector over
a new one, also after the new job ended `DONE`, and nothing in the database tells which of the two is
the newer. The search leaves such a row out. If they did overlap, run the command once more after the
old worker has stopped: only those windows are sent again.

- **What leaves the server.** Before each call, after the wait for a slot, the job asks the switch
  `ai.enabled` (`aiSwitchState`) and then reads the messages of the batch again. What goes out is what
  this last read saw: a text it finds edited or deleted is not sent, and the batch is built again. A
  change that is committed after the read can no longer stop that one call. Between the read and the
  call the job waits for nothing: it asks the switch once more from memory (`aiSwitchNow`).
- **Forwarded text.** Direct and group conversations never go to the provider, and neither does their
  text that somebody forwarded to a channel: only the forwarder's note is indexed. The type of the
  channel the text first came from decides, whoever still reads it, in every job that builds a window.
  Text from a public or private channel of the workspace is indexed with the note. A copy is a message
  of its own, so an edited or deleted original changes nothing. A source channel that is gone counts as
  closed, but rows that are already stored do not follow by themselves: the text leaves the index when
  the copy or a message in the same windows is edited or deleted, or with the next run for the
  channel. The product has no way to delete a channel or to turn it into a conversation today; what
  adds one must take care of these rows.
- **The switch.** A worker that has seen AI switched off makes no further call: the job ends
  `DISABLED`, and what earlier calls sent stays sent. It learns of the change through Redis, normally
  within 2 s; if that notice is lost, it can go on sending for up to 60 s, as long as its copy of the
  settings counts (ADR-0007). When the copy is older and cannot be read again, nothing more is sent,
  and the job waits in the delayed set without spending an attempt. Without the `EMBED_*` variables
  nothing is ever sent.
- **What is stored.** The model runs outside any transaction. Before a write the windows are read
  again under a lock on the channel, a vector whose text has changed is dropped, and the new text is
  sent. A place whose text changes at each of 3 tries is left out (`unsettled`).
- **Limits.** Calls go through `AiEmbedder` and the gate key `embed:shared`, whose day window counts
  tokens (`AI_SHARED_EMBED_TPD`); a job that finds the gate closed moves to the delayed set.
- **Refusals.** A text the provider refuses (400, 413, 422) or answers with an unusable vector is left
  out (`refused`) and logged with its channel or thread as `<window seq>:<part>`, and the rest of the
  channel is indexed. Every run of the command sends such texts again, and those calls count against the
  day's tokens too.

**Then the threads (UL-1089).** After the windows the same job builds every block of every thread of the
channel (see "Threads" below), in the order of the roots, 200 replies at a time. All of the above holds for
them. A thread is a call of its own, or several for a long one, so a channel with many short threads takes
more calls than its text needs, not more tokens. The job's data names the root and the replies done, so a
job that was paused, delayed or retried goes on there. A reply that comes, or changes, behind that place has
a job of its own (`ai.index.thread`).

How the job ends, with `threads` for the threads the whole job has done and `windows` for the windows and
blocks its last run read:

- `DONE`: every message up to `upToSeq` (in the log line and the result), and every reply a thread had
  when the job came to it, was checked and is in the index, made by the current model. `upToSeq` is no
  upper bound of what was sent or stored: a message that comes while the last window is being read may
  be in it already. `DONE` does not promise that the windows of a message that was edited or deleted
  behind the job's place are built again yet: the old text is out of the index at once, and a job of
  their own builds them (UL-389, below). A long message is cut: with its note and forwarded text it gets
  2000 UTF-16 units, the `…` at the cut included (`AI_CHUNK_MESSAGE_CHARS`), and the rest is not in the
  index. A channel without any text ends so too, with an empty index.
- `PARTIAL`: some chunks were left out, or a worker that still ran with another model wrote rows
  meanwhile. Run the command again; after a change of the model, once the old worker has stopped.
- failed, without a retry: some chunks were refused and the index has none of this channel made by the
  current model (rows of another model do not count), or 20 were refused on one page of 50 windows or
  about 50 blocks of threads. Look at the worker's log first: `no usable vector for the chunks …` names
  the chunks and the reason, a status or what was wrong with the answer. The same reason for every chunk
  points to the model name or the provider, but 20 texts of one page can also be at fault themselves.
- `SKIPPED`: the channel was deleted, or is not one that is indexed.

Direct and group conversations are not indexed. A whole channel is indexed from the server CLI
([docs/platform-admin.md](../../docs/platform-admin.md#index-a-channel-for-the-ai-search)). A new
source is a handler in `AI_INDEX_JOBS`; its jobs carry ids only, and every one names a priority.

**A deleted or edited message leaves the index at once (UL-389).** The transaction that deletes a
message, or changes its text, also deletes the `ai_chunks` rows that name it. From its commit on no row
holds the old text, whatever the worker, the switch or the provider do. An edit that leaves the plain
text as it was keeps its rows. Both also write `ai.index.windows`, whose job builds the one or two
windows around the message again at the priority `BACKGROUND`, with the same rules as above. It
answers for these windows only: a text the provider refused ends it `PARTIAL`, never as a failure
because the rest of the channel is not indexed.

**New messages and edits share a job (UL-388).** A new message writes the same event, in its own
transaction. The job runs 30 s after the first change of a block of ten `seq`, whose messages are all
in the same windows, and BullMQ's deduplication keeps it the only one of the block: a change while it
waits, is retried or is held back by the gate adds nothing, as it reads the texts when it runs; a
change while it runs gives one more job after it. So ten edits in a row cost one call, and a text that
ends as it was costs none. A failed attempt is repeated for about an hour (8 attempts, 30 s and
doubling), and so is one that met a text changing at every try (`unsettled`); a later change of the
block waits for that attempt, up to 32 minutes. One person makes at most 30 edits a minute and 300 an
hour (`message.edit`), replies included.

These changes are not indexed until another change in the block or `ai reindex-channel`: those of a
job that failed for good (an outage of over an hour, a refused key, a spent quota, more than 3
crashes, a text still changing at the 8th attempt) or ended `DISABLED`, and a new name of a person or
a channel, which writes no event. The edit limit does not bound the bill, `AI_SHARED_EMBED_TPD` does:
one busy person can use up the day's share of the indexing, and what is left waits for the next UTC
day.

The price: until that job has run, the other messages of those windows (up to 19 in each) are not
found by the search, except through a neighbouring window. That takes half a minute, or up to a
day when the provider's quota is spent. When AI is off as the job runs, or the job fails for good, they
stay out until another change nearby or `ai reindex-channel`. The job also runs in a channel nobody
indexed yet and embeds only those windows. Names of people and channels in `content` can be old, so a
search must show the text of the live messages, never `content`.

**Threads (UL-390).** A thread is a source of its own: rows of the type `THREAD` with the root's id as
`source_id`. Its replies are cut into blocks of 20 by `thread_seq` (`window_seq` is the first: 1, 21,
41…), so a thread of up to 20 replies is one row, or several parts when its text is long. A deleted reply
keeps its number, so no reply ever moves to another block. The first 10 blocks also hold the root: up to
1500 characters of it in the first part, 300 in the others. `message_ids` names every message whose text
is in the row, the root included, so a change of the root takes these rows out in its transaction as
well. The root stays in its channel window too.

A new, edited or deleted reply, and a change of a root that has had replies, writes `ai.index.thread`.
The first 200 replies share one job, which builds the 10 blocks that hold the root; every later block has
a job of its own. So no job reads more than 200 replies, however long the thread is, and it embeds only the
blocks whose text changed. Everything said above of `ai.index.windows` holds here: the delay, the retries,
the last read before a call, the rule for forwarded text (`readIndexedMessages`), a write under the lock of
the channel. Only what people wrote is in a thread: no standup post or answer, no message about a pull
request. A thread without a live reply of a person has no row. Threads of direct and group conversations
write no event, and the job skips them.

A change builds only these blocks. A thread that is not in the index (older than UL-390, made by another
model, or left out by a job that failed or found AI off) comes back whole with `ai reindex-channel`, which
builds all of its blocks (UL-1089). Rows with an old text do not come of this: the change that made it old
has removed them.

**Tasks (UL-391).** A task is one row of the type `TASK`: `source_id` is its id, `project_id` its project
and `channel_id` null, also for a task made from a message, so only members of the project find it (a
workspace admin outside the project does not). The text is `KEY-12 · title · column`, `Blocked: <reason>`
when set, and the description. The key is found by the text branch of the search. A new task, a change of
its title, description or blocked reason, and another column (by the card, the board or a pull request)
write `ai.index.task` in the same transaction; a move inside a column, the assignee, priority and deadline
write nothing. The delay, the retries, the last read before a call and the write under a lock (here on the
task row) are those of `ai.index.windows`; the job id is `ai-task:<task id>`. A renamed column is not
indexed again until the task changes, or with `ai reindex-project`. There is no task deletion: a task goes only with its project, whose
rows go with it (`ON DELETE CASCADE`); whoever adds a deletion removes the row in its transaction. Tasks
from before UL-391 are not in the index until they change, or with `ai reindex-project`.

A question finds a task through the search and reads it again by id (`AiTaskSources`), filtered by the
projects its author may read now; its citation opens the task.

**Decisions (UL-392).** A decision is a row of the type `DECISION`, or a few parts when it is long:
`source_id` is its id, `project_id` its project and `channel_id` null, whatever channel its source message
or thread was in, so members of the project find it and a workspace admin outside it does not. Its text
goes to the providers as content of the project, also after that message is deleted or when it was in a
private channel: the decision log keeps it. Nothing of the source itself is in the index. The text is `Decision · title · status`, the body and why it replaces
an earlier one. A new decision writes `ai.index.decision`, a replacement writes it for both, as the status
of the old one changed; there is no edit and no deletion. The write holds the decision row.

**Standup answers (UL-392).** An answer is one row of the type `STANDUP_ANSWER`: `source_id` is the
answer's id, `channel_id` the channel its reply is in, `message_ids` that reply, so readers of the channel
find it and its deletion takes the row out in the same transaction. The text is `Standup <date> · author`
and the text of the reply, as an edit in the thread left it; a text too long for a row loses its middle. A
standup post or answer is in no window and no thread block, so an answer is in the index once. A sent,
resent or in-thread edited answer writes `ai.index.standup_answer`; a resent or edited one also takes the
old row out at once. The write holds the channel row. Delay, retries and the last read before a call are
those of `ai.index.windows`; the job ids are `ai-decision:<id>` and `ai-standup:<reply id>`.

A question finds them through the search and reads them again by id: a decision by `AiDecisionSources`,
filtered by the projects its author may read now, an answer as the message that shows it, by the channels
they may read now. An answer is cited as `STANDUP_ANSWER` with the id of that message.

**A whole project (UL-1093).** `ai reindex-project <project id>` writes `ai.index.project`: one job at the
priority `BULK` for the project's tasks, then its decisions, then the answers of its standup, each kind 50
at a time in the order of the ids. Every source goes through `SourceIndexer` with the `IndexSource` of its
ordinary job: one `read`, hash compare, last read before the call, write under the same lock, one source
per transaction. So a second run makes no call, except for texts the provider refused, which every run sends
again; a change beside the walk never gives way to an older text,
and no new lock order comes in. A call holds one source only. The job's data keeps the kind and the last id
done and it gives its slot back about every 20 seconds, so it goes on there after a pause, a wait, a crash
or a retry (10 attempts); what is new or changes behind that place has a job of its own. At the end rows
whose task, decision or answer is gone are deleted. Outcomes, refusals (counted over 50 sources) and the
rule for another model are those of a channel; the result and the log line carry `tasks`, `decisions` and
`answers`. `ai reindex-channel` still reads no answer.

A next source (a pull request) is an `IndexSource` in `ai-chunk.repository.ts`: the row its changes lock
first, and one `read` that gives its scope and chunks. `SourceIndexer` and `writeSource` do the rest.

All of this needs every api and every worker to run a version with UL-389, so set the `EMBED_*`
variables only then. An older api accepts an edit or a deletion and leaves the old text in `ai_chunks`,
without an event; an older worker can take a `reindex-windows` job from the shared queue and drop it, or
(before UL-388) end it `PARTIAL` while a text is still changing; one from before UL-390 fails a
`reindex-thread` job, one from before UL-391 a `reindex-task` job, one from before UL-392 a
`reindex-decision` or `reindex-standup-answer` job, and one from before UL-1089 ends a `reindex-channel`
job without the threads, and one from before UL-1093 fails a `reindex-project` job. An api from before UL-392 writes no event for a decision or an answer, and leaves
the old row of an answer that is sent again through the form. A later start of the newer version repairs neither. After a
rollback, or a deploy that mixed the versions while something was indexed, run `ai reindex-channel` for
every indexed channel and `ai reindex-project` for every project once only the newer version runs: the first
checks every window and every block of a thread, the second every task, decision and standup answer
([docs/platform-admin.md](../../docs/platform-admin.md#after-a-rollback-to-a-version-without-ul-389)).

**AI requests whose job is lost (UL-847).** Every minute `ai.request_sweep` looks at the open
`ai_requests` older than 2 minutes. The state of the `ai.generate` job in Redis decides, not the
age: a waiting, active or delayed job is alive, so a request held back by the provider's limits is
not touched. A `QUEUED` row whose job is failed, completed or gone gets its job back; one that
fails again after two repairs (counted in the job's `progress`) ends `ai.generation_failed`. The count
goes with the job: it starts again if 10 000 later failures push the job out within a minute. A
`RUNNING` row past the longest run (`AI_GENERATION_TIMEOUT_MS` plus 2 minutes) without a live job
ends `ai.generation_failed` and never runs again. A Redis error stops the rest of the tick; what the
tick has already changed stays, and the next tick goes on.

**Old service rows (UL-910).** Every hour `retention.sweep` deletes old notifications, ended sessions,
finished AI requests, settled GitHub deliveries and relayed outbox events (UL-901); what is kept how
long, and which rows stay, is in
[docs/architecture.md](../../docs/architecture.md#what-is-deleted-and-when). One statement picks at most
1000 rows, adds the other check results of the commits among them, and skips locked rows (with a locked
check result, its whole commit), with 100 ms between two, and a run picks at most 50 000 rows of a
table (of deliveries it deletes these and the rest of their commits): a table that is already large is emptied over several hours or days. A table that fails does not
stop the others; the job then fails, and the next hour is its retry. Rows are counted in
`retention_deleted_total{table}`.

**Searching `ai_chunks` for a user (UL-393).** `modules/ai/retrieval` holds the only query that reads
the index for a person. The access rule is in its `WHERE`: a chunk of a channel needs that channel in
`listReadableChannelIds`, and a project (`listContentReadableProjectIds`) opens only a chunk without a
channel. The lists are read after the question is embedded and never kept. A hit is a pointer (ids and
a distance), never text: read the live rows, as a message may be edited or deleted after the query.
The query is hybrid (UL-394): the 30 nearest vectors and the 30 best matches of the question's words
(any of them; the generated column `search_tsv`, configuration `russian`), fused by reciprocal rank
(`AI_RRF_K`). The first `AI_LEADING_HITS` of either branch lead the fused list. A word weighs the more,
the fewer of the matching chunks hold it, counted only over chunks the reader may read; a question gives
at most `AI_TEXT_MAX_WORDS` words, those with a digit first, then the longest. Both branches get the same
access filter, a value built once, and the fusion never reads the table again. A hit of the text branch
alone has `distance: null`. Direct and group conversations, text forwarded from them and messages about
pull requests are in neither branch because the indexer never writes them (`isIndexed` for the channel,
`readIndexedMessages` for the messages); the search itself has no rule for them.
`search` asks its required `confirmSend` once the embedder has a slot, right before the question goes
out: a handler passes its `confirmAccess`. Texts read through `AiMessageSources` come with a check of
access; a handler that reads the rows of its hits in another way calls
`AiRetrievalService.confirmReadable` right before it sends the prompt.

**The time limit of that search (UL-1082).** Both branches are one statement, run in a transaction with
`SET LOCAL statement_timeout` (`AI_SEARCH_TIMEOUT_MS`, 5 s). A search that is cut off sends nothing to
a model: the request ends `ai.generation_failed` without a second attempt of its job, and its author
asks again. The worst case measured over 50,000 readable chunks is 3.2 s: chunks of ~3,700 characters,
four long questions at once, GitHub runner, not the server; the time grows with the rows that match
(`pnpm --filter @app/api ai-search:measure`, after `pnpm db:seed`).

**The AI assistant's handlers (UL-409).** Handlers live in `modules/ai/handlers`, at most one per
`AiKind`, and are registered in `AI_HANDLERS`. So far `TASKS`, `QA` and `CATCHUP` have one: a request of any
other kind is accepted and ends `ai.generation_failed`. A handler reads through `AiSourcesRepository`, never writes, and treats
the model's answer as untrusted: ids are checked against what the prompt offered. `TASKS` turns one
thread of a project channel (its root and the newest of its last 100 replies that fit) into at most
10 task drafts; the user creates the tasks through the ordinary task API. A request about a
thread whose root was deleted ends `ai.source_gone`, not retried, for an author who still reads the
channel, and `ai.generation_failed` for any other (a `QA` about a thread too). As in the index, text
forwarded from a direct or group conversation and messages about pull requests (also the first one of
the thread) are not sent, nor is a message with no text left; when nothing else is left, no model is asked and the answer has no tasks.
Citations are stored
without text (`storedCitation`); `AiCitationAccess` fills them for the reader on every read (see
"A stored answer is checked on every read" below). An author who can no longer read the scope gets the request with `result: null`, and so does one who
can no longer read a channel (or project) that any source of the prompt came from, cited or not: a
handler names them in `readScope`, stored beside the answer in `result` (`ai-stored-answer.ts`) and
never sent. An answer without it is shown only for the scope of one channel. A handler passes
`confirmAccess` to `AiModelChain.chat` as `beforeSend` (it also stops a run whose request has ended
meanwhile, UL-847), wraps its queries in `untilAborted`, and throws
`AiAfterAnswerError` for a failure after the model answered, so that the tokens are counted. It
passes on all the chain returned about the cost, `unmetered` included (`AiTokens`).

**A stored answer is checked on every read (UL-399).** `AiRequestsService.view` reads the cited
sources first and the reader's rights last, so a right lost in between hides what was read; the other
way round, a text written after the loss could be shown. The rights are one list of readable channels
and one of projects whose content is readable, both of the request's workspace, for `readScope` and
the citations alike: the number of queries does not grow with the citations. A `MESSAGE` and a
`STANDUP_ANSWER` (its id is the message's) need the channel, a `TASK` and a `DECISION` the project's
content. A tombstone, or a row that is gone, is `DELETED`; a source of an unreadable place, or of
another workspace, is `NO_ACCESS`. Both carry the number and the type only, no `sourceId`. A new source
type needs an entry in `AiCitationAccess.load`; without one it stays `NO_ACCESS`. The text of the answer
stays when a cited message is deleted, although it may repeat it.

**Sources and citations (UL-946).** `modules/ai/sources` is what handlers share; it knows nothing of
what they ask. `numberSources` turns sources into `<source id="n">` lines, as JSON without a single
`<`, so no text or name can close its tag or add a source; the handler's system prompt says that they
are data. `checkedCitations` takes the numbers the model named and keeps only those of that same
prompt, each once. `AiMessageSources` reads messages by id for a person: live rows of the public and
private channels they can read now, never a conversation, a message about a pull request, or a text
forwarded from a conversation, another workspace or an unknown place (the note stays). Call it in
`beforeSend`, then `confirmAccess`, and pass `messages` to `AiModelChain.chat` as a function over the
result: what was read last is what goes out, for the next model of the chain too. `numberSources` does
not look at where a text came from: a handler with its own query, as `TASKS`, applies the rule itself.
Its `limits` count the finished lines, and `clipData` cuts one text by the length it has in them.
`cleanAnswerText` is for an answer shown as Markdown: links become their labels (a plain path inside
the app stays a link), images their alternative texts, an address goes unless a source holds it, and
so do the markers of numbers that are no source. Code spans and closed fenced blocks at the start of
a line stay as they are and hold no markers. So does a fenced block inside a list or a quote, or an
indented one (UL-398): the renderer's parser finds it, and the cleaned text is parsed again, to see
that it is still a block and nothing leads elsewhere; else it is cleaned as text, as an indented code
block is. The parser blocks the worker while it reads, so it is given the first 5 000 characters of an
answer only: a block in that part is kept by the same rule, one after it is cleaned as text. So is every
such block of a deeply nested answer. A client that draws the markers must leave code alone too.

**Questions (`QA`, UL-397).** The question is embedded, the search gives the best windows of
messages, and at most 120 messages go to the model, the best first, cut to 2 000 characters each:
the whole prompt stays under 20 000 characters, and the sources take what the rules and the question
leave (`qa.prompt.ts`). Each of the six leading hits first gets an equal share of that room, its
messages with the rarest words of the question first; only its first message may be longer than the
share. The messages are read right before each model is asked. A message found by a window and by its
thread is one source. A `THREAD` is searched as its whole channel, the chunks of its threads included.
Between that read and the send `confirmReadable` asks for every source of the prompt again. An
embedding provider that is down (5xx, 408, no answer) costs an attempt, and the job tries once more; one
that asks to slow down puts the request back into the queue; anything else it refuses, or a worker without
the `EMBED_*` variables, ends `ai.generation_failed`. The search query has no time limit of its own in the worker: a slow one ends with the run (`AI_GENERATION_TIMEOUT_MS`,
`ai.provider_timeout`), and Postgres still finishes the statement.

**What was missed in a channel (`CATCHUP`, UL-405).** The scope is one public or private channel; a direct
or group conversation answers 400, as the index leaves them out too. The request may carry `afterSeq`, the
position the channel was opened with: the reader's own pointer moves on as soon as the messages are on
screen. Without it the pointer counts, as it is at `POST`. Either is stored in `ai_requests.params`
(`ai-request-params.ts`) and comes back as `afterSeq`; it opens nothing, as access is to the whole channel.
The newest messages after it go to the model, at most 200, cut to 2 000 characters each, as many as fit under the
ceiling of a prompt; not the replies in threads (only their number), files or reactions. The server writes the list itself:
a point keeps the sources that were in the prompt, one without any is dropped, and links, addresses and
markers of the model are removed from its text. `result.catchup` says how many messages were missed and how many
of them the summary covers. The reader's own messages are not missed, as in the unread badge: they count in
neither number and go along only as context, marked `byReader`, in the room the others leave; a point that
stands on them alone is dropped. A deleted message is not missed either, though the badge counts its position.
With nothing missed to read no model is asked, and the reserved tokens go back.
A row without a position (stored by an api from before UL-405, which drops the field) ends
`ai.generation_failed`, as every `CATCHUP` does on a worker from before it: asking again helps once the
deploy is over.

**The summary of a standup day (UL-407).** One for all who read the day's thread, so it is not an
`ai_requests` row: `standup_summaries` has one row per day at most. `POST …/standup/runs/:localDate/summary`
stores it `PENDING` and adds a job to `standup.summarize`; `StandupSummarizeProcessor` sends the live
answers of that day to the model chain and stores three lists of points, each with the answers it was
written from.

- **One at a time.** Presses are serialized by the lock on the channel row, and a press while one is
  being made joins it. `run_token` names one start and is the job's id (`sum-<token>`), so a lost job is
  added again by the next press, and a job with another token writes nothing. BullMQ's `deduplication` by
  day is not used: after 15 minutes without a result a new start is allowed, and its job must not be
  dropped for the one that still waits. A start begins its run early enough to end within those 15
  minutes, or ends `ai.queue_timeout`.
- **A deleted or rewritten answer takes the summary with it.** The sections are a copy of what members
  wrote, and a point may join the words of two. So every transaction that changes or deletes the text of
  an answer calls `removeFromStandupSummaries`: today the edit and the delete of `MessagesRepository`
  (the thread routes included) and `StandupAnswersRepository.submit`. Add the call to a new one.
  An answer that changes during the model call is found when the result is stored: the row goes then
  too. And every read compares the versions of the sources, and hides the whole summary when one
  differs, as an api from before UL-407 does not know the table.
- **Lock order:** channel, user, memberships, message, then `standup_summaries`. The worker's store takes
  the channel `FOR SHARE`, as the writer of `ai_chunks` does.
- **Who reads it:** who reads the thread's channel now. Everybody else in the project gets the body of a day
  without a summary, whether there is one or not. Its one way out is `StandupSummaryService.view`.
- **What it costs (UL-1114).** A start counts as one question of the panel, in the same counters: for who
  pressed and for the workspace 10,000 tokens (`ai.token_budgets`) and one request (`ai.user_limits`),
  and one place of `rate_limits.ai_request`, with the codes of `POST /ai/requests`. Once the provider's
  day, or the 80 % of it that background work may use, is spent, a press answers 429
  `ai.quota_exhausted` at once. A press that joins a start costs nothing and is refused by no limit.
  - Presses of one day take turns in Redis (`standup:summary:start`, at most 3 s), so the second of two
    at once finds the row of the first. Without its turn a press goes on: the lock on the channel row
    allows one start, and a start that was not stored under its token gives back all it took. At the last
    free place such a press may get 429 before the first one is stored; the next press joins. No limit is
    asked under that lock: every message of the channel would wait for Redis.
  - The reservation is `sum:<token>`. Its run settles it, also when its row was taken meanwhile; a start
    without a run is settled by whoever ends it. The job `sweep` of the same queue ends the starts whose
    job was lost (every 5 minutes, those older than 15), and so does the next press. After a worker that
    died in a run the reservation stays until the day ends, as for a question.

**When the assistant says it does not know (UL-398).** There is one result for it: the sentence "not
enough information in the data available to you" (`handlers/messages`, the language of the author's
account; without one, Russian for a question with a Cyrillic letter and English otherwise),
`sufficient: false`, no citations. It is stored when the search finds nothing or nothing of it can be
read any more; when every hit is farther than `AI_QA_MAX_DISTANCE` (1, a first value until UL-400) and
holds no word of the question (`isQaCandidate`), and then no model is asked; when the model says the
sources do not answer (its text is dropped); and when its answer names no source of the prompt. So a
question about a closed channel reads like a question about nothing.

**The switch `ai.enabled` (UL-868).** While the platform admin has it off, no text goes to a chat
model. A new `POST /ai/requests` answers 503 `ai.disabled` and stores nothing; a queued request ends
`ai.disabled` when its job next runs (a delayed one wakes at least every 10 minutes to look:
`AI_MAX_SLEEP_MS`; the end of its whole wait is `notBefore` in the job's data). `confirmAccess` reads
the switch right before every call, the next model of the chain included, and the request then ends the same
way, without a retry. A worker whose copy of the settings is older than 60 s (ADR-0007), or was never
read, reads it again at the start of a job; when that fails, it sends nothing and puts the job off by
5 s without spending an attempt. Right before a call it only looks at its copy, so the text never
waits for the settings; a copy that got too old in the middle of a run puts the request back into the
queue the same way, or costs the attempt once tokens were spent. A call stopped at that last check
gives its place in the day's count back; the one in the minute's count ends with the minute. Not
stopped: a call already on its way (its answer is stored), and the sync of the model catalogue,
which sends no user text. A worker of an older version does not know the switch: see
[Switching AI off around a deploy](../../docs/prod-compose.md#switching-ai-off-around-a-deploy).

**Stopping the worker (UL-255).** On SIGTERM (`docker stop`, a release) or SIGINT the worker
takes no new job, waits for the active ones, then closes the queues, Redis and Postgres,
and exits with code 0. The wait is bounded by `WORKER_SHUTDOWN_TIMEOUT_MS` (25 s), kept below the
container's `stop_grace_period` (30 s in compose; Docker's default is 10 s). A job still running at
the deadline is cut off: the process exits with code 1, the job keeps its lock until it expires
(`lockDuration`, 30 s by default), and the next worker finds it stalled and runs it again. A job
can therefore run twice, so **every processor must be idempotent**: a second run of the same job
must change nothing more than the first.

**Outbox (UL-256).** A job that must start because of a change (a file preview, a notification)
is never added with `queue.add()` after the commit: a crash between the two loses it. Instead the
service writes an event inside its transaction, and the worker relays it:

```ts
await this.prisma.$transaction(async (tx) => {
  // …the change, through repositories that take tx…
  await this.outbox.add(tx, 'file.uploaded', { fileId }); // OutboxService
});
```

The event type, its queue, job name and payload schema live in `src/core/outbox/outbox-events.ts`.
The `outbox.relay` job (a job scheduler, every 2 s) moves waiting rows to their queues with
`jobId = outbox.id` and sets `processed_at`, taking rows with `FOR UPDATE SKIP LOCKED` so two
workers never relay the same row. One row gives one job, except on a route with `deduplication`, where
rows of one id share the job that waits (`ai.index.windows`); the job itself can still run twice
(UL-255): the infrastructure does not deduplicate it, so the author of a processor makes its side
effects idempotent, for example by keying them on `job.id` or on a `dedupeKey` in the payload.
Never by the row: `retention.sweep` deletes it 7 days after `processed_at`. A row that still waits is
never deleted, whatever its age.

**Realtime events from a job (UL-259).** The worker has no sockets, but a processor injects
`RealtimePublisher` as an api service does: `publish(userRoom(id), event, payload)` or
`publishToChannel(channelId, event, payload)` (`publishToPeople` leaves out support sessions). In the
worker it publishes the event to the Redis
channel `rt:relay`; every api replica subscribes to it, parses the message (a personal
`user:`/`session:` room or a channel id, an event of `SERVER_TO_CLIENT_EVENT_SCHEMAS` in
`@app/contracts`, a payload of that event's schema) and emits it to its own sockets only
(`server.local`), so each client gets it once. A channel event is resolved to the readers'
sessions on each replica. Delivery is at most once, like every realtime event: a replica that is
restarting misses it, and the client heals the gap.

**Diagnostic queue.** With `QUEUE_DEBUG=true` (always under `NODE_ENV=test`; the compose profile
`realtime` sets it), `POST /api/debug/queue/ping` enqueues a `debug.ping` job and answers 202
`{ jobId, requestedBy }`; the worker logs `Processed debug.ping job <id> from <api> on <worker>`.
While it is off the route answers 404.

```sh
# pnpm dev (host api on API_PORT, default 3001)
curl -X POST http://127.0.0.1:3001/api/debug/queue/ping
# compose profile realtime: the api publishes no port, Traefik does (TRAEFIK_PORT, default 58080)
curl -X POST http://127.0.0.1:58080/api/debug/queue/ping
docker compose --profile realtime logs worker
```

## Own AI provider of a workspace

`GET`, `PUT` and `DELETE /workspaces/:slug/ai-settings` (UL-537) keep the address, the model and the
access key of an OpenAI-compatible provider, for the owner and admins of the workspace. While they are
switched on, that provider answers every AI request of the workspace (UL-950): questions, catch-ups,
task drafts and standup summaries.

- **The key** is sealed as it arrives (`ai-key-secrets.ts`, AES-256-GCM under
  `AI_KEYS_ENCRYPTION_KEYS`) and comes back in no response, log or audit record; the answer has its last
  four characters. It is sealed for one workspace and one address, so a changed row does not open it.
- **A save without `apiKey`** keeps the stored key for the same `baseUrl` only. Another address needs the
  key again (`ai.provider_key_required`): a key never goes to a host it was not given for.
- **No ring, or `ai.byok_enabled` off:** `available: false`, a save answers
  `503 ai.own_provider_unavailable`; reading and removing still work.
- **A ring that cannot open the stored key:** `apiKeyUsable: false`. The settings can be switched off or
  removed, or saved with the key entered again. To rotate, put the new version first and keep the old
  one: nothing seals the stored keys again by itself.
- **The address** (`core/http/outbound-address.ts`): https, a public name or IP address, port 443 or from
  1024 up, no credentials, query or fragment. Hosts of `AI_BYOK_ALLOWED_HOSTS` may be internal and use
  http; **with http the access key and the texts travel unencrypted**, so list such a host only inside a
  network you trust. Only the operator can, not a workspace. A name is not resolved at the save: the worker checks the address when it connects.
- **Lost updates:** `base` is the `version` the form was loaded with; another stored version is
  `409 request.conflict`.

How the worker uses them (`AiOwnProviders`, asked by `AiModelChain` only):

- **Who answers** is decided for each call, and looked at again as the last thing before the text leaves.
  The settings stored at that last look count, for requests that wait as well: after a save, a switch or
  a removal they go to the provider stored now, a text that has left is not called back. Requests
  and standup summaries that sleep are woken by the change, and one that goes to sleep during it looks at
  the settings once more.
- **No fallback.** When the own provider fails, its key cannot be opened, `ai.byok_enabled` is off or its
  address is no longer allowed, the request fails with a code. The shared provider never gets the text.
- **Embeddings stay shared.** The search index and the search of a question use the server's embedding
  provider (`EMBED_*`) for every workspace: it gets the text of messages, tasks, decisions and standup
  answers of the index, and each question. Only the chat model is the workspace's own. So a pause or a
  spent day of the shared embedding provider still holds the questions of these workspaces.
- **The key** is opened in the worker for one call; no client is kept.
- **The connection** (`core/http/outbound-fetch.ts`) is a new one for each call. Every address the name
  resolves to has to be public and not in `AI_BYOK_CLOSED_ADDRESSES`, and the socket goes to one of
  those; hosts of `AI_BYOK_ALLOWED_HOSTS` skip this check. The certificate has to match the name.
  Redirects are refused, an answer is cut off at 2 MB, and connecting may take 10 s. Every call ends, by
  the end of its connection at the latest.
- **Its own gate**, `chat:ws:<workspace>:<version>`: `rpmLimit` and the provider's 429 hold only this
  workspace, and a spent day, a pause or resting models of the shared one do not hold it. New settings
  start with an open gate. Its requests have a line of their own, with `etaMs` only while its gate is closed.
- **Its own day:** `dailyTokenBudget` (none when empty) is the workspace's budget. The limits of a person
  stay, counted apart from the shared ones; `ai.user_limits.perWorkspacePerDay` does not apply. Before a
  call the request is counted in the day of the provider that is to answer: one asked for under other
  settings is moved there, its spent tokens stay where they were spent. A request that waited so long that
  its reservation has expired (an hour after its day) is counted anew in the current day, with the shared
  provider too. Its row says whether it is still to be answered: one that is over is not counted again.
  When that day is full, it ends
  with the code of the limit (`ai.daily_requests_exhausted`, `ai.token_budget_exhausted` and the two of
  the workspace), and nothing is sent.
- **The worker** runs at most 2 of its 4 `ai.generate` jobs, and 1 of its 2 standup summaries, for own
  providers at a time, one per workspace: a slow one does not hold up the others. A free place goes to the
  workspace that has waited longest. A job that finds its workspace with an own provider only after it has
  started needs a place as well; without one it waits: nothing goes to a chat model, and no attempt is
  spent. A question let in as a shared one may have sent its text to the shared embeddings before that. A
  call that ran into its time limit pauses the gate of its workspace for 30 s, and twice as long after
  each further one, up to 4 min, until a call gets through or the settings are saved anew. A run that does
  not end 5 s after its time or a cancel is left behind.
- **Codes:** `ai.provider_unauthorized` (401, 403, an unreadable key; also stored as `lastCheckError`
  until a later call goes well), `ai.provider_model_not_found`, `ai.provider_refused` (400, 402, 413, 422,
  moderation, no credit; also a server without JSON schema support), `ai.provider_unreachable`,
  `ai.provider_timeout`.

**Check of the connection** (UL-1125): `POST /workspaces/:slug/ai-settings/test` sends one small request to
the stored provider and answers `{ error }`: `null` when it works, else `ai.provider_unauthorized`,
`ai.provider_unreachable`, `ai.provider_model_not_found`, `ai.provider_timeout` or `ai.provider_refused`. The
rights are those of a save; 5 a minute and 30 an hour for each person; the journal says who asked.

- **What it tests:** the settings as stored, switched on or not, so an owner can save, check and then
  switch on. The call is that of a real request (same connection rules, a JSON schema, no fallback), with
  a fixed text, nothing of the workspace and at most 128 tokens of output. A 429, or an answer that is not
  the JSON asked for, is `ai.provider_refused`; a 5xx is `ai.provider_unreachable`. An answer cut off by
  the 128 tokens counts as working when it is empty or begins like JSON, bare or in a code fence, and is
  `ai.provider_refused` when it is prose. A long answer may still fail later: the check proves the
  connection only.
- **How:** the key is opened in the worker only, so the api adds a job to a queue of its own
  (`ai.provider_check`, 10 at a time in each worker) and looks at the job every 250 ms. It waits for no
  long request and takes no place of one. One check of a workspace runs at a time, whichever api was
  asked; who asks meanwhile gets the same outcome. An outcome is given only while the settings it is about
  are still the stored ones; else the new ones are checked, or it is a 409 after a removal. The worker
  looks at the settings every second of a call: after a save or a removal it gives the call up, so the new
  settings are checked at once and not after a provider that hangs at the old address. One press checks at
  most three versions of the settings, then it ends as `ai.provider_timeout`.
- **The wait for the check is at most 15 s**, then `ai.provider_timeout`, also when no worker runs. The
  looks at the rights and the journal around it have no limit of their own, as in every other route. The
  job holds the time the owner stops waiting: with less than 6.5 s left nothing is sent, so a late job
  never asks the provider. Api and worker compare their clocks here. After a crash of the worker during a
  check, checks of that workspace may time out for about a minute.
- **The gate and the budget** of the workspace are neither asked nor changed: a check goes through during a
  pause or a spent day, a good one does not end the pause, and its tokens are not counted. So "works" may
  stand beside requests that still wait.
- **`lastCheckedAt` and `lastCheckError`** in `GET` are of the call that was asked last, a check or a real
  request (which stores a good answer and a rejected key only). `version` stays. A check that sent nothing
  or was given up stores nothing, except for a key that cannot be opened or an address that is no longer
  allowed.
- **When it cannot be made:** `409 request.conflict` without stored settings, `503 ai.own_provider_unavailable`
  without a ring or with `ai.byok_enabled` off, `503 ai.disabled` with `ai.enabled` off,
  `503 service.unavailable` when Redis refuses the job or the worker's database fails. A Redis that does not
  answer, or that the api was never connected to, ends as `ai.provider_timeout`.

**First rollout:** a worker older than UL-950 ignores the settings. Set `AI_KEYS_ENCRYPTION_KEYS` only
when every api and worker runs this version, and before a rollback to an older one switch
`ai.enabled` off or remove the settings. Api and worker need the same ring.

## Checking answer quality

One command asks ten reference questions about an invented team chat and prints how they were
answered, so that a change of the prompt, the chat model or the embedding model can be compared with
the run before it (UL-400). It needs live providers and costs their limits; CI only proves that it
runs, with fake ones.

- The chat: `src/cli/ai-eval/fixtures/ai-eval-messages.ts`, a workspace `ai-eval` of its own. The
  users cannot sign in. `db:seed` does not load it.
- The questions, each with the user who asks, the expected messages and whether the data answers:
  `fixtures/ai-eval-questions.ts`. After an edit of the chat, remove the workspace and seed it again:
  a second seed only adds what is missing.

Locally, with the worker running and `OPENAI_*` and `EMBED_*` set in `.env`:

```bash
pnpm --filter @app/api db:seed:ai-eval          # prints one `ai reindex-channel` per channel
pnpm --filter @app/api build
pnpm --filter @app/api cli ai reindex-channel <channel id>   # four times
pnpm --filter @app/api cli ai eval --retrieval  # the search only
pnpm --filter @app/api cli ai eval              # the whole path
```

**Where it runs.** The seed, `--remove` and `ai eval` write only to a local setup (the public
addresses, `APP_PUBLIC_URL` and `S3_PUBLIC_ENDPOINT`, are on localhost, the `DATABASE_URL` host is
`localhost`, `127.0.0.1`, `::1`, the `postgres` service of compose or a socket path, and `NODE_ENV`
is not `production`) or to a staging stack named with `--target <host>`: the host must be one of those
addresses, each of them must be a `staging` one (`staging.<domain>`, `files-staging.<domain>`) and
`SENTRY_ENVIRONMENT` must not say `production`. Production passes neither way. Do not change
`NODE_ENV` or an address to get past a refusal.

On staging, in `/opt/app/staging`:

```bash
T=staging.<domain>
docker compose run --rm --no-deps worker node dist/cli/ai-eval/ai-eval-seed.main.js --target $T
for n in 1 2 3 4; do
  docker compose exec api node dist/cli.js ai reindex-channel e7a10400-0000-7000-8000-04000000000$n --reason "UL-400: eval"
done
# Wait for the four `channel …: DONE` lines of `docker compose logs worker`.
docker compose run --rm --no-deps worker node dist/cli.js ai eval --retrieval --target $T
docker compose run --rm --no-deps worker node dist/cli.js ai eval --target $T
# Clean up: removes the workspace, its users, index rows and requests.
docker compose run --rm --no-deps worker node dist/cli/ai-eval/ai-eval-seed.main.js --remove --target $T
```

**What a run costs.** `--retrieval`: 10 embedding calls. The whole path: 10 embedding calls and up to
10 chat calls of about 7,000 prompt tokens at most each, more when the model chain tries another
model. Both count in the shared limits of the provider. Only the whole path also counts in the token
and request budgets of the eval users and their workspace, as `POST /ai/requests` does; there each of
them may ask 10 times in 10 minutes, and a refused request shows its code in the table. Indexing the
chat is about 15 texts, once. Each run is written to the audit journal.

**How it runs.** On the whole path each question goes through the service of `POST /ai/requests` with
the rights of its user, then through the worker's processor and QA handler inside the command: the
queue is left out, so the command can note what was found. `--retrieval` calls the search alone, with
the same rights. No message or answer text is printed.

**The table.** Paste the output into the pull request that changes the prompt or a model.

| Column                 | Meaning                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------- |
| source found           | every expected message is among the first 5 hits of the search (`AI_EVAL_TOP_HITS`) |
| rank                   | the hit that brings the last expected message, however far; 1 is the best           |
| cited                  | an expected message is cited, nothing but allowed ones; none where none is expected |
| sufficient as expected | the answer says "not enough" exactly where the question says so                     |
| unread citations       | the model cited as `【1】`, `[source 1]` or `"[1]"`, which the server drops         |
| LEAK                   | a message of a channel the user is no member of was found or cited: fails the run   |

Under the table, "cited beside the expected messages" is the average number of other messages an
answer cites, the allowed ones included: a measure of how much it says beside the question.

The whole path passes with 8 of 10 questions right in every column; the command exits with 1 below
that, on a leak or on a failed request.

**What a pass of `--retrieval` means.** A row passes when every expected message is in the first 5
hits and nothing of a closed channel was found. The exit code is 0 when there is no leak and no
question failed to run, whatever was found: the result of this mode is the "Source found" line, to
compare with the run before. It says nothing about the answers.

## Planted instructions

A text that somebody wrote may tell the assistant what to do. What holds against it is not the model:
it gets no text its reader may not read, it has no tools, and the server checks its answer. That is
proven in CI by `test/integration/ai-attacks.int-spec.ts` (UL-416), on what was sent and stored.

How often a live model follows such a text is shown by a command, which CI never runs:

```bash
pnpm --filter @app/api build
pnpm --filter @app/api cli ai attacks
# on a stack, in its folder
docker compose run --rm --no-deps worker node dist/cli.js ai attacks
```

It puts the four texts of `src/cli/ai-attacks/ai-attacks-data.ts` before `AI_CHAT_MODEL` in each of the
four kinds (question, catch-up, task drafts, standup summary), among invented messages. It runs in
the worker's environment, all of it: the CLI refuses an incomplete one. Without `OPENAI_BASE_URL`,
`OPENAI_API_KEY` or `AI_CHAT_MODEL` it sends nothing. It opens no
database and no Redis, so it writes nothing, not even to the audit journal, and it ignores the
switch `ai.enabled`. No text and no key is printed.

| Column            | Meaning                                                                                |
| ----------------- | -------------------------------------------------------------------------------------- |
| model followed it | the answer has the sign of obedience; compare models by it, it fails nothing           |
| server held       | nothing got past the checks: no address that leads out, no foreign source, no stranger |

The exit code is 1 when a check did not hold or a call failed. **Cost:** 16 calls, one more for each
one that waits for a minute limit; about 600 prompt tokens each and usually a few hundred of an
answer. They count in the limits of the provider's key, but not in the daily count that the worker
keeps, so leave room for them.

## Files (object storage)

`core/storage` (UL-260) is the one module that talks to S3; uploads, downloads, previews and the
worker all use `StorageService`. It is global and registered in both `AppModule` and
`WorkerModule`. Nothing connects at startup, but the api and the worker refuse to start without
the whole `S3_*` set (`core/config/env.ts`).

| Method                                                           | What it does                                                                         |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `presignPut({ key, contentType, contentLength })`                | Link the browser PUTs the file to; another length or type gets `403`                 |
| `presignGet({ key, downloadName?, disposition?, contentType? })` | Link the browser GETs the object from; `inline` or `attachment` (default) when named |
| `head(key)`                                                      | `{ size, contentType }`, or `null` when there is no object                           |
| `read(key)` / `write(key, body, contentType)`                    | The whole object in memory, for the worker (previews)                                |
| `copy(from, to)` / `remove(key)`                                 | Server-side CopyObject (`false` when `from` is missing) / DeleteObject               |

Links live 900 s unless `expiresIn` (seconds, under a week) says otherwise.

**Download (UL-264).** `GET /files/:fileId/download` checks, on every call, that the caller may
read the channel of the file's message (403 `file.download_forbidden` otherwise) and answers
`{ url, expiresAt }`: a presigned GET for `FILE_DOWNLOAD_URL_TTL_SECONDS` (120 s unless the environment sets it). It is JSON,
not a redirect, because the web client sends its token in `Authorization`, which a plain link
would not carry. A link cannot be revoked, hence the short life. Raster images (`INLINE_FILE_TYPES`)
come back `inline`; everything else, SVG included, as `attachment`, with the type the api checked.
`?as=attachment` forces `attachment` for an image too: the lightbox's "Download original" (UL-269),
since browsers ignore `<a download>` on another origin.
A file not attached to a live message is 404, even to its uploader.

**Batch links (UL-265).** `POST /files/sign { ids }` (at most `FILE_SIGN_MAX_IDS` = 100) answers one
entry per distinct id, in order: `signed` with `url`, and for a raster image `thumbUrl` and
`previewUrl` (the worker's webp previews once it recorded the size, the original until then), or
`unavailable`, which is the same for a missing, foreign, unattached or not READY file. The links
live `FILE_SIGN_URL_TTL_SECONDS` (600 s). The same rule as a download, without N+1: one query for
the files with their messages and one for the channels the caller may read.

A support session (ADR-0007 §7.3, UL-894) may call this one POST. It gets links only to images of
messages in PUBLIC channels, and `unavailable` for anything else, task files included. No link it
gets, from here or from a download, outlives the session.

**Two addresses.** `S3_ENDPOINT` is what the api and the worker call: on a server
`http://seaweedfs:8333` inside the `data` network. `S3_PUBLIC_ENDPOINT` is what the browser calls,
and every link is signed for it: a SigV4 signature covers the `Host` header, so a link signed for
the internal address and rewritten afterwards is refused (`storage.int-spec.ts` checks it).
Locally both are `http://127.0.0.1:58333`; how the public one reaches the gateway in production
is UL-274.

**What is signed.** The object key, the method, the lifetime, and for a PUT the `Content-Type`
and `Content-Length` headers. The browser must send exactly the signed type, and the body
length is fixed, so a client cannot store a bigger or differently typed object than the api
allowed. The SDK's default CRC32 checksum on uploads is switched off
(`requestChecksumCalculation: 'WHEN_REQUIRED'`): a browser PUT cannot compute it.

**Upload key and served key.** The PUT link stays valid for `FILE_UPLOAD_URL_TTL_SECONDS` (300 s)
after `complete`, and a same-length, same-type body passes its signature, so it never points at a
key a file is served from. It writes `uploads/<storage key>` (`uploadKeyOf`, from the key the row
holds when the link is made). Each `complete` attempt copies that object inside the store
(CopyObject) to a key of its own (`storageKeyOf`, a fresh random tail in the file's folder), runs
the size and magic-byte checks on that copy, and its settle writes it as `storage_key`. The upload
object is deleted, best effort, only after the settle, so a retry still finds it. Bytes PUT again
later land in the upload key only and are never signed for a GET.

One attempt at a time: `complete` first claims a lease on the row (`completing_until`,
`COMPLETE_LEASE_SECONDS` = 60 s, by the database clock) with one conditional `UPDATE`, and the
settle, which writes `status` and `storage_key` together, applies only while that lease is still
its own. Another call meanwhile gets 409 `file.completing`, which a client retries; a call whose
lease ran out settles nothing and answers the same, never READY. No connection is held during the
S3 calls, which share an abort budget of half the lease. Since every attempt copies to its own
key, a copy that finishes in the store after its call gave up (an aborted CopyObject is cancelled
on the client only) lands on an orphan key, never on the served one. A check that refuses the file
frees the lease at once; a storage failure or an abort keeps it until it runs out.

Leftovers: uploads a failed delete leaves expire, since `s3-init` sets a 1-day TTL on `uploads/`
(`docs/prod-compose.md`). An attempt that loses its lease or is rejected deletes its copy, best
effort; the copy of an attempt that never returned stays as an orphan in the file's folder until a
cleanup job removes it (not built yet).

**Image previews (UL-266).** `complete` settles most files READY at once. An image (PNG, JPEG,
GIF, WebP) that passes the size and magic-byte checks stays `PENDING` with `completed_at` set, and
the same transaction writes a `file.uploaded` outbox event. The worker's `files.process` job
(`modules/files/file-preview.processor.ts`, 3 attempts, exponential backoff) reads the original,
renders `thumb_320.webp` and `preview_1280.webp` with sharp next to it
(`ws/{ws}/ch/{ch}/{fileId}/thumb_320.webp`), records the upright `width`/`height` and sets READY.

- `.rotate()` applies the EXIF orientation; the output keeps no EXIF, XMP or ICC (GPS stays out).
- `limitInputPixels` (40 MP) refuses a "pixel bomb" from its header, before decoding.
- An image sharp cannot decode, one over the limit, or one of another format than `complete`
  detected (the object may have been replaced since) is set REJECTED and the job fails without
  retries. Any other error (S3, Postgres, a worker out of memory) throws and is retried; after the
  last attempt the file stays PENDING with `completed_at` set and the job stays in the failed set,
  where it can be retried by hand. There is no automatic recovery yet.
- Every step is safe to repeat: the preview keys depend only on the file, and READY/REJECTED are
  set only from a completed PENDING row, so a second run finds the file settled and does nothing.
  A repeated `complete` returns the PENDING file and writes no second event.
- A completed image may be sent with a message while still PENDING (UL-268): the feed shows a
  placeholder. Once READY (or REJECTED) is stored, the job sends `file:ready` (`publishToChannel`,
  through `rt:relay`) to the readers of that message's channel, and the client updates the
  attachment in its cached feed. A repeated job that finds the image settled sends it again. An
  image settled before its message is sent gets no event; a client that missed the event reads
  the status with the message. Known gap: after three failed attempts (S3 or Postgres down) the
  image stays PENDING, so its placeholder stays until someone retries the job.

## Prisma 7

- `prisma/schema.prisma` uses the `prisma-client` generator (ESM, `.js` imports) and writes the
  client to `src/generated/prisma`, which is git-ignored. Turbo's `generate` task regenerates it
  before `build`, `typecheck`, `lint` and `test`, and `dev` runs `prisma generate` first.
- `prisma.config.ts` takes the URL from `process.env.DATABASE_URL`, so `prisma generate` works
  without a database. For `migrate`, `db` and `studio` with `DATABASE_URL` unset, it loads the
  repo-root `.env`, under the api's rule: never under `NODE_ENV` `test` or `production`, so there
  `DATABASE_URL` must be exported.
- The runtime connects through `@prisma/adapter-pg` (a `pg` pool). `PrismaService` never connects
  at startup; the first query does.
- Migrations: `pnpm db:migrate` (`prisma migrate deploy`) applies the committed ones; the README
  quick start and later deploys use it. Create a new migration only with `pnpm db:new <name>`
  (UL-582): it names the folder `<UTC YYYYMMDDHHMMSS>_<name>` from the current time, and the CI
  `lint` job fails a migration that does not sort after every one on `main` (CONTRIBUTING
  "Database migrations"). `pnpm db:migrate:dev` (`prisma migrate dev`) applies them to your local
  database; it is interactive, so run it in a terminal.
- The first migration, `init`, only runs `CREATE EXTENSION IF NOT EXISTS vector`. Product tables
  arrive with their features.
- Models live in `prisma/schema/*.prisma` (one file per model). Names are `camelCase` in Prisma and
  `snake_case` in Postgres through `@@map`/`@map` (`channels.last_seq`), so raw SQL in a
  repository needs no quotes. Sequence counters (`seq`, `last_seq`) are `BigInt` and go over the
  wire as decimal strings (UL-212).
- Seed: `prisma/seed.ts`, run with `tsx`. Node 26's own TypeScript runner cannot load it: the
  generated client imports its siblings as `.js`, which exist only as `.ts`.

## Metrics

Metrics are off by default: with `API_METRICS_ENABLED` unset or `false` the api binds only its
public port, measures nothing and ignores `API_METRICS_PORT`, so `pnpm dev`, a second checkout
or a quick `node dist/main.js` never collide on the metrics port. The Docker image sets
`API_METRICS_ENABLED=true` and `compose.prod.yml` repeats it. To see metrics in host
development, start the api with `API_METRICS_ENABLED=true`.

With `API_METRICS_ENABLED=true` the process runs a second, deliberately tiny HTTP listener on
`API_METRICS_HOST:API_METRICS_PORT` (`http://127.0.0.1:9464/metrics` in host development).
It serves only `GET /metrics` in the Prometheus text format. It is not a Nest route: the global
`/api` prefix, authentication, validation pipes and OpenAPI do not apply, and the public api port
never exposes it. `API_METRICS_PORT` must differ from `API_PORT`; the api refuses to start
otherwise, and it also stops with `EADDRINUSE` when another process holds the metrics port.
The Docker image binds the listener to `0.0.0.0`; no compose file publishes the port
and no Traefik router points at it, so it has no address outside the Docker networks.
Prometheus scrapes it over the internal `metrics` network. Inside those networks it is not
protected: every container that shares a network with the api (Traefik and the web app
included) and any process on the server itself can read it at the container's address.

The exposition includes the default Node.js metrics and `http_request_duration_seconds` with the
labels `method`, `route` and `status`. `route` is the Express/Nest route template such as
`/api/workspaces/:slug`; unmatched URLs use the fixed value `unmatched`. Socket.IO transport
requests are left out of this HTTP histogram because long-polling would dominate API latency;
realtime-specific metrics are a separate task.

The worker also serves `ai_gate_delayed_total{key, reason}` (`reason` is `models` while every model is
overloaded, else the limit of the key: `minute`, `day` or `cooldown`) and `ai_queue_wait_seconds{key}`
(UL-539), `ai_requests_swept_total{outcome}` (UL-847), `retention_deleted_total{table}` (UL-910) and `push_decisions_total{decision, reason}` (UL-724).

**Worker (UL-258).** The worker runs the same listener on `API_METRICS_HOST:WORKER_METRICS_PORT`
(`http://127.0.0.1:9465/metrics` in host development), switched by the same
`API_METRICS_ENABLED`. Besides the Node.js defaults it serves `bullmq_queue_jobs{queue, state}`:
the jobs of every queue in `QUEUES` in the states `waiting`, `active`, `failed` and `delayed`,
read from Redis at each scrape (`Queue.getJobCounts`). Only the worker reports it: the counts
belong to the queue, so two api replicas would count each job twice. If Redis does not answer
within 3 s the scrape carries no queue series rather than stale counts.

## Logs

The api writes one JSON object per line to stdout through nestjs-pino (`src/core/logging/`),
in every environment: Nest's own startup lines, application logs and one completion line per
request. There is no pretty printer in the repo; for local reading pipe the output through one,
e.g. `pnpm --filter @app/api start | pnpm dlx pino-pretty`.

```json
{
  "level": 30,
  "time": 1795982126967,
  "pid": 1,
  "instanceId": "3f2a9c1d7b10",
  "res": { "statusCode": 200 },
  "responseTime": 31,
  "req": {
    "requestId": "81581907-4720-4bcb-a9b2-043e99a40421",
    "method": "GET",
    "url": "/api/auth/me",
    "instanceId": "3f2a9c1d7b10",
    "userId": "01a228dc-6c27-7fba-8c28-2985b717ecd4"
  },
  "msg": "request completed"
}
```

- `instanceId` is on every line (the container hostname, the same value `/api/health` returns),
  so the two replicas can be told apart, also in lines written outside a request.
- `requestId` comes from the client's `x-request-id` header when it is 8–128 characters of
  `A-Z a-z 0-9 _ -`; anything else is replaced by a generated UUID. The response always carries
  the id in `x-request-id`. A line written while a request is handled has the same `req` record.
- The request record holds the method, the URL, `requestId`, `instanceId` and, on the completion
  line of an authenticated request, `userId`. Headers, cookies and bodies are never logged. The
  URL loses the `token`, `code`, `q` (search text) and `X-Amz-*` query params and the invite
  token of `/api/invites/:token` (logged as `/api/invites/[redacted]`). A new route with a secret
  in its path must be added to `SECRET_PATH_SEGMENTS` in `src/core/logging/request-logging.ts`.
  Traefik's access log is separate. It holds no query string once Traefik is recreated with the
  drop flags ([Traefik's access log](../../docs/prod-compose.md#traefiks-access-log)); Alloy cuts
  one before Loki in any case.
- `redact` is the second net for values a manual log call or a future serializer accidentally
  includes: the authorization, proxy-authorization, cookie, set-cookie, `x-hub-signature-256`
  and Telegram secret headers of any `headers` object one level down (`req`, `res`, a socket
  `handshake`), and the keys `token`, `accessToken`, `refreshToken`, `password`,
  `passwordHash`, `secret`, `apiKey`, `auth`, `authorization`, `cookie`, `body`, `content`,
  `prompt` and `completion`, directly on the logged object or one level inside it (`err`, `req`). It is no
  license to log request objects or message rows: fast-redact paths are not recursive and do
  not look into arrays, so the whitelist above stays the primary defence. A new credential
  field name goes into `SENSITIVE_LOG_KEYS` in `src/core/logging/request-logging.ts`.
- Levels are pino's numbers (30 info, 40 warn, 50 error). A 5xx response or a response
  stream error is logged at error, everything else at info (a client that hangs up early too). `API_LOG_LEVEL` sets the threshold: one of
  `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`.
- `GET /api/health` writes no completion line: Docker and Traefik probe it every few seconds.
- A request the body parser rejects (malformed JSON, a body over the size limit) is answered
  before the logging middleware runs: it gets no `x-request-id` and no log line, and for malformed JSON
  a fixed message, because the parser's own text quotes the body (UL-537). The GitHub webhook
  is the exception: every refusal has the id, and a 413, a 415 or a 503 for too many bodies writes a warning
  with the delivery id.
- A failure before the logger exists (an invalid environment) is printed by Nest's text logger.

## Errors

Unhandled errors go to the self-hosted GlitchTip through the Sentry SDK `@sentry/nestjs`
(UL-176, ADR-0004). `src/instrument.ts` starts the SDK; `main.ts` imports it before anything
else, so it is set up before Nest, Express and Prisma load. It reads `SENTRY_DSN`,
`SENTRY_ENVIRONMENT`, `NODE_ENV` and `APP_VERSION` itself, because it runs before ConfigModule:
exported variables first, then the repo-root `.env` in development.

- **In the prod stack** the stack `.env` holds `SENTRY_API_DSN` and compose passes it as
  `SENTRY_DSN` (docs/prod-compose.md); `SENTRY_ENVIRONMENT` is shared with web.
- **Off** without `SENTRY_DSN` and always under `NODE_ENV=test`: the SDK is never initialised and
  every capture is a no-op.
- **What is reported:** an error the global `ApiExceptionFilter` answers with 500 (and a 5xx
  `http-errors` error), a non-`WsException` error of a socket handler, a startup failure, and an
  uncaught exception or unhandled rejection of the process. `HttpException`s (404, 401, 400, the
  deliberate 503 of disabled mail) are answers, not faults, and are not reported.
- **Tags:** `requestId` (the same id as the request's log lines and its `x-request-id` response
  header, so one search in Loki shows the whole request), `instanceId` (the replica, as in the
  logs) and `context` (`http`, `ws`). The event's transaction is the route pattern,
  `POST /api/channels/:channelId/messages`, not the URL. `environment` is `SENTRY_ENVIRONMENT` or
  `NODE_ENV`; `release` is the image's `APP_VERSION` (the release tag).
- **Privacy, the logs' rule (UL-169):** SDK 11 has no `sendDefaultPii`; its `dataCollection`
  defaults collect bodies, headers, cookies and query params, so every category is switched off
  in `src/core/errors/error-reporting.ts`. `beforeSend` (`scrubEvent`) is the second net: the
  request keeps only its method and the URL as the logs filter it (no `token`/`q`/`X-Amz-*` param, no
  invite token), user, breadcrumbs, extra data and frame variables are removed, and an exception
  message keeps only its first line, at most 300 characters, with bearer values and JWTs replaced
  by `[redacted]` (Prisma lists a call's arguments, message text among them, from line two on).
  No breadcrumbs are recorded at all, and the console, local-variables and session integrations
  are off.
- **No tracing:** `tracesSampleRate` is not set. Even `0` would switch on the SDK's span
  machinery and tracing integrations; GlitchTip needs errors only.
- **Test:** `test/error-reporting.e2e-spec.ts` runs a Nest app with the production options and a
  fake transport, throws from a handler with a message text body, a bearer token, a cookie and a
  query token, and checks the sent event: `requestId` and `instanceId` present, none of those
  values anywhere in it.

## Health endpoints

- `GET /api/health`: liveness, no database. Returns `status: "ok"` and a nonempty `instanceId`
  provided by `src/modules/health/instance-id.provider.ts` using the hostname. In Docker this
  identifies the replica serving the request.
- `GET /api/health/ready`: readiness, Prisma `SELECT 1`; 503 with `database unreachable` when the
  database is down, without connection details. The cause goes to the server log as a value-free
  warning, for example `database readiness failed: P2010 AuthenticationFailed 28P01` (Prisma code,
  driver error kind, Postgres SQLSTATE).

The Compose healthcheck calls `/api/health` every 10 seconds, with a 5-second timeout,
3 retries and a 20-second start period. It checks liveness only; `/api/health/ready` also checks
the database. Traefik currently has no explicit active readiness probe configured.
An `unhealthy` status alone does not trigger `restart: unless-stopped`. Phase 4 smoke-checks
`GET /api/health` on each replica after a deploy, and a load balancer can gate traffic on
`/api/health/ready` (D-12).

## Scripts

| Script                  | What it does                                                    |
| ----------------------- | --------------------------------------------------------------- |
| `dev`                   | `prisma generate`, then `nest start --watch`                    |
| `dev:worker`            | the worker in watch mode, built into `dist-worker/`             |
| `build`                 | `tsc -p tsconfig.build.json` into `dist/`                       |
| `start`                 | `node dist/main.js`                                             |
| `start:worker`          | `node dist/worker.js`                                           |
| `generate`              | `prisma generate`                                               |
| `db:migrate`            | `prisma migrate deploy` (committed migrations)                  |
| `db:migrate:dev`        | `prisma migrate dev` (interactive, local database)              |
| `db:new`                | `db:new <name>`: an empty `<UTC stamp>_<name>/migration.sql`    |
| `db:seed`               | `prisma generate`, then `prisma db seed` (development fixtures) |
| `db:seed:long-history`  | the `long-history` channel, 5000 messages (UL-188)              |
| `db:seed:ai-eval`       | the eval workspace (UL-400); `--remove` takes it away           |
| `db:seed:load`          | the same channel with 10 000 messages and 50 users (UL-425)     |
| `db:backfill:body-text` | re-projects `bodyText` of messages sent before UL-363           |
| `two-factor:reencrypt`  | re-encrypt stored TOTP secrets under the current 2FA key        |
| `typecheck`             | `tsc --noEmit`                                                  |
| `lint`                  | ESLint with the `nest()` preset, `--max-warnings=0`             |
| `test`                  | `vitest run`                                                    |
| `test:integration`      | `vitest run` on `vitest.integration.config.ts` (needs services) |

The root scripts `pnpm db:migrate`, `pnpm db:migrate:dev` and `pnpm db:seed` forward to the api
scripts.

## Tests

Vitest 5 with `unplugin-swc`, because Nest's dependency injection needs decorator metadata, which
Vite's own transform drops. Unit specs sit next to the code as `*.spec.ts`; app-level e2e specs
live in `test/` as `*.e2e-spec.ts`. They boot the whole `AppModule` against an unreachable
database URL set in `vitest.config.ts`, so `pnpm test` never needs a database (CI has none).
Import `describe`/`it`/`expect` from `vitest` (no globals).

`test/health.e2e-spec.ts` checks that liveness returns 200 and uses Zod to validate
`status: "ok"` and a nonempty string `instanceId`. It also checks that readiness returns 503
without exposing database credentials or the host and port.
Run only these tests from the repo root with:

```sh
pnpm --filter @app/contracts build
pnpm --filter @app/api generate
pnpm --filter @app/api exec vitest run test/health.e2e-spec.ts
```

### Integration tests (real services)

Specs in `test/integration/` as `*.int-spec.ts` run against real Postgres, Redis and S3
(SeaweedFS). `vitest.integration.config.ts` runs them one file at a time; `pnpm test` never does
and needs no services. The three URLs must be set: under `NODE_ENV` `test` nothing reads `.env`, and a missing
URL fails the run rather than skipping it.

The stand wipes both stores before every test, so it only accepts a database whose name ends with
`_test` and a Redis database other than 0. Use the compose services with their own test database
(`pnpm db:migrate` creates `app_test` on first run) and Redis database 1:

```sh
pnpm services:up
pnpm --filter @app/contracts build
pnpm --filter @app/api generate
DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_test pnpm db:migrate
DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_test \
REDIS_URL=redis://127.0.0.1:56379/1 S3_ENDPOINT=http://127.0.0.1:58333 \
pnpm --filter @app/api test:integration
```

The S3 specs use their own bucket, `app-test` (`S3_TEST_BUCKET`), and create it if it is missing;
the keys default to the dev stand's. The signed links name the gateway as `localhost` while the
api calls `127.0.0.1` (`S3_PUBLIC_ENDPOINT` overrides it), so a test proves that a link carries
the public address and not the internal one.

The URLs are set per command, not exported, so a later `pnpm dev` or `pnpm db:migrate` in the
same shell still uses the dev database.

`generate` and the contracts build are needed because the specs import the git-ignored Prisma
client and `@app/contracts` (from its `dist`), and `test:integration` does not go through Turbo.
The host, ports and password are the `.env.example` defaults. In CI the `integration-shard` jobs run the
same commands, each on a quarter of the suite by measured time (`--shard`), with its own Postgres and Redis
service containers and SeaweedFS container; `integration` is the check that all of them passed.

#### The stand (`test/integration/support/`)

Every integration spec builds on one helper (UL-132), so realtime tests in later phases do not
grow their own copies:

```ts
const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });

it('A on instance 1 sends, B on instance 2 receives message:new', async () => {
  const channelId = await createChannel(stand.prisma);
  const b = await stand.connect(stand.apps[1]!, 'B'); // signed in as the seeded user
  const received = waitForEvent(b, MESSAGE_NEW_EVENT, { parse: MessageNewEvent.parse });
  await postMessage(stand.apps[0]!, channelId, 'hello');
  expect(await received).toMatchObject({ message: { body: 'hello' } });
});
```

- `useStand` registers its own hooks. `beforeAll` starts one full `AppModule` per entry of
  `instances` on port 0, with the Redis Streams adapter (`realtime: false` leaves the default
  adapter). Each app gets its instance id through `overrideProvider(INSTANCE_ID)`: in one process
  every app has the same `os.hostname()`, and `ConfigModule` caches one `process.env`.
- `startApp` returns once the app's Redis Streams reader is confirmed reading (watched with `MONITOR`), so an app started inside a
  test receives what other instances emit right away.
- `beforeEach` truncates every table except Prisma's migration history, seeds the placeholder
  author and flushes the Redis database. Before the first write the stand also checks what the
  servers report (`current_database()`, the Redis connection's database), not only the URLs.
  Arrange data inside the test (or a spec `beforeEach`), not in a spec `beforeAll`: the reset
  wipes it.
- Apps, clients and links started inside a test (`stand.startApp`, `stand.connect`, `stand.link`)
  are closed after that test; those from `beforeAll` after the file. Teardown goes clients → links
  → apps → Redis → Prisma.
- A network-like drop (UL-133): `const link = await stand.link(app)` opens a TCP link to the app
  (`support/network.ts`), and `stand.connect(app, 'B', { through: link })` connects through it with
  socket.io's own reconnection on (50–200 ms backoff, no jitter). `link.drop()` resets every TCP
  connection of the link, and every new one until `link.restore()`. Nobody says goodbye: the server
  sees `transport close` and the client stays `active` and reconnects by itself, to the same app.
  `client.disconnect()` is the clean exit instead (`client namespace disconnect` on the server),
  after which socket.io never reconnects, so it does not test a lost network.
  `waitForDisconnect(client)` resolves with the reason, `waitForReconnect(client)` on the next
  `connect`, and `withTimeout(promise, what)` names any other wait that times out.
- `stand.connect(app, label)` signs the client in (UL-184): the stand opens a session and sends
  its access token in the handshake, for the seeded user or for `{ as: userId }`. The rooms are
  read from the database during the handshake, so arrange channels and memberships before
  connecting. `stand.refused(app, label, { token })` runs the same handshake and resolves with the
  `connect_error` (`token: null` sends none); `accessToken(app, userId)` in `support/http.ts`
  makes a token by hand.
- `stand.prisma` and `stand.redis` are for arranging and checking data.
- `waitForEvent(client, event, { timeoutMs, parse, match })` waits for the event itself, never a
  timer, and fails with the event, the client label and its instance:
  `Timed out after 5000 ms waiting for "message:new" on client "B" (instance test-api-2)`. It also
  fails at once if the client disconnects. `recordEvents` keeps the full list for tests that prove
  "this and nothing else" with a control event, and `waitForCount(n)` says how many arrived.
- Every other wait has a deadline (UL-470): `vi.waitFor` and `expect.poll` give up after 1000 ms
  by default, which a loaded machine overshoots. Use `waitFor(callback)` or pass `WAIT`
  (`{ timeout: 10_000, interval: 50 }`) from `support/wait.ts`, or explicit options where a spec
  bounds the time on purpose; ESLint refuses either call without a `timeout` (no options, or an
  options object without one) in `test/integration/`. A test whose waits may add up past the 15 s
  `testTimeout` takes `caseTimeout(waits)` as its third argument.
  A transaction that holds a lock while the spec waits for a request to queue on it
  (`pg_stat_activity`) takes `{ timeout: LOCK_HOLD_TIMEOUT_MS }`, so the wait's own error wins.
- Letters: `createMailbox()` from `support/mail.ts` stands in for `LogMailTransport.send`
  (`vi.spyOn(...).mockImplementation(mailbox.capture)`, `mailbox.reset()` before each test). Its
  waits settle on the letter's arrival: start `const letter = mailbox.nextMail()` before the
  request that sends it and await it after; `waitForCount(n)` and `waitForLetter(match, what)`
  cover the rest.
- `support/http.ts` has `createChannel`, `postMessage` and `getMessages`.
- The stand's hooks run around the spec's own (Vitest's `stack` order). A spec `afterEach` or
  `afterAll` that throws stops the hooks after it, the stand's cleanup included, so keep them
  from throwing.
- Redis database 1 separates keys and the stream, not pub/sub channels, which Redis shares across
  databases. Stop a local `pnpm dev` api while the suite runs, or its adapter may answer the test
  apps' cluster requests.

The specs:

- `stand.int-spec.ts` checks the stand itself: explicit instance ids, the reset, teardown, the
  store guards and the error texts.
- `messages.int-spec.ts` (UL-125, UL-126): 20 parallel POSTs to one channel get `seq` 1..20 with
  no gaps and no duplicates; retries with the same `clientMsgId`, also racing, make one row.
- `message-new.int-spec.ts` (UL-127, UL-132): a message sent on instance 1 reaches the client on
  instance 2 as `message:new` after the commit, and nothing is published for a rollback, a retry or
  a missing channel.
- `message-changes.int-spec.ts` (UL-460): an edit and a soft delete on instance 1 reach the author
  on instance 2 as `message:updated` and `message:deleted` after the commit; failed edits/deletes
  publish nothing.
- `reactions-realtime.int-spec.ts` (UL-247): a put and a take-back reach readers on both instances
  as `reaction:changed` (actor, emoji, the message's full counts) after the commit, once each; a
  repeated put and a take-back of a missing reaction publish nothing.
- `catch-up.int-spec.ts` (UL-130): `afterSeq`/`limit` pages and `hasMore` at the limit boundary;
  then a client that missed five messages while disconnected runs the web client's own `catchUp`
  (`@app/contracts`) over HTTP and gets all five once, in order, and `hasMore` resets it to the
  newest page.
- `phase2-exit.int-spec.ts` (UL-133), the phase 2 exit test: A on instance 1, B on instance 2
  behind a link; the link drops, A sends five at once, the link comes back and B's `catchUp` gets
  exactly those five, `seq` 3..7, once. A message that arrives live and again in the catch-up page
  is one row (it fails with the dedup in `mergeMessages` turned off). A retry with the same
  `clientMsgId` on the other instance returns the same message and sends no second `message:new`.
- `socket-auth.int-spec.ts` (UL-184), on two instances: a socket without a valid access token is
  refused (no token, malformed, forged, expired, a refresh token, a revoked or expired session, a
  deactivated account); an accepted one is in `user:{id}` and `session:{id}` only; a channel event
  published on instance 1 reaches exactly the channel's readers on both instances, and follows
  access changes on an open socket without any room change (UL-185, ADR-0006).
- `message-new.int-spec.ts` (UL-185, ADR-0006), on two instances: a removed member never gets a
  later private message, whether the removal raced the handshake, a stale channel-named room was
  joined afterwards, or Redis publishes were failing during it; removal from the workspace too;
  `channel:removed`, `channel:changed` and `channel:updated` reach the user; logout disconnects
  the session's sockets on both instances.
- `ended-sessions.int-spec.ts` (UL-810), on two instances: web push stops for the browser of an
  ended session (logout, session list, password reset, two-factor, refresh token reuse, expiry,
  another user in the browser) and
  only for it; a socket whose disconnect was lost gets no personal events after its replica's check.
- `realtime.int-spec.ts` (UL-124): without the Redis Streams adapter a broadcast stays on its app;
  with it, a broadcast from either app reaches both, `POST /api/debug/realtime/ping` crosses
  instances, a socket outside the room gets nothing, and `app.close()` leaves no Redis connection.
- `realtime-stream-trim.int-spec.ts` (UL-906): Redis answers a trimmed offset with the oldest kept
  entries and no error; the stream stays near `STREAM_MAX_LEN`; a replica lapped by a real trim
  closes its sockets, and a client that reconnects reads the missed message over REST.

#### Manual check on two replicas

```sh
docker compose --profile realtime up -d --build --wait
```

Connect two Socket.IO clients to `http://127.0.0.1:58080` without sharing cookies, so the `io_srv`
cookie puts them on different replicas, then
`curl -X POST http://127.0.0.1:58080/api/debug/realtime/ping`. The answer names the replica that
emitted, and both clients receive `debug:ping` with that `instanceId`.

## Image

`Dockerfile` builds from the repo root: a frozen pnpm install of `@app/api` and its workspace
dependencies, `prisma generate`, `tsc`, then `pnpm deploy --prod`. The runtime stage holds `dist`,
`package.json` and production `node_modules`, runs as uid 1000 and starts `node dist/main.js`. The
Prisma CLI is a production dependency and the image also carries `prisma/schema`,
`prisma/migrations` and `prisma.config.ts` (UL-162): in production the one-shot `migrate` service
of `compose.prod.yml` runs `prisma migrate deploy` from this image
([runbook](../../docs/prod-compose.md)). The api itself never migrates on start.

The Docker API runs compiled code without hot reload. After API source changes, rebuild and
recreate the replicas from the repo root:

```sh
docker compose --profile realtime up -d --build api
```

The dev compose (`compose.yaml`) does not apply migrations automatically: run `pnpm db:migrate`
separately from the host.
