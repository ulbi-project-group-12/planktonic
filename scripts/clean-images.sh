#!/usr/bin/env bash
# Remove old web and api images of this stack (UL-1031). Called by scripts/deploy.sh; also the
# manual cleanup (docs/prod-compose.md, "Disk space and old images").
#
#   scripts/clean-images.sh [tag-to-keep ...]     # run in /opt/app/<env> on the server
#
# Removes tags sha-* of ${IMAGE_PREFIX}-web and ${IMAGE_PREFIX}-api only, oldest first. Kept: the
# 10 newest sha-* of each (by creation time), every other tag (releases v*), an image of any
# container (running or stopped, any stack), the tags given as arguments, and of this stack and the
# stacks next to it APP_VERSION (.env) and the tags deploy.sh records in .env.keep-tags (previous,
# last failed migration). No `--force`, no `prune`; volumes and other images are not touched.
#
# Safe next to a deploy of another stack, without a shared lock: removals never touch the 10
# newest, so two cleanups agree on them and the second `rm` of an image only fails; a deploy
# writes its tag into its .env before it pulls, and those files are read again before every
# removal. A tag written between that read and the `rm` can still go: `docker compose` then pulls
# it again, and that deploy fails only if the registry cannot be reached.
#
# Work is bounded: at most CLEAN_IMAGES_MAX removals (half per repository) within
# CLEAN_IMAGES_SECONDS, which limits every docker call too. Exit codes: 0 done, 1 something could not be listed or removed.
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

keep_newest=10
per_repo=$((${CLEAN_IMAGES_MAX:-20} / 2))
seconds=${CLEAN_IMAGES_SECONDS:-120}
log() { printf '%s clean-images: %s\n' "$(date -u +%H:%M:%S)" "$*"; }
# Every docker call gets what is left of the time limit, at most 30 s.
dkr() {
  local left=$((seconds - SECONDS))
  ((left > 0)) || return 124
  timeout $((left < 30 ? left : 30)) docker "$@"
}
# The tags the env files of every stack name. A missing file is fine; an unreadable one is not.
stack_tags() {
  local file
  for file in .env .env.keep-tags ../*/.env ../*/.env.keep-tags; do
    [[ -e "$file" ]] || continue
    sed -n -e 's/^APP_VERSION=//p' -e 's/^PREVIOUS=//p' -e 's/^FAILED=//p' "$file" | tr -d "\"'\r" ||
      { log "cannot read ${file}; removing nothing more" >&2; return 1; }
  done
}

prefix=$(sed -n 's/^IMAGE_PREFIX=//p' .env 2>/dev/null | tail -n 1 | tr -d "\"'\r")
prefix=${prefix:-app}
given=$(printf '%s\n' "$@")

# Image ids and names of every container. Without the full answer nothing is removed.
containers=$(dkr ps -a -q --no-trunc) ||
  { log "cannot list containers; removing nothing" >&2; exit 1; }
# A deploy has just started containers: an empty list means the answer is wrong.
[[ -n "$containers" ]] || { log "no containers listed; removing nothing" >&2; exit 1; }
# shellcheck disable=SC2086 # one argument per container id
used=$(dkr inspect -f '{{.Image}} {{.Config.Image}}' $containers) ||
  { log "cannot tell which images are in use; removing nothing" >&2; exit 1; }
used=${used// /$'\n'}

# Whether one of the `-e` patterns is a line of $1. Only grep's status 1 means it is not: any other
# failure keeps the image and stops. A pipe, not a here-string: a full disk cannot create one.
has_line() {
  local lines=$1 result
  shift
  printf '%s\n' "$lines" | grep -xF "$@" >/dev/null
  result=${PIPESTATUS[1]}
  ((result < 2)) || { log "cannot compare image names (grep ${result}); removing nothing more" >&2; exit 1; }
  return "$result"
}

status=0
for repo in "${prefix}-web" "${prefix}-api"; do
  ((SECONDS < seconds)) || { log "time is up; the rest is left for the next run"; break; }
  list=$(dkr images --no-trunc --format '{{.CreatedAt}}|{{.ID}}|{{.Repository}}:{{.Tag}}' "$repo") ||
    { log "cannot list ${repo}" >&2; status=1; continue; }
  # Newest first, the 10 newest skipped, then oldest first.
  old=$(grep -F "|${repo}:sha-" <<<"$list" | sort -r | tail -n +$((keep_newest + 1)) | sort)
  removed=0
  failed=0
  while IFS='|' read -r _ id ref; do
    [[ -n "$ref" ]] || continue
    ((removed + failed < per_repo)) || break
    ((SECONDS < seconds)) || { log "time is up; the rest is left for the next run"; break; }
    ! has_line "$used" -e "$id" -e "$ref" || continue
    # Read just before the removal: a deploy next door may have written its tag meanwhile.
    keep_tags=$(stack_tags) || exit 1
    ! has_line "${given}"$'\n'"${keep_tags}" -e "${ref##*:}" || continue
    if error=$(dkr image rm "$ref" 2>&1 >/dev/null </dev/null); then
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
