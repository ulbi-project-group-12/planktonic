#!/usr/bin/env bash
# The browser install of the ci.yml jobs e2e-shard and e2e-multi (UL-742) and of
# e2e-browsers.yml (UL-743) and e2e-voice.yml (UL-740). Merges need the first two to pass, and all of them install system
# packages over the network, so one failing or slow server must not block them.
#
# usage: scripts/e2e-playwright-install.sh install --with-deps [browser…]   browsers and libraries
#        scripts/e2e-playwright-install.sh install-deps [browser…]          libraries only (cache hit)
# Without a browser name: chromium.
#
# Each attempt has a time limit (ATTEMPT_LIMIT seconds). An attempt over it is stopped with every
# process it started, the ones under sudo included, so none keeps an apt lock. After a failed or
# stopped attempt the next one asks another package mirror.
set -uo pipefail

args=("$@")
named=false
for arg in "${@:2}"; do
  [[ "$arg" == -* ]] || named=true
done
[ "$named" = true ] || args+=(chromium)

# The libraries take under half a minute on a good day; `install` downloads the browsers too.
if [ "${1:-}" = install-deps ]; then limit=180; else limit=300; fi
limit=${ATTEMPT_LIMIT:-$limit}

# The runner image also lists packages.microsoft.com. The browsers need nothing from it, and its
# 403 fails `apt-get update` for the whole install, so those source files are removed first.
sources=${APT_SOURCES_DIR:-/etc/apt/sources.list.d}
grep -rlF packages.microsoft.com "$sources" | while IFS= read -r file; do
  sudo rm -f -- "$file"
done

# A process and all its descendants, whoever owns them.
tree_of() {
  ps -A -o pid= -o ppid= | awk -v root="$1" '
    { parent[$1] = $2 }
    END {
      for (pid in parent) {
        up = pid
        while (up != root && (up in parent) && up + 0 > 1) up = parent[up]
        if (up == root) print pid
      }
    }'
}

# Whether any of the comma-separated processes still runs (a zombie does not).
alive() {
  grep -qv -e '^ *Z' -e '^$' <<< "$(ps -o stat= -p "$1" 2>/dev/null)"
}

# Stops the listed processes. `sudo`: apt-get runs as root.
stop() {
  local list
  list=$(IFS=,; echo "$*")
  sudo kill -TERM "$@" 2>/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    alive "$list" || return 0
    sleep 1
  done
  sudo kill -KILL "$@" 2>/dev/null
}

# Runs one install. Returns 124 when it was stopped at the limit.
attempt_once() {
  local pid deadline pids
  pnpm --filter @app/e2e exec playwright "${args[@]}" &
  pid=$!
  deadline=$((SECONDS + limit))
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      read -r -a pids <<< "$(tree_of "$pid" | tr '\n' ' ')"
      # A running dpkg means the download, the part a slow mirror holds up, is over: stopping
      # now would only leave packages half installed.
      if ! grep -qE '(^|/)dpkg$' <<< "$(ps -o comm= -p "$(IFS=,; echo "${pids[*]}")")"; then
        echo "::warning::playwright ${args[*]} ran for more than ${limit} s, stopping it"
        stop "${pids[@]}"
        wait "$pid" 2>/dev/null
        return 124
      fi
    fi
    sleep 1
  done
  wait "$pid"
}

# The runner's sources read `mirror+file:` this list (actions/runner-images,
# configure-apt-sources.sh): "<url><TAB>priority:<n>", lowest first. The first one goes last.
next_mirror() {
  local mirrors=${APT_MIRRORS_FILE:-/etc/apt/apt-mirrors.txt} rotated
  [ -s "$mirrors" ] || return 0
  rotated=$(awk 'NF { sub(/^priority:/, "", $2); print $2 + 0, $1 }' "$mirrors" | sort -n |
    awk '{ url[NR] = $2 }
      END {
        for (i = 2; i <= NR; i++) printf "%s\tpriority:%d\n", url[i], i - 1
        printf "%s\tpriority:%d\n", url[1], NR
      }')
  printf '%s\n' "$rotated" | sudo tee "$mirrors" > /dev/null
}

# Anything else that fails for a moment: two more tries.
for attempt in 1 2 3; do
  attempt_once
  status=$?
  [ "$status" = 0 ] && exit 0
  echo "::warning::playwright ${args[*]} failed (attempt $attempt of 3)"
  [ "$attempt" = 3 ] && break
  # A stopped apt-get may leave a package half configured.
  [ "$status" = 124 ] && sudo dpkg --configure -a
  next_mirror
  sleep "${RETRY_DELAY:-30}"
done
exit 1
