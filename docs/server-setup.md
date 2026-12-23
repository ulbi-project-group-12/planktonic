# Server setup (UL-163, UL-164, UL-175)

How the server was prepared, how its stacks are laid out, and how deploys reach it. Every step
can be repeated on a fresh Ubuntu 24.04 VPS. The app stack itself is described in
[prod-compose.md](prod-compose.md).

## The server

`<domain>` is the product domain and `<server-ip>` the server address. Neither is written in the
repository: the domain is set in the server's `.env`, and the address stays out of a public repo
because Cloudflare hides it.

| Item     | Value                                                                     |
| -------- | ------------------------------------------------------------------------- |
| Host     | VPS, 6 vCPU, 12 GB RAM, 200 GB SSD, Ubuntu 24.04 LTS                      |
| Address  | `<server-ip>`                                                             |
| Domains  | `app.<domain>` production, `staging.<domain>` staging, `<domain>` landing |
| www      | `www.<domain>` → `<domain>`, a Cloudflare redirect rule                   |
| DNS, CDN | Cloudflare, every record proxied (orange cloud), SSL mode `Full (strict)` |
| Login    | `deploy` by SSH key only; root and passwords are off                      |
| App      | `/opt/app/{edge,staging,prod}`, three clones of this repository           |

## Who has access

- **SSH:** only the `deploy` user, only by key. The lead holds the key. To add someone, append
  their public key to `/home/deploy/.ssh/authorized_keys`; to remove them, delete the line.
- **`.env`:** one per clone (`/opt/app/<stack>/.env`), mode 600, owner `deploy`. Each is created
  on the server and never leaves it: the secrets are generated there (see step 5), staging and
  production have different ones, and none is in git, CI or chat. Anyone with SSH access can
  read them.
- **GitHub Actions:** the deploy workflow logs in as `deploy` with its own key (repository secret
  `DEPLOY_SSH_KEY`, see "Deploys"). Removing its line from `authorized_keys` stops all deploys.
- **Cloudflare:** the lead's account. DNS changes go through the lead.

## Open ports

| Port    | Open to                | Enforced by                                                |
| ------- | ---------------------- | ---------------------------------------------------------- |
| 22/tcp  | everyone, rate-limited | `ufw limit`, `fail2ban` (5 failures in 10 min → 1 h)       |
| 80/tcp  | Cloudflare ranges only | `DOCKER-USER` chain from `infra/server/cloudflare-only.sh` |
| 443/tcp | Cloudflare ranges only | the same                                                   |
| other   | nobody                 | `ufw default deny incoming`, for host services only        |

`ufw limit` refuses an address that opens 6 or more SSH connections within 30 seconds, so a
script polling SSH in a loop locks itself out for a while ("Connection refused"). Wait a minute,
or poll the site instead of SSH.

Why not `ufw` for 80 and 443: Docker publishes ports through DNAT and the `FORWARD` chain, so
`ufw`'s `INPUT` rules never see that traffic, and a `ufw deny 443` would not stop anything.
Docker leaves the `DOCKER-USER` chain to the admin; the script hangs a chain of Cloudflare ranges
off it, and everything else on 80/443 is dropped. A visitor who finds the IP gets no answer.

The same gap applies to any other port: **a new `ports:` entry in a compose file is open to the
internet**, whatever `ufw` says. Only the edge publishes ports, and only 80 and 443 — keep it
that way, or add the port to `PORTS` in `cloudflare-only.sh`. The app stacks publish nothing on
the server (`compose.prod.server.yml` resets their Traefik's `ports`).

## Layout

```text
Cloudflare ──► :80/:443  edge         /opt/app/edge     compose.edge.yml       (TLS, Let's Encrypt)
                          ├─ app.<domain>             ──► app-prod     /opt/app/prod
                          ├─ errors.<domain>          ──► app-prod-glitchtip (compose.prod.errors.yml)
                          ├─ grafana.<domain>         ──► app-prod-grafana (compose.prod.observability*.yml)
                          └─ staging.<domain>, <domain> ──► app-staging  /opt/app/staging
each app stack: its own Traefik (sticky cookie, health checks) → web, api ×2, Postgres, Redis, S3
```

- **The edge** (`compose.edge.yml`, project `edge`) is the only thing that publishes ports. It
  terminates TLS, gets certificates from Let's Encrypt over HTTP-01, and sends each host to one
  stack. Which hosts go where is set in `/opt/app/edge/.env` (`EDGE_STACKS`, `<NAME>_HOSTS`) and
  rendered by `infra/edge/routes.yml`. It reaches the stacks over the Docker network `edge`.
- **An app stack** (`compose.prod.yml` + `compose.prod.server.yml`) publishes nothing. Its
  project name comes from `COMPOSE_PROJECT_NAME` in its `.env`, so volumes, networks and
  containers of staging and production never mix.
- Each clone is checked out at the commit it runs. A deploy moves it (see "Deploys").

### The visitor's address (UL-476)

Per-IP limits (password sign-in, registration, email links, the GitHub start) count `req.ip`.
A request carries the visitor through three proxies, and each one appends its peer to
`X-Forwarded-For`:

```text
visitor ─► Cloudflare ─► edge Traefik ─► stack Traefik ─► api
X-Forwarded-For at the api: <anything the visitor sent>, <visitor>, <Cloudflare node>, <edge>
```

- **Edge:** keeps `X-Forwarded-For` only from `CLOUDFLARE_IPS`; from anyone else it drops the
  header and starts it with that peer (`forwardedHeaders.trustedIPs`, `compose.edge.yml`).
- **Stack Traefik:** keeps it only from Docker's private ranges, where the edge is
  (`compose.prod.server.yml`). It publishes no port, so nothing else can reach it.
- **Api:** walks the list from the right and trusts at most `API_TRUSTED_PROXY_HOPS=3` hops, each
  only if its address is in `API_TRUSTED_PROXIES` (`loopback,uniquelocal` and `CLOUDFLARE_IPS`).
  The first address it does not trust is the visitor. What the visitor wrote into the header is
  further left and never read; a request that bypassed Cloudflare is counted for its own address;
  a Cloudflare Worker's request (a Cloudflare address in the visitor's place) is counted for the
  Worker, because the fourth hop is never trusted. `trust proxy = true` is not used: it hands the
  choice to the client. `CF-Connecting-IP` is not read; the same address is in `X-Forwarded-For`.

`CLOUDFLARE_IPS` is a fixed line in three `.env` files (edge, staging, prod). Cloudflare changes
its ranges rarely (<https://www.cloudflare.com/ips/>), and the firewall picks them up weekly by
itself (step 6), but the `.env` files do not: after a change, update all three and recreate the
edge and the stacks. Until then a visitor behind a new Cloudflare range is counted per
Cloudflare node, never per spoofed address.

To check on a stack, keep the per-account limit (5 failures) out of it: from one network send
wrong passwords for many different made-up emails, at most four per email, until the per-IP
limit (20 in 15 minutes) answers 429. Then sign in to an untouched account: from the same network
it gets 429, from another network (a phone off Wi-Fi) it signs in.

**Every record stays proxied.** The api trusts whatever address sits right after a Cloudflare
node. Through the proxy that is the visitor. A DNS-only (grey cloud) record would let anything on
a Cloudflare address, a Worker for example, reach the edge directly and put an address of its
choice there. `cloudflare-only.sh` does not help, because the request does come from Cloudflare.
So do not add a grey-cloud record for a host the edge routes.

## Steps

Run as root (first login) for step 1, as `deploy` afterwards.

### 1. Deploy user

```bash
adduser --disabled-password --gecos "" deploy
usermod -aG sudo deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
cp /root/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys
chown deploy:deploy /home/deploy/.ssh/authorized_keys && chmod 600 /home/deploy/.ssh/authorized_keys
echo "deploy ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-deploy && chmod 440 /etc/sudoers.d/90-deploy
```

Check `ssh deploy@<server> sudo -n true` from a second terminal before going on.

### 2. SSH: key only, no root

```bash
sudo tee /etc/ssh/sshd_config.d/00-hardening.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PubkeyAuthentication yes
AllowUsers deploy
EOF
sudo sed -i 's/^PasswordAuthentication yes/PasswordAuthentication no/' /etc/ssh/sshd_config.d/50-cloud-init.conf
sudo sshd -t && sudo systemctl reload ssh
sudo sshd -T | grep -E '^(passwordauthentication|permitrootlogin|allowusers)'
```

The file name starts with `00-` on purpose: sshd takes the first value it reads, and the image's
`50-cloud-init.conf` turns passwords on. Keep the current session open and check a new login
before closing it.

### 3. Firewall, fail2ban, swap, security updates

```bash
sudo apt-get update && sudo apt-get install -y ufw fail2ban unattended-upgrades
sudo ufw default deny incoming && sudo ufw default allow outgoing
sudo ufw limit 22/tcp comment ssh
sudo ufw --force enable

printf '[sshd]\nenabled = true\nbantime = 1h\nfindtime = 10m\nmaxretry = 5\n' |
  sudo tee /etc/fail2ban/jail.d/sshd.local
sudo systemctl enable --now fail2ban

sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swappiness.conf && sudo sysctl --system

printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' |
  sudo tee /etc/apt/apt.conf.d/20auto-upgrades
```

### 4. Docker

Docker Engine and the Compose plugin from Docker's own repository
([docs](https://docs.docker.com/engine/install/ubuntu/)), not Ubuntu's `docker.io`:

```bash
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
. /etc/os-release
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME} stable" |
  sudo tee /etc/apt/sources.list.d/docker.list
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
printf '{\n  "log-driver": "json-file",\n  "log-opts": {"max-size": "10m", "max-file": "5"},\n  "live-restore": true\n}\n' |
  sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
sudo usermod -aG docker deploy   # log in again for the group to apply
```

### 5. The clones and their `.env`

```bash
sudo install -d -o deploy -g deploy -m 750 /opt/app
for stack in edge staging prod; do git clone https://github.com/<owner>/<repo>.git /opt/app/$stack; done
```

**Edge** (`/opt/app/edge/.env`, mode 600):

| Variable          | Value                                                                |
| ----------------- | -------------------------------------------------------------------- |
| `CLOUDFLARE_IPS`  | the line from `.env.prod.example`                                    |
| `EDGE_STACKS`     | `staging,prod` — every stack behind the edge                         |
| `STAGING_HOSTS`   | `staging.<domain>,<domain>,files-staging.<domain>` (comma-separated) |
| `PROD_HOSTS`      | `app.<domain>,files.<domain>`                                        |
| `<NAME>_UPSTREAM` | optional; default `http://app-<name>-traefik:80`                     |
| `ACME_CA_SERVER`  | Let's Encrypt staging first (step 8), then empty                     |

GlitchTip (`errors`) and Grafana (`grafana`) are added to the edge later, only after their
admin accounts exist: see "Error tracking (GlitchTip)" and "Dashboards (Grafana)".

Another service on the same server (not part of this repo) gets behind the edge the same way:
join the `edge` network, add its name to `EDGE_STACKS`, set `<NAME>_HOSTS` and
`<NAME>_UPSTREAM`, add the DNS record, and recreate the edge.

**Each app stack** (`/opt/app/staging/.env`, `/opt/app/prod/.env`): start from
`umask 077 && cp .env.prod.example .env` and generate every secret there, e.g.
`sed -i "s/^POSTGRES_PASSWORD=\$/POSTGRES_PASSWORD=$(openssl rand -hex 32)/" .env`, for
`POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`,
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`. `TWO_FACTOR_ENCRYPTION_KEYS` (UL-161, UL-482: the
two-factor key ring) is base64 instead, exactly 32 bytes per key, prefixed with its version:
`sed -i "s|^TWO_FACTOR_ENCRYPTION_KEYS=\$|TWO_FACTOR_ENCRYPTION_KEYS=v1:$(openssl rand -base64 32)|" .env`
(`|` as the separator, since base64 may contain `/`). The api refuses to start without it. Never
drop or edit a key once users have enrolled: change keys only by rotation, as described in
[Two-factor key rotation](two-factor-key-rotation.md). Each stack gets its own. The rest:

| Variable                | staging                                                      | prod                            |
| ----------------------- | ------------------------------------------------------------ | ------------------------------- |
| `COMPOSE_PROJECT_NAME`  | `app-staging`                                                | `app-prod`                      |
| `IMAGE_PREFIX`          | `ghcr.io/<owner>/<repo>`                                     | the same                        |
| `APP_HOST`              | `staging.<domain>`                                           | `app.<domain>`                  |
| `LANDING_HOST`          | `<domain>` while it is listed in `STAGING_HOSTS`, else empty | empty, or `<domain>` once moved |
| `STICKY_COOKIE_SECURE`  | `true`                                                       | `true`                          |
| `DOCKER_GID`            | `stat -c %g /var/run/docker.sock`                            | the same                        |
| `ENABLE_PROTOTYPES`     | `true` (prototype and demo pages, UL-471)                    | empty: they answer 404          |
| `AI_PANEL_ENABLED`      | empty (the AI panel, UL-401) until UL-397 sets `true`        | the same                        |
| `APPLE_TEAM_ID`         | the Apple Team ID (UL-494, app links)                        | the same                        |
| `ANDROID_CERT_SHA256`   | upload + Play App Signing + debug keys, comma-separated      | upload + Play App Signing keys  |
| `MOBILE_LINKS_DEV_APPS` | `true` (also lists the `.staging` and `.dev` builds)         | empty                           |
| `S3_HOST`               | `files-staging.<domain>` (UL-274)                            | `files.<domain>`                |
| `S3_PUBLIC_ENDPOINT`    | `https://files-staging.<domain>`                             | `https://files.<domain>`        |
| `S3_ALLOWED_ORIGINS`    | `https://staging.<domain>`                                   | `https://app.<domain>`          |
| `CLOUDFLARE_IPS`        | the same line as in the edge `.env` (UL-476)                 | the same                        |

The root of `APP_HOST` opens the app: `/` redirects to `/workspaces`, which sends a guest to the
login. The landing is at the root of `LANDING_HOST` only; a stack with an empty `LANDING_HOST` has no
landing page.

The `.well-known` app-link files (UL-494) are served on `LANDING_HOST` by whichever stack owns it:
while the apex is in the staging stack it publishes staging's `APPLE_TEAM_ID`,
`ANDROID_CERT_SHA256` and the `.staging`/`.dev` builds, so staging lists the Play App Signing key
too, or store installs fail verification there. On iOS the paths that open the app, password reset
included (UL-812), are `APP_LINK_PATHS` in `apps/web/src/_app/app-links`. Apple's CDN caches the file,
so a new path can take a while to reach devices. On Android the intent filter in the app's manifest
sets the paths, not the server: the password reset link opens in the app from the version with UL-813
on, and in the browser on older ones.

`APP_VERSION` is written by the deploy. A host must be in exactly one stack: moving the landing
to production means editing `LANDING_HOST` in both stacks and both lists in the edge `.env`.

### 6. Cloudflare-only 80/443

```bash
cd /opt/app/edge
sudo install -m 755 infra/server/cloudflare-only.sh /usr/local/sbin/
sudo install -m 644 infra/server/cloudflare-only.service infra/server/cloudflare-only.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now cloudflare-only.service cloudflare-only.timer
sudo iptables -S DOCKER-USER   # two rules: ports 80 and 443 -> APP-CF
```

The service runs before Docker on every boot, so the filter exists before any container is
published; the timer refreshes the ranges weekly. A refresh builds the new chain next to the live
one and switches over without a moment of open ports. If the download fails the last good list
(`/var/lib/cloudflare-only/ips-v4`) is used; with no list at all the chain holds only `DROP`
and 80/443 are closed to everyone (fail closed). `sudo cloudflare-only.sh --remove` takes the
rule out.

### 7. DNS and Cloudflare

- A records `<domain>`, `staging.<domain>`, `www.<domain>`, `app.<domain>`,
  `errors.<domain>` (GlitchTip) and `grafana.<domain>` (Grafana) → the server IP, proxied.
- **www → apex** is a Cloudflare redirect rule (Rules → Redirect Rules, 301, path and query kept),
  not a Traefik router: Traefik would ask Let's Encrypt for `www` on every stack, staging too.
- **SSL/TLS mode:** `Full (strict)` once the Let's Encrypt certificate is issued (step 8). Until
  then `Full`. Minimum TLS version 1.2.
- **Always Use HTTPS: off.** Traefik redirects to HTTPS itself, and Let's Encrypt's HTTP-01
  check must reach port 80 without a redirect from Cloudflare.

### 8. First start

```bash
cd /opt/app/edge && docker compose -f compose.edge.yml up -d
```

Let's Encrypt limits failed attempts per hour, so the first certificates come from its
**staging** CA (`ACME_CA_SERVER=https://acme-staging-v02.api.letsencrypt.org/directory` in the
edge `.env`). Check that the edge got them, then switch to production:

```bash
docker compose -f compose.edge.yml logs traefik | grep -i acme    # no errors
sed -i 's|^ACME_CA_SERVER=.*|ACME_CA_SERVER=|' .env
docker compose -f compose.edge.yml down && docker volume rm edge_letsencrypt
docker compose -f compose.edge.yml up -d
```

Removing the volume drops the staging certificates; otherwise Traefik keeps them. The app
stacks start with their first deploy (below). To start one by hand from images built on the
server: `cd /opt/app/staging` (or `prod`), then
`docker compose -f compose.prod.yml -f compose.prod.server.yml -f compose.prod.build.yml build`
with `IMAGE_PREFIX=app` in that `.env`, then `scripts/deploy.sh local --no-pull`.

### 9. Checks

```bash
curl -sI https://staging.<domain>/api/health | head -1          # HTTP/2 200
curl -sI http://<domain>/ | grep -i location                # https://<domain>/
curl -sI 'https://www.<domain>/x?y=1' | grep -i location   # https://<domain>/x?y=1
scripts/check-sticky.sh https://staging.<domain>                # PASS
curl -s --max-time 5 -o /dev/null -w '%{http_code}\n' --resolve staging.<domain>:443:<server-ip> https://staging.<domain>/   # 000: direct access dropped
```

The edge certificate is checked with
`openssl s_client -connect 127.0.0.1:443 -servername staging.<domain> </dev/null | openssl x509 -noout -issuer -dates`
on the server.

### 10. The first platform admin

The platform admin role is granted from the api container, never from the interface or `.env`:
register a separate account, confirm it, turn on 2FA, then
`docker compose exec api node dist/cli.js platform-admin grant <email>`. The full guide, with
`revoke`, `reset-2fa` and `list`, is [platform-admin.md](platform-admin.md).

## Deploys

| Trigger                         | Workflow      | Stack      | Image tag           |
| ------------------------------- | ------------- | ---------- | ------------------- |
| `ci` passes on a push to `main` | `staging.yml` | staging    | `sha-<full commit>` |
| a GitHub Release is published   | `release.yml` | production | the release tag     |

Both call `deploy.yml`, which logs in over SSH and runs, in `/opt/app/<stack>`:

```bash
git fetch --tags origin && git checkout --detach <commit> && scripts/deploy.sh <tag>
```

`scripts/deploy.sh`:

1. writes the tag into `.env` (`APP_VERSION`) and pulls the web and api images. The workflow's
   own `GITHUB_TOKEN` comes in on stdin for that one pull; no registry credential stays on the
   server;
2. makes sure Postgres, Redis, S3 and the stack's Traefik run, and runs `s3-init`: the bucket,
   and the 1-day TTL on its `uploads/` prefix, where presigned uploads land before `complete`
   copies them (`docs/prod-compose.md`, "Upload objects expire");
3. runs `migrate` (`prisma migrate deploy`) from the new api image, **once, before any replica
   changes**. Two replicas migrating at start-up would race; a failed migration stops the
   deploy here and the old replicas keep serving;
4. replaces the api replicas, then web, one generation at a time: new containers start next to
   the old ones, and the old ones stop only when every new one is healthy. A new container that
   does not become healthy is removed and the old ones stay;
5. checks `https://<APP_HOST>/api/health` through the edge.

On failure the previous `APP_VERSION` goes back into `.env`. A redeploy under load answered
every request (70 of 70 with 200 while api and web were replaced).

**Promotion.** Staging always runs the newest green `main`. Production runs only what a human
releases: publish a GitHub Release for a commit that has been on staging. A rollback is a
release (or a re-run of the release workflow) of the previous tag.

**Secrets** (repository → Settings → Secrets and variables → Actions):

| Secret               | Value                                                                           |
| -------------------- | ------------------------------------------------------------------------------- |
| `DEPLOY_HOST`        | the server address                                                              |
| `DEPLOY_KNOWN_HOSTS` | `ssh-keyscan -t ed25519 <server-ip>`, checked against the server                |
| `DEPLOY_SSH_KEY`     | a private key made only for CI, its public half in `deploy`'s `authorized_keys` |

The repository is public, so GitHub Environments work on the Free plan: every deploy shows up
under the `staging` and `production` environments.

**By hand** (same steps, e.g. while GitHub is down): `ssh deploy@<server-ip>`, then
`cd /opt/app/<stack> && git fetch --tags && git checkout --detach <commit> && scripts/deploy.sh <tag>`,
piping a token with `read:packages` on stdin if the packages are private.

## Error tracking (GlitchTip)

GlitchTip 6 collects the errors of web and api (UL-175; the SDKs follow in UL-176 and UL-177).
It speaks the Sentry protocol, so the apps use the Sentry SDKs with a GlitchTip DSN; Sentry SaaS
itself is unreachable from Russia. The choice is recorded in ADR-0004 (UL-167).

- **What runs:** one all-in-one container (web and background worker, Granian on port 8000) from
  `compose.prod.errors.yml`, in the production stack only. No Valkey: its queue, cache and
  sessions live in Postgres.
- **Database:** its own database and role, both named `glitchtip`, in the production stack's
  Postgres. The one-shot `glitchtip-db-init` creates them if they are missing and sets the
  role's password from `GLITCHTIP_DB_PASSWORD` on every `up`. The role cannot connect to the
  app's database. GlitchTip runs its own migrations on every start.
- **Route:** `errors.<domain>` → edge → `app-prod-glitchtip:8000` over the `edge` network. The
  edge treats it as one more stack (`ERRORS_HOSTS`, `ERRORS_UPSTREAM`), so it gets its
  certificate like every other host, and app deploys (`scripts/deploy.sh`) never touch it.
- **Sign-up:** closed (`ENABLE_USER_REGISTRATION=false`). GlitchTip still lets the very first
  account register while it has no users, so the admin is created from the command line
  **before** the host is added to the edge. Everyone else also gets an account from the command
  line first, then an invite (see step 4 below).
- **Retention:** 30 days (`GLITCHTIP_RETENTION_DAYS`) for events, transactions, uploaded files
  and logs, then deleted; no cold storage is configured. Releases: 365 days.
- **Memory:** limit 768M. Measured locally: about 180 MiB idle and after 200 events in a burst.
  The Granian worker is recycled at 320 MiB RSS (`GRANIAN_WORKERS_MAX_RSS`).

### First start

In `/opt/app/prod`. Add the variables of the "Error tracking" block of `.env.prod.example` to
`.env`, generating the secrets there:

```bash
sed -i "s/^GLITCHTIP_SECRET_KEY=\$/GLITCHTIP_SECRET_KEY=$(openssl rand -hex 32)/" .env
sed -i "s/^GLITCHTIP_DB_PASSWORD=\$/GLITCHTIP_DB_PASSWORD=$(openssl rand -hex 24)/" .env
sed -i "s|^GLITCHTIP_TRUSTED_PROXIES=\$|GLITCHTIP_TRUSTED_PROXIES=$(docker network inspect edge -f '{{(index .IPAM.Config 0).Subnet}}')|" .env
# and GLITCHTIP_HOST=errors.<domain>
```

From now on pass the overlay to every compose command of this stack. To make plain
`docker compose` commands do that, set it once in `.env`. `scripts/deploy.sh` uses the same list
when `COMPOSE_FILE` is set (UL-472), so a release recreates the api replicas with the overlays'
networks and labels:

```bash
echo 'COMPOSE_FILE=compose.prod.yml:compose.prod.server.yml:compose.prod.errors.yml' >> .env
```

Start it and create the admin account (it asks for the password; nothing lands in the shell
history):

```bash
docker compose up -d --wait glitchtip
docker compose exec glitchtip ./manage.py createsuperuser --email <admin email>
```

Only now route it. In `/opt/app/edge/.env`:

| Variable          | Value                                    |
| ----------------- | ---------------------------------------- |
| `EDGE_STACKS`     | add `errors`, e.g. `staging,prod,errors` |
| `ERRORS_HOSTS`    | `errors.<domain>`                        |
| `ERRORS_UPSTREAM` | `http://app-prod-glitchtip:8000`         |

Add the DNS record for `errors.<domain>` (step 7) and recreate the edge, in a subshell so the
shell stays in `/opt/app/prod`:

```bash
(cd /opt/app/edge && docker compose -f compose.edge.yml up -d)
```

`curl -sI https://errors.<domain>/_health/ | head -1` answers `HTTP/2 200`.

### Organisation, projects and DSNs

1. Sign in at `https://errors.<domain>` with the admin account. Create the organisation (the
   product name) and a team.
2. Create two projects in that team: `web` (platform _Next.js_) and `api` (platform _Node.js_).
3. Each project's **Settings → Client Keys (DSN)** shows its DSN,
   `https://<key>@errors.<domain>/<project id>`. A DSN only allows sending events, but keep the
   api one out of git anyway:
   - **api:** into `/opt/app/prod/.env` (the variable name comes with UL-176);
   - **web:** into `SENTRY_WEB_DSN` in each stack's `.env` (`/opt/app/prod/.env`, and the
     staging stack's with `SENTRY_ENVIRONMENT=staging`). It is read when the container starts,
     not baked into the image, and the browser gets it per page; it is public by design, since the
     browser sends with it (through the `/monitoring` tunnel on the app's own origin, UL-177).
     The source map upload token is a real secret: the `SENTRY_AUTH_TOKEN` GitHub Actions secret,
     created under **Profile → Auth Tokens** with `project:releases` only, next to the
     `SENTRY_URL`, `SENTRY_ORG` and `SENTRY_WEB_PROJECT` repository variables
     (`apps/web/README.md`, "Error reporting").
4. Add the team. With sign-up closed GlitchTip invites only existing accounts (inviting any
   other address answers 403 "Only existing users may be invited"), and 6.2.6 has no
   user-creation command besides `createsuperuser`. So create each person's account on the
   server first: an ordinary user, not a superuser. In `/opt/app/prod`:

   ```bash
   docker compose exec glitchtip ./manage.py shell -c \
     "from apps.users.models import User; User.objects.create_user('<email>', None)"
   docker compose exec glitchtip ./manage.py changepassword '<email>'
   ```

   The first command creates the account with no usable password. The second asks for a
   temporary one (it never lands in the shell history), which you pass to the person
   privately. They change it under **Profile** after signing in. Once `GLITCHTIP_EMAIL_URL`
   is set they can use "Forgot password" instead, and you can skip the second command.
   Then invite the account under **Organisation → Members**. The invite is mailed only once
   `GLITCHTIP_EMAIL_URL` is set; until then its link is in `docker compose logs glitchtip`.

### Test event

Sends one error straight to a project, with nothing but `curl`. Set `DSN` to the project's DSN:

```bash
DSN='https://<key>@errors.<domain>/<project id>'
KEY=${DSN#https://}; KEY=${KEY%%@*}; HOST=${DSN#*@}; HOST=${HOST%%/*}; ID=${DSN##*/}
EID=$(uuidgen | tr -d - | tr A-Z a-z); NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf '{"event_id":"%s"}\n{"type":"event"}\n{"event_id":"%s","timestamp":"%s","level":"error","platform":"other","message":"test event from curl","exception":{"values":[{"type":"SmokeTest","value":"test event from curl"}]}}\n' \
  "$EID" "$EID" "$NOW" |
  curl -sS -X POST "https://$HOST/api/$ID/envelope/" \
    -H 'Content-Type: application/x-sentry-envelope' \
    -H "X-Sentry-Auth: Sentry sentry_version=7, sentry_key=$KEY, sentry_client=curl/1.0" \
    --data-binary @-
```

The answer is `{"id": "<event id>"}`, and the issue _SmokeTest: test event from curl_ appears in
the project's Issues within seconds. Resolve or delete it afterwards.

### Updates and checks

- **New GlitchTip version:** change the tag and digest in `compose.prod.errors.yml` (same 14-day
  rule as every image), then `docker compose pull glitchtip && docker compose up -d --wait glitchtip`.
  Migrations run on start; a failed one leaves the container unhealthy and the error in its log.
- **Rotate the database password:** edit `GLITCHTIP_DB_PASSWORD`, then
  `docker compose up -d --wait glitchtip` (the init job sets the new one first).
- **Status:** `docker compose ps glitchtip glitchtip-db-init`, `docker compose logs glitchtip`.

## Dashboards (Grafana)

Grafana, Prometheus, Loki and the exporters run in the production stack from
`compose.prod.observability.yml`; `compose.prod.observability.server.yml` adds Grafana (only) to
the `edge` network as `app-prod-grafana`. Data sources, dashboards and the rest are in
[prod-compose.md](prod-compose.md), "Metrics", "Logs" and "Dashboards (Grafana)".

### First start

In `/opt/app/prod`, add the observability variables of `.env.prod.example` to `.env`:

```bash
sed -i "s/^DOCKER_GID=\$/DOCKER_GID=$(stat -c %g /var/run/docker.sock)/" .env
sed -i "s/^GRAFANA_ADMIN_PASSWORD=\$/GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 24)/" .env
# and GRAFANA_HOST=grafana.<domain>
```

Alerts (UL-429) are sent with the Telegram bot's token and the chat id in the same `.env`,
`ALERT_TELEGRAM_BOT_TOKEN` and `ALERT_TELEGRAM_CHAT_ID`; `ALERT_TELEGRAM_THREAD_ID`, the forum
topic "alerts" of the group, is optional. Until the real values are in, keep the placeholders of
`.env.prod.example` (`0:none` and `0`): Grafana starts and evaluates the rules, and the sends
fail in its log. An empty or missing token stops Grafana (`could not find Bot Token`). Creating the bot
and finding the ids: [prod-compose.md](prod-compose.md#alerts).

Add the two overlay files to `COMPOSE_FILE` in `.env` (after GlitchTip's), so every plain
`docker compose` command of this stack passes them:

```text
COMPOSE_FILE=compose.prod.yml:compose.prod.server.yml:compose.prod.errors.yml:compose.prod.observability.yml:compose.prod.observability.server.yml
```

Start it and check that the admin password works before the host is reachable. Grafana takes
`GRAFANA_ADMIN_PASSWORD` only on its first start with an empty volume; sign-up and anonymous
access are off.

```bash
docker compose up -d --wait grafana
docker compose exec grafana sh -c \
  'curl -s -o /dev/null -w "%{http_code}\n" -u "admin:$(cat /run/secrets/grafana_admin_password)" http://127.0.0.1:3000/api/user'
```

It prints `200`. Only now route it. In `/opt/app/edge/.env`:

| Variable           | Value                                             |
| ------------------ | ------------------------------------------------- |
| `EDGE_STACKS`      | add `grafana`, e.g. `staging,prod,errors,grafana` |
| `GRAFANA_HOSTS`    | `grafana.<domain>`                                |
| `GRAFANA_UPSTREAM` | `http://app-prod-grafana:3000`                    |

Add the DNS record for `grafana.<domain>` (step 7) and recreate the edge:

```bash
(cd /opt/app/edge && docker compose -f compose.edge.yml up -d)
```

`curl -s https://grafana.<domain>/api/health` answers with `"database": "ok"`. Then sign in as
`admin` and create one account per person (Viewer or Editor); nobody shares the admin login.
The checks are `scripts/check-metrics.sh` and `scripts/check-logs.sh`; see prod-compose.md.

## Known gaps

- **The landing host is a full copy of the app** for now. The landing's "Log in" and "Sign up" lead
  to `APP_HOST`, but `LANDING_HOST` still serves every page, for old links and sessions opened
  there, so `/api` and `/socket.io` are routed on it too. Once web serves only the landing and the
  app links there, drop that router rule in `compose.prod.server.yml`.

- **`CLOUDFLARE_IPS` is not refreshed** in the `.env` files the way the firewall refreshes its
  list (see "The visitor's address"). A stale line only coarsens the per-IP limits for visitors
  behind the new ranges; it never lets a visitor choose their address.
- **The RFC 7239 `Forwarded` header** passes both Traefiks as the client sent it. The api does not
  read it (Express reads only `X-Forwarded-For`); anything that starts reading it must strip it at
  the edge first (a Headers middleware with `customRequestHeaders.Forwarded: ""`).
- **Edge updates are manual:** `cd /opt/app/edge && git pull && docker compose -f compose.edge.yml up -d`.
  Deploys never touch the edge.
- **Backups** are not set up here: the provider snapshot is not a database backup. That covers
  GlitchTip's `glitchtip` database and its `glitchtip-uploads` volume too.
- **GlitchTip records the Cloudflare node's address**, not the visitor's: it trusts
  X-Forwarded-For only from the edge network (`GLITCHTIP_TRUSTED_PROXIES`), and the edge puts the
  Cloudflare address last. Appending the `CLOUDFLARE_IPS` ranges to `GLITCHTIP_TRUSTED_PROXIES`
  would record visitor IPs. The web SDK (UL-177) sends no IP or user data (`dataCollection`
  off), and its browser events reach GlitchTip from the web server through the tunnel anyway.
