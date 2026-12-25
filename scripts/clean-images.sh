#!/usr/bin/env bash
# Remove old web and api images of this stack (UL-1031). Called by scripts/deploy.sh; also the
# manual cleanup (docs/prod-compose.md, "Disk space and old images").
#
#   scripts/clean-images.sh [tag-to-keep ...]     # run in /opt/app/<env> on the server
#
# Removes tags sha-* of ${IMAGE_PREFIX}-web and ${IMAGE_PREFIX}-api only, oldest first. Kept: the
# 10 newest sha-* of each (by creation time), every other tag (releases v*), an image of any
# container (running or stopped, any stack), the tags given as arguments and APP_VERSION of this
# stack and of the stacks next to it. No `--force`, no `prune`; volumes and other images are not
# touched.
#
# Safe next to a deploy of another stack, without a shared lock: removals never touch the 10
# newest, so two cleanups agree on them and the second `rm` of an image only fails; a deploy
# writes its tag into its .env before it pulls, and `docker compose` pulls a missing image again.
#
# Work is bounded: at most CLEAN_IMAGES_MAX removals (half per repository) within
# CLEAN_IMAGES_SECONDS. Exit codes: 0 done, 1 something could not be listed or removed.
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

keep_newest=10
per_repo=$((${CLEAN_IMAGES_MAX:-20} / 2))
seconds=${CLEAN_IMAGES_SECONDS:-120}
log() { printf '%s clean-images: %s\n' "$(date -u +%H:%M:%S)" "$*"; }
# Every `KEY=value` of the given env files, without quotes.
env_values() { local key=$1; shift; sed -n "s/^${key}=//p" "$@" 2>/dev/null | tr -d "\"'\r"; }

prefix=$(env_values IMAGE_PREFIX .env | tail -n 1)
prefix=${prefix:-app}
keep_tags=$(printf '%s\n' "$@"; env_values APP_VERSION .env ../*/.env)

# Image ids and names of every container. Without the full answer nothing is removed.
containers=$(timeout 30 docker ps -a -q --no-trunc) ||
  { log "cannot list containers; removing nothing" >&2; exit 1; }
# A deploy has just started containers: an empty list means the answer is wrong.
[[ -n "$containers" ]] || { log "no containers listed; removing nothing" >&2; exit 1; }
# shellcheck disable=SC2086 # one argument per container id
used=$(timeout 30 docker inspect -f '{{.Image}} {{.Config.Image}}' $containers) ||
  { log "cannot tell which images are in use; removing nothing" >&2; exit 1; }
used=$(tr ' ' '\n' <<<"$used")

status=0
for repo in "${prefix}-web" "${prefix}-api"; do
  list=$(timeout 30 docker images --no-trunc --format '{{.CreatedAt}}|{{.ID}}|{{.Repository}}:{{.Tag}}' "$repo") ||
    { log "cannot list ${repo}" >&2; status=1; continue; }
  # Newest first, the 10 newest skipped, then oldest first.
  old=$(grep -F "|${repo}:sha-" <<<"$list" | sort -r | tail -n +$((keep_newest + 1)) | sort)
  removed=0
  failed=0
  while IFS='|' read -r _ id ref; do
    [[ -n "$ref" ]] || continue
    ((removed + failed < per_repo)) || break
    ((SECONDS < seconds)) || { log "time is up; the rest is left for the next run"; break; }
    if grep -qxF -e "${ref##*:}" <<<"$keep_tags" || grep -qxF -e "$id" -e "$ref" <<<"$used"; then
      continue
    fi
    if error=$(timeout 30 docker image rm "$ref" 2>&1 >/dev/null </dev/null); then
      removed=$((removed + 1))
    else
      failed=$((failed + 1))
      status=1
      log "could not remove ${ref}: ${error}" >&2
    fi
  done <<<"$old"
  log "${repo}: removed ${removed}, failed ${failed}"
done
exit "$status"
