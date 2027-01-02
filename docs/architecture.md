# Architecture overview

A short map of the system as the code on `main` builds it today. The decisions behind it are in
the [ADRs](adr/README.md); how to run the production stack is in
[prod-compose.md](prod-compose.md) and [server-setup.md](server-setup.md); how to run it locally
is in the [README](../README.md). Parts that are planned but not on `main` yet are marked with the
ticket that brings them.

## What runs

```mermaid
flowchart LR
  browser["Browser<br/>(apps/web, Socket.IO client)"]
  native["Native apps<br/>(mobile repository)"]
  cf["Cloudflare"]
  edge["Edge Traefik<br/>TLS, Let's Encrypt<br/>(compose.edge.yml)"]
  traefik["Stack Traefik<br/>sticky cookie io_srv"]
  web["web<br/>Next.js 16"]
  api1["api #1<br/>NestJS: REST + Socket.IO"]
  api2["api #2<br/>NestJS: REST + Socket.IO"]
  worker["worker<br/>BullMQ processors"]
  pg[("Postgres 18<br/>+ pgvector")]
  redis[("Redis 8<br/>Socket.IO streams, BullMQ")]
  s3[("SeaweedFS<br/>S3")]
  obs["Prometheus, Loki, Alloy,<br/>Grafana, GlitchTip"]

  browser --> cf
  native --> cf
  cf --> edge --> traefik
  traefik -- "everything else" --> web
  traefik -- "/api, /socket.io" --> api1 & api2
  api1 & api2 --> pg
  api1 & api2 <--> redis
  worker <--> redis
  worker --> pg
  api1 & api2 -.-> s3
  worker -.-> s3
  api1 & api2 -.-> obs
  web -.-> obs
```

| Part           | Where in the repo                                                               | Notes                                                                                                                                                                                                                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Edge           | `compose.edge.yml`, `infra/edge/routes.yml`                                     | One Traefik on 80/443 for every stack on the server (staging, production): TLS, trusts `X-Forwarded-For` from Cloudflare only, sends each host to its stack. [server-setup.md](server-setup.md).                                                                                                                                                                       |
| Stack Traefik  | `compose.prod.yml`, `compose.prod.server.yml`                                   | One origin (`APP_HOST`): `/api`, `/api/*`, `/socket.io/*` go to the api replicas, the rest to web. Pins a client to one replica with the `io_srv` cookie, which Socket.IO long-polling needs; `scripts/check-sticky.sh` proves it.                                                                                                                                     |
| web            | `apps/web` (FSD: `_app`, `_pages`, `widgets`, `features`, `entities`, `shared`) | Next.js standalone server. One Socket.IO client per tab, on the page's own origin (`shared/api/socket.ts`).                                                                                                                                                                                                                                                            |
| api × 2        | `apps/api/src/main.ts`, `app.module.ts`                                         | REST under `/api` and the Socket.IO gateway in one process. Two replicas by default (`API_REPLICAS`). Neither migrates on start: the one-shot `migrate` service runs `prisma migrate deploy` first.                                                                                                                                                                    |
| worker         | `apps/api/src/worker.ts`, `worker.module.ts`, `core/queue`                      | The api image with another entry point: a Nest application context with no HTTP listener. It runs the outbox relay and the processors for file previews, scheduled messages, push, task notifications, Telegram messages, standup reminders and GitHub webhooks (plus the diagnostic `debug.ping`). It is the `worker` service of `compose.prod.yml` (UL-254, UL-257). |
| Postgres       | `apps/api/prisma`                                                               | Postgres 18 with pgvector. The data model is [ADR-0003](adr/0003-data-model.md).                                                                                                                                                                                                                                                                                       |
| Redis          | `core/realtime`, `core/queue`                                                   | The Socket.IO Redis Streams adapter between the replicas, and BullMQ. On the internal `data` network, with a password.                                                                                                                                                                                                                                                 |
| S3 (SeaweedFS) | `compose.prod.yml` (`seaweedfs`, `s3-init`)                                     | Holds uploaded files and their previews. Only `core/storage` (`StorageService`) talks to it, for the api and the worker; the browser uploads and downloads through short-lived presigned links.                                                                                                                                                                        |
| Observability  | `compose.prod.observability*.yml`, `compose.prod.errors.yml`, `infra/`          | Metrics (Prometheus, node_exporter, cAdvisor, api `/metrics`), logs (Alloy → Loki), dashboards (Grafana), errors (GlitchTip). [ADR-0004](adr/0004-observability-alloy-glitchtip.md), [prod-compose.md](prod-compose.md#metrics).                                                                                                                                       |
| Contracts      | `packages/contracts`                                                            | zod schemas shared by web and api: REST bodies, socket events (`ServerToClientEvents`), error codes.                                                                                                                                                                                                                                                                   |

Networks: `edge` (Traefik, web, api; has a route out) and `data` (Postgres, Redis, S3 and their
clients; `internal`, nothing on it publishes a port). Details: [prod-compose.md](prod-compose.md#ports-and-networks).

## The path of a message

How `POST /api/channels/:channelId/messages` reaches a reader whose socket is on the other replica.
The protocol is [ADR-0001](adr/0001-realtime-protocol.md); who receives channel events is
[ADR-0006](adr/0006-channel-event-delivery.md), which replaces the channel rooms of ADR-0001 §4.

1. **Request.** The client sends the body with its own `clientMsgId`. Traefik routes it to either
   replica (REST does not need the sticky cookie).
2. **Checks** in `MessagesService.create` (`apps/api/src/modules/messages/messages.service.ts`):
   the channel must be readable (`AccessService.assertCanRead`, else `404`), a retry with the same
   `(authorId, clientMsgId)` returns the stored message and spends nothing, a new message needs
   `channel.message.send` (else `403`).
3. **Commit.** `MessagesRepository.create` locks the channel row, checks the send rule again under
   the lock, takes the next `seq` from `channels.last_seq` and inserts the message in one
   transaction. So `seq` has no gaps and no duplicates within a channel (UL-125).
4. **Publish, after the commit.** `RealtimePublisher.publishToChannel`
   (`core/realtime/realtime-publisher.ts`, bound to `RealtimeService`) reads, in a statement of
   its own, the live sessions of the users who may read the channel now
   (`AccessService.listReaderSessionIds`), and emits `message:new` to their `session:{id}` rooms.
   There are no `channel:{id}` rooms, so a stale room membership cannot leak an event.
5. **Other replica.** The emit goes through the Redis Streams adapter (`redis-streams.adapter.ts`)
   to every replica; each one delivers to its own sockets in those rooms.
6. **Client.** The web client applies `message:new` by `seq`. A gap in `seq`, or a reconnect, makes
   it fetch `GET …/messages?afterSeq=` and merge by id (`_pages/channel/view/model/messages.ts`,
   UL-130). Delivery over the socket is at most once; this catch-up is what makes the feed complete.

Edits and deletes follow the same path (`message:updated`, `message:deleted`).

Events about lost access are missed in the same way, and nothing tells afterwards whether there were
any. So after every reconnect the lists read before it (my work, saved messages, search, the board,
tasks, decisions, standup and task history, rosters, pins, the sidebar's channels and conversations,
notifications) are in doubt until a full read asked later succeeds (`shared/api/unconfirmed-data.ts`,
UL-1115). On screen they stay for two seconds at most; then, or when the read fails, the data leaves
the browser's memory and the list is loading or says that it could not be loaded. Its place keeps the
height it had where links follow or the page scrolls (`shared/ui/keep-height`).

A page where somebody types cannot lose its data with the list: the text would go too. For the
channel, its feed and its threads the data stays in the cache and is hidden in its place
(`keepsData`, `useUnconfirmedState`, `shared/ui/conceal`, UL-1120): at once when the reread fails,
otherwise after ten seconds (the feed's full read has ten of its own after a good catch-up). The
composer, its draft and an open editor stay, and nothing is sent until a full read succeeds. Live
events go on changing what is hidden and bring nothing back. A page of history keeps its rows when
the feed is read, so it comes back only once each of them has been read by number. The task card
does the same with the card, its discussion, linked messages and pull requests (`useUnconfirmed`,
`shared/ui/unconfirmed-notice`, UL-1123): what was typed stays and saving waits. While an own change
of the task is on its way, the card is not reread; the change ends with a read of its own. An answer
in the AI panel is hidden the same way. So is, in the windows opened from a message or a thread
("Create task", "Save as decision", "Suggest tasks"), the text that was taken from there and that
nobody has changed; those windows send nothing meanwhile (UL-1128). The project page, its settings
and its members do it too (UL-1127). Saving the settings sends only the texts that the person has
changed, with the stored values that they have seen: `PATCH` compares and writes under the lock of
the project row, and answers `409` with the stored project when a colleague has changed the same text
meanwhile, which is then replaced only after a question (UL-1129). Older clients send both texts
without such values, and replace what is there. The notification level is not read while the person's
own change of it is unanswered. The AI settings of a workspace are hidden the same way (UL-538). So
are the standup settings and the standup day with its answers and its AI summary (UL-1126): what the
person has typed or changed stays. The open day rereads itself, its thread and its summary after a
reconnect, once each, and waits for no read from before it. The standup settings are saved like those
of a project (UL-1042), in four parts that are compared whole: on or off, the channel, the schedule
(days, time and time zone) and the questions in their order.

## Where access is checked

The model is [ADR-0002](adr/0002-permission-model.md): deny by default, code asks for permissions,
not roles, and a resource the user cannot see answers `404`, not `403` (rule P-4).

- **HTTP.** `AuthGuard` is global (`modules/auth/auth.module.ts`). Every route declares
  exactly one of `@RequireAccess(...)` or `@Public()`. Any rule other than `authenticated`
  (a permission, a workspace permission, a platform permission) adds `AccessGuard`
  (`core/access/access.guard.ts`). `core/access/route-access.spec.ts` fails the build if a route
  has neither or both.
- **Services.** Channel, message and task rules need the row itself, so services call
  `AccessService` (`can`, `assertCanRead`) and repositories re-check under row locks inside the
  write transaction.
- **Sockets.** The handshake checks the access token and joins only `user:{id}` and
  `session:{id}`; the `connection` handler checks the session again after registration. Channel
  content reaches only the readers read after the commit (step 4 above), so a revoked session or
  a removed member gets nothing more even if its socket is still open. Personal events go to
  `user:{id}`: each replica disconnects its sockets of ended sessions every 15 s, in case the
  disconnect signal was lost ([ADR-0006](adr/0006-channel-event-delivery.md), amendment of UL-810).
- **Platform admin.** Routes with `kind: 'platform'` check `users.platform_role` and hide
  themselves as `404` from everyone else ([ADR-0007](adr/0007-platform-admin.md), still Proposed).
- **Search and files** check access when the request is made. Search limits the query to the
  channels `AccessService` lists as readable. `GET /files/:fileId/download` checks channel read on
  every call and answers `403` `file.download_forbidden` (not `404`) when it fails, an exception to
  rule P-4; a missing or unattached file answers `404`. The batch `POST /files/sign` (feed images
  and previews) marks an unreadable file `unavailable`, exactly like a missing one. A signed link
  cannot be revoked, so it stays valid until it expires: download links 120 s
  (`FILE_DOWNLOAD_URL_TTL_SECONDS`, can be shortened), batch links 600 s, upload links 300 s. A
  support session gets batch links only to images of PUBLIC channels, and no link past its own end.
  Their negative access tests are UL-423 (still open). The AI assistant has no endpoints yet, so it has no checks yet.

## What is deleted, and when

The worker's hourly `retention.sweep` (`apps/api/src/modules/retention`, UL-910) deletes old rows of
the service tables. The periods are in one place, `RETENTION_DAYS` in `retention.policy.ts`:

| Table               | Deleted                                                                     |
| ------------------- | --------------------------------------------------------------------------- |
| `notifications`     | 90 days after the notification was made, read or not, with its deliveries   |
| `sessions`          | 30 days after the session was revoked or expired, with the exceptions below |
| `ai_requests`       | 30 days after a `DONE`, `ERROR` or `CANCELLED` request ended                |
| `github_deliveries` | 30 days after the delivery was settled; a `PENDING` one never               |
| `outbox`            | 7 days after the relay queued the event (UL-901); a waiting one never       |

- Three kinds of ended sessions stay: the last one a person had (it is when they were last active, for
  the platform admin), those of a support sign-in whose end is not recorded yet, and those of a person
  who still has a push subscription without a session ([push.md](push.md)). A deleted session takes
  its push rows with it; the journal of support sign-ins keeps its row.
- The results of one commit's checks go in one statement, once all of them are old.
- No code reads an `outbox` row after the relay: the job carries the payload, and processors tell a
  repeat by the job id or by their own tables. A new processor must not look the row up either.
- `task_events` is never deleted: it is the history of a task, which people read. How long `audit_log`
  is kept is not decided yet; nothing deletes it.

## Further reading

- [README](../README.md): local setup, environment variables, scripts, CI, releases.
- [ADR index](adr/README.md).
- [prod-compose.md](prod-compose.md): the production stack, metrics, logs, dashboards.
- [server-setup.md](server-setup.md): the server, the edge, deploys, GlitchTip.
- [api-openapi.md](api-openapi.md), [i18n.md](i18n.md), [mail.md](mail.md).
