#!/usr/bin/env bash
# Runs the required CI checks on this machine, for when GitHub Actions is down
# (CONTRIBUTING "When GitHub Actions is down").
#
# usage: scripts/local-ci.sh <PR> <full-sha>   test PR head <full-sha> merged onto origin/main
#        scripts/local-ci.sh main               test origin/main as it is
#
# It makes a throwaway worktree of origin/main, merges the PR head into it (the head must still
# be <full-sha>), then runs what the required ci.yml jobs run: pnpm install --frozen-lockfile,
# check:all, check:cyrillic, check:api, and the integration job against throwaway Postgres and
# Redis containers (the images ci.yml pins, on random localhost ports), plus name-guard with the
# image prefix CI passes. The containers, their volumes and the worktree are removed on every exit.
# It prints "ALL GREEN #<PR> <sha> on main <main sha>" only if every step passed. A squash merge
# lands on the current main, so the result holds only while origin/main is still that sha.
# Needs git, pnpm, docker, and network access to GitHub for the fetch.
set -euo pipefail

usage() {
  echo "usage: $0 <PR> <full-sha> | $0 main" >&2
  exit 64
}

if [ "${1:-}" = "main" ] && [ $# -eq 1 ]; then
  pr=""
elif [ $# -eq 2 ] && [[ "$1" =~ ^[0-9]+$ ]] && [[ "$2" =~ ^[0-9a-f]{40}$ ]]; then
  pr=$1
  sha=$2
else
  usage
fi

repo=$(git rev-parse --show-toplevel)
cd "$repo"

work=$(mktemp -d "${TMPDIR:-/tmp}/local-ci.XXXXXX")
wt="$work/tree"
log="$work/step.log"
suffix=$(basename "$work" | tr -dc 'a-zA-Z0-9' | tr '[:upper:]' '[:lower:]')
pg="local-ci-pg-$suffix"
rd="local-ci-redis-$suffix"
s3="local-ci-s3-$suffix"
ok=""

cleanup() {
  docker rm -fv "$pg" "$rd" "$s3" >/dev/null 2>&1 || true
  git -C "$repo" worktree remove --force "$wt" >/dev/null 2>&1 || true
  git -C "$repo" worktree prune >/dev/null 2>&1 || true
  if [ -n "$ok" ]; then
    rm -rf "$work"
  else
    rm -rf "$wt"
    [ -f "$log" ] && echo "last step log kept: $log" >&2
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

git fetch -q origin main
if [ -n "$pr" ]; then
  git fetch -q origin "+refs/pull/$pr/head:refs/remotes/origin/pr/$pr"
  head=$(git rev-parse "refs/remotes/origin/pr/$pr")
  [ "$head" = "$sha" ] || fail "PR #$pr head is $head, not $sha (head moved?)"
fi
main=$(git rev-parse origin/main)

git worktree add -q --detach "$wt" "$main"
cd "$wt"
if [ -n "$pr" ]; then
  git -c user.name=local-ci -c user.email=local-ci@localhost merge -q --no-edit "$sha" \
    || fail "PR #$pr does not merge cleanly onto main ${main:0:7}"
  echo "tested tree: main $main + PR #$pr $sha"
else
  sha=$main
  echo "tested tree: main $sha"
fi

step() {
  echo "--- $*"
  if ! "$@" >"$log" 2>&1; then
    tail -40 "$log" >&2
    fail "$*"
  fi
}

# Use the service images ci.yml pins (tag and digest) in the tested tree, so this never drifts.
ci_image() {
  grep -Eo "image: $1:[^[:space:]]+" .github/workflows/ci.yml | head -1 | cut -d' ' -f2
}
pg_image=$(ci_image pgvector/pgvector)
rd_image=$(ci_image redis)
# SeaweedFS runs as a plain container in ci.yml (`docker run ... chrislusf/seaweedfs:...`).
s3_image=$(grep -Eo 'chrislusf/seaweedfs:[^[:space:]]+' .github/workflows/ci.yml | head -1)
[ -n "$pg_image" ] && [ -n "$rd_image" ] && [ -n "$s3_image" ] ||
  fail "could not read the service images from ci.yml"

export HUSKY=0 TURBO_TELEMETRY_DISABLED=1 NEXT_TELEMETRY_DISABLED=1 CI=true
step pnpm install --frozen-lockfile
step pnpm check:all
step pnpm check:cyrillic
step pnpm check:api
# name-guard runs check-product-name with the image prefix CI derives from
# `vars.PRODUCT_SLUG || repository name`; check:all runs it without one.
remote=$(git -C "$repo" remote get-url origin)
remote=${remote%.git}
image_prefix=$(gh variable get PRODUCT_SLUG 2>/dev/null || true)
image_prefix=${image_prefix:-${remote##*/}}
step node scripts/check-product-name.mjs --expect-image-prefix "$image_prefix"

# The integration job, on throwaway containers. The credentials are the throwaway literals ci.yml
# uses; the ports are random and bound to localhost only.
echo "--- integration services: $pg_image, $rd_image, $s3_image"
docker run -d --name "$pg" -e POSTGRES_DB=app_test -e POSTGRES_USER=app \
  -e POSTGRES_PASSWORD=app_ci_password -p 127.0.0.1::5432 "$pg_image" >/dev/null
docker run -d --name "$rd" -p 127.0.0.1::6379 "$rd_image" >/dev/null
docker run -d --name "$s3" -p 127.0.0.1::8333 -e AWS_ACCESS_KEY_ID=dev-access-key \
  -e AWS_SECRET_ACCESS_KEY=dev-secret-key "$s3_image" server -s3 -dir=/data -ip.bind=0.0.0.0 >/dev/null
pg_port=$(docker port "$pg" 5432/tcp | head -1 | awk -F: '{print $NF}')
rd_port=$(docker port "$rd" 6379/tcp | head -1 | awk -F: '{print $NF}')
s3_port=$(docker port "$s3" 8333/tcp | head -1 | awk -F: '{print $NF}')
ready=""
for _ in $(seq 1 30); do
  if docker exec "$pg" pg_isready -h 127.0.0.1 -U app -d app_test >/dev/null 2>&1 \
    && docker exec "$rd" redis-cli ping 2>/dev/null | grep -q PONG \
    && curl -fsS -o /dev/null "http://127.0.0.1:$s3_port/healthz"; then
    ready=1
    break
  fi
  sleep 2
done
[ -n "$ready" ] || fail "Postgres, Redis or SeaweedFS did not become ready"
export DATABASE_URL="postgresql://app:app_ci_password@127.0.0.1:$pg_port/app_test"
export REDIS_URL="redis://127.0.0.1:$rd_port/1"
export S3_ENDPOINT="http://127.0.0.1:$s3_port"
step pnpm --filter @app/contracts build
step pnpm --filter @app/api generate
step pnpm db:migrate
step pnpm --filter @app/api test:integration
grep -E "Tests|passed|failed" "$log" | tail -3 || true

ok=1
echo "ALL GREEN #${pr:-main} $sha on main $main"
