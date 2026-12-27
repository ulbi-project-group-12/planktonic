#!/usr/bin/env bash
# The browser install of the ci.yml jobs e2e-shard and e2e-multi (UL-742). Merges need both to pass,
# and both install system packages over the network, so one failing server must not block them all.
#
# usage: scripts/e2e-playwright-install.sh install --with-deps   the browser and its libraries
#        scripts/e2e-playwright-install.sh install-deps          the libraries only (cache hit)
set -uo pipefail

# The runner image also lists packages.microsoft.com. Chromium needs nothing from it, and its
# 403 fails `apt-get update` for the whole install, so those source files are removed first.
sources=${APT_SOURCES_DIR:-/etc/apt/sources.list.d}
grep -rlF packages.microsoft.com "$sources" | while IFS= read -r file; do
  sudo rm -f -- "$file"
done

# Anything else that fails for a moment: two more tries.
for attempt in 1 2 3; do
  pnpm --filter @app/e2e exec playwright "$@" chromium && exit 0
  echo "::warning::playwright $* failed (attempt $attempt of 3)"
  [ "$attempt" = 3 ] || sleep "${RETRY_DELAY:-30}"
done
exit 1
