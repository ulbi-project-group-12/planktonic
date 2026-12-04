# Server setup (UL-163, UL-164)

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

| Variable          | Value                                                         |
| ----------------- | ------------------------------------------------------------- |
| `CLOUDFLARE_IPS`  | the line from `.env.prod.example`                             |
| `EDGE_STACKS`     | `staging,prod` — every stack behind the edge, comma-separated |
| `STAGING_HOSTS`   | `staging.<domain>,<domain>` (comma-separated)                 |
| `PROD_HOSTS`      | `app.<domain>`                                                |
| `<NAME>_UPSTREAM` | optional; default `http://app-<name>-traefik:80`              |
| `ACME_CA_SERVER`  | Let's Encrypt staging first (step 8), then empty              |

Another service on the same server (not part of this repo) gets behind the edge the same way:
join the `edge` network, add its name to `EDGE_STACKS`, set `<NAME>_HOSTS` and
`<NAME>_UPSTREAM`, add the DNS record, and recreate the edge.

**Each app stack** (`/opt/app/staging/.env`, `/opt/app/prod/.env`): start from
`umask 077 && cp .env.prod.example .env` and generate every secret there, e.g.
`sed -i "s/^POSTGRES_PASSWORD=\$/POSTGRES_PASSWORD=$(openssl rand -hex 32)/" .env`, for
`POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`,
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`. The rest:

| Variable               | staging                                                      | prod                            |
| ---------------------- | ------------------------------------------------------------ | ------------------------------- |
| `COMPOSE_PROJECT_NAME` | `app-staging`                                                | `app-prod`                      |
| `IMAGE_PREFIX`         | `ghcr.io/<owner>/<repo>`                                     | the same                        |
| `APP_HOST`             | `staging.<domain>`                                           | `app.<domain>`                  |
| `LANDING_HOST`         | `<domain>` while it is listed in `STAGING_HOSTS`, else empty | empty, or `<domain>` once moved |
| `STICKY_COOKIE_SECURE` | `true`                                                       | `true`                          |
| `DOCKER_GID`           | `stat -c %g /var/run/docker.sock`                            | the same                        |
| `ENABLE_PROTOTYPES`    | `true` (prototype and demo pages, UL-471)                    | empty: they answer 404          |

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

- A records `<domain>`, `staging.<domain>`, `www.<domain>` and
  `app.<domain>` → the server IP, proxied.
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
2. makes sure Postgres, Redis, S3 and the stack's Traefik run;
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

## Known gaps

- **The landing host is a full copy of the app** for now: `/api` and `/socket.io` are routed on
  `LANDING_HOST` too, because the landing's CTA links to the same host. Once web serves only the
  landing there and links to `APP_HOST`, drop that router rule in `compose.prod.server.yml`.

- **Visitor IP in the api.** Cloudflare puts the visitor in `X-Forwarded-For` and both Traefiks
  keep the chain, but the api trusts one proxy hop (`trust proxy 1`), so `req.ip` is the edge's
  address. Rate limits by IP need the api to trust three hops (stack Traefik, edge, Cloudflare).
- **Edge updates are manual:** `cd /opt/app/edge && git pull && docker compose -f compose.edge.yml up -d`.
  Deploys never touch the edge.
- **Backups** are not set up here: the provider snapshot is not a database backup.
