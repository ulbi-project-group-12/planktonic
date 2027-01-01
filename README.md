# planktonic

Welcome to planktonic, a Slack-like work messenger for development teams, built by
ulbi-project-group-12. The repository holds a Next.js web app, a NestJS api with its background-job
worker, the dev services in Docker, and the CI and release pipeline. It is in active development.

## Prerequisites

- **Node 26.13.0**, the version in `.nvmrc` (`nvm use` or `fnm use`). This is a documented exception
  to the 14-day rule (D-29): it comes from nodejs.org, not npm. `engines` accepts any later Node 26
  (`>=26.13.0 <27`), so a newer 26.x also installs; CI and the images use 26.13.0.
- **pnpm 12.15.0**. Node 26 does not bundle corepack, so install it with npm:

  ```sh
  npm i -g pnpm@12.15.0
  ```

  The alternative is the official standalone installer with `PNPM_VERSION=12.15.0` set. Any pnpm 12
  switches itself to the `packageManager` version in `package.json`.

- **Docker** with **Compose v2.24 or newer** (Docker Desktop, or Docker Engine with the compose
  plugin). It runs Postgres, Redis and the S3 store for local development, so it is required (plus,
  on demand, two API replicas behind Traefik: profile `realtime`).
- **Git.**

On Windows, run the commands in WSL2 or PowerShell; `cp` works in both. nvm-windows does not read
`.nvmrc`, so run `nvm use 26.13.0` there.

## Quick start

From zero to a running stack:

```sh
git clone https://github.com/ulbi-project-group-12/planktonic.git
cd planktonic
nvm use                          # or: fnm use
pnpm install --frozen-lockfile
cp .env.example .env
pnpm services:up
pnpm db:migrate
pnpm db:seed
pnpm dev
```

- `cp .env.example .env` gives working local values; nothing needs editing for a first run.
  Another checkout of this repository already running its dev stack? Read
  [Local services](#local-services) first: both would share one stack and one database.
- `pnpm services:up` starts Postgres, Redis, SeaweedFS (S3) and Mailpit in the background. It
  returns once Postgres, Redis and SeaweedFS are healthy and the one-shot `s3-init` job has created
  the dev bucket (Mailpit is not waited for).
- `pnpm db:migrate` applies the committed database migrations.
- `pnpm db:seed` upserts the development fixtures: two users, workspace `dev`, project `DEV` and
  the test channel.
- `pnpm dev` starts the web app, the api and the background-job worker together and keeps
  running.

Then open:

- the web app: http://localhost:3000, and sign in as `owner@users.invalid` with password
  `owner-dev-password` (see [Development seed data](#development-seed-data))
- the api health check: http://localhost:3001/api/health (and http://localhost:3001/api/health/ready
  for the database check)
- the Mailpit inbox, where every letter the api sends in development lands:
  http://127.0.0.1:58025 ([docs/mail.md](docs/mail.md))

To stop, press `Ctrl+C` in the `pnpm dev` terminal, then run `pnpm services:down`. The data stays
in Docker volumes; `pnpm services:reset` deletes it (database, Redis and bucket).

The two api replicas behind Traefik are opt-in (compose profile `realtime`); see
[API replicas and Traefik](#api-replicas-and-traefik-ul-123).

The install also enables the husky pre-commit hook.

## Development seed data

`pnpm db:seed` creates the development fixtures on a clean database and is safe to re-run: it
updates the same rows instead of creating duplicates. The seed runs only with `NODE_ENV` unset,
empty, `development` or `test`, so `production` (or a typo) is refused; every password below is
development-only.

| Email                  | Password              | Workspace `dev` role | Project `DEV` role |
| ---------------------- | --------------------- | -------------------- | ------------------ |
| `owner@users.invalid`  | `owner-dev-password`  | `OWNER`              | `ADMIN`            |
| `member@users.invalid` | `member-dev-password` | `MEMBER`             | `MEMBER`           |

### Long-history channel (UL-188) and load seed (UL-425)

`pnpm db:seed:long-history` fills the `long-history` channel of workspace `dev` with
`SEED_MESSAGE_COUNT` messages (default 5000, `seq` 1..N gapless, `last_seq` updated). It is
idempotent — a re-run replaces the channel's messages inside one transaction — and refuses to
touch any other channel. It needs `pnpm db:seed` first and the same `NODE_ENV` guard; it is a
development fixture for the virtualization spike, the demo and the load tests, never for
production: run it only locally or on a test stand.

`pnpm db:seed:load` is the same seed with the load-test defaults (UL-426, UL-428): 10 000
messages and 50 extra users, each a `MEMBER` of workspace `dev`, project `DEV` and the channel,
so the channel opens under any of them. The users are separate accounts because rate limits count
per user. Messages are spread over all channel members, have bodies of different lengths and
stable `clientMsgId` keys (UUIDv5 of the channel and `seq`), so two runs in a row leave the same
rows. Users are only added, never removed.

| Variable             | Default (`long-history` / `load`) | Meaning                                       |
| -------------------- | --------------------------------- | --------------------------------------------- |
| `SEED_MESSAGE_COUNT` | `5000` / `10000`                  | Messages in the channel, `seq` 1..N           |
| `SEED_USER_COUNT`    | `0` / `50`                        | Extra users `load-01@users.invalid`… (≤ 999)  |
| `SEED_USER_PASSWORD` | `load-dev-password`               | Password of every extra user (≥ 8 characters) |

The extra users sign in as `load-01@users.invalid` … `load-50@users.invalid` (two digits, three
from 100 up) with the development-only password above. Attachments are not seeded yet: the file
model of phase 7 is not in the schema.

## Local services

`compose.yaml` (dev only; the production stack is `compose.prod.yml`, see
[Production compose](#production-compose-ul-162)) runs these services. The
compose project is named `app` (`name:` in `compose.yaml`; containers are `app-api-1`, `app-api-2`, …), and every port binds to
`127.0.0.1` only. A second checkout or git worktree that runs its own stack must set a different
`COMPOSE_PROJECT_NAME` in its `.env` (and other ports), or both share one stack and one database.

**Upgrading an existing checkout.** Before this change the project was named after the checkout
folder (usually `planktonic`), so your old database and bucket live in volumes like
`planktonic_pgdata`. With `name: app` compose starts with fresh, empty volumes. Either run
`pnpm db:migrate` again on the new ones, or keep the old data by adding
`COMPOSE_PROJECT_NAME=planktonic` to your `.env`. Old containers can be removed with
`docker compose -p planktonic --profile "*" down` (add `-v` to delete the old data).

| Service     | Image (pinned by digest)         | Host port                 | Purpose                                                                           |
| ----------- | -------------------------------- | ------------------------- | --------------------------------------------------------------------------------- |
| `postgres`  | `pgvector/pgvector:0.8.6-pg18`   | `55432` (`POSTGRES_PORT`) | Postgres 18 with the `vector` extension (init SQL)                                |
| `redis`     | `redis:8.10.2`                   | `56379` (`REDIS_PORT`)    | Redis 8, append-only; Socket.IO Streams adapter                                   |
| `seaweedfs` | `chrislusf/seaweedfs:4.51`       | `58333` (`S3_PORT`)       | S3-compatible object storage (`server -s3`)                                       |
| `mailpit`   | `axllent/mailpit:v1.33.1`        | `51025`, `58025`          | Catches dev mail: SMTP on `MAILPIT_SMTP_PORT`, web inbox on `MAILPIT_UI_PORT`     |
| `s3-init`   | `chrislusf/seaweedfs:4.51`       | none                      | One-shot job: creates the dev bucket, safe to re-run                              |
| `api`       | Built from `apps/api/Dockerfile` | none                      | Profile `realtime`: two NestJS replicas, internal port `3001`                     |
| `worker`    | Built from `apps/api/Dockerfile` | none                      | Profile `realtime`: the BullMQ worker, `node dist/worker.js` (UL-254)             |
| `web`       | Built from `apps/web/Dockerfile` | none                      | Profile `realtime`: the Next.js app behind Traefik, internal port `3000` (UL-128) |
| `traefik`   | `traefik:v3.7.16`                | `58080` (`TRAEFIK_PORT`)  | Profile `realtime`: load balancing and sticky sessions                            |

Why SeaweedFS and not Garage (D-09): SeaweedFS is Apache-2.0 and runs the whole S3 store in a
single container, and it is the first option in the stack research. MinIO CE no longer ships
images.

`pnpm services:up` returns when `s3-init` exits 0, which happens only after Postgres, Redis and
SeaweedFS are healthy (plain `docker compose up --wait` fails on a one-shot job). `pnpm services:down` stops the
whole stack, the `realtime` replicas included (`--profile "*"`), and keeps the data;
`pnpm services:reset` also deletes the volumes (database, Redis and the
bucket), so run `pnpm db:migrate` again afterwards.

Traefik discovers the API containers through the Docker socket and routes `/api` and
`/socket.io` to their internal port `3001`. Every other path goes to the web container's port
`3000` with router priority 1, so `/api` and `/socket.io` always go to the API. The `io_srv`
sticky cookie keeps a client on the same replica. The API serves Socket.IO through the Redis Streams adapter (UL-124); the profile
sets `REALTIME_DEBUG=true`, so a diagnostic ping crosses replicas. Access logs are enabled, and the entrypoint idle
timeout is 60 seconds. See [API realtime checks](apps/api/README.md#manual-check-on-two-replicas).

The API healthcheck calls `/api/health` every 10 seconds, with a 5-second timeout, 3 retries and
a 20-second start period. It checks liveness only. `restart: unless-stopped` restarts exited
containers; an `unhealthy` status alone does not restart them.

## API replicas and Traefik (UL-123)

Two NestJS API replicas run behind Traefik (`v3.7.16`) in Docker Compose. They sit in the compose
profile `realtime`, so the everyday `pnpm services:up` + `pnpm dev` never builds them; start them
when you work on realtime (UL-123, UL-124, UL-130, UL-133). Stop the host `pnpm dev` api first or
leave it: the replicas are reached through Traefik on `TRAEFIK_PORT`, not on `3001`.

- **Routing:** `/api` and `/socket.io` → API port `3001`; everything else → web port `3000`.
- **Load balancing:** Round Robin with sticky cookie `io_srv`.
- **Health:** `GET /api/health` returns `instanceId` to identify the replica.
- **Access:** `http://127.0.0.1:58080` (`TRAEFIK_PORT` in `.env`); the prototype page is
  `http://127.0.0.1:58080/prototype` (see [Prototype page](apps/web/README.md#prototype-page-ul-128)).

### Run and verify

```bash
docker compose --profile realtime up -d --build
docker compose --profile realtime ps api
curl http://127.0.0.1:58080/api/health
```

Both API replicas should be `healthy`. Requests without cookies are distributed between replicas; requests with the `io_srv` cookie stay on the same replica. If one replica stops, the other continues serving requests.

```bash
# Sticky: five requests sharing the same cookie jar
for i in {1..5}; do
  curl -s -c /tmp/io-jar -b /tmp/io-jar \
    http://127.0.0.1:58080/api/health
  echo
done

# Round Robin: five requests without cookies
for i in {1..5}; do
  curl -s http://127.0.0.1:58080/api/health
  echo
done
```

Compare `instanceId` in the responses: it should stay the same with the cookie and vary across
replicas without it. Replace `58080` if you changed `TRAEFIK_PORT`. The loops work in Bash and Zsh.

## Load scenario (UL-426)

`pnpm load:run` starts 50 Socket.IO clients split evenly over the api replicas behind Traefik,
each signed in as its own load user, each sending messages with its own `clientMsgId` into the
`long-history` channel. Then it reconciles the sent keys against the database (the REST history
after the seq it saw before sending) and against the `message:new` events every client got, and
prints: sent, stored, received per client, losses, duplicates, order breaks and p50/p95 of send →
`message:new`. It exits 0 only for a clean run: nothing lost or duplicated, `seq` gapless, every
client in order, clients on `LOAD_EXPECTED_INSTANCES` replicas split evenly (checked with the
`io_srv` cookie against `GET /api/health`). Exit 1 is a failed check, 2 a broken setup.

```bash
docker compose --profile realtime up -d --build    # two api replicas behind Traefik on 58080
pnpm db:seed && pnpm db:seed:load                   # 50 load users and the channel (UL-425)
LOAD_CLIENTS=5 LOAD_MESSAGES_PER_CLIENT=10 pnpm load:run   # small run first
pnpm load:run
```

| Variable                   | Default                  | Meaning                                       |
| -------------------------- | ------------------------ | --------------------------------------------- |
| `LOAD_BASE_URL`            | `http://127.0.0.1:58080` | Traefik in front of the replicas              |
| `LOAD_CLIENTS`             | `50`                     | Clients, user `load-NN` each (≤ seeded users) |
| `LOAD_MESSAGES_PER_CLIENT` | `20`                     | Messages each client sends                    |
| `LOAD_SEND_INTERVAL_MS`    | `1000`                   | Pause between one client's sends              |
| `LOAD_SETTLE_MS`           | `10000`                  | How long to wait for the last deliveries      |
| `LOAD_EXPECTED_INSTANCES`  | `2`                      | Replicas the clients must be split over       |
| `LOAD_MAX_SEND_ATTEMPTS`   | `5`                      | Tries per message on 429, 5xx or no answer    |
| `LOAD_CHANNEL_ID`          | the `long-history` id    | Channel to send into                          |
| `LOAD_PASSWORD`            | the load seed's password | Password of the load users                    |
| `LOAD_COOKIE_NAME`         | `io_srv`                 | Traefik's sticky cookie                       |

A retry resends the same `clientMsgId`, so the server's idempotent send keeps it a single row; a
429 waits for `Retry-After`. The production compose works the same way with
`LOAD_BASE_URL=http://localhost:58180`, but its database is on an internal network and the seeds
refuse `NODE_ENV=production`, so the load users must be seeded there another way first.

## Production compose (UL-162)

`compose.prod.yml` runs the stack the server will run: web, two api replicas, Postgres, Redis and
S3 behind Traefik `v3.7.17`, from ready-built images. Only Traefik's HTTP port is published
(`127.0.0.1:58180` locally); Postgres, Redis, S3 and every metrics endpoint stay on internal
networks. Migrations are a separate one-shot `migrate` service that uses the api image.

```bash
cp .env.prod.example .env.prod   # then fill in the five empty secrets
docker compose --env-file .env.prod -f compose.prod.yml -f compose.prod.build.yml build
docker compose --env-file .env.prod -f compose.prod.yml up -d
scripts/check-sticky.sh http://localhost:58180
docker compose --env-file .env.prod -f compose.prod.yml down -v
```

`scripts/check-sticky.sh` proves the sticky cookie: requests without `io_srv` reach both
replicas, requests with one cookie value always reach the same `instanceId`, and a Socket.IO
long-polling session is refused by the other replica. The full runbook (ports, networks,
environment, deploying a tag) is [docs/prod-compose.md](docs/prod-compose.md).

## Browser e2e tests

`pnpm e2e` runs the Playwright browser harness. It uses its own `app_e2e` database, Redis logical
database and ports, applies migrations and the dev seed, starts the real web app and api, and
checks the registration → sign-in → protected-page → sign-out path in Chromium.

```sh
pnpm --filter @app/e2e exec playwright install chromium   # once per machine
pnpm e2e
```

`pnpm e2e:multi` runs the multi-instance tests (UL-197): two users in two browsers, each bound
to a different api replica behind Traefik, on a realtime compose stand of its own;
`pnpm e2e:multi down` removes that stand.

The harness never deletes the development database or volumes. Test users are generated with
unique emails, so repeat runs are expected to pass. Rules for writing browser tests (accessible
locators, no timer sleeps, per-test data, saved login state) and debugging instructions are in
[e2e/README.md](e2e/README.md).

## Environment variables

`cp .env.example .env` gives you working local values; compose, the api, the worker and the Prisma
CLI read the root `.env` (the api, the worker and the Prisma CLI only in development, never under
`NODE_ENV` `test` or `production`; a variable exported in the shell wins over the file). `.env` is
git-ignored. Every value below is an obviously-dev default: real secrets never go into
`.env.example` or the repository, and CI/CD reads them from GitHub secrets. Compose uses the same
values as its defaults, so the services also start without a `.env`.

**The web app does not read the root `.env`.** Next.js loads env files from `apps/web` only, and
none is committed there. The web variables below reach `pnpm dev` only when exported in the shell,
for example `NEXT_PUBLIC_API_MOCKING=true pnpm dev --filter=@app/web`.

The api's variables are validated by the zod schema in `apps/api/src/core/config/env.ts` at startup
(the worker uses the same schema); an invalid value stops the api with a message that names the
variable, never its value. An empty value (`NAME=`) counts as unset and means the default.

The Docker API receives `API_HOST=0.0.0.0`, `API_METRICS_ENABLED=true`,
`API_METRICS_HOST=0.0.0.0`, `API_PORT=3001` and a
`DATABASE_URL` built from the `POSTGRES_*` credentials with the internal address
`postgres:5432`. It does not use the host's `DATABASE_URL` or `API_PORT` from `.env`. Host
development and Prisma CLI commands use the loopback connection below.

The servers use other files: `.env.prod.example` lists the variables of `compose.prod.yml`, and
[docs/prod-compose.md](docs/prod-compose.md) explains them. They are not repeated here.

### App, api and web

| Variable                                                                      | Purpose                                                                                                                                                                                                                                                                                       | Local example value                                  | Read by                                      |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------- |
| `NODE_ENV`                                                                    | Node environment (`development`, `test` or `production`)                                                                                                                                                                                                                                      | empty (each tool's default)                          | `@app/api` env schema, the seed scripts      |
| `APP_VERSION`                                                                 | Version string of a release image; the Sentry release                                                                                                                                                                                                                                         | empty                                                | release images (build-arg); Sentry in both   |
| `PRODUCT_NAME`                                                                | The name in letters; the UI bakes in `packages/config/product.ts` instead                                                                                                                                                                                                                     | empty (the image's product-name file)                | `@app/api` mail (production); release images |
| `PRODUCT_SLUG`                                                                | Slug override (URLs, image names)                                                                                                                                                                                                                                                             | empty                                                | reserved (no local reader yet)               |
| `JWT_ACCESS_SECRET`                                                           | Dev-only access-token signing secret, 32+ chars (`503` if unset)                                                                                                                                                                                                                              | `dev-only-access-token-secret-not-for-production`    | `@app/api`                                   |
| `JWT_REFRESH_SECRET`                                                          | Dev-only refresh-token signing secret, 32+ chars; must differ from the access secret                                                                                                                                                                                                          | `dev-only-refresh-token-secret-not-for-production`   | `@app/api`                                   |
| `TWO_FACTOR_ENCRYPTION_KEYS`                                                  | Dev-only versioned 2FA keys (`v<N>:<base64>`, comma-separated, first current; `503` if unset)                                                                                                                                                                                                 | `v1:ZGV2LW9ubHktdHdvLWZhY3Rvci1rZXktMzItYnl0ZXM=`    | `@app/api`                                   |
| `AI_KEYS_ENCRYPTION_KEYS`, `AI_BYOK_ALLOWED_HOSTS`                            | Own AI provider of a workspace (UL-537): key ring in the same format, and internal hosts let through                                                                                                                                                                                          | empty                                                | `@app/api`                                   |
| `AI_BYOK_CLOSED_ADDRESSES`                                                    | IP addresses or ranges no own AI provider may have besides the internal ones (UL-950): your own servers                                                                                                                                                                                       | empty                                                | `@app/api`                                   |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_ROOM_PREFIX` | Voice rooms (UL-441), all four or none; `LIVEKIT_ROOM_PREFIX` (`staging`, `prod`) starts every room name, since environments share one LiveKit server; empty: voice off (`503`). The secret must be ≥ 32 chars, so `livekit-server --dev` (`devkey`/`secret`) needs a config-file key instead | empty                                                | `@app/api`                                   |
| `ENABLE_PROTOTYPES`                                                           | Serve `/prototype`, `/api-demo` (`true`/`false`)                                                                                                                                                                                                                                              | empty (on under `next dev`, off in a built app)      | web server (shell env); compose `web`        |
| `AI_PANEL_ENABLED`                                                            | Show the AI panel, "Suggest tasks" in a thread and the standup summary (exactly `true`; off until the AI spending limits are in)                                                                                                                                                              | empty (off)                                          | web server (shell env); compose `web`        |
| `NEXT_PUBLIC_API_MOCKING`                                                     | `true` serves every REST request from MSW mocks in `next dev`                                                                                                                                                                                                                                 | not in `.env.example` (shell only)                   | web ([Mocks](apps/web/README.md#mocks))      |
| `API_PORT`                                                                    | Port the api listens on; the web dev server proxies `/api` and `/socket.io` to it                                                                                                                                                                                                             | `3001`                                               | `@app/api`; web `next dev` (shell env)       |
| `API_INTERNAL_URL`                                                            | Internal api base URL for the Next server's `/api/auth/web-providers` fetch; empty falls back to `http://127.0.0.1:<API_PORT or 3001>`, compose sets `http://api:3001`                                                                                                                        | empty                                                | web server (shell env, compose `web`)        |
| `API_HOST`                                                                    | Interface the api binds to (the api image sets `0.0.0.0`)                                                                                                                                                                                                                                     | empty (`127.0.0.1`, loopback only)                   | `@app/api`                                   |
| `API_BEHIND_TRAEFIK`                                                          | Behind Traefik; alone, trusts one Docker-network proxy's `X-Forwarded-For` for the per-IP limits                                                                                                                                                                                              | empty (`false`)                                      | `@app/api`; compose sets `true`              |
| `API_TRUSTED_PROXIES`                                                         | Proxies that may name the visitor: addresses, CIDR ranges, `loopback`, `uniquelocal`, `linklocal`                                                                                                                                                                                             | empty (`loopback,uniquelocal` behind Traefik)        | `@app/api`; server: docs/server-setup.md     |
| `API_TRUSTED_PROXY_HOPS`                                                      | At most this many trusted proxies in front of the api (1–10)                                                                                                                                                                                                                                  | empty (`1`)                                          | `@app/api`; the server sets `3`              |
| `API_METRICS_ENABLED`                                                         | Start the separate Prometheus metrics listener (`true`/`false`)                                                                                                                                                                                                                               | empty (`false`: no second listener)                  | `@app/api`; the api image sets `true`        |
| `API_METRICS_PORT`                                                            | Port of the metrics listener when it is on; must differ from `API_PORT`                                                                                                                                                                                                                       | `9464`                                               | `@app/api`                                   |
| `API_METRICS_HOST`                                                            | Metrics interface to bind (the api image sets `0.0.0.0`)                                                                                                                                                                                                                                      | empty (`127.0.0.1`, loopback only)                   | `@app/api`                                   |
| `API_LOG_LEVEL`                                                               | Level of the api's JSON log (`fatal` … `trace`, `silent`)                                                                                                                                                                                                                                     | empty (`info`; `silent` under `NODE_ENV=test`)       | `@app/api`                                   |
| `SENTRY_DSN`                                                                  | GlitchTip DSN for error reports; empty is off ([Errors](apps/api/README.md#errors))                                                                                                                                                                                                           | empty (off)                                          | `@app/api`; web server (shell env)           |
| `SENTRY_ENVIRONMENT`                                                          | Environment the error events are filed under                                                                                                                                                                                                                                                  | empty (api: `NODE_ENV`; web: `production`)           | `@app/api`; web server (shell env)           |
| `MOBILE_MIN_VERSION_IOS`                                                      | Lowest iOS app version served (`1.4.0`); an older app gets `426`                                                                                                                                                                                                                              | empty (`0.0.0`, no minimum)                          | `@app/api`                                   |
| `MOBILE_MIN_VERSION_ANDROID`                                                  | Lowest Android app version served; an older app gets `426`                                                                                                                                                                                                                                    | empty (`0.0.0`, no minimum)                          | `@app/api`                                   |
| `MOBILE_STORE_URL_IOS`                                                        | `https://` App Store page sent with the `426`                                                                                                                                                                                                                                                 | empty (none)                                         | `@app/api`                                   |
| `MOBILE_STORE_URL_ANDROID`                                                    | `https://` Google Play page sent with the `426`                                                                                                                                                                                                                                               | empty (none)                                         | `@app/api`                                   |
| `VAPID_PUBLIC_KEY`                                                            | Web push (UL-361): base64url public key from `npx web-push generate-vapid-keys`                                                                                                                                                                                                               | empty (web push off; all three VAPID values or none) | `@app/api`                                   |
| `VAPID_PRIVATE_KEY`                                                           | The matching base64url private key (secret)                                                                                                                                                                                                                                                   | empty                                                | `@app/api`                                   |
| `VAPID_SUBJECT`                                                               | `mailto:` address or `https://` URL the push services may contact                                                                                                                                                                                                                             | empty                                                | `@app/api`                                   |
| `GITHUB_OAUTH_CLIENT_ID`                                                      | GitHub OAuth app client id; both or neither; empty disables GitHub sign-in                                                                                                                                                                                                                    | empty (GitHub sign-in off)                           | `@app/api`                                   |
| `GITHUB_OAUTH_CLIENT_SECRET`                                                  | GitHub OAuth app secret; only in your own `.env`, never in the repository                                                                                                                                                                                                                     | empty                                                | `@app/api`                                   |

To try GitHub sign-in locally, create a personal OAuth app whose callback is
`http://localhost:3000/api/auth/github/callback` and put its two values into your `.env`.

### Database, Redis and S3

| Variable               | Purpose                                                                     | Local example value                                     | Read by                                     |
| ---------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------- |
| `POSTGRES_DB`          | Database created on the first start                                         | `app`                                                   | compose `postgres`                          |
| `POSTGRES_USER`        | Database owner role created on the first start                              | `app`                                                   | compose `postgres`                          |
| `POSTGRES_PASSWORD`    | Dev-only password for `POSTGRES_USER`                                       | `app_dev_password`                                      | compose `postgres`                          |
| `POSTGRES_PORT`        | Host port for Postgres                                                      | `55432`                                                 | compose `postgres`                          |
| `DATABASE_URL`         | Connection string; must match the four values above                         | `postgresql://app:app_dev_password@127.0.0.1:55432/app` | `@app/api`, Prisma CLI, the seed scripts    |
| `REDIS_PORT`           | Host port for Redis                                                         | `56379`                                                 | compose `redis`                             |
| `REDIS_URL`            | Redis connection; must match `REDIS_PORT`                                   | `redis://127.0.0.1:56379`                               | `@app/api` (realtime, queues), the worker   |
| `REALTIME_DEBUG`       | Diagnostic room and `POST /api/debug/realtime/ping`                         | empty (`false`)                                         | `@app/api`; compose `realtime` sets `true`  |
| `QUEUE_DEBUG`          | `POST /api/debug/queue/ping` enqueues a job the worker logs                 | empty (`false`)                                         | `@app/api`; compose `realtime` sets `true`  |
| `S3_PORT`              | Host port for the S3 gateway                                                | `58333`                                                 | compose `seaweedfs`                         |
| `S3_ENDPOINT`          | S3 endpoint the api and the worker call; must match `S3_PORT` (required)    | `http://127.0.0.1:58333`                                | `@app/api`, the worker                      |
| `S3_PUBLIC_ENDPOINT`   | S3 endpoint the browser calls; presigned links are signed for it (required) | `http://127.0.0.1:58333`                                | `@app/api`                                  |
| `S3_REGION`            | S3 region (SeaweedFS accepts any; required)                                 | `us-east-1`                                             | `@app/api`, the worker                      |
| `S3_BUCKET`            | Dev bucket                                                                  | `app-dev`                                               | compose `s3-init`, `@app/api`, the worker   |
| `S3_ACCESS_KEY_ID`     | Dev-only S3 access key (the gateway's admin identity)                       | `dev-access-key`                                        | compose `seaweedfs`, `@app/api`, the worker |
| `S3_SECRET_ACCESS_KEY` | Dev-only S3 secret key paired with `S3_ACCESS_KEY_ID`                       | `dev-secret-key`                                        | compose `seaweedfs`, `@app/api`, the worker |
| `S3_FORCE_PATH_STYLE`  | Path-style S3 URLs (bucket in the path), needed by SeaweedFS                | `true`                                                  | `@app/api`, the worker                      |

### Mail

The transports and the production rules are in [docs/mail.md](docs/mail.md).

| Variable            | Purpose                                                           | Local example value                  | Read by           |
| ------------------- | ----------------------------------------------------------------- | ------------------------------------ | ----------------- |
| `MAILPIT_SMTP_PORT` | Host port of Mailpit's SMTP server                                | `51025`                              | compose `mailpit` |
| `MAILPIT_UI_PORT`   | Host port of the Mailpit web inbox                                | `58025`                              | compose `mailpit` |
| `MAIL_TRANSPORT`    | `resend`, `smtp`, `log` or `disabled`                             | empty (`smtp`, as `SMTP_URL` is set) | `@app/api`        |
| `SMTP_URL`          | SMTP server for `smtp`; must match `MAILPIT_SMTP_PORT`            | `smtp://127.0.0.1:51025`             | `@app/api`        |
| `MAIL_FROM`         | Sender of every letter                                            | `Dev <noreply@localhost.test>`       | `@app/api`        |
| `RESEND_API_KEY`    | Resend API key (servers only)                                     | empty                                | `@app/api`        |
| `APP_PUBLIC_URL`    | Web origin that links in letters and the GitHub callback point to | empty (`http://localhost:3000`)      | `@app/api`        |

### Compose

| Variable               | Purpose                                                                               | Local example value   | Read by           |
| ---------------------- | ------------------------------------------------------------------------------------- | --------------------- | ----------------- |
| `TRAEFIK_PORT`         | Host HTTP port for Traefik (profile `realtime`)                                       | `58080`               | compose `traefik` |
| `COMPOSE_PROJECT_NAME` | Compose project name; set it in a second checkout ([Local services](#local-services)) | commented out (`app`) | compose           |

Tooling reads a few more variables that never go into `.env`: `SEED_MESSAGE_COUNT`
([Long-history channel](#long-history-channel-ul-188)), `OPENAPI_EXPORT_PATH` and `ORVAL_CHECK_DIR`
(set by `scripts/check-generated-api.mjs`), `CI`, and the source-map upload settings `SENTRY_AUTH_TOKEN`,
`SENTRY_URL`, `SENTRY_ORG`, `SENTRY_PROJECT` of the web image build
([apps/web/README.md](apps/web/README.md#error-reporting-sentry-sdk--glitchtip-ul-177)).

Use `127.0.0.1`, not `localhost`, in `DATABASE_URL`, `REDIS_URL`, `SMTP_URL` and `S3_ENDPOINT`: the
services bind to IPv4 loopback only.

## Health endpoints

- `GET /api/health`: liveness. It never touches the database, so it answers 200 while the process
  runs. The response also includes a nonempty `instanceId` from the hostname; in Docker it
  identifies the replica serving the request.
- `GET /api/health/ready`: readiness. It runs `SELECT 1` through Prisma and answers 503
  (`database unreachable`, no connection details) when Postgres is down. The api log names the
  cause without values, e.g. `database readiness failed: P2010 AuthenticationFailed 28P01`.

Phase 4 smoke-checks `GET /api/health` on each api replica after a deploy; `/api/health/ready` is
what a load balancer can gate traffic on (D-12). The current Compose healthcheck uses `/api/health`. `/api/health/ready` also checks the database;
Traefik does not currently have an explicit active readiness probe configured.

The API e2e tests start the app with an unreachable test database: liveness must return 200 with
a nonempty `instanceId`, and readiness must return 503 without leaking connection details.

## Troubleshooting

- **A port is already in use** (`port is already allocated` from Docker, or `EADDRINUSE` from
  `pnpm dev`). Find the process with `lsof -i :<port>` (macOS, Linux) or
  `netstat -ano | findstr :<port>` (Windows) and stop it. Or pick other ports in your `.env`:
  `POSTGRES_PORT`, `REDIS_PORT`, `S3_PORT`, `MAILPIT_SMTP_PORT`, `MAILPIT_UI_PORT`, `TRAEFIK_PORT`
  or `API_PORT` (host API only). When you change `POSTGRES_PORT`, change the port in
  `DATABASE_URL` too; for `REDIS_PORT`, `S3_PORT` and `MAILPIT_SMTP_PORT`, change `REDIS_URL`,
  `S3_ENDPOINT` and `SMTP_URL`. Then run `pnpm services:down && pnpm services:up`.
- **The web app shows network errors after `API_PORT` changed.** The web dev server proxies `/api`
  and `/socket.io` to `API_PORT`, but it does not read the root `.env`, so it keeps `3001`. Export
  the port for both: `API_PORT=3101 pnpm dev`.
- **Another checkout's stack answers.** Every checkout without its own `COMPOSE_PROJECT_NAME` uses
  the compose project `app`, so `pnpm services:up` in a second clone or worktree reuses (or fights
  over the ports of) the first one's containers and database, and `pnpm services:reset` deletes its
  data. Give the second checkout its own `COMPOSE_PROJECT_NAME` and ports in its `.env`
  ([Local services](#local-services)).
- **Docker is not running** (`Cannot connect to the Docker daemon`, or `docker info` fails). Start
  Docker Desktop, or the daemon on Linux (`sudo systemctl start docker`), and run
  `pnpm services:up` again. If `docker ps` itself hangs, the daemon is stuck: restart Docker
  Desktop (or `sudo systemctl restart docker`).
- **Wrong Node version.** `pnpm install` stops with `ERR_PNPM_UNSUPPORTED_ENGINE`. Run `nvm use`
  (or `fnm use`; `nvm use 26.13.0` on nvm-windows) and check that `node -v` prints `v26.13.0`.
- **`Prisma only supports Node.js versions 20.19+, 22.12+, 24.0+`** in the `pnpm install` output.
  The Prisma preinstall check does not know Node 26 yet; it is a warning, the install succeeds and
  Prisma works.
- **`pnpm services:up` hangs or fails.** A service did not become healthy. Look at its log with
  `docker compose logs postgres` (or `redis`, `seaweedfs`, `mailpit`, `s3-init`, `api`, `traefik`) and
  `docker compose ps`. Resetting stale volumes with `pnpm services:reset` deletes their data.
- **`/api/health/ready` returns 503.** Postgres is not reachable: inspect
  `docker compose logs api postgres`. For a host API, check that `DATABASE_URL` matches
  `POSTGRES_PORT`; the Docker API
  connects to `postgres:5432`. Apply migrations separately with `pnpm db:migrate`.
- **Traefik returns 502 or 503.** Check `docker compose --profile realtime ps` and
  `docker compose logs api traefik`. After API source changes, run
  `docker compose --profile realtime up -d --build api`.
- **Steiger fails with `EMFILE: too many open files, watch`.** Retry with polling:
  `CHOKIDAR_USEPOLLING=1 pnpm --filter @app/web lint:fsd` (POSIX shells).
- **Dependency errors.** `ERR_PNPM_IGNORED_BUILDS` and `ERR_PNPM_NO_MATURE_MATCHING_VERSION` come
  from the supply-chain rules; see [Dependency rules](#dependency-rules).

## Scripts

| Script                                     | What it does                                                                                                     |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                                 | Web (:3000), api (:3001) and the worker in watch mode through Turbo (never cached)                               |
| `pnpm services:up`                         | Start the dev services and wait until the bucket exists                                                          |
| `pnpm services:down`                       | Stop the dev services, keep the data                                                                             |
| `pnpm services:reset`                      | Stop the dev services and delete their volumes                                                                   |
| `pnpm db:migrate`                          | Apply the committed migrations (`prisma migrate deploy`)                                                         |
| `pnpm e2e`                                 | Prepare the e2e stand and run browser tests                                                                      |
| `pnpm db:migrate:dev`                      | Create and apply a new migration after a schema change (interactive)                                             |
| `pnpm openapi:export`                      | Write `apps/api/dist/openapi.json` (see `docs/api-openapi.md`)                                                   |
| `pnpm gen:api`                             | Export OpenAPI and regenerate the web REST client, hooks and mocks                                               |
| `pnpm build`                               | `turbo run build` in every package                                                                               |
| `pnpm lint`                                | `turbo run lint` (ESLint, shared config)                                                                         |
| `pnpm typecheck`                           | `turbo run typecheck` (`tsc --noEmit`)                                                                           |
| `pnpm test`                                | `turbo run test` (Vitest, ESLint preset tests)                                                                   |
| `pnpm format` / `pnpm format:check`        | Prettier write / check over the whole repo                                                                       |
| `pnpm check:pins`                          | Fails on any `^`/`~` range or a dependency outside the catalog                                                   |
| `pnpm check:name`                          | Product-name guard (see [Product name](#product-name))                                                           |
| `pnpm check:cyrillic`                      | Tracked `apps/`, `packages/` files: Cyrillic only in `messages/ru`, tests, fixtures, migrations (`docs/i18n.md`) |
| `pnpm lint:root`                           | ESLint for the root config and `scripts/`                                                                        |
| `pnpm test:root`                           | Tests for the name, pin and Cyrillic guards (`node --test`)                                                      |
| `pnpm turbo run lint typecheck test build` | The full pipeline, the same tasks CI runs                                                                        |
| `pnpm check:all`                           | The checks of the required CI jobs, without integration and browser tests; use it before pushing                 |
| `pnpm --filter @app/web lint:fsd`          | Steiger: FSD layers and slice boundaries in `apps/web`                                                           |
| `pnpm --filter @app/web storybook`         | Storybook for the UI kit on http://localhost:6006                                                                |
| `pnpm --filter @app/web build-storybook`   | Static Storybook build into `apps/web/storybook-static/`                                                         |

## Checks

Before pushing, run `pnpm check:all`: the checks of the required CI jobs that need no services (see
[CONTRIBUTING.md](CONTRIBUTING.md#local-checks) for the order). To run only the Turbo pipeline that
CI's `lint`, `typecheck`, `test` and `build` jobs share, use
`pnpm turbo run lint typecheck test build`; a second run with no changes is served from the Turbo
cache (`FULL TURBO`).

## Repository layout

How the parts work together (services, the path of a message, where access is checked):
[docs/architecture.md](docs/architecture.md). Decisions: [docs/adr](docs/adr/README.md).

| Path                      | Contents                                                                                           |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| `apps/web`                | Next.js 16 App Router web app, FSD layers, shadcn UI kit, Storybook ([README](apps/web/README.md)) |
| `apps/api`                | NestJS 12 api (ESM) with Prisma 7 and health endpoints ([README](apps/api/README.md))              |
| `packages/contracts`      | Shared zod schemas, compiled package `@app/contracts`                                              |
| `packages/config`         | ESLint presets (see its README), TS and Prettier config, `product.ts`                              |
| `scripts`                 | Repo tooling: pin check, name guard, PR hygiene, `apply-repo-rules.sh`                             |
| `e2e`                     | Playwright browser tests and their harness ([README](e2e/README.md))                               |
| `tools/demo-walk`         | Recorded click-through of the app on the compose stand ([README](tools/demo-walk/README.md))       |
| `.github`                 | CI and release workflows, rulesets as code, CODEOWNERS, PR template                                |
| `compose.yaml`, `docker/` | Dev services (Postgres, Redis, SeaweedFS, Mailpit, API, web, Traefik) and Postgres init SQL        |
| `.coderabbit.yaml`        | CodeRabbit config: the AI first-pass review (Russian, never approves)                              |

The native iOS and Android apps live in their own repository,
[planktonic-mobile](https://github.com/ulbi-project-group-12/planktonic-mobile) (moved out of
`apps/ios` and `apps/android` on 2026-12-13). Its sync-api workflow exports the OpenAPI document
from `main` here and regenerates the Swift and Kotlin clients there, so a PR here needs no mobile
step.

## Dependency rules

- One catalog in `pnpm-workspace.yaml` holds every version. Versions are exact (no `^` or `~`), and
  packages refer to them with `catalog:`; internal packages use `workspace:*`.
- `minimumReleaseAge` is 14 days (20160 minutes, never less): pnpm refuses any release younger
  than that, transitive ones included. `minimumReleaseAgeExclude` is not allowed. For an urgent
  security fix that cannot wait, the lead changes `scripts/check-pins.mjs` and the workspace file
  together in a reviewed PR, and reverts both once the release ages out. A pin that is too young
  fails the install with `ERR_PNPM_NO_MATURE_MATCHING_VERSION`; the fix is the newest version
  older than 14 days, never an exclusion.
- Overrides (`overrides:`, `pnpm.overrides`, `resolutions`) may only pin exact versions, for
  example to bump a vulnerable transitive dependency. `packageExtensions`, `patchedDependencies`,
  named `catalogs`, pnpmfile hooks, `configDependencies`, `include` and
  `dangerouslyAllowAllBuilds` are not allowed.
- `pnpm-workspace.yaml` may hold only the top-level keys it has today (`packages`, `catalog`,
  `minimumReleaseAge`, `engineStrict`, `savePrefix`, `catalogMode`, `updateNotifier`) plus
  `overrides` and `allowBuilds`. Any other key fails until the guard's allowlist is extended in a
  reviewed PR.
- Build scripts: pnpm 12 runs a dependency's install scripts only when `allowBuilds:` in
  `pnpm-workspace.yaml` lists it `true`. A dependency with an install script that is not listed
  fails `pnpm install` with `ERR_PNPM_IGNORED_BUILDS`. List it `true` only when a feature needs
  the script (for example the Prisma engines download), otherwise `false`, and say why in the PR.
  Entries are bare package names mapped to unquoted `true` or `false` (a quoted `'false'` is a
  truthy string; no versions, ranges or wildcards). `onlyBuiltDependencies` is ignored since
  pnpm 11 and fails the guard.
- `pnpm check:pins` enforces the rules above for the root and every package matched by the
  `packages:` globs. `pnpm-lock.yaml` is committed, and CI installs with
  `--frozen-lockfile --ignore-pnpmfile`, so no pnpmfile hook runs there even if one slips in.

## Product name

- The single source of the name is `packages/config/product.ts`, imported as `@app/config/product`
  (display name, slug, image name prefix). The apps import it at build time: `next build` bakes the
  display name into the web app's HTML and metadata. `release.yml` passes `PRODUCT_NAME` to the
  images as a build-arg and env var, but no app code reads it yet, so it does not change the UI;
  `PRODUCT_SLUG` is reserved locally (CI uses the repo variable for image names).
- The image name prefix holds no registry or owner: images are
  `ghcr.io/<repository owner>/<prefix>-{web,api}`. The `name-guard` CI check fails when the prefix
  differs from the repo variable `PRODUCT_SLUG` or, if that is unset, the repository name.
- Workflows never contain the name. `release.yml` derives image names from the repository
  (`ghcr.io/<owner>/<repo>-web`), and the optional repo variables `PRODUCT_SLUG` / `PRODUCT_NAME`
  override it.
- The `name-guard` CI check (`pnpm check:name`, `scripts/check-product-name.mjs`) fails when the
  name appears in any tracked file outside its allowlist: `packages/config/product.ts`, `README.md`,
  `.claude/CLAUDE.md`, `pnpm-lock.yaml` and `.planning/**`. Everywhere else, write "this project" or
  import the constant.

## Renaming the project

The product name lives in `packages/config/product.ts`. To rename the product, follow this
checklist:

1. Rename the GitHub repository (Settings → General).
2. Update `packages/config/product.ts`; the apps bake the name in from it at build time. Update the
   `PRODUCT_*` repo variables too, if they are set (they name the images, not the UI). Until this
   lands, `name-guard` fails, because the image prefix no longer matches the repository name.
3. In each clone, run `git remote set-url origin <new-url>`.
4. Run `pnpm check:name` and fix every hit.
5. Publish a test release and check that the images appear in GHCR under the new name.
6. Rename the mobile repository too (planktonic-mobile, its links in this README and its own).

## Branches, PRs and tickets

- Branch from `main` as `feat/UL-n-short-slug` or `fix/UL-n-short-slug`; `chore/` and `docs/`
  prefixes are also fine.
- Put the ticket key `UL-n` in the PR title. The tracker webhook moves the ticket: PR opened →
  IN_REVIEW, merged → DONE. For work without a ticket, add `[no-ticket]` to the title.
- PRs are squash-merged, and the PR title becomes the commit subject on `main`.
- Full workflow, review SLA and PR rules: [CONTRIBUTING.md](CONTRIBUTING.md).

## CI

`ci.yml` runs on every pull request, every merge queue entry (`merge_group`) and every push to
`main`:

- The required checks in the ruleset (see below): `lint` (format, pins, root lint, ESLint),
  `typecheck`, `test`, `build`, `name-guard`, `steiger` (FSD lint of `apps/web`), `storybook` (the
  Storybook build), `integration`, `e2e-changes`, `e2e` and `e2e-multi`.
- CodeRabbit reviews every non-draft PR in Russian as the AI first pass. Answer or resolve its
  comments before asking a teammate; it never approves, so the human approval stays required.
- `integration` covers the api integration suite (`pnpm --filter @app/api test:integration`), run
  on Postgres and Redis service containers, after `pnpm db:migrate`, in four parallel jobs,
  `integration-shard (1)` to `(4)`; `integration` itself only checks that all passed. On a pull
  request that changes nothing the suite covers (`scripts/integration-changed.mjs`) they are
  skipped, which counts as passed. Locally: `pnpm services:up`, then the commands in
  [apps/api/README.md](apps/api/README.md#integration-tests-real-services).
- `e2e` and `e2e-multi` run the browser tests ([e2e/README.md](e2e/README.md)). `e2e-changes`
  decides whether a pull request changes anything they cover; if not, both are skipped, which
  counts as passed. The `e2e` tests run in two parallel jobs, `e2e-shard (1)` and `e2e-shard (2)`;
  `e2e` itself only checks that both passed. A failed part uploads its report and traces as
  `playwright-e2e-artifacts-1` or `-2`.
- `pr-hygiene` only warns: a missing `UL-n` / `[no-ticket]` in the title, or more than 600 changed
  lines. It never blocks.
- Each job restores the local Turbo cache (`.turbo/cache`) through `actions/cache`, so unchanged
  packages are not rebuilt.

## Releases

1. Cut a release branch from `main` and push it:
   `git switch -c release/x.y origin/main && git push -u origin release/x.y`.
2. In GitHub → Releases, draft a new release targeting `release/x.y` with the tag `vx.y.0`.
3. Press **Publish**.

`release.yml` then pushes `ghcr.io/<owner>/<repo>-web` and `ghcr.io/<owner>/<repo>-api`, today
`ghcr.io/ulbi-project-group-12/planktonic-{web,api}`. Each image is tagged with the release tag
(`vx.y.0`), the bare version (`x.y.0`) and `sha-<short>`. There is no `latest` tag: a hotfix on an
older line would move it backwards, so deploys always name an explicit version (Phase 4).

- **Pre-releases** work the same way: tick "Set as a pre-release" and use a full semver tag such as
  `v0.2.0-rc.1`.
- **The source is checked first.** The `verify` job fails the run, and nothing is pushed, unless
  the tag is `vX.Y.Z` or `vX.Y.Z-<pre-release>` and the tagged commit is on `main` or on
  `release/X.Y` for the same `X.Y` (`v0.2.1` needs `main` or `release/0.2`). Once the rulesets
  are applied, only an org admin can create a `release/*` branch
  (`.github/rulesets/release-create.json`), and only a reviewed PR can change one, so a tag on a
  feature branch or an unmerged commit never becomes an image. Until then, any writer can push a
  `release/X.Y` branch, so check the branch before you publish.
- **Release tags belong to org admins** once the rulesets are applied (`.github/rulesets/tags.json`):
  nobody else can create, move or delete a `v*` tag. Publishing a release creates its tag, so an org
  admin publishes it.
- **A human publishes.** A release created by a workflow's `GITHUB_TOKEN` does not trigger
  `release.yml`, so publish in the UI or with `gh release create` and your own token.
- **Hotfix:** fix it in a PR to `main`, cherry-pick the commit to `release/x.y` through a PR, then
  publish `vx.y.1`.
- **Rollback:** redeploy the previous known-good tag (the server layout is in
  [docs/server-setup.md](docs/server-setup.md#deploys)).
  1. **Through GitHub Actions (the usual way):** open **Actions → release**, pick the run of the
     previous stable tag (e.g. `v0.1.0`) and click **Re-run all jobs**. It builds the images of
     that commit again and pushes them; `scripts/deploy.sh` then pulls them, skips migrations that
     are already applied, replaces the `api` and `web` replicas one generation at a time and checks
     `/api/health` on every api replica. GitHub allows a re-run only within 30 days of the first
     run: for an older release use the manual run with a token (step 2), or publish a new tag.
  2. **By hand over SSH (when GitHub is down):**

     ```sh
     ssh deploy@<server-ip>
     cd /opt/app/prod
     git fetch --tags origin
     DEPLOY_LOCKED=1 flock -w 900 ../.prod.deploy.lock sh -c 'set -e; git checkout -q --detach <previous-tag>; scripts/deploy.sh <previous-tag> --no-pull'
     ```

     The previous version is normally still on the server, so `--no-pull` needs no registry. It
     may be gone if the other stack cleaned up during a deploy that could not record it (a release
     older than this cleanup, or a failed write). Then, and for an older version, use step 1 (within its 30 days), or pull it by hand with a token that has `read:packages`. Run
     `read -rs TOKEN` alone and paste the token at its silent prompt (never type it into a
     command), then run the command above without `--no-pull` and with `printf '%s' "$TOKEN" |`
     in front of it, and `unset TOKEN`. `scripts/deploy.sh` reads it from stdin for one
     `docker login` and does not store it.

  3. **The database (expand/contract):** `scripts/deploy.sh` runs the migrations as a gate before it
     touches the running replicas: if a migration fails, the deploy stops, `.env` keeps the old
     `APP_VERSION` and the old version keeps serving. Rolling the code back does not roll a
     migration back, so schema changes follow **expand/contract**: add nullable or defaulted
     columns and new tables in one release, drop or rename the old ones only in a later release,
     so the previous tag still works on the new schema.
  4. **A failed migration blocks every later deploy.** Prisma keeps it recorded as failed, and
     `prisma migrate deploy` then stops with `P3009` from any tag, the rollback tag included,
     until the record is settled. Check what the failed SQL really changed and undo it by hand
     (details in [docs/prod-compose.md](docs/prod-compose.md#when-a-migration-fails)), then mark
     it rolled back. Run it inside the `migrate` service of the **failed** release
     (`APP_VERSION=<failed-tag>`: only that image contains the migration), under the deploy lock
     so no deploy runs meanwhile:

     ```sh
     ssh deploy@<server-ip>
     cd /opt/app/prod
     flock -w 60 ../.prod.deploy.lock env APP_VERSION=<failed-tag> docker compose -f compose.prod.yml -f compose.prod.server.yml run --rm --no-deps migrate node_modules/.bin/prisma migrate resolve --rolled-back <migration-name>
     ```

     The next deploy (the fixed release, or the rollback tag) then migrates normally.
- **Never push images to GHCR from a laptop.** The first push must come from `release.yml`, or the
  package is not linked to the repository and the workflow loses push access.
- **Release branches are kept.** `release/x.y` is where hotfixes land, and once the rulesets are
  applied the `release` ruleset forbids deleting it. Its only bypass works through pull requests,
  and a pull request cannot delete a branch.
- **Test releases:** a pipeline test such as `v0.0.1-rc.1` from `release/0.0` is deleted together
  with its tag once the images are verified (`gh release delete v0.0.1-rc.1 --cleanup-tag --yes`;
  after the rulesets are applied, only an org admin can delete a `v*` tag). Once a `release/x.y`
  branch exists, leave it in place: the `release` ruleset forbids deleting it. The rc images stay in GHCR: they are private
  and free, and deleting them needs a token with `delete:packages`.

## Repository rules

The rules live as code in `.github/repo-settings.json` and `.github/rulesets/`, applied by
`scripts/apply-repo-rules.sh`. The repository is public, so GitHub enforces all of them (applied
2026-11-12; the script exits 0):

- **Merge settings:** squash is the only merge method, the PR title becomes the squash commit
  title, and branches are deleted on merge.
- **SHA-pinned actions:** required at the repository level, so GitHub rejects any action that is
  not pinned to a full commit SHA.
- **`main`:** changes land only through a pull request with green required checks and one
  approval from any teammate (code-owner review is not required), merged through the merge queue
  (squash, up to 5 PRs per group, each entry green on its own: `ALLGREEN`, 60-minute check
  timeout). No force pushes, no deletion, linear history. A direct push is rejected (`GH013`), for
  the lead too.
- **Secret scanning and push protection:** on, so GitHub flags committed secrets and rejects a
  push that contains a known token format.
- **`release/*` and `v*` tags:** only an org admin creates a `release/*` branch, and only an org
  admin creates, moves or deletes a `v*` tag.

**Who approves.** The team is horizontal: every developer has write access through the org team
`devs`, so any teammate's approval counts, on every path (the TZ asks for cross-review, not the
lead's). CODEOWNERS only asks the lead to look at CI, repository rules and the shared lint presets,
and that review is optional. The only bypass is an org admin (the lead's override, see
[CONTRIBUTING.md](CONTRIBUTING.md#review)), and only through a pull
request, except for `v*` tags and creating a `release/*` branch, which never go through a PR.

The pre-push hook and the `main-push-guard` workflow stay as a second line of defence (see
[CONTRIBUTING.md](CONTRIBUTING.md#protecting-main)).

Actions: because the repository is public, the required jobs (plus `pr-hygiene` on PRs) run on
standard GitHub-hosted runners at no cost and do not use the GitHub Free minutes allowance. If the
repository goes private again, every CI run bills those jobs against that allowance.

## Planning

`.planning/` holds the GSD planning files (requirements, roadmap, phase plans). Only the lead
changes it on `main` (a team rule, not enforced by GitHub). GSD is
optional for everyone; see [CONTRIBUTING.md](CONTRIBUTING.md#gsd).
