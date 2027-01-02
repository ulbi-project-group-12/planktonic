# Production compose runbook (UL-162)

`compose.prod.yml` is the stack the server runs: Traefik in front of the web app and two api
replicas, with Postgres, Redis and S3 behind them. It starts from ready-built images and can be
tried on a laptop first. The server (UL-163) and the release deploy (UL-164) build on this file.

## What runs

| Service     | Image                                | Networks       | Notes                                                                                |
| ----------- | ------------------------------------ | -------------- | ------------------------------------------------------------------------------------ |
| `traefik`   | `traefik:v3.7.17`                    | `edge`, `s3`   | The only published port (HTTP). Sticky cookie `io_srv`.                              |
| `web`       | `${IMAGE_PREFIX}-web:${APP_VERSION}` | `edge`         | Next.js standalone server, port 3000.                                                |
| `api` ×2    | `${IMAGE_PREFIX}-api:${APP_VERSION}` | `edge`, `data` | REST and Socket.IO, port 3001. `API_REPLICAS` sets ×N.                               |
| `migrate`   | same image as `api`                  | `data`         | One-shot `prisma migrate deploy`, then exits.                                        |
| `worker`    | same image as `api`                  | `edge`, `data` | BullMQ jobs, `node dist/worker.js`. No port, no route.                               |
| `postgres`  | `pgvector/pgvector:0.8.6-pg18`       | `data`         | Volume `pgdata`.                                                                     |
| `redis`     | `redis:8.10.3`                       | `data`         | Password required. Volume `redisdata`.                                               |
| `seaweedfs` | `chrislusf/seaweedfs:4.51`           | `data`, `s3`   | S3 gateway on 8333, routed on `S3_HOST`. Volume `s3data`.                            |
| `s3-init`   | same image as `seaweedfs`            | `data`         | One-shot: creates `S3_BUCKET` if it is missing, and the 1-day TTL on its `uploads/`. |

GlitchTip (error tracking, UL-175) is a production-only overlay, `compose.prod.errors.yml`:
`glitchtip` and the one-shot `glitchtip-db-init`, routed by the edge on its own host. See
[server-setup.md](server-setup.md#error-tracking-glitchtip).

Routing on `APP_HOST`: `/api`, `/api/*` and `/socket.io/*` go to the api replicas, everything
else goes to web. `S3_HOST` goes to the S3 gateway, port 8333 only (see
[Files from the browser](#files-from-the-browser)). A request for any other host name gets 404.

## Worker

`worker` (UL-254, UL-257) runs the BullMQ jobs: the api image with `node dist/worker.js`, the
api's environment, no published port and no Traefik route. On a first `up` it starts after
`migrate`, as the api does. Its healthcheck reads a heartbeat file the worker rewrites every 10 s
once its processors run (`WORKER_HEARTBEAT_FILE`), since it has no HTTP endpoint. A deploy
replaces it right after the api replicas, new container first: the old one then gets SIGTERM,
takes no new job, finishes its active ones within `WORKER_SHUTDOWN_TIMEOUT_MS` (25 s) and exits
before the 30 s `stop_grace_period` (UL-255). A job cut off there runs again on the new worker.
To check it after a deploy: `docker compose … ps worker` (healthy) and, with `QUEUE_DEBUG=true`
on the api, `POST /api/debug/queue/ping` followed by `docker compose … logs worker`.

## Ports and networks

- **Published:** Traefik's HTTP entrypoint only, on `HTTP_BIND:HTTP_PORT` (`127.0.0.1:58180` by
  default). On the server the stack publishes nothing: `compose.prod.server.yml` puts it behind
  the shared edge, which owns 80/443 and TLS; see [server-setup.md](server-setup.md).
- **Not published:** Postgres 5432, Redis 6379, SeaweedFS 8333/8888/9333, the api 3001 and its
  metrics listener 9464, the web 3000, and Traefik's internal entrypoint 8082 (`/ping` and its
  Prometheus `/metrics`).
- **`data` network** is `internal`: containers on it have no route to or from the outside. The
  api and the worker join both networks; Postgres and Redis join only `data`.
- **`s3` network** is `internal` too, and holds only Traefik and SeaweedFS: the route to the S3
  gateway. Web, the api and the worker are not on it, so they never see SeaweedFS's other ports.
- The api serves `/metrics` on port 9464 by default through a listener separate from its public
  port 3001. Traefik still routes only to port 3001; Prometheus scrapes 9464 and Traefik's 8082
  from inside the networks (see "Metrics"). The listener exists because `compose.prod.yml` sets
  `API_METRICS_ENABLED` to `true` (the api's own default is `false`).
- Traefik only reads containers of its own compose project (a constraint on the
  `com.docker.compose.project` label), so two stacks on one host never route to each other.

## Run it locally

Prerequisites: Docker with Compose v5.7.0 and a free port 58180.

```bash
cp .env.prod.example .env.prod   # then fill in the five empty secrets (see Environment)

# Build the two app images under the names the stack expects (app-web:local, app-api:local).
docker compose --env-file .env.prod -f compose.prod.yml -f compose.prod.build.yml build

docker compose --env-file .env.prod -f compose.prod.yml up -d
scripts/check-sticky.sh http://localhost:58180

docker compose --env-file .env.prod -f compose.prod.yml down -v   # stop and drop the volumes
```

`up -d` starts Postgres, Redis, S3, web and Traefik, runs `migrate` and `s3-init` to
completion, then starts the api replicas. Open `http://localhost:58180` in a browser; use `localhost`,
not `127.0.0.1`, because the routers match `APP_HOST`.

Do not add `--wait` to `up`: compose treats a one-shot service that exits as a failure there. The
check script waits for the replicas instead (`WAIT_SECONDS`, 60 by default).

The dev stack (`compose.yaml`, project `app`) and this one (project `app-prod`) can run at the
same time. A second copy of this stack needs its own project name and port:
`docker compose -p app-prod2 ...` with another `HTTP_PORT`.

## The sticky check

```bash
scripts/check-sticky.sh [BASE_URL]   # default http://localhost:58180
```

The script needs only `bash` and `curl`, so it runs on the server as well
(`scripts/check-sticky.sh https://<domain>`). It exits 0 only when all three hold:

1. **Without the cookie** requests reach every replica: `GET /api/health` returns
   `EXPECTED_INSTANCES` (default 2) distinct `instanceId` values, and every response sets `io_srv`.
2. **With one cookie value** every request lands on the same `instanceId`, and each cookie value
   pins a different replica.
3. **A Socket.IO long-polling session lives on one replica.** The session id is accepted with
   the cookie it was opened with and refused with HTTP 400 when sent with the other replica's
   cookie. This is the failure a client would hit without sticky sessions.

Expected output:

```text
Sticky check against http://localhost:58180 (20 requests per step, 2 replicas expected)
1. Without the cookie
        8b4f57335cb5: 10 of 20
        ab969dcbe4e7: 10 of 20
  ok    every response set io_srv
  ok    requests reached 2 replicas
  ok    2 cookie values for 2 replicas
2. With the cookie
  ok    io_srv=0f81170601ee68c3: 20 of 20 on ab969dcbe4e7
  ok    io_srv=601cb6e15bf2f913: 20 of 20 on 8b4f57335cb5
3. Socket.IO long-polling session
  ok    handshake opened a session on the replica of io_srv=0f81170601ee68c3
  ok    the other replica refuses the session (400)
  ok    its own replica accepts the session (200)
PASS: sticky sessions work
```

Exit codes: 0 passed, 1 a check failed, 2 bad usage or the stack does not answer. Settings come
from the environment: `REQUESTS`, `EXPECTED_INSTANCES`, `COOKIE_NAME`, `WAIT_SECONDS`.

## Files from the browser

Uploads, downloads and previews go between the browser and the S3 gateway directly, on presigned
URLs the api signs; the bytes never pass through the api (architecture §9). Decided in UL-274:

- **A Traefik route on its own host**, `S3_HOST` (`files.<domain>`), to SeaweedFS's port 8333
  alone. Not a path under `APP_HOST`: a SigV4 signature covers the `Host` header and the path, so
  a `StripPrefix` on the way would break every link. Not a proxy in the api: 25 MiB bodies would
  then go through the api replicas.
- **`S3_PUBLIC_ENDPOINT` is exactly what the browser calls**, `https://<S3_HOST>`: the api signs
  every link for it (`apps/api/README.md`, "Files"). The api's own calls go to
  `http://seaweedfs:8333` on `data`.
- **Only the gateway is exposed.** SeaweedFS's master (9333), filer (8888) and volume ports have no
  authentication. `seaweedfs` is therefore never on `edge`; Traefik reaches it on the `s3` network
  and routes 8333 only.
- **What protects the objects** is the signature: with `AWS_ACCESS_KEY_ID` set the gateway refuses
  anonymous requests (403), and a presigned link is valid for one key, one method and a few
  minutes (5 for an upload, 2 for a download, 10 for a batch of previews). Object keys carry a
  random tail, so they cannot be guessed either.
- **CORS:** SeaweedFS's `-s3.allowedOrigins` lets only `S3_ALLOWED_ORIGINS` (the app's origin)
  call the gateway from a page. A preflight from another origin gets no
  `Access-Control-Allow-Origin`, so the browser blocks the request. The flag allows every S3
  method and header for that origin; they all still need a signature. Bucket rules limited to
  `PUT` and `GET` (`put-bucket-cors`, which takes precedence) would need an S3 client in
  `s3-init`; not done.
- **Large bodies:** Traefik's read timeout is 300 s instead of 60 s on the stack entrypoint and on
  the edge's `websecure`, so a 25 MiB upload over a slow line is not cut off. Traefik buffers
  nothing and sets no body limit.
- **Upload objects expire.** A presigned PUT writes `uploads/<storage key>`, never a key a file
  is served from; `complete` copies it to a key of its own attempt, checks that copy, serves it
  once settled and then deletes the upload, best effort (`apps/api/README.md`, "Upload key and
  served key"). Uploads that are never completed, or whose delete failed, expire
  after a day: `s3-init` sets the SeaweedFS rule `fs.configure
-locationPrefix=/buckets/<S3_BUCKET>/uploads/ -ttl=1d` and fails if it is not in place
  afterwards. A server-side copy writes new chunks without the TTL, so served files never expire.
  The rule covers objects written after it exists; `deploy.sh` runs `s3-init` on every deploy, so
  a running server gets it with its next deploy. To check it:
  `echo fs.configure | docker compose exec -T seaweedfs weed shell -master=seaweedfs:9333`.

### Check it

Locally (`.env.prod` from the example: `S3_HOST=s3.localhost`,
`S3_PUBLIC_ENDPOINT=http://s3.localhost:58180`, `S3_ALLOWED_ORIGINS=http://localhost:58180`):
sign in on `http://localhost:58180`, attach a file in a channel and send it, then click it in the
feed. In the browser's network tab the `PUT` and the `GET` go to `s3.localhost:58180` and answer 200.

On the server, from the console of a page on `https://<APP_HOST>` (signed in), with
`<channel id>` of a channel you can write to:

```js
// A fresh access token from the session cookie (this rotates the refresh token, as the app does).
const { accessToken } = await fetch('/api/auth/refresh', { method: 'POST' }).then((r) => r.json());
const api = (path, body) =>
  fetch(`/api${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(body),
  }).then((r) => r.json());
const up = await api('/files/upload-url', {
  channelId: '<channel id>',
  name: 'check.txt',
  size: 1,
  mime: 'text/plain',
});
(await fetch(up.uploadUrl, { method: 'PUT', headers: up.uploadHeaders, body: 'x' })).status; // 200
```

The `PUT` must answer 200 with no CORS error in the console. Then, from a shell:

```bash
# Without a signature: 403 (AccessDenied), never the object or a bucket listing.
curl -s -o /dev/null -w '%{http_code}\n' https://files.<domain>/<S3_BUCKET>/
# A preflight from the app's origin: Access-Control-Allow-Origin is the app's origin.
curl -s -D - -o /dev/null -X OPTIONS https://files.<domain>/<S3_BUCKET>/x \
  -H 'Origin: https://app.<domain>' -H 'Access-Control-Request-Method: PUT'
# From another origin: no Access-Control-Allow-Origin header.
curl -s -D - -o /dev/null -X OPTIONS https://files.<domain>/<S3_BUCKET>/x \
  -H 'Origin: https://evil.example' -H 'Access-Control-Request-Method: PUT'
# The master's API is not behind this host (only the gateway is): no cluster JSON here.
curl -s https://files.<domain>/cluster/status | head -c 200; echo
```

Then attach that file to a message and download it (or just attach any file in the UI and click
it in the feed): the `GET` to `files.<domain>` answers 200 and has
`Access-Control-Allow-Origin: https://<APP_HOST>`. The same `PUT` pasted into the console of a page
on another origin fails with a CORS error.

## Environment

Every variable is described in `.env.prod.example`. Secrets have no defaults in the compose
file: a missing one stops `up` and names the variable. The two-factor keys are the exception:
`TWO_FACTOR_ENCRYPTION_KEYS` and the legacy `TWO_FACTOR_ENCRYPTION_KEY` both default to empty, so
that either spelling can be set alone, and a missing key stops the api at startup instead, with
the variable named in its log.

- **Local:** `.env.prod` in the repo root (git-ignored), passed with `--env-file .env.prod`.
  Without the flag compose would read the dev `.env`. The example leaves the five secrets
  empty; fill them with any generated values, e.g. `openssl rand -hex 24` each
  (`JWT_ACCESS_SECRET` needs at least 32 characters). `TWO_FACTOR_ENCRYPTION_KEYS` is the one
  exception to the hex rule: comma-separated `v<N>:<base64>` entries of exactly 32 bytes, each key
  from `openssl rand -base64 32`; see [Two-factor key rotation](two-factor-key-rotation.md).
- **Server:** the filled-in file sits next to `compose.prod.yml` as `.env` with mode 600, so the
  commands need no `--env-file`. Generate every password and key with `openssl rand -hex 32`;
  they end up inside connection URLs, so keep to letters, digits, `-` and `_`. The exception is
  again `TWO_FACTOR_ENCRYPTION_KEYS`: `openssl rand -base64 32` per entry (hex is rejected).
- `API_LOG_LEVEL` sets the level of the api's JSON log (empty means `info`); see
  [Logs](../apps/api/README.md#logs) for the line format.
- `SENTRY_API_DSN` turns on error reporting from the api to GlitchTip (empty means off); compose
  hands it to the api as `SENTRY_DSN`. It is the GlitchTip `api` project's DSN, under
  **Settings → Client Keys (DSN)**; see [Errors](../apps/api/README.md#errors). Events go out over
  the `edge` bridge to `https://errors.<domain>` (`data` and `metrics` are internal, no route out).
- `SENTRY_WEB_DSN` is the DSN of the web project in GlitchTip (UL-177); empty or unset leaves
  error reporting off, and compose hands it to web as `SENTRY_DSN`. It is read when the web
  container starts, so the one image serves both stacks. The browser sends its events to
  `/monitoring` on the app's own origin and the web server forwards them to the DSN host, so the
  web container needs outbound HTTPS to `errors.<domain>` (web is on `edge` too).
- `SENTRY_ENVIRONMENT` is shared by web and api and names the stack in their events: `staging` in
  the staging stack, `production` in the production one. Empty means `production`.
- `STICKY_COOKIE_SECURE` is required: `false` on plain HTTP, `true` once the site is on HTTPS.
  A browser drops a `Secure` cookie on plain HTTP, and long-polling then fails.
- Only `.env.example` (dev) and `.env.prod.example` are committed.

## Images and deploying a tag

`release.yml` pushes `ghcr.io/<owner>/<slug>-web` and `ghcr.io/<owner>/<slug>-api` tagged with
the release tag, and `staging.yml` pushes the same names tagged `sha-<commit>` for every green
`main`. On the server `IMAGE_PREFIX=ghcr.io/<owner>/<slug>` is set once in `.env`. Deploys run
`scripts/deploy.sh <tag>`, called by the workflows over SSH (see
[server-setup.md](server-setup.md#deploys)). It does what the rules below require, in order:
write the tag into `.env`, pull, `migrate` as a gate, then replace the replicas one generation at
a time and check `/api/health`.

- **Write the tag into `.env`,** do not pass `APP_VERSION=...` inline: a later plain
  `docker compose up -d` would otherwise go back to the tag in the file.
- **`migrate` is a gate, so the steps are chained with `&&`.** It runs from the api image of the
  same tag, which ships the Prisma CLI, `prisma/schema` and `prisma/migrations`. If it fails,
  the chain stops: the api containers have not been touched and the previous api keeps serving.
  The database may be partly migrated, though; see "When a migration fails" below.
- **Never deploy a new tag with a bare `up -d`.** Compose removes the old api containers before
  it runs `migrate`, so a failed migration there leaves no api running. The `depends_on` on
  `migrate` only orders a first start.
- The api never migrates on start, so two replicas cannot race.
- **Rollback after a successful deploy** is the same steps with the previous tag. Migrations are
  expand/contract, so the previous api still works on the newer schema, and `migrate` from the
  older image finds nothing to apply. The previous images are normally still on the server, so skip
  the pull; an older version has to be pulled again ("Disk space and old images"). A limit that only
  the newer api knows (for example the daily one for sign-in codes, UL-924) does not count while a
  replica of the previous version answers: for the minutes of a deploy, or for as long as a rollback
  stays; the older limits still apply. Nor does such a replica know a request key that only the newer
  api takes (saving a decision, UL-1037; creating a group conversation, UL-1038; creating a task,
  UL-1022): a repeat after a lost answer can make a second one. The key of a checklist item (UL-592)
  it refuses with a 400: a tab opened before a rollback adds no items until it is reloaded.
- **The first deploy with UL-906** shortens the shared Socket.IO stream from about 10 000 entries to
  1 000 as soon as a new api replica publishes. An old replica that is more than 1 000 entries behind
  then skips events without noticing. Its clients catch up when it stops and they reconnect, so the
  gap lasts at most until the end of the deploy. No step is needed. The same holds while a rollback
  below UL-906 replaces the replicas.
- **A worker older than UL-724** pushes every direct message to all phones of the other members, also in
  "do not disturb" and when it was read: while it runs beside the new one in a deploy, and for as long
  as a rollback stays. It does not read `push.late`, the queue of people who were online, so those get
  no push for the messages of the last 90 s before a rollback. The jobs stay in Redis; a newer worker
  drops the ones whose message is older than 11.5 minutes. No step is needed.
- A bare `up -d` recreates both replicas at once. `scripts/deploy.sh` starts the new replicas
  next to the old ones and stops the old ones only when the new ones are healthy; this file
  guarantees that Traefik routes only to a replica that is healthy (`/api/health` every 5 s, and
  a new container gets traffic after its first healthy probe).

### Switching AI off around a deploy

A worker older than UL-868 ignores the admin's switch `ai.enabled` for chat requests: it sends the ones
it finds in the queue, those that were waiting included.

- **The first deploy with UL-868:** switch AI off after `scripts/deploy.sh` has exited with 0. The api is
  replaced first, so it may already refuse new requests while the old worker still sends queued ones.
  Old and new worker run side by side until the new one is healthy (at most `HEALTH_TIMEOUT`, 180 s);
  the old one then has 30 s to stop, and a job it has started may still make its calls. If the new
  worker does not become healthy, the old one stays and the switch does not work.
- **A rollback below UL-868:** the switch does not work there. To keep AI off, empty `OPENAI_BASE_URL`,
  `OPENAI_API_KEY` and `AI_CHAT_MODEL` in the stack's `.env` (all three: the worker does not start with
  only some of them) **before** the deploy of the old tag. If the old worker already runs, recreate it
  after the change with `docker compose up -d --no-deps worker`; a `restart` does not read `.env`.
  Queued requests then end `ai.generation_failed` and nothing is sent. Fill the three in again, and
  recreate the worker, once a version with UL-868 runs.

### When a migration fails

Migrations that completed before the failing one stay applied, and Prisma records the failing
one as failed. Until that record is settled every `prisma migrate deploy` stops with an error,
from any tag, so switching back to the previous tag and repeating the chain does not work. The
previous api is still running (`scripts/deploy.sh` stopped before touching it); do not run
`up -d`. Then:

1. Read the error (`run --rm migrate` prints it) and look at what the failed migration really
   changed: its SQL may have been applied partly.
2. Either undo those changes by hand and mark it rolled back, or finish them by hand and mark
   it applied:

   ```bash
   docker compose -f compose.prod.yml run --rm migrate \
     node_modules/.bin/prisma migrate resolve --rolled-back <migration_name>   # or --applied
   ```

   Run it from the **failed** release's image (prefix `APP_VERSION=<failed-tag>`): after a
   failed deploy `.env` names the previous tag again, and that image does not contain the new
   migration. On the server add `-f compose.prod.server.yml` and `--no-deps`, and hold the deploy
   lock; the exact command is in the README's Rollback section.

3. Fix the migration in a new release if it was rolled back, then deploy again.

Take a database backup before a release that carries a risky migration.

### Disk space and old images

Staging and production share the server's disk, and every deploy leaves its web and api images.
`scripts/deploy.sh` (UL-1031):

- **Before a pull** it needs 5 GB free (`MIN_FREE_GB`) on Docker's disk and on the disk of
  `/var/lib/containerd`. With less it first removes old images; if that is not enough, it stops
  before anything changes. If a disk cannot be measured and no measured one is short, it logs a `WARNING` and deploys without that check:
  a broken `df` must not block an urgent release, and the disk alert watches independently.
- **After a successful deploy** it runs `scripts/clean-images.sh`, which removes at most 20 old
  images (10 of web, 10 of api) within about two minutes. A failure is logged and does not fail
  the deploy.

Removed, oldest first: tags `sha-*` (builds) and `v<digit>*` (releases) of `${IMAGE_PREFIX}-web`
and `-api`, except, in each repository, the 2 newest builds by creation time and the 2 highest
release versions (`v0.0.6` is above `v0.0.6-rc.3`). Also kept: any
other tag, images of any container (running or stopped), the deployed tag, and for every stack in
`/opt/app` its `APP_VERSION` and the tags in `.env.keep-tags`: `PREVIOUS` (the version
replaced last that had not failed the deploy's health check), `REPLACING` (what the last started
deploy replaced) and `FAILED` (the tag whose migration failed, for `migrate resolve`, until a migration passes).
`scripts/deploy.sh` writes that file; do not edit it. Volumes, other images and the build cache are never touched.

**A rollback to an older version** than the server keeps is a normal deploy of that tag, which
pulls it from the registry. The `release` (production) and `staging` workflows pass their job's
token for `docker login`, and build the images of that commit again before they deploy (GitHub
allows a re-run only within 30 days). By hand
over SSH, pipe a token with `read:packages` into `scripts/deploy.sh <tag>` if the packages are
private (how, without leaving it in the shell history: the README's Rollback section): no
registry login is stored on the server. Without the registry only a version that is
still on the server can be deployed, with `scripts/deploy.sh <tag> --no-pull`.

A cleanup of one stack can run during a deploy of another. It reads those files again before
every removal, but an older tag that is still on the server and is written between the read and the
removal can still go: Compose then pulls it again, and that deploy fails only if the registry
cannot be reached or needs a login it was not given.

**By hand**, when the disk is filling up (alert "Root disk above 85% full") or a deploy stopped
for lack of space:

```bash
df -h /
docker system df                                    # what takes the space
cd /opt/app/staging && scripts/clean-images.sh      # repeat until "removed 0"
df -h /
```

If that is not enough, look at what else grew (`sudo du -xh --max-depth=2 /var | sort -h | tail`).
Do not run `docker system prune` or remove volumes: the data of both stacks is in them.

**The alert** is evaluated by production's Grafana, which reads the rule files of its own
checkout. It works only after a release has brought them to production and Grafana has been
restarted by hand (`cd /opt/app/prod && docker compose restart grafana`): a deploy replaces only
api, worker and web.

## Metrics

`compose.prod.observability.yml` is an overlay with Prometheus, node_exporter and cAdvisor
(UL-171), Loki with Grafana Alloy (UL-170, see "Logs") and Grafana (UL-172, see "Dashboards
(Grafana)"). It is a separate file, so a small server can run the app without it. Once it is in
use, pass both files to every command:

```bash
docker compose --env-file .env.prod -f compose.prod.yml -f compose.prod.observability.yml up -d
scripts/check-metrics.sh        # project name as the argument, default app-prod
```

It needs `DOCKER_GID`, `GRAFANA_ADMIN_PASSWORD`, `ALERT_TELEGRAM_BOT_TOKEN` and
`ALERT_TELEGRAM_CHAT_ID` (see "Alerts"; `ALERT_TELEGRAM_THREAD_ID` is optional) in the env file and the directory `infra/`
next to the compose files (on the server too). Leave `API_METRICS_ENABLED` at `true` (the
default of `compose.prod.yml`): with `false` the api replicas have no metrics listener, their targets are
down and `scripts/check-metrics.sh` fails. Without the overlay `false` is safe and saves the
listener.

| Target (`job`) | Service         | What it measures                                             |
| -------------- | --------------- | ------------------------------------------------------------ |
| `prometheus`   | `prometheus`    | Prometheus itself: scrapes, storage size.                    |
| `node`         | `node-exporter` | The host: CPU, memory, disks, filesystems, load.             |
| `cadvisor`     | `cadvisor`      | Every container: CPU, memory, network, disk I/O, OOM kills.  |
| `traefik`      | `traefik`       | Requests per router and service (entrypoint 8082).           |
| `api`          | `api`           | Node.js runtime, HTTP durations, sockets and send latency.   |
| `worker`       | `worker`        | Node.js runtime and `bullmq_queue_jobs` (UL-258), port 9465. |

- **Discovery.** Prometheus lists this project's containers through the Docker API and scrapes
  those labelled `prometheus.job` and `prometheus.port` (optionally `prometheus.path`). A new
  replica is found within 15 s. The overlay labels every api replica with `prometheus.job=api`
  and `prometheus.port=${API_METRICS_PORT:-9464}`, so replicas appear as separate targets.
- **Labels.** Every series has `service` (the compose service) and `instance` (the container
  name, e.g. `app-prod-api-2`); log streams in Loki carry the same two (see "Logs"). cAdvisor
  series name the container they describe in `name`, `compose_service` and `compose_project`; a container
  sets the last two itself, so trust `name`. cAdvisor timestamps its samples: a removed
  container stays in query results for 5 more minutes.
- **Retention.** 15 days or 2 GB, whichever comes first (`storage.tsdb.retention` in
  `infra/prometheus/prometheus.yml`), in the volume `promdata`. Restart Prometheus after
  editing the file.
- **Not published.** No host port, no Traefik router. Prometheus, Traefik and the api share
  the internal network `metrics`; the exporters sit with Prometheus on the internal network
  `exporters`, out of the api's reach. Neither network has a route out. A process on the
  server itself can still reach the containers' addresses; the tunnel below relies on it.

The api's own series (UL-173, UL-174, UL-818, UL-906), on every replica:

- `http_request_duration_seconds` (histogram; `method`, `route` template, `status`): every
  HTTP response except Socket.IO's. Its `_count` is the request rate.
- `ws_connections` (gauge, no labels): Socket.IO connections the replica holds now. When a
  replica dies nothing lowers it; its series goes stale and `up{instance="..."} == 0`, so read a
  line that ends together with `up`, not as zero connections.
- `message_send_latency_seconds` (histogram, no labels): server-side time of a new message, from
  the send reaching the service to the commit and the `message:new` emit. Network time and the
  delivery through Redis are not in it; retries and refused sends are not observed. p95 per
  replica: `histogram_quantile(0.95, sum by (le, instance) (rate(message_send_latency_seconds_bucket[5m])))`.
- `realtime_session_check_failures_total` (counter, no labels): rounds of the 15-second
  check for sockets of ended sessions that got no answer from Postgres. One now and then is made up
  by the next round. While it keeps growing, a socket whose disconnect signal was lost may stay open;
  growth alone does not prove that one is, since rounds that did get an answer may have closed it.
- `realtime_stream_lapped_total` (counter, no labels): reads of the Socket.IO stream that found their
  offset already trimmed (UL-906). The replica had fallen more than about 1 000 entries behind and
  closed its sockets, so that the clients catch up. One right after Redis lost its data is a false
  alarm; steady growth means that the replica is too slow or keeps losing Redis.
- `search_timeouts_total` (counter, no labels): message searches ended by their 3 s limit and
  answered `422 search.timeout` (UL-907).

Postgres runs with its default of 100 connections. An api replica opens at most 13 (10, and 3 for
the message search only), the worker 10: 36 in all, 72 while a deploy runs the old and the new
containers side by side. GlitchTip has its own on the same server.

The dashboard "App by instance" (`infra/grafana/dashboards/app.json`) shows the first three per
replica, with an `instance` variable: up, open connections, request rate, request p95, 5xx share,
send p95 and send rate. The counters of failed session checks, of stream laps and of search
timeouts have no panel yet: query them in Prometheus.

`scripts/check-metrics.sh` asks Prometheus from inside its container and exits 0 only when
every target is UP, `EXPECTED_API_REPLICAS` (default 2) api replicas are scraped as separate
`api` targets, cAdvisor reports those containers, and neither the observability services
(Grafana included) nor the api publishes a port. For api it also checks that the Traefik
service still points at port 3001, not the metrics port. Exit codes are those of the sticky check.

To look at Prometheus:

```bash
# One query, no port opened:
docker exec app-prod-prometheus-1 promtool query instant http://127.0.0.1:9090 'up'

# The web UI (Status > Target health) through an SSH tunnel to the container's address.
# On the server, print the address:
docker inspect app-prod-prometheus-1 \
  --format '{{(index .NetworkSettings.Networks "app-prod_metrics").IPAddress}}'
# On your machine, then open http://localhost:9090:
ssh -N -L 9090:<address>:9090 <server>
```

Host access of the overlay, all mounts read-only:

- **prometheus:** the Docker socket, to list containers. Runs as `nobody` in the socket's group.
- **node-exporter:** the host's `/` (with `/proc` and `/sys`). Runs as `nobody` without
  capabilities. It is not on the host network, so its network collectors are off; host traffic
  per interface is in cAdvisor's `container_network_*{id="/"}`.
- **cadvisor:** `/` (with `/proc` and `/var/lib/docker`), `/sys`, `/dev/kmsg`, and the Docker
  and containerd sockets. Runs as root with one capability, `SYSLOG` (to read the kernel log),
  so it can read every root-owned file of the host. Besides `/metrics` its port serves
  cAdvisor's own UI and API; only Prometheus can reach it.

## Logs

Grafana Alloy ships the stdout and stderr of every container of the compose project to Loki
(UL-170). Alloy replaces the end-of-life Promtail the ТЗ names; see
[ADR-0004](adr/0004-observability-alloy-glitchtip.md). Both are in the observability overlay,
so the commands of "Metrics" start them, and `scripts/check-logs.sh` checks them.

| Service | Image                   | Config                     | Data                                     |
| ------- | ----------------------- | -------------------------- | ---------------------------------------- |
| `loki`  | `grafana/loki:3.7.10`   | `infra/loki/loki.yml`      | `lokidata`: chunks, TSDB index           |
| `alloy` | `grafana/alloy:v1.21.3` | `infra/alloy/config.alloy` | `alloydata`: read position per container |

- **Pipeline.** `discovery.docker` lists the containers whose `com.docker.compose.project` is
  this project (so staging and prod on one host never mix), `loki.source.docker` reads their
  logs through the Docker API, `loki.process` parses the api's JSON, `loki.write` pushes to
  `http://loki:3100`. A new container is picked up within 15 s. The read positions live in
  `alloydata`, so a restart of Alloy does not send lines twice.
- **Labels** (the stream selector), few and bounded:
  - `service`: the compose service (`api`, `web`, `traefik`, `postgres`, `migrate`, ...).
  - `instance`: the container name, e.g. `app-prod-api-2`, the same value as in Prometheus.
  - `level`: api lines only, Pino's number as a name (`info`, `warn`, `error`, ...).
  - `service_name`: added by Loki itself, a copy of `service`.
- **Structured metadata**, not labels: `requestId` and `userId` of the api's request record
  (`req.requestId`, `req.userId`). They are stored with each line, are not indexed, and are
  filtered after the selector. Never make them labels: every value would be a new stream.
- **The line is kept as written** (except that Alloy cuts a query string from Traefik's
  `RequestPath`; a Traefik recreated with the flags of [Traefik's access log](#traefiks-access-log)
  writes none, and Alloy stays as a second layer), so LogQL's `| json` reaches every field (`msg`,
  `res_statusCode`, `responseTime`, `req_url`, ...).
- **Retention:** 14 days (`limits_config.retention_period`); the compactor deletes older chunks
  every 10 minutes, with a 2-hour delay. Loki keeps logs forever without it. There is no size
  cap like Prometheus has; Docker's own copy stays capped at 5 × 10 MB per container.
- **Not published.** No host port, no Traefik router. Loki, Alloy, Prometheus and Grafana share
  the internal network `logs`; the api is not on it. Prometheus scrapes both (jobs `loki` and
  `alloy`), which is also Loki's health signal: its image has no shell, so it has no Docker
  healthcheck.

### Traefik's access log

Both Traefiks (the edge's and each stack's) run with
`--accesslog.fields.queryparameters.defaultmode=drop` and
`--accesslog.fields.headers.defaultmode=drop` (UL-842). A running Traefik gets them only when it
is recreated (below). Until then its own log still records the query, and Alloy cuts it before
Loki.

`scripts/alloy-redaction.test.mjs` reads every compose file of the repository and fails when a
service that sets an access log flag (other than `--accesslog=false` alone) lacks one of the two,
gives one of them a value other than `drop` or keeps a header by name; when such a flag is not on
its own `- --…` line of the service's `command`; and when Traefik is set up by a `TRAEFIK_ACCESSLOG…` variable in the file,
`--configfile` or a mounted static config. It does not see what a server's `.env` or a file
outside the repository adds.

- **Kept:** method, path, status, duration, host, router, service, client address.
- **Dropped:** the query string (it can carry an email address or search text) and every request
  and response header, `Referer` among them. This holds for Docker's own copy
  (`docker compose logs traefik`) as well as for Loki.
- **Not covered:** the api's own request log keeps query parameters other than credentials and
  `q`. Cloudflare, in front of the server, sees every address in full; this repository configures
  no log export there, and what Cloudflare itself keeps depends on the plan (check the dashboard).

**Applying the flags on a server.** A deploy does not do this: `scripts/deploy.sh` leaves a
running `traefik` as it is, and the edge is updated by hand. Recreate off-hours, after the commit
with the flags is checked out. A stopping Traefik gives requests in progress 30 s, then cuts what
is left, WebSockets and longer uploads included. A stack's Traefik does this to its stack; the
edge does it to every stack behind it and to LiveKit signalling. Clients reconnect; a cut upload
has to be sent again.

```bash
cd /opt/app/prod && docker compose up -d --no-deps --wait traefik   # each stack; .env has COMPOSE_FILE
cd /opt/app/edge && git pull && docker compose -f compose.edge.yml up -d
```

Then check with a made-up marker, as in "Applying a change of the Alloy config", and on the server
itself: `docker compose logs --since 5m traefik | grep -c "$ID"` still counts the request's path,
and `... | grep -c "mail-$ID"` prints `0` (for the edge, with `-f compose.edge.yml`).

**Lines written before.** Docker's copy is removed together with the old container when Traefik
is recreated. In Loki, lines sent before Alloy had its rule keep their query until retention
removes them (14 days); nothing is deleted by hand.

### Querying logs

In the browser, use Grafana (see "Dashboards (Grafana)"): the dashboard _API logs_, or Explore
with the data source Loki for any query in the table below. From a shell on the server, ask
Loki's HTTP API from inside the Prometheus container, which is on the `logs` network and has
busybox `wget`. The query goes URL-encoded into the query
string; `python3 -c 'import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))' '<query>'`
encodes one.

```bash
P=app-prod-prometheus-1
# `loki.` with the dot: busybox wget does not resolve a bare name under `search .` (the server).
loki() { docker exec "$P" wget -q -O - "http://loki.:3100/loki/api/v1/$1"; }

loki 'labels'                                  # label names
loki 'label/instance/values'                   # one value per container
# The last 20 lines of one api replica in the last hour ({service="api",instance="app-prod-api-2"}):
loki 'query_range?query=%7Bservice%3D%22api%22%2Cinstance%3D%22app-prod-api-2%22%7D&since=1h&limit=20'
# The lines of one request, whichever replica served it ({service="api"} | requestId="<id>"),
# oldest first:
loki 'query_range?query=%7Bservice%3D%22api%22%7D%20%7C%20requestId%3D%22<id>%22&since=24h&limit=1000&direction=forward'
```

`limit` caps the lines of one answer (Loki's default is 100, this stack's ceiling 5000). When an
answer has exactly `limit` lines there are more: ask again with `start` set to the timestamp of
the last line plus one nanosecond (with `direction=forward`), or narrow `since`/`start`/`end`.

The answer is JSON: one entry in `data.result` per stream, its labels (and the structured
metadata) under `stream`, the lines under `values` as `[<ns timestamp>, <line>]`. `logcli` on
your machine works through an SSH tunnel, as for Prometheus:
`ssh -N -L 3100:<loki address on app-prod_logs>:3100 <server>`, then `http://localhost:3100`.

Useful LogQL:

| Query                                                       | Shows                                   |
| ----------------------------------------------------------- | --------------------------------------- |
| `{service="api", instance="app-prod-api-1"}`                | one replica                             |
| `{service="api"} \| requestId="<id>"`                       | one request (the `x-request-id` header) |
| `{service="api"} \| userId="<id>"`                          | one user's authenticated requests       |
| `{service="api", level=~"error\|fatal"}`                    | api errors                              |
| `{service="api"} \| json \| res_statusCode >= 500`          | 5xx responses                           |
| `sum by (instance) (count_over_time({service="api"} [5m]))` | lines per replica                       |

`migrate` is not in the table on purpose: `scripts/deploy.sh` runs it with `run --rm`, and Alloy
discovers running containers every 15 s, so a migration that finishes between two discoveries is
never collected (nor is the exited `migrate` of a first `up`). Its output is the output of
`scripts/deploy.sh` (or of `docker compose ... run --rm migrate`); keep that, not Loki, as the
migration record.

### Applying a change of the Alloy config

A deploy does not do this: `scripts/deploy.sh` checks out the new `infra/alloy/config.alloy` but
never recreates `alloy`, so the running container keeps the old one (the file is mounted by
itself, and a checkout puts a new file in its place: a reload or a restart is not enough). On the
server, for each stack that runs the observability overlay, after the deploy that brought the
change:

```bash
cd /opt/app/prod                              # its .env lists the overlays in COMPOSE_FILE
docker compose config --services | grep -x alloy   # prints "alloy"; else fix COMPOSE_FILE first
docker compose up -d --no-deps --force-recreate --wait alloy
```

A stack started by hand, without `COMPOSE_FILE`, takes its `-f` files and `--env-file` on both
commands (see "Metrics").

**The redaction of query strings** (`RequestPath` of Traefik's lines, UL-564) must be checked
this way **before an admin uses the user search** of the platform admin: until Alloy is
recreated, the searched names and email addresses reach Loki. Send a request with a marker in
its path and a made-up address in its query (it is refused without a sign-in, and Traefik logs
it all the same), wait half a minute and ask the Loki of the same stack:

```bash
# The stack being checked. For staging: DOMAIN=staging.<domain>, P=app-staging-prometheus-1.
DOMAIN=app.<domain>
P=app-prod-prometheus-1
loki() { docker exec "$P" wget -q -O - "http://loki.:3100/loki/api/v1/$1"; }

ID=$(date +%s)
curl -sS -o /dev/null -w '%{http_code}\n' \
  "https://$DOMAIN/api/admin/users/path-check-$ID?q=mail-$ID%40example.invalid"   # prints 401
sleep 30
# This request's line, with no query string after the path:
# {service="traefik"} |= `"RequestPath":"/api/admin/users/path-check-<ID>"`
loki "query_range?query=%7Bservice%3D%22traefik%22%7D%20%7C%3D%20%60%22RequestPath%22%3A%22%2Fapi%2Fadmin%2Fusers%2Fpath-check-$ID%22%60&since=5m&limit=20"
# No line of any service has the address: {service=~".+"} |= "mail-<ID>"
loki "query_range?query=%7Bservice%3D~%22.%2B%22%7D%20%7C%3D%20%22mail-$ID%22&since=5m&limit=20"
```

The redaction works when `curl` prints `401`, the first answer has one line and the second an
empty `result`. Any other status, or a `curl` error, means the request did not reach the stack.
An empty first answer proves nothing: check that `alloy` is healthy and recreated, and run the
block again. Lines sent before the recreation stay in Loki until retention removes them
(14 days). Once Traefik runs with the flags of "Traefik's access log", this check proves the two
layers together, not Alloy's rule alone.

### The logs check

```bash
scripts/check-logs.sh [PROJECT] [BASE_URL]   # e.g. scripts/check-logs.sh app-prod http://localhost:58180
```

It exits 0 only when Loki and Alloy are ready; every running api replica has its own stream
`{service="api", instance="<container>"}` with lines since it started; with `BASE_URL`, 20
requests to `GET /api/health/ready`, each with its own `x-request-id` and no cookie, are all
found by `{service="api"} | requestId="..."` across both replicas; `requestId` and `userId` are
not labels; and neither Loki nor Alloy publishes a port. A fresh Loki answers 503 on `/ready`
for a minute or two until its ingester joins the ring; the script waits `WAIT_SECONDS` (60).
Exit codes are those of the other checks.

## Dashboards (Grafana)

Grafana (UL-172) is part of `compose.prod.observability.yml`. Everything it shows comes from
`infra/grafana/` in git, read on every start; a fresh volume needs no clicks:

| Path                                       | What                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `provisioning/datasources/datasources.yml` | `Prometheus` (uid `prometheus`, default) and `Loki` (uid `loki`, `http://loki:3100`, see "Logs") |
| `provisioning/dashboards/dashboards.yml`   | The provider: every `*.json` in `infra/grafana/dashboards/` goes into the folder Observability   |
| `dashboards/host.json`                     | Host: node_exporter (job `node`). Community dashboard 1860 rev 46, Apache-2.0                    |
| `dashboards/containers.json`               | Containers: cAdvisor CPU, memory (also as % of the limit), OOM kills, network, disk, PSI         |
| `dashboards/api-logs.json`                 | API logs from Loki: lines and errors per `instance`, a regex search, the log lines               |

- **Variables.** Containers: `Stack` (`compose_project`) and `Container` (`name`, e.g.
  `app-prod-api-2`). API logs: `Instance` (the Loki stream label `instance`, the container
  name; every replica by default) and `Search`, a case-insensitive regular expression over the
  whole line, so a `requestId` finds every line of one request. The error panels match pino's
  `"level":50`/`60` in the line itself, so they do not depend on Alloy's `level` label. For
  anything else (a `userId`, 5xx responses, other services) use Explore with the queries of
  "Querying logs".
- **Changing a dashboard.** Git is the source of truth (`allowUiUpdates: false`): a provisioned
  dashboard cannot be saved in the UI. Edit it there, then Export > Export as JSON with the
  **Classic** model and without "Export for sharing externally", replace the file here and
  commit. Keep the `uid`; data sources are referenced by their uids `prometheus` and `loki`.
  Grafana picks up a changed or new file within 30 s; a removed file removes the dashboard.
  A new dashboard is just a new JSON file in `infra/grafana/dashboards/`.
- **Plugins.** Only the plugins bundled in the image. Grafana 13 would otherwise download its
  "preinstalled" plugins (Loki and Prometheus among them) from grafana.com at every start and
  update them to the latest release (`GF_PLUGINS_PREINSTALL_DISABLED`,
  `GF_PLUGINS_PREINSTALL_AUTO_UPDATE`). A Grafana upgrade is an image bump, like every image.
- **Data sources** are read-only in the UI; edit `datasources.yml` and restart Grafana.
- **Networks.** Grafana sits on two internal networks: `dashboards` (with Prometheus) and
  `logs` (with Loki, Alloy and Prometheus). It is not on `metrics`, so it cannot reach the api
  or Traefik.
- **Memory.** 512 MB limit; Grafana 13 uses about 300 MB and was OOM-killed at 256 MB during its
  first start.

### Access and the admin password

The team opens Grafana in the browser at `https://grafana.<domain>`, behind Grafana's own login.
No anonymous access, no sign-up, no organisations made by users, no external snapshots and no
public dashboards. Grafana counts failed logins and blocks brute force on its own.

- **Admin password.** `GRAFANA_ADMIN_PASSWORD` in the stack's env file (`openssl rand -hex 24`).
  Compose hands it to Grafana as the file `/run/secrets/grafana_admin_password`
  (`GF_SECURITY_ADMIN_PASSWORD__FILE`), so it is not in the container's environment. Grafana
  takes it **only on the first start with an empty volume**. To change it later:

  ```bash
  docker exec -it app-prod-grafana-1 grafana cli admin reset-admin-password '<new password>'
  ```

  then update `GRAFANA_ADMIN_PASSWORD`, so a rebuilt volume gets the same one.

- **Team accounts.** The admin creates one account per person (Administration > Users and
  access > Users > New user, role Viewer or Editor), or invites them. Nobody shares the admin
  login.

On the server Grafana is routed by the edge, like GlitchTip: `compose.prod.observability.server.yml`
adds it to the external network `edge` as `<project>-grafana` and sets `GF_SERVER_ROOT_URL` and
secure cookies. Nothing publishes a port, and app deploys never touch it.

```bash
# /opt/app/prod, with GRAFANA_ADMIN_PASSWORD and GRAFANA_HOST=grafana.<domain> in .env
docker compose -f compose.prod.yml -f compose.prod.server.yml \
  -f compose.prod.observability.yml -f compose.prod.observability.server.yml up -d
```

The edge `.env` gets one more stack, then recreate the edge (`docker compose -f compose.edge.yml up -d`):

| Variable           | Value                          |
| ------------------ | ------------------------------ |
| `EDGE_STACKS`      | append `,grafana`              |
| `GRAFANA_HOSTS`    | `grafana.<domain>`             |
| `GRAFANA_UPSTREAM` | `http://app-prod-grafana:3000` |

DNS: an A record `grafana.<domain>` → the server IP, proxied through Cloudflare, like the other
hosts. Log in as admin and create the team's accounts **before** adding the edge route if you
want no window with only the admin account; the login page itself is safe to expose.

Without the edge route, an SSH tunnel works too (Grafana is on internal networks only):

```bash
# On the server:
docker inspect app-prod-grafana-1 \
  --format '{{(index .NetworkSettings.Networks "app-prod_dashboards").IPAddress}}'
# On your machine, then open http://localhost:3000:
ssh -N -L 3000:<address>:3000 <server>
```

### Check it

```bash
# Both data sources healthy, three dashboards in the folder Observability (more after UL-174):
docker exec app-prod-grafana-1 sh -c 'P=$(cat /run/secrets/grafana_admin_password);
  for ds in prometheus loki; do curl -s -u "admin:$P" http://127.0.0.1:3000/api/datasources/uid/$ds/health; echo; done;
  curl -s -u "admin:$P" "http://127.0.0.1:3000/api/search?type=dash-db" | grep -o "\"title\":\"[^\"]*\""'
```

Expect `"status":"OK"` twice. A fresh Loki may answer 503 for a minute or two (see "The logs
check"); ask again.

## Alerts

Grafana (see "Dashboards (Grafana)") evaluates the alert rules and sends them to one Telegram
chat (UL-429): the forum topic "alerts" of the team's group. Like the dashboards, everything comes from `infra/grafana/provisioning/alerting/`
on every start; a rule, the contact point or the policy cannot be edited in the UI:

| File                 | What                                                                               |
| -------------------- | ---------------------------------------------------------------------------------- |
| `rules-app.yml`      | Folder `Alerts`, group `app` (evaluated every minute): the rules, with conventions |
| `contact-points.yml` | Contact point `team`: a Telegram bot posting to one topic, resolves included       |
| `policies.yml`       | Every alert goes to `team`, one message per rule; repeated every 4 h while firing  |
| `templates.yml`      | The message: FIRING or RESOLVED, summary, value, dashboard, runbook                |

| Rule (uid)             | Fires when                                                                                                               | No data  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------- |
| `api-5xx-share`        | over 2 % of api responses are 5xx (5-minute window) for 5 min                                                            | OK       |
| `queue-stuck`          | a queue has waiting jobs and none active for 10 min, or a backlog that does not shrink for about 20 min (paused for now) | Alerting |
| `api-ws-zero-instance` | an api instance holds no WebSocket while the others hold 10 or more, for 10 min                                          | OK       |
| `root-disk-usage`      | the server's root disk is over 85 % full for 15 min ("Disk space and old images")                                        | Alerting |

- **5xx share.** From the counter of the api's request histogram, all replicas together:
  `5xx / all` over `rate(http_request_duration_seconds_count[5m])`. The liveness probes
  (`route="/api/health"`, about 180 requests per 5 minutes from Traefik and Docker, always 200)
  are left out, or they would dilute the share; `/api/health/ready` stays in.
- **Too little traffic is not an error.** The share is computed only with at least 50 requests
  in the 5-minute window (with fewer, one error alone would be over 2 %). With zero requests it
  would be 0/0 = NaN. In both cases the query returns nothing, No Data, which the rule treats as
  OK: a quiet night does not page anybody. All api replicas down also means No Data; that is a
  job for a target-down alert, not this one.
- **5 minutes pending.** The share must stay above 2 % on 5 evaluations in a row (one a
  minute), so one spike or a rolling restart does not page anybody. After a fault starts, the
  message arrives in about 6 to 8 minutes; RESOLVED arrives a minute or two after the share
  drops back.
- **A failing query** (Prometheus down) fires as an error alert after the same 5 minutes, so
  the alerting itself does not go quiet unnoticed.
- **The dashboard.** The panel "5xx share per instance" of "App by instance" also draws the
  alert's own query ("all instances (alert)") and the 2 % threshold; the message links to it.

### Queue not processed

`queue-stuck` (UL-430, severity `critical`) reads `bullmq_queue_jobs{queue, state}`, which the
worker's metrics listener serves (UL-258) and Prometheus scrapes as `job="worker"` (UL-257).
Until both are on the server the query has no series and the rule would fire as No Data, so it
ships paused (`isPaused: true`). Set `isPaused: false` in `rules-app.yml` with the deploy that
brings the worker and its metrics, then restart Grafana. Not before branch 2 below has a "no
progress" condition (the TODO in `rules-app.yml`): as it stands it also fires on a busy but
healthy queue, whose jobs come as fast as they are done.

- **Stuck, per queue**, for 10 evaluations in a row (one a minute):
  1. jobs are waiting and none is active: nobody takes them;
  2. or the waiting count has not been 0 once in the last 10 minutes and does not shrink
     (`deriv` over 10 minutes at least 0): a job that hangs while others wait, or jobs taken
     slower than they come. With the 10-minute window this one fires after about 20 minutes.
     A backlog that drains, a burst that empties within 10 minutes and delayed jobs (retries
     waiting for their backoff, scheduled jobs) do not fire. `paused` and `prioritized` jobs are
     not counted (UL-258 exports waiting, active, failed and delayed only). The message names the queue and the
     number of waiting jobs.
- **No queue metric at all fires too** (`noDataState: Alerting`): the worker is down, not
  scraped, or did not reach Redis within 3 s on any scrape for 10 minutes. In every one of these
  cases no queue is processed. The message then says that the worker sends no metrics. When a
  stuck queue turns into a dead worker, the per-queue alert resolves (its series is gone) while
  the No Data alert is still pending: a RESOLVED then is not good news; check the dashboard.
- **The counts are the queue's**, read in Redis, so `max by (queue)`: a second worker replica
  reports the same jobs and must not double them.
- **What to do.** The worker's logs (`{service="worker"}` in Loki), then Redis
  (`docker compose ps redis` shows its healthcheck, a `redis-cli ping`). A worker that runs but takes nothing:
  restart it (`docker compose restart worker`); jobs stay in Redis and are taken after the
  restart. A growing backlog with active jobs: look for one job that hangs (the same job id
  active for long in the logs) or a slow dependency (Telegram, GitHub, the LLM).
- **The dashboard.** "Queues (worker)" in "App by instance": "Waiting jobs per queue" (the
  message links to it) and "Active, delayed and failed jobs per queue".

### API instance without WebSocket connections

`api-ws-zero-instance` (UL-430, severity `warning`) reads `ws_connections`, the gauge of open
Socket.IO connections of every api replica. It fires for one instance that is up (`up == 1`),
has run for more than 15 minutes, and holds no connection while the other instances hold 10 or
more together, for 10 minutes. Such an instance answers HTTP, so Traefik keeps it, but its Socket.IO does not
take connections (a broken upgrade, the Redis adapter): the users sent there get no live
updates.

- **The value** in the message is the number of connections the other instances hold.
- **Not this alert:** fewer than 10 connections in all (Traefik's sticky cookie keeps all tabs
  of one browser on one replica, so with a few people online one replica often holds them all;
  No Data, OK), a single replica, or a replica that is down (its scrape fails and `up` is 0: a job for a target-down alert).
- **The 15 minutes after a start** are left out. Traefik's sticky cookie keeps every client on
  the replica it first reached, so a replica that restarted alone gets only new sessions; with a
  small team that can take a while. If it still fires after a lone restart in a quiet hour,
  check that a new browser tab gets a connection there before restarting anything.
- **What to do.** The instance's logs (`{service="api", instance="<name>"}` in Loki) for
  Socket.IO and Redis adapter errors, then restart that replica alone with
  `docker restart <name>` (`docker compose restart api` restarts every replica). New sessions
  reach it again after the restart.
- **The dashboard.** "Open connections per instance" of "App by instance" (the message links to
  it): the instance's line at 0 next to the others.

### Delivery: the Telegram bot

The bot token and the chat ids are never in git. Three variables in the stack's env file
(`.env.prod.example` lists them); `compose.prod.observability.yml` requires the first two:

| Variable                   | What                                                                         |
| -------------------------- | ---------------------------------------------------------------------------- |
| `ALERT_TELEGRAM_BOT_TOKEN` | The bot's token from @BotFather. Handed to Grafana as a compose secret.      |
| `ALERT_TELEGRAM_CHAT_ID`   | The group the bot posts to: its negative id, e.g. `-1001234567890`.          |
| `ALERT_TELEGRAM_THREAD_ID` | Optional: the group's forum topic, its `message_thread_id`. Empty: no topic. |

The chat id and the thread id are not secret: they are useless without the token. An empty
thread id posts to the group itself (Grafana skips an empty `message_thread_id`).

The token reaches Grafana as the file `/run/secrets/alert_telegram_bot_token`, which the contact
point reads with `$__file{...}`, so it is not in the container's environment. Never leave the
token or the chat id empty: an empty or missing token stops Grafana (`could not find Bot
Token`), and so does an empty chat id. Until the real values are in, and on a laptop that sends
nothing, use the placeholders of `.env.prod.example` (`ALERT_TELEGRAM_BOT_TOKEN=0:none`,
`ALERT_TELEGRAM_CHAT_ID=0`): rules are evaluated, the sends fail in Grafana's log. A missing
chat id defaults to 0 in `compose.prod.observability.yml`, so no compose command stops on it.

Grafana needs a route to `api.telegram.org`. On the server it has one through the `edge`
network (`compose.prod.observability.server.yml`). On a laptop its networks are all
`internal`; for a delivery test, attach it to the stack's ordinary network for a while (below).

Setting it up (once, by the lead):

1. In Telegram, create the bot with @BotFather (`/newbot`), and keep its token. Turn off
   "Allow Groups?" after the next step, so nobody adds it elsewhere.
2. In the team's group (topics turned on), create the forum topic "alerts" and add the bot to
   the group as a member: it posts to the topic as a group member, and needs no admin rights
   unless the group restricts members' messages.
3. In the topic "alerts", send `/start@<bot name>`. In a group, a bot in privacy mode (the
   default) sees only commands addressed to it, not ordinary messages. Then read both ids from
   `getUpdates`, typing the token at the prompt so it stays out of the shell history:
   `read -rs T; curl -s "https://api.telegram.org/bot$T/getUpdates"; unset T`. The chat id is
   `"chat":{"id":...}` (a negative number), the thread id is `"message_thread_id":...`. Or take
   them from the topic's link (right-click the topic > Copy link), `https://t.me/c/<id>/<thread>`:
   the thread id is `<thread>`, the chat id is `-100<id>`.
4. Add the three variables to `/opt/app/prod/.env`, then recreate Grafana:
   `docker compose up -d --wait grafana`.

### Check it

```bash
# The rules, the contact point and the policy are provisioned, and the rules' states:
docker exec app-prod-grafana-1 sh -c 'P=$(cat /run/secrets/grafana_admin_password);
  curl -s -u "admin:$P" http://127.0.0.1:3000/api/v1/provisioning/alert-rules | grep -o "\"uid\":\"[a-z0-9-]*\"";
  curl -s -u "admin:$P" http://127.0.0.1:3000/api/v1/provisioning/contact-points | grep -o "\"name\":\"team\"";
  curl -s -u "admin:$P" http://127.0.0.1:3000/api/prometheus/grafana/api/v1/rules | grep -o "\"state\":\"[a-z]*\""'
```

Expect the four uids, the name and `"state":"inactive"` (Normal) for every rule; a paused rule
(`queue-stuck` until the worker runs) is listed with `"isPaused":true`. Before a change reaches the server,
`pnpm check:alerts` checks the rule files' conventions and runs the promtool unit tests in
`infra/grafana/alerting-tests/` (one file per rule uid), and `scripts/check-alerts-grafana.sh`
starts the pinned Grafana with the provisioning files and placeholder variables and checks that
every rule, the contact point and the policy load. Both need Docker; CI runs them in the job
`alerts`. The delivery alone: Alerting >
Contact points > `team` > Test sends a test message to the topic.

The whole chain, with an artificial fault (on the server in a quiet window, or on a laptop
running the stack with the overlay): stop the database and keep asking the readiness check,
which answers 503 without it. Liveness stays 200, so Traefik keeps the replicas.

```bash
# On the server (COMPOSE_FILE in /opt/app/prod/.env picks the files):
DC="docker compose"; BASE_URL="https://<APP_HOST>"
# On a laptop, the stack of "Metrics" (plain HTTP on HTTP_PORT, 58180 by default); a plain
# `docker compose` there would pick compose.yaml and the dev postgres:
DC="docker compose --env-file .env.prod -f compose.prod.yml -f compose.prod.observability.yml"
BASE_URL="http://localhost:58180"
# Laptop only: give Grafana a route out for the test.
docker network connect app-prod_edge app-prod-grafana-1

$DC stop postgres
# About 30 requests a minute, all 503, for 10 minutes (more than the 50-request minimum):
for i in $(seq 300); do curl -s -o /dev/null "$BASE_URL/api/health/ready"; sleep 2; done
# FIRING arrives after about 7 minutes. Then:
$DC start postgres
# RESOLVED arrives within a few minutes, once the 5-minute window is mostly clean.

docker network disconnect app-prod_edge app-prod-grafana-1   # laptop only
```

`queue-stuck` the same way, once the worker runs in the stack (UL-257): stop the worker. Its
metrics stop with it, so the rule fires as No Data ("No queue metrics from the worker") after
about 11 minutes; `$DC start worker` resolves it within a few minutes.
`api-ws-zero-instance` has no such switch: nothing outside the process stops Socket.IO while
HTTP keeps answering. Its query is covered by the promtool tests.

### Silencing

During planned work (a migration, a database restart) silence the alert instead of ignoring
it: Alerting > Silences > New silence in Grafana, with the matcher
`alertname = API 5xx share above 2%` (or `service = api`) and a duration. A silence ends by
itself; nothing is sent while it lasts, and the alert is sent once more if it is still firing
when the silence ends. Provisioned rules cannot be paused in the UI; to switch a rule off for
good, set `isPaused: true` in its file and restart Grafana.

### Adding an alert

Append the rule to the group `app` of `rules-app.yml`, following the
conventions in that file's header (refIds A and C, `for` of at least 5 minutes, an explicit
`noDataState`, a `summary`, a `description`, the same `runbook_url`), add a row to the table
above and its promtool unit test `infra/grafana/alerting-tests/<uid>.test.yml` (the query is the
recording rule `grafana_rule:<uid>`, `-` written as `_`). Run `pnpm check:alerts`, then restart
Grafana (`docker compose restart grafana`) and check it with the commands above. The contact
point and the policy need no change.

## Voice (LiveKit)

`compose.livekit.yml` (UL-439) is the media server of the voice rooms (phase 15): LiveKit
`v1.14.0` and a Redis of its own, project `livekit`. It is a separate file and project, not an
overlay of `compose.prod.yml`: one media server per host, started once, next to the edge and the
app stacks. The config is `infra/livekit/livekit.yaml`; the variables are in
`.env.livekit.example`.

| Service         | Image                    | Network | Listens on                                                     |
| --------------- | ------------------------ | ------- | -------------------------------------------------------------- |
| `livekit`       | `livekit-server:v1.14.0` | host    | 7880/tcp API + signalling, 7881/tcp ICE, 50000-60000/udp media |
| `livekit-redis` | `redis:8.10.3`           | host    | `127.0.0.1:56380` only, password, no persistence               |

**Why the host network.** Media takes two UDP ports per participant out of 50000-60000. Behind
a compose bridge each of them is a NAT rule and ICE sees the bridge address; on the host network
LiveKit binds the host's ports and advertises its public address. LiveKit recommends this for
production, and its config generator does the same. The price: ports of the host, so `ufw`
(not Docker's `DOCKER-USER` chain) decides who reaches them, and nothing else on the host may use
7880, 7881, 56380 or the UDP range.

**Why its own Redis.** The app's Redis sits on the internal `data` network, which a host-network
container cannot reach, and publishing it would expose the Socket.IO adapter. LiveKit keeps
only room and participant state and the token revocation list there, so `livekit-redis` runs
without persistence, on loopback, with its own password.

**Token revocation.** `infra/livekit/livekit.yaml` turns on LiveKit's token revocation list
(v1.14.0+). When someone loses access to a channel, the server refuses their join tokens signed
before the revocation cutoff, so they cannot rejoin with a token issued earlier. The list is kept
in `livekit-redis` for 11m10s, longer than a join token lives (10 minutes). A restart of
`livekit-redis` forgets it, so a LiveKit pause (below) must follow.

**Ended sessions (UL-1098).** Ending a session also ends its call, through the same queue. In `legacy` such
a revocation stays open while the worker makes sure that the ended session does not come back: 11 to 12
minutes as a rule, longer while the person's call keeps reconnecting, 12 hours at most. That is no fault.
Before switching to `generation` wait for open revocations to reach 0 as usual: if one stays because of such
a call, it closes within about 12 minutes after that call has ended, and a LiveKit pause ends it. A call that
was joined before the deploy of this release has no known session: ending one session leaves it alone, a
password reset ends it. If it matters, use a sign-out everywhere in the admin area; repeat it if an old worker
was still running.

**Durable revocations and `VOICE_ACCESS_PROTOCOL` (UL-767, ADR-0010).** Since UL-767, removing or
losing membership (channel remove/leave, project remove/leave, workspace removal) writes a
`voice_access_revocations` row and a `voice.access_revoke_requested` outbox row in the **same
transaction** as the membership change. At most **one pending** row exists per `(channel_id,
user_id, generation)` (partial unique index `... WHERE completed_at IS NULL`): narrower removals
followed by wider ones _while the first revocation is still pending_ (e.g. PRIVATE remove then
project/workspace remove without an intervening re-add) share the pending row under
`voice_access_states` `FOR UPDATE` and never hit `P2002`. Once a row is **completed** it no longer
deduplicates: a later removal after a re-grant that did not rotate generation (old API on stage 1)
inserts a fresh revocation row and fresh outbox row with the same generation number. The api never
calls LiveKit on these paths; the worker (`voice.access` queue, `VoiceRevocationProcessor`,
concurrency 3) executes `removeParticipant` with `revokeTokenTs` and sets `completed_at` (inside
the locked bare transaction, under the same state `FOR UPDATE` lock as `record`) only after LiveKit
confirms (404 `not_found` counts). `outbox.processed_at`
only means enqueued. BullMQ jobs have 5 attempts with exponential backoff (2 s base); after attempts
are exhausted (or when a job was lost with app Redis), a Job Scheduler `voice-access-revocation-recovery`
(every 30 s, re-registered every 5 min) re-queues or retries unfinished rows older than 60 s from
Postgres with no terminal repair cap. Each attempt takes a fresh database-clock cutoff (`revokeTokenTs`
older than ~60 s is refused by LiveKit). The api signs tokens under `FOR SHARE` membership locks
re-checked with `AccessService.canReadChannelFacts` and signs JWT before releasing locks, so a token
cannot slip in after a removal without being covered by its cutoff.

`VOICE_ACCESS_PROTOCOL` (`legacy` default, or `generation`) is set for **both** api and worker via
the shared `api-environment` anchor in `compose.prod.yml`:

**Hard invariant of locks and cutoff hold:** `FOR UPDATE`/`FOR SHARE` row locks and the post-RPC
`pg_sleep` cutoff hold serialize **only UL-767 lock-aware writers**. Pre-UL-767 API code changes
memberships and signs bare JWTs without touching `voice_access_states`. Therefore **never run a
UL-767 voice worker concurrently with pre-UL-767 API replicas** — neither during rollout nor during
rollback. Conversely, pre-UL-767 workers never touch voice revocations at all: their `OUTBOX_EVENTS`
does not contain `voice.access_revoke_requested` (so their outbox relay leaves those rows
`processed_at IS NULL` in Postgres) and they have no `QUEUES.voiceAccess` queue or `@Processor`
consumer for `voice.access` (so they never read that Redis queue).

**Commands used below.** Run them in `/opt/app/prod` (staging: `/opt/app/staging`), where `COMPOSE_FILE` in
`.env` picks the files; without it add `-f compose.prod.yml -f compose.prod.server.yml`.

- _Open revocations_ (0 = none):

  ```bash
  docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc \
    "SELECT count(*) FROM voice_access_revocations WHERE completed_at IS NULL"'
  ```

  The `voice.access` queue is no measure: the `recover` scheduler job and finished jobs stay in it, and a
  `revoke` job whose row is completed does nothing.

- _LiveKit pause_, in `/opt/app/livekit`: `docker compose -f compose.livekit.yml stop livekit`, wait at least
  **12 minutes** after the command has returned, `docker compose -f compose.livekit.yml start livekit`. It ends
  the calls of every environment on this LiveKit server. Neither a restart nor an empty room list replaces it:
  a running LiveKit gives every connected client a new 10-minute token every 5 minutes, and a client can come
  back with it. A stopped one renews nothing, so 12 minutes outlast every token: 10 minutes
  (`VOICE_TOKEN_TTL_SECONDS`, and LiveKit's own renewals), 1 minute of clock tolerance in LiveKit, 1 spare.

  **A stack whose api replicas all run UL-767 stays as it is:** its removals are recorded and executed after the
  start. So bring every stack on this LiveKit server through rollout steps 1–4 first; then one pause serves
  them all and nothing has to be switched off.

  Only if a stack still runs a pre-UL-767 api during the pause: that api could sign a token, lose the removal
  while LiveKit is down, and the user would join after the start and stay. Do _voice off_ there before the stop
  and _voice on_ after the start.

- _Hold deploys_ of a stack: production, publish no release and no pre-release (both deploy production); staging,
  which deploys on every green push to `main`,
  `gh workflow disable staging.yml` (afterwards `gh workflow enable staging.yml`). Check that no deploy is
  running or waiting already.
- _A deploy that was killed_ (reboot, lost SSH, the job's time limit) cleans nothing up: old and new api may both
  serve, and `.env` may name either tag. First see which image each container runs: `docker compose ps -a api worker`.
  If the images are mixed or not those of the tag you were deploying, run `scripts/deploy.sh <that tag>` again, tag
  and commit named explicitly, until it exits with 0; if a UL-767 tag cannot get there, do the code rollback. A
  killed _voice on_ starts again from its step 2; after any other killed deploy that only changed `.env`, run the same
  deploy again until it exits with 0 (the images do not show that mix). The failure branches below are only for a script that ended by itself.
- _Voice off_. Hold deploys. Comment out all four `LIVEKIT_*` in `.env` (some but not all fail at start) and run
  `scripts/deploy.sh <running tag> --no-pull` with that tag's commit checked out, until it exits with 0. While it
  replaces replicas, one with voice can sign a token and one without drops the removal, so a LiveKit pause must
  always follow, and its stop comes only **after** this deploy has ended.
- _Voice on_ (the first time too). Never replace replicas one by one here: no pause follows that would repair a
  removal dropped by a replica without voice. The api is down for about a minute, until new replicas are healthy.
  1. Hold deploys. LiveKit must run. Check out the running tag's commit.
  2. `docker compose rm -sf api`, then `docker compose ps -a -q api` must print nothing. A container that is only
     stopped would be started again by `scripts/deploy.sh`, with its old environment.
  3. Set all four `LIVEKIT_*` in `.env`.
  4. `scripts/deploy.sh <running tag> --no-pull`. With no old api container it starts only new ones, waits until
     they are healthy and checks `/api/health` through the edge and on each replica. Exit code 0 = done.

  If it fails before it has printed `worker: starting`, the api is down: read the log lines it printed, correct
  `.env` and repeat from step 2. If that takes too long, comment out `LIVEKIT_*` again and do steps 2 and 4: the site
  is back without voice. Then make a LiveKit pause, because a replica with voice may have served for a moment.
  If it fails later, every api replica has voice: repeat step 4 until it exits with 0.

  Never let any other deploy pick up a changed `LIVEKIT_*`: a normal release would mix both kinds.

**Mandatory 6-step rollout (stage 1 → stage 2).** Set `VOICE_ACCESS_PROTOCOL=legacy` in `.env`. One
`scripts/deploy.sh <first UL-767 tag>` does steps 1–4 in this order: it migrates, replaces every api replica, and
only then the worker. Go on to steps 5 and 6, by hand, only if it exited with 0; otherwise see "After a failed
first rollout".

1. **Migrate first.** Run `20261225075102_voice_access_revocation` (`prisma migrate deploy`) before
   new containers: creates `voice_access_states` and `voice_access_revocations` (new tables only, no
   `ACCESS EXCLUSIVE` on existing tables) and backfills generation 1 for currently allowed pairs.
   Writes to `channels` and `users`, message sends included, wait until it commits (ADR-0010 §2).
   Measure backfill duration and query plan on staging volume before production.
2. **Roll ALL api replicas to UL-767 with `VOICE_ACCESS_PROTOCOL=legacy` (stage 1), keeping old
   pre-UL-767 workers and starting NO new UL-767 workers yet.** New UL-767 apis already write durable
   `protocol_version = 1` revocations and voice outbox rows and sign bare user-id tokens under locks.
   Old workers ignore the unknown voice outbox type (rows stay `processed_at IS NULL`) and do not
   listen on `voice.access`. Revocations accumulate safely in Postgres as pending (`completed_at IS
NULL`) while old pre-UL-767 API replicas or their in-process `removeFromRooms` retries still exist.
3. **Wait until every pre-UL-767 api replica/pod has fully terminated** and all its in-process
   `removeFromRooms` retry chains (2 s/10 s/30 s delays inside those processes) are gone with them.
   Old workers still running meanwhile process only old outbox/job types, never voice rows.
4. **Only now replace the old pre-UL-767 workers with NEW UL-767 workers, with
   `VOICE_ACCESS_PROTOCOL=legacy`.** `scripts/deploy.sh` starts the new worker first and stops the old one
   when the new one is healthy. The short overlap is fine: the old worker never touches voice rows or
   `voice.access`; only an old api beside the new worker is forbidden. Every api writer is now lock-aware UL-767 and the only voice
   worker executing RPCs is UL-767. New workers relay accumulated voice outbox rows (recovery also
   re-enqueues lost jobs after grace) and drain accumulated v1 operations (v1 skip decisions are made
   only under locked `voice_access_states` `FOR UPDATE`: skip bare only if
   `canReadChannelFacts` is true on the facts read under it).
5. **Make a LiveKit pause, always.** An old api whose last LiveKit attempt was lost left no record, so a
   removed user may still be in a call or hold a valid token. Nothing in Postgres shows it.
6. **Stage 2, only after open revocations have reached 0 with LiveKit running.** Not a "usual" level: a row
   from the transition can carry the generation of a user whom an old api let in again, and would end their
   new `generation` call. If the count does not reach 0, stay on `legacy` and find out why (worker logs).
   Then **set `VOICE_ACCESS_PROTOCOL=generation` in `.env` and recreate all api replicas and the worker** with
   `scripts/deploy.sh <the running UL-767 tag> --no-pull`. New tokens use identity
   `v2:<lowerUserId>:<generation>` (stable within one membership, rotated on re-grant), new
   revocations use `protocol_version = 2`. A revocation of either protocol always removes the recorded generation
   identity `v2:<lowerUserId>:N`. It removes legacy bare `<lowerUserId>` **only under the locked
   access gate**: worker locks only `voice_access_states` `FOR UPDATE` (never the channel or
   membership rows, so nobody else in the channel waits for LiveKit), reads the access facts, computes fresh DB cutoff `floor(clock)+1` inside
   the transaction and checks `AccessService.canReadChannelFacts`. If user still has no read access,
   bare `removeParticipant` runs **while that lock is held**, then worker holds it until DB clock is
   `>= cutoff + 0.1` s via `pg_sleep` (≤ ~1.1 s, 100 ms margin for NTP-synced clock skew) and only then
   writes `completed_at` in the same transaction and commits. Every old token has `nbf < cutoff`
   (revoked), while every token signed after lock release has whole-second `nbf >= cutoff` and is NOT
   revoked (requires NTP clock sync between API and DB hosts, as LiveKit already assumes). If user
   has re-added and regained access, bare RPC (and cutoff wait) is skipped so a permitted bare call
   is never disconnected (trade-off: an old pre-v2 bare session of a re-added user is left connected
   too). Leftover v1 rows follow the locked v1 rules regardless of current worker protocol setting.

**After a failed first rollout** (`scripts/deploy.sh` did not exit with 0). New replicas may have recorded
removals that the old worker never runs, so do this whatever the number of open revocations is. If it stopped
before the line `api: starting`, no new replica has served and nothing is needed. Otherwise:

- _It failed at the api:_ only old replicas run again, and removals recorded by the new ones are not executed. Do
  _voice off_, a LiveKit pause and _voice on_ in this stack now: that ends the calls of these users. Start the
  rollout again when the cause is fixed.
- _It failed later (worker, web or the final check):_ UL-767 apis serve, possibly with the old worker, which runs
  no voice removal. Never leave it so. Run `scripts/deploy.sh <UL-767 tag>` again until it exits with 0 (name
  the tag: `.env` may hold the old one again), or do the code rollback below.

**Rollback:**

- **Supported config-only rollback (recommended):** change ONLY `VOICE_ACCESS_PROTOCOL`
  (`generation` → `legacy`) on **new UL-767 api replicas and new UL-767 workers** (UL-767 images).
  Both modes execute every row the same way (`v2:<user>:N`, then bare under the lock), so a removal
  after the flip still ends a call that was started with a v2 token. No worker pause is needed. Set `VOICE_ACCESS_PROTOCOL=legacy` in
  `.env`, then run `scripts/deploy.sh <running tag> --no-pull`; the running tag is `APP_VERSION` in `.env`.
- **Code rollback to pre-UL-767 API version (only if unavoidable, never overlapping a new voice
  worker with old API writers):**
  - There is one sequence. The site stays up until the short stop in step 4; voice is off from step 2 to
    step 4, in every environment on this LiveKit server. LiveKit is always stopped: the old api cannot end a call with a v2 identity, and the old
    worker does not run open revocations.
  - Hold deploys until the last step. Enable `staging.yml` only when `main` is fixed or reverted, otherwise the
    next green push rolls forward by itself; that deploy is a rollout, so do steps 5 and 6 after it.
  1. **Remove the UL-767 worker** with `docker compose rm -sf worker`. Remove, not stop: `scripts/deploy.sh`
     counts stopped containers too (`ps -a`) and would start it again beside the old api. Notifications, push
     and AI jobs wait until step 3 has started the old worker.
  2. In the stack's `.env` comment out all four `LIVEKIT_*`, so that step 3 starts the old api with voice off, and
     set `VOICE_ACCESS_PROTOCOL=legacy` for the next UL-767 deploy. Then **stop LiveKit**, in `/opt/app/livekit`:
     `docker compose -f compose.livekit.yml stop livekit`. Do not start it before step 4. Other stacks
     that run a pre-UL-767 api need _voice off_ before this stop.
  3. Check out the pre-UL-767 commit and run `scripts/deploy.sh <pre-UL-767 tag>`
     ([by hand](server-setup.md#deploys)): it replaces the api, then starts the old worker.
     - If it fails at the api, the UL-767 api stays but no worker runs: check out the UL-767 commit and run
       `scripts/deploy.sh <UL-767 tag>` until it exits with 0, then go to step 4. Before `generation` is
       switched on again, open revocations must have reached 0, as in rollout step 6.
     - If it fails later, the old api already serves: repeat the deploy of the old tag until it exits with 0.
  4. **Start LiveKit** no sooner than 12 minutes after the last deploy of step 3 has ended:
     `docker compose -f compose.livekit.yml start livekit`. By then no call and no valid token of the time
     before is left, so no open revocation is needed to keep a removed user out. Then do _voice on_ (the
     api is down for about a minute), in the other stacks you switched off too.

  Open voice outbox rows and revocations stay in Postgres; the old worker ignores them. The old api removes
  users with its old best-effort in-process `removeFromRooms`, as before UL-767. To roll forward again, do the whole rollout
  above, steps 1–6; the new worker then executes every row that is still open.

- Never drop the new tables or outbox rows on rollback.

**Switching voice off** (empty `LIVEKIT_*`). Removals then record no revocation, and rows that are
still open wait without attempts or log lines; the recovery sweep finishes them once voice is on
again. A call that is already running is not ended by a removal made while voice is off, so do
_voice off_ and then a LiveKit pause. To switch it on, now or for the first time, do _voice on_ (ADR-0010 §10).

Losing **app Redis** (`REDIS_URL`, BullMQ jobs and Job Schedulers) is fully recoverable from Postgres
by the recovery sweep (and unprocessed outbox rows by the relay). Losing **LiveKit Redis**
(`livekit-redis`) is separate: its token revocation list is not persisted, and completed revocations do not run
again. A removed user whose token is still valid could rejoin and stay, because LiveKit renews it. So after
`livekit-redis` was restarted (a server reboot too) or lost, always make a LiveKit pause.

**How clients reach it.** Three paths, each with its own rule:

| Path                        | Port            | Through                                          |
| --------------------------- | --------------- | ------------------------------------------------ |
| Signalling (WebSocket, API) | 443 → 7880/tcp  | Cloudflare (proxied) → edge Traefik (TLS) → host |
| Media                       | 50000-60000/udp | directly to the server IP, `ufw allow`           |
| ICE over TCP (fallback)     | 7881/tcp        | directly to the server IP, `ufw allow`, no TLS   |

Port 7880 is never opened in the firewall: the edge terminates TLS for `livekit.<domain>` and
forwards to `http://host.docker.internal:7880` (the `livekit` stack of `infra/edge/routes.yml`;
`compose.edge.yml` maps `host.docker.internal` to the host). The media paths cannot go through
Cloudflare or a proxy, so participants learn the server IP from the ICE candidates. TURN over
TLS on 443 (networks that block UDP and 7881) and LiveKit's metrics come with UL-440.

### Run it locally

Prerequisites: Docker Desktop with "Enable host networking" on (Settings > Resources > Network)
or Docker on Linux, and free ports 7880, 7881, 7882/udp and 56380.

```bash
umask 077 && cp .env.livekit.example .env.livekit
# generate the three secrets (commands in the file), then:
docker compose --env-file .env.livekit -f compose.livekit.yml -f compose.livekit.local.yml up -d
set -a && . ./.env.livekit && set +a && scripts/check-livekit.sh
docker compose --env-file .env.livekit -f compose.livekit.yml -f compose.livekit.local.yml down
```

`compose.livekit.local.yml` advertises `127.0.0.1` instead of the public address and moves media
to one UDP port, 7882, which Docker Desktop forwards to the Mac.

`scripts/check-livekit.sh` is the two-participant check without a browser: it signs two tokens
with the CLI (`lk`, run from its pinned image), joins `alice` and `bob` to one room, each
publishing a different tone, and passes only when each of them has subscribed to the other's
audio track and the server reports both tracks as published. Exit 0 means the server relays
audio both ways. It has not been run yet: the first run (on a laptop or on the server) checks
how it reads the CLI's output, which may need adjusting for `lk` v2.20.1.

### Check it by ear (the test client)

The same check with people, locally or on the server:

```bash
# A token per participant, valid for one hour. LIVEKIT_URL: ws://localhost:7880 locally,
# wss://livekit.<domain> on the server.
for who in alice bob; do
  docker run --rm --network host -e LIVEKIT_URL -e LIVEKIT_API_KEY -e LIVEKIT_API_SECRET \
    livekit/livekit-cli:v2.20.1 token create --join --room check --identity "$who" --valid-for 1h
done
```

Open <https://meet.livekit.io/?tab=custom> twice (two browsers, or two people on different
networks for the server check), enter the LiveKit URL and one token in each, join, allow the
microphone. Each side hears the other; the speaking indicator moves on both. On the server,
`docker stats livekit-livekit-1 --no-stream` before and during the call (or the Containers
dashboard in Grafana, cAdvisor) gives the memory reading for the ticket.

### Lead: deploy on the server

Not done in the repository: these steps need the server, DNS and the firewall.

1. **DNS.** A record `livekit.<domain>` → the server IP, **proxied** (orange cloud): it carries
   only the signalling WebSocket. The media paths go to the IP directly and need no record.
2. **Clone.** `git clone https://github.com/<owner>/<repo>.git /opt/app/livekit`, checked out
   at the release that has `compose.livekit.yml`.
3. **Secrets.** In `/opt/app/livekit`: `umask 077 && cp .env.livekit.example .env`, then fill
   `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` and `LIVEKIT_REDIS_PASSWORD` with the commands in the
   file. Production and staging api stacks get the key pair later (UL-441), by _voice on_ above.
4. **Firewall** (`ufw` sees host-network ports, unlike published ones):
   ```bash
   sudo ufw allow 7881/tcp comment 'livekit ICE/TCP'
   sudo ufw allow 50000:60000/udp comment 'livekit media'
   # The edge container reaches 7880 on the host over the `edge` bridge; nothing else may.
   EDGE_SUBNET=$(docker network inspect edge -f '{{(index .IPAM.Config 0).Subnet}}')
   sudo ufw allow from "$EDGE_SUBNET" to any port 7880 proto tcp comment 'edge -> livekit'
   ```
   If the VPS provider has its own firewall in front of the server, open 7881/tcp and
   50000-60000/udp there too.
5. **Start.** `cd /opt/app/livekit && docker compose -f compose.livekit.yml up -d`, then
   `docker compose -f compose.livekit.yml logs livekit | grep -i 'starting livekit\|nodeIP'`:
   the advertised IP must be the server's public one.
6. **Edge.** Pull the edge clone to the same commit (`compose.edge.yml` gains `extra_hosts`),
   then in `/opt/app/edge/.env` add `livekit` to `EDGE_STACKS` and set
   `LIVEKIT_HOSTS=livekit.<domain>` and `LIVEKIT_UPSTREAM=http://host.docker.internal:7880`.
   Recreate the edge: `docker compose -f compose.edge.yml up -d`. Let's Encrypt issues the
   certificate over HTTP-01 like the other hosts.
7. **Check the signalling path.** `curl -s https://livekit.<domain>/` answers `OK`;
   `curl -s http://<server-ip>:7880/` from outside times out (closed).
8. **Call.** Tokens and two test clients as in "Check it by ear", with
   `LIVEKIT_URL=wss://livekit.<domain>`, two people on different networks (one on mobile data).
   Note the memory of `livekit-livekit-1` before and during the call in the ticket.

## GitHub App

The GitHub integration (architecture §8) is off, its endpoints answering 503, until the stack's
`.env` holds the settings of a GitHub App. `compose.prod.yml` passes them to the api and the worker
only. Each stack has its own App, since an App has one webhook address. What the integration does:
[api README](../apps/api/README.md#github-app-for-development).

| Variable                    | Value                                                          |
| --------------------------- | -------------------------------------------------------------- |
| `GITHUB_APP_ID`             | the number "App ID"                                            |
| `GITHUB_APP_PRIVATE_KEY`    | the generated `.pem`, on one line in double quotes (see below) |
| `GITHUB_APP_WEBHOOK_SECRET` | the webhook secret, 32+ characters                             |
| `GITHUB_APP_CLIENT_ID`      | "Client ID"                                                    |
| `GITHUB_APP_CLIENT_SECRET`  | a generated client secret                                      |

The first three go together and the client pair needs them; the pair also needs `APP_PUBLIC_URL`.
With a partial or malformed set the new api does not start, so the deploy keeps the old replicas:
correct the lines before the next deploy.

### Which versions must run

Before the variables are set on a stack, **both the running version and the one a rollback would
return to** (`PREVIOUS=` in `.env.keep-tags`) must contain UL-334, and every api replica and the
worker must run it. In the stack's clone, for the commit of each of the two versions (on staging the
part of the tag after `sha-`), this prints `ok`:

```bash
git merge-base --is-ancestor c24325033 <commit> && echo ok
```

Production also needs UL-1067 first.

### Register the App and switch it on

1. In the organisation: **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. **Homepage URL**: the stack's site. **Callback URL**:
   `<APP_PUBLIC_URL>/api/github/connect/callback`. **Request user authorization (OAuth) during
   installation**: off, since GitHub then returns without our `state`. **Expire user authorization
   tokens**: leave on. **Enable Device Flow**: off.
3. **Setup URL**: `<APP_PUBLIC_URL>/api/github/connect/installed`, with **Redirect on update** on.
4. **Webhook**: **Active**; URL `<APP_PUBLIC_URL>/api/github/webhooks`; secret from
   `openssl rand -hex 32`; **SSL verification** enabled.
5. **Repository permissions**, all **Read-only**: Pull requests, Checks, Metadata. Nothing else, and
   no account or organisation permission.
6. **Subscribe to events**: Pull request, Pull request review, Check suite. (`installation` events
   arrive without a tick.)
7. **Only on this account**, then **Create GitHub App**.
8. Note the **App ID** and **Client ID**, **Generate a new client secret** (shown once) and
   **Generate a private key** (a `.pem` download).
9. Add the five lines to the stack's `.env` (mode 600). Send the key's line from the machine that
   has the `.pem`, straight into the file, so that it is never shown on screen:

   ```bash
   printf '\nGITHUB_APP_PRIVATE_KEY="%s"\n' "$(awk '{printf "%s\\n", $0}' <key>.pem)" \
     | ssh <user>@<server> 'cat >> /opt/app/<stack>/.env'
   ```

10. Recreate the api and the worker from the stack's directory, with the tag that runs
    (`APP_VERSION` in `.env`):

    ```bash
    scripts/deploy.sh <running tag> --no-pull
    ```

11. On the App's **Advanced** page, under **Recent deliveries**, open the `ping` and press
    **Redeliver**: it answers 202, and `github_deliveries` gets a row `ping` with status `IGNORED`.
    The first try, made when the App was created, failed with 503.

Never put the key or a secret in the repository, a ticket, a pull request or a chat, and delete the
`.pem` once it is in `.env`.

### Refused and lost deliveries

GitHub does not send a failed delivery again by itself. The App's **Advanced** page lists the
deliveries of the last 3 days: redeliver the failed ones there, for example after a deploy, an
outage or a changed webhook secret. Redelivering one the api already has does no harm.

The stack's Traefik limits the webhook path alone, per sender (UL-1067, labels of `api` in
`compose.prod.yml` and `compose.prod.server.yml`): 20 requests a second, a burst of 100 and 20 at
a time; an IPv6 /64 is one sender. GitHub sends from a few address ranges
(<https://api.github.com/meta>, `hooks`), so every repository of an installation may share one
address, and a push or a merge brings several deliveries at once. The api only checks the signature
and stores the delivery before it answers 202, so real traffic stays far below these numbers, while
one address cannot keep the api busy. A refused request gets Traefik's 429 and never reaches the
api: under **Recent deliveries** it is a failed delivery with response 429, to redeliver a few at a
time once the burst is over. The Traefik access log has it with `DownstreamStatus` 429 and the
router `api-github-webhook@docker`. If real deliveries are refused, raise the numbers in
`compose.prod.yml`. In the deploy that changes them the old and new api containers disagree about
the limit, so Traefik drops it: the path has none until the old containers stop.

Behind the edge the sender is the address Cloudflare appended to `X-Forwarded-For`, the second from
the right ("The visitor's address" in [server-setup.md](server-setup.md)). A request without it (an
address missing from the edge's `CLOUDFLARE_IPS`) shares one bucket with all others like it.

### Rollback

A rollback by the workflows also checks out the older `compose.prod.yml`: below UL-321 it passes
none of these variables, and the webhook route answers 503. Deliveries already queued are still
processed, so emptying the variables does not stop the worker either. Staying at or above UL-334
needs no other step. Below it, read "Webhook" and "Switching the App on, and rollback" in the api
README first. The commands below run in the stack's directory, where `COMPOSE_FILE` in `.env` picks
the files; without it add `-f compose.prod.yml -f compose.prod.server.yml` after `docker compose`.
In short:

- **Below UL-334:** a job queued by the older version can lose the first move of a pull request
  linked by hand; move that card by hand.
- **Below UL-330:** an api cannot read a channel with a pull request message. **Remove the worker
  first** (`docker compose rm -sf worker`; `scripts/deploy.sh` would start a stopped one again), then
  roll back only if this gives 0; otherwise stay on this version and bring the worker back with
  `docker compose up -d --no-deps worker`:

  ```bash
  docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "SELECT count(*) FROM messages WHERE kind = '\''GITHUB'\''"'
  ```

- **Below UL-316:** the older api neither shows nor changes a project's move rules, while its worker
  still follows them. Reset them to the defaults before the rollback:

  ```bash
  docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "UPDATE project_repos SET rules = '\''{}'\''"'
  ```

- **After a rollback below UL-323:** once the newer version is back, redeliver the reviews and check
  results that the older worker settled, as the api README ("Webhook") shows.

After a deploy that follows a rollback, read each connected project's move rules back.

## Limits and health

- Memory limits: api 512 MB per replica, web 512 MB, Postgres 1 GB, SeaweedFS 512 MB, Redis
  384 MB, Traefik 256 MB. Raise them in the compose file when cAdvisor shows a need. The
  overlay adds Prometheus 384 MB, cAdvisor 128 MB, node_exporter 64 MB, Loki 512 MB, Alloy
  256 MB and Grafana 512 MB. `compose.livekit.yml`: LiveKit 1 GB (a guess until the
  measurement during a call), its Redis 64 MB. Loki and Alloy also get `GOMEMLIMIT` (400 MiB, 200 MiB), so the Go
  runtime collects garbage harder before the container limit is reached.
- Container logs are capped at 5 × 10 MB per container.
- Every long-running service has a healthcheck and `restart: unless-stopped`. An `unhealthy`
  status alone does not restart a container.
- Traefik closes idle keep-alive connections after 180 s, above Socket.IO's 45 s
  `pingInterval + pingTimeout`; upgraded WebSocket connections are not affected by it.

## Known gaps

- Traefik reads the Docker socket directly. The mount is `:ro`, but that only protects the
  socket file: the Docker API behind it stays fully usable, so a compromised Traefik could read
  every container's environment and start containers. A socket proxy limited to read-only
  container and network queries closes this; no release of one was old enough for the 14-day
  rule when this file was written.
- Prometheus, cAdvisor and Alloy mount the Docker socket as well, and cAdvisor the containerd
  socket: the same gap. Alloy reads every container's logs through it, which a read-only socket
  proxy allows too. They are not reachable from outside, and the api can reach none of cAdvisor,
  Loki and Alloy. The socket proxy would serve all four.
- Loki and Alloy have no authentication: anything on the `logs` network (Prometheus and
  Grafana) can read every log line, push lines, and call Alloy's `/-/reload`. The api is kept
  off that network. Logs hold request paths and user ids, never bodies or headers (see the api
  README, "Logs"). Every Grafana user, Viewers included, can read every log line through the
  Loki data source.
- Grafana's root filesystem is writable (it runs as uid 472 with no capabilities): compose
  copies the `environment` secret with the admin password into the container, which a
  read-only root filesystem refuses. A `file` secret would allow `read_only`, at the cost of a
  password file on the server readable by uid 472.
- Grafana is reachable from the internet behind its login only (no SSO, no second factor in
  Grafana OSS). Cloudflare Access in front of `grafana.<domain>` would add one; not set up.
- Prometheus has no authentication: anything on the `metrics` network (Traefik, the api) can
  read every metric and the Docker labels of this project's containers, so never put a secret
  in a label. Its admin API is off.
- The api connects to Postgres as the role that owns the database (`POSTGRES_USER`, a superuser
  in this image). A separate non-superuser role for the api, with `migrate` keeping the owner,
  is a later hardening step.
- SeaweedFS's master, filer and volume ports have no authentication; only the S3 gateway checks
  keys. They are reachable from the `data` network and, since UL-274, from Traefik on the `s3`
  network; Traefik routes port 8333 alone, and `seaweedfs` is not on `edge`. A compromised
  Traefik could reach them (it already holds the Docker socket, see above).
- The S3 CORS rule (`-s3.allowedOrigins`) allows every method for the app's origin, not only
  `PUT` and `GET`; each still needs a signed URL.
- Once recreated with the drop flags ([Traefik's access log](#traefiks-access-log)), Traefik logs
  no query strings or headers, but
  Cloudflare sees every address in full and the api's own log keeps most query parameters. Never
  put a token in a query string.
- No TLS, rate limit or security headers at the edge yet: UL-163 and later tickets.
- The phase 7 worker is a commented placeholder in `compose.prod.yml`.
- LiveKit's media paths (UDP 50000-60000, TCP 7881) go to the server IP, not through
  Cloudflare: every participant of a call learns the address Cloudflare otherwise hides, and
  those ports have no Cloudflare protection.
- One LiveKit per host: staging and production share it, and its room names are one namespace
  for every key pair. So every room is `<LIVEKIT_ROOM_PREFIX>:ch_<channelId>` (UL-441): each
  stack sets its own prefix (`staging`, `prod`) next to its own key pair (`LIVEKIT_KEYS` takes
  several), and a token of one stack never names a room of the other.
- LiveKit's port 7880 listens on every interface of the host; only `ufw` keeps it closed from
  outside.
