# Server setup (UL-163)

How the production server was prepared and first started by hand. Every step can be repeated
on a fresh Ubuntu 24.04 VPS. The stack itself is described in [prod-compose.md](prod-compose.md);
release deploys (UL-164) build on what is set up here.

## The server

`<domain>` is the product domain and `<server-ip>` the server address. Neither is written in the
repository: the domain is set in the server's `.env`, and the address stays out of a public repo
because Cloudflare hides it.

| Item     | Value                                                                     |
| -------- | ------------------------------------------------------------------------- |
| Host     | VPS, 6 vCPU, 12 GB RAM, 200 GB SSD, Ubuntu 24.04 LTS                      |
| Address  | `<server-ip>`                                                             |
| Domains  | `staging.<domain>` (the app), `<domain>` (landing), `www` → `<domain>`    |
| Later    | `app.<domain>` for production, promoted from staging (UL-164)             |
| DNS, CDN | Cloudflare, every record proxied (orange cloud), SSL mode `Full (strict)` |
| Login    | `deploy` by SSH key only; root and passwords are off                      |
| App      | `/opt/app`, a clone of this repository                                    |

## Who has access

- **SSH:** only the `deploy` user, only by key. The lead holds the key. To add someone, append
  their public key to `/home/deploy/.ssh/authorized_keys`; to remove them, delete the line.
- **`.env`:** `/opt/app/.env`, mode 600, owner `deploy`. It is created on the server and
  never leaves it: the secrets are generated there (see step 5) and are not in git, CI or chat.
  Anyone with SSH access can read it.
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
internet**, whatever `ufw` says. Only Traefik publishes ports, and only on 80 and 443 — keep it
that way, or add the port to `PORTS` in `cloudflare-only.sh`. For the same reason `HTTP_PORT`
must stay `80` on the server, and `compose.prod.tls.yml` publishes HTTPS on 443 only.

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

### 5. The app and `.env`

```bash
sudo install -d -o deploy -g deploy -m 750 /opt/app
git clone https://github.com/<owner>/<repo>.git /opt/app
cd /opt/app
umask 077 && cp .env.prod.example .env
```

Fill in `.env` on the server. Every secret is generated there, e.g.
`sed -i "s/^POSTGRES_PASSWORD=\$/POSTGRES_PASSWORD=$(openssl rand -hex 32)/" .env`, for
`POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`,
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`. The rest:

| Variable                 | Value on the server                |
| ------------------------ | ---------------------------------- |
| `APP_HOST`               | `staging.<domain>`                 |
| `LANDING_HOST`           | `<domain>` (empty = `APP_HOST`)    |
| `HTTP_BIND`, `HTTP_PORT` | `0.0.0.0`, `80`                    |
| `STICKY_COOKIE_SECURE`   | `true`                             |
| `ACME_CA_SERVER`         | staging first (step 8), then empty |
| `DOCKER_GID`             | `stat -c %g /var/run/docker.sock`  |

`chmod 600 .env` at the end.

### 6. Cloudflare-only 80/443

```bash
cd /opt/app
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
  `app.<domain>` → the server IP, proxied. `app.` answers 526 until production runs.
- **www → apex** is a Cloudflare redirect rule (Rules → Redirect Rules, 301, path and query kept),
  not a Traefik router: Traefik would ask Let's Encrypt for `www` on every stack, staging too.
- **SSL/TLS mode:** `Full (strict)` once the Let's Encrypt certificate is issued (step 8). Until
  then `Full`. Minimum TLS version 1.2.
- **Always Use HTTPS: off.** Traefik redirects to HTTPS itself, and Let's Encrypt's HTTP-01
  check must reach port 80 without a redirect from Cloudflare.

### 8. First start

The first manual start builds the images on the server (`compose.prod.build.yml`). Release
deploys (UL-164) pull them from ghcr instead.

```bash
cd /opt/app
F="-f compose.prod.yml -f compose.prod.tls.yml"
docker compose $F -f compose.prod.build.yml build
docker compose $F up -d
```

Let's Encrypt limits failed attempts per hour, so the first certificate comes from its
**staging** CA (`ACME_CA_SERVER=https://acme-staging-v02.api.letsencrypt.org/directory`). Check
that Traefik got it, then switch to production:

```bash
docker compose $F logs traefik | grep -i acme          # no errors
docker compose $F exec traefik cat /letsencrypt/acme.json | grep -c '"main"'   # 1 or more
sed -i 's|^ACME_CA_SERVER=.*|ACME_CA_SERVER=|' .env
docker compose $F down traefik && docker volume rm app-prod_letsencrypt
docker compose $F up -d
```

Removing the volume drops the staging certificate; otherwise Traefik keeps it.

### 9. Checks

```bash
curl -sI https://staging.<domain>/api/health | head -1          # HTTP/2 200
curl -sI http://<domain>/ | grep -i location                # https://<domain>/
curl -sI 'https://www.<domain>/x?y=1' | grep -i location   # https://<domain>/x?y=1
scripts/check-sticky.sh https://staging.<domain>                # PASS
curl -s --max-time 5 -o /dev/null -w '%{http_code}\n' --resolve staging.<domain>:443:<server-ip> https://staging.<domain>/   # 000: direct access dropped
```

The origin certificate is checked with
`openssl s_client -connect 127.0.0.1:443 -servername staging.<domain> </dev/null | openssl x509 -noout -issuer -dates`
on the server.

## Known gaps

- **The landing host is a full copy of the app** for now: `/api` and `/socket.io` are routed on
  `LANDING_HOST` too, because the landing's CTA links to the same host. Once web serves only the
  landing there and links to `APP_HOST`, drop that router rule in `compose.prod.tls.yml`.
- **One stack per server.** Each stack publishes 80/443 itself, so a production stack next to
  staging needs a shared edge in front of both (UL-164).

- **Visitor IP in the api.** Cloudflare puts the visitor in `X-Forwarded-For`, and Traefik keeps
  it (trusted ranges), but the api trusts one proxy hop (`trust proxy 1`), so `req.ip` is a
  Cloudflare address. Rate limits by IP need the api to trust two hops when behind Cloudflare.
- **Images are built on the server** for this first start. UL-164 switches to pulling release
  images from ghcr, which needs a read token on the server.
- **Backups** are not set up here: the provider snapshot is not a database backup.
