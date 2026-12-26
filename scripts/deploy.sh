#!/usr/bin/env bash
# Deploy one image tag to the app stack this checkout belongs to (UL-164).
#
#   scripts/deploy.sh <image-tag> [--no-pull]     # run in /opt/app/<env> on the server
#
# The release workflows check the commit out first and call this script over SSH
# (.github/workflows/deploy.yml). It can also be run by hand. A GHCR token may be passed on
# stdin; it is used for one `docker login` in a throw-away config and never stored.
#
# Before a pull it checks the free space on Docker's disk, and after a successful deploy it
# removes old images (scripts/clean-images.sh, UL-1031).
#
# Steps, each a gate for the next:
#   1. write the tag into .env (APP_VERSION) and pull the web and api images;
#   2. make sure Postgres, Redis, S3 and the stack's Traefik run (no-op when they do);
#   3. run the one-shot `migrate` service from the new api image. If it fails, nothing else
#      changes: the old replicas keep serving the old code;
#   4. replace the api replicas, then the worker, then web, one generation at a time: start new containers next
#      to the old ones, wait until every new one is healthy, then stop the old ones. Traefik
#      only routes to healthy containers, so the site stays up. If a new container does not
#      become healthy, it is removed and the old ones keep running;
#   5. check /api/health through the edge, then on every api replica directly.
# If a step before the replicas are replaced fails, the previous APP_VERSION goes back into .env,
# so a later plain `up -d` does not start the failed tag. Once the new replicas serve, .env keeps
# the new tag; a failed check after that says so, and rolling back is a deploy of the previous tag.
#
# Deploys of one stack are serialised by a lock file next to the checkout (/opt/app/.<stack>.deploy.lock).
#
# Exit codes: 0 deployed, 1 a step failed (see the message), 2 bad usage.
set -euo pipefail

usage() { echo "usage: scripts/deploy.sh <image-tag> [--no-pull]" >&2; exit 2; }
[[ $# -ge 1 && -n "$1" && "$1" != -* ]] || usage
tag=$1
pull=true
[[ "${2:-}" == --no-pull ]] && pull=false
[[ "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || { echo "deploy: bad image tag: $tag" >&2; exit 2; }

cd "$(dirname "$0")/.."

# One deploy per stack at a time, manual runs included. The workflow takes this lock around its
# `git checkout` too and sets DEPLOY_LOCKED=1, so the checkout and the deploy are one unit.
lock="../.$(basename "$PWD").deploy.lock"
if [[ -z "${DEPLOY_LOCKED:-}" ]]; then
  exec env DEPLOY_LOCKED=1 flock -w 900 "$lock" "$0" "$@"
fi
[[ -f .env ]] || { echo "deploy: no .env in $PWD" >&2; exit 2; }

HEALTH_TIMEOUT=${HEALTH_TIMEOUT:-180}
log() { printf '%s deploy: %s\n' "$(date -u +%H:%M:%S)" "$*"; }
env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }

# The compose files. A stack that runs overlays (error tracking, observability) lists all its
# files in COMPOSE_FILE in .env (docs/server-setup.md), and a deploy must use the same list:
# otherwise the new api replicas are created without the overlays' `metrics` network and
# `prometheus.*` labels, and Prometheus loses them (UL-472). Without COMPOSE_FILE: the two base files.
F=(-f compose.prod.yml -f compose.prod.server.yml)
compose_file=$(env_value COMPOSE_FILE)
# .env may quote the value, as compose allows: drop one pair of surrounding quotes and whitespace.
compose_file=${compose_file%"${compose_file##*[![:space:]]}"}
if [[ "$compose_file" =~ ^\"(.*)\"$ || "$compose_file" =~ ^\'(.*)\'$ ]]; then
  compose_file=${BASH_REMATCH[1]}
fi
if [[ -n "$compose_file" ]]; then
  F=()
  IFS=: read -r -a compose_files <<<"$compose_file"
  for file in "${compose_files[@]}"; do
    [[ -f "$file" ]] || { echo "deploy: COMPOSE_FILE names a missing file: $file" >&2; exit 2; }
    F+=(-f "$file")
  done
fi
dc() { docker compose "${F[@]}" "$@"; }

project=$(env_value COMPOSE_PROJECT_NAME)
[[ -n "$project" ]] || { echo "deploy: set COMPOSE_PROJECT_NAME in .env" >&2; exit 2; }
docker network inspect edge >/dev/null 2>&1 ||
  { echo "deploy: the edge network is missing; start compose.edge.yml first" >&2; exit 1; }

log "${project}: tag ${tag}, commit $(git rev-parse --short HEAD 2>/dev/null || echo '?')"

# 1. Tag and images
previous=$(env_value APP_VERSION | tr -d "\"'\r")
set_version() {
  if grep -q '^APP_VERSION=' .env; then
    sed -i "s/^APP_VERSION=.*/APP_VERSION=$1/" .env
  else
    echo "APP_VERSION=$1" >>.env
  fi
}
restore() { [[ -n "$previous" ]] && set_version "$previous" && log "APP_VERSION back to ${previous}"; }
# Records beside .env (git-ignored by `.env*`, kept by the checkout). Every stack's cleanup keeps
# the tags of PREVIOUS, REPLACING and FAILED; UNPASSED, a tag that went live and failed its check,
# only stops it from becoming PREVIOUS.
remember() { # $1 = PREVIOUS, REPLACING, FAILED or UNPASSED, $2 = tag
  local rest tmp=.env.keep-tags.tmp
  rest=$(grep -v "^$1=" .env.keep-tags 2>/dev/null || true)
  # Written beside and renamed, so a full disk never empties the file.
  if ! { printf '%s\n' ${rest:+"$rest"} "$1=$2" >"$tmp" && mv "$tmp" .env.keep-tags; }; then
    rm -f "$tmp" || true
    log "could not record $1=$2 in .env.keep-tags"
  fi
}
# Never fails the deploy. stdin is closed: it carries the registry token.
clean_images() { scripts/clean-images.sh "$@" </dev/null || log "image cleanup incomplete (see above); not an error of the deploy"; }

# Free space, checked before anything changes: a pull that fills the disk breaks every stack on it.
# 5 GB is about twice a full pull (web and api, downloaded and unpacked). When short, clean up
# first, so that a full disk does not block the deploy that would clean it.
MIN_FREE_GB=${MIN_FREE_GB:-5}
# With the containerd image store the images are in containerd's directory, which may be on
# another disk than Docker's: check both, the smaller counts.
CONTAINERD_ROOT=${CONTAINERD_ROOT:-/var/lib/containerd}
# Prints the smallest free space measured; fails when a directory could not be measured.
free_gb() {
  local root dirs out status=0
  root=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null) && [[ -n "$root" ]] || return 1
  dirs=("$root")
  [[ ! -d "$CONTAINERD_ROOT" ]] || dirs+=("$CONTAINERD_ROOT")
  out=$(df -Pk "${dirs[@]}" 2>/dev/null) || status=1
  awk 'NR > 1 { gb = int($4 / 1048576); if (min == "" || gb < min) min = gb } END { if (min != "") print min }' <<<"$out"
  return "$status"
}
if $pull; then
  measured=true
  free=$(free_gb) || measured=false
  if [[ -n "$free" ]] && ((free < MIN_FREE_GB)); then
    log "${free} GB free on Docker's disk, ${MIN_FREE_GB} needed; removing old images first"
    clean_images "$tag" "$previous"
    measured=true
    free=$(free_gb) || measured=false
  fi
  if [[ -n "$free" ]] && ((free < MIN_FREE_GB)); then
    echo "deploy: only ${free} GB free on Docker's disk, ${MIN_FREE_GB} needed; nothing was changed." >&2
    echo "deploy: free space by hand (docs/prod-compose.md, \"Disk space and old images\"), then deploy again" >&2
    exit 1
  elif ! $measured || [[ -z "$free" ]]; then
    # A broken measurement must not block an urgent deploy; the disk alert watches independently.
    log "WARNING: could not read the free space of every image disk; deploying without that check"
  fi
fi
# Recorded before .env stops naming it: a cleanup next door keeps it while the containers of the
# old tag are replaced, before PREVIOUS is written (UL-1032).
[[ -z "$previous" ]] || remember REPLACING "$previous"
trap 'status=$?; ((status == 0)) || restore' EXIT
set_version "$tag"

if $pull; then
  token=""
  [[ -t 0 ]] || token=$(cat)
  if [[ -n "$token" ]]; then
    DOCKER_CONFIG=$(mktemp -d)
    export DOCKER_CONFIG
    trap 'status=$?; rm -rf "$DOCKER_CONFIG"; ((status == 0)) || restore' EXIT
    printf '%s' "$token" | docker login ghcr.io -u deploy --password-stdin >/dev/null
    unset token
  fi
  log "pulling web and api"
  dc pull --quiet web api
fi

# 2. Infrastructure (no-op when it already runs)
dc up -d --no-deps --no-recreate --wait postgres redis seaweedfs traefik >/dev/null
dc up -d --no-deps s3-init >/dev/null

# 3. Migration gate
log "migrating"
migrated=true
# Shown as it comes (a long or stuck migration, a cancelled job) and kept for the code below.
migrate_output=$(dc run --rm --no-deps migrate 2>&1 | tee >(cat >&2)) || migrated=false
failed_recorded() { grep -q '^FAILED=.' .env.keep-tags 2>/dev/null; }
if ! $migrated; then
  echo "deploy: migration failed; the running replicas were not touched" >&2
  # FAILED is the image `migrate resolve` runs from: the one whose migration failed (P3018). A later
  # deploy that only stops on it (P3009), or fails for another reason, does not take its place.
  if [[ "$migrate_output" == *P3018* ]] || ! failed_recorded; then remember FAILED "$tag"; fi
  exit 1
fi
! failed_recorded || remember FAILED "" # nothing is left to resolve

# 4. Rolling replacement
health() { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null || echo gone; }

roll() { # $1 = service, $2 = replicas wanted
  local svc=$1 want=$2 old new id waited state pending
  mapfile -t old < <(dc ps -a -q "$svc")
  log "${svc}: starting ${want} new next to ${#old[@]} old"
  drop_new() { # remove every container of this service that is not in the old generation
    mapfile -t new < <(comm -13 <(printf '%s\n' "${old[@]}" | sort) <(dc ps -a -q "$svc" | sort))
    ((${#new[@]} == 0)) || docker rm -f "${new[@]}" >/dev/null 2>&1 || true
  }
  if ! dc up -d --no-deps --no-recreate --scale "${svc}=$((want + ${#old[@]}))" "$svc" >/dev/null; then
    echo "deploy: starting new ${svc} containers failed; removing them, the old ones stay" >&2
    drop_new
    return 1
  fi
  # -a: a new container that already exited must count, not vanish from the list.
  mapfile -t new < <(comm -13 <(printf '%s\n' "${old[@]}" | sort) <(dc ps -a -q "$svc" | sort))
  if ((${#new[@]} != want)); then
    echo "deploy: expected ${want} new ${svc} containers, found ${#new[@]}; rolling back" >&2
    drop_new
    return 1
  fi
  # Wait until every new container is healthy at the same time; any one that turns unhealthy
  # or stops, at any point, rolls the generation back.
  waited=0
  while :; do
    pending=0
    for id in "${new[@]}"; do
      state=$(health "$id")
      case "$state" in
        healthy) ;;
        starting | created | running) pending=1 ;;
        *)
          echo "deploy: ${svc} container ${id:0:12} is ${state} after ${waited}s; rolling back" >&2
          docker logs --tail 30 "$id" >&2 2>&1 || true
          drop_new
          return 1
          ;;
      esac
    done
    ((pending)) || break
    if ((waited >= HEALTH_TIMEOUT)); then
      echo "deploy: new ${svc} containers not healthy after ${waited}s; rolling back" >&2
      drop_new
      return 1
    fi
    sleep 3
    waited=$((waited + 3))
  done
  if ((${#old[@]})); then
    log "${svc}: ${#new[@]} new healthy, stopping ${#old[@]} old"
    docker stop -t 30 "${old[@]}" >/dev/null
    docker rm "${old[@]}" >/dev/null
  fi
}

replicas=$(env_value API_REPLICAS)
roll api "${replicas:-2}"
# The worker (UL-257) has no port: its healthcheck is a heartbeat file it writes once its
# processors run. The old worker gets `docker stop -t 30`, so it finishes its active jobs within
# WORKER_SHUTDOWN_TIMEOUT_MS (UL-255); the new one is already taking jobs by then.
roll worker 1
roll web 1

# The new replicas now serve and the old ones are gone, so .env must keep the new tag: putting the
# old one back would only make .env disagree with what runs. A failed check below is reported, and
# the way back is a deploy of the previous tag.
previous_tag=$previous
previous=
# For the rollback; a redeploy of the same tag, or replacing one that failed its check, keeps the
# older record.
unpassed=$(sed -n 's/^UNPASSED=//p' .env.keep-tags 2>/dev/null || true)
[[ -z "$previous_tag" || "$previous_tag" == "$tag" || "$previous_tag" == "$unpassed" ]] ||
  remember PREVIOUS "$previous_tag"
failed_check() {
  local back
  remember UNPASSED "$tag"
  back=$(sed -n 's/^PREVIOUS=//p' .env.keep-tags 2>/dev/null || true)
  [[ "$back" != "$tag" ]] || back=""
  echo "deploy: $1" >&2
  echo "deploy: ${tag} is running but failed the check; to roll back, deploy ${back:-the previous tag}" >&2
  exit 1
}

# 5. Check through the edge
host=$(env_value APP_HOST)
code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 10 \
  --resolve "${host}:443:127.0.0.1" "https://${host}/api/health" || true)
[[ "$code" == 200 ]] || failed_check "https://${host}/api/health answered ${code}"

# 5b. Check /api/health directly on every api replica
mapfile -t api_containers < <(dc ps -q api)
expected_api=${replicas:-2}
if ((${#api_containers[@]} != expected_api)); then
  failed_check "expected ${expected_api} running api replicas, found ${#api_containers[@]}"
fi

for id in "${api_containers[@]}"; do
  if ! docker exec "$id" node -e "
      setTimeout(() => process.exit(1), 5000).unref();
      require('node:http').get('http://127.0.0.1:3001/api/health', (r) => {
        process.exit(r.statusCode === 200 ? 0 : 1);
      }).on('error', () => process.exit(1));
  "; then
    failed_check "/api/health smoke check failed on api replica ${id:0:12}"
  fi
  log "api replica ${id:0:12} /api/health OK"
done

log "${project}: ${tag} is live on ${host}"
[[ "$unpassed" != "$tag" ]] || remember UNPASSED ""

# 6. Remove old images; the previous tag stays for a rollback
clean_images "$tag" "$previous_tag"
