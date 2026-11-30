#!/usr/bin/env bash
# Admit ports 80 and 443 of the Docker-published Traefik only from Cloudflare (UL-163).
#
# Docker publishes ports through DNAT and the FORWARD chain, so ufw's INPUT rules never see
# that traffic. Docker leaves the DOCKER-USER chain to the admin; this script hangs a chain of
# Cloudflare ranges off it. Idempotent: run it again to refresh the ranges.
#
#   sudo infra/server/cloudflare-only.sh            # apply
#   sudo infra/server/cloudflare-only.sh --remove   # take the rule out (ports open to everyone)
#
# Fail closed:
# - The ranges come from https://www.cloudflare.com/ips-v4. The last good list is cached in
#   $CACHE; if the download fails the cached list is used, and with no cache either the chain
#   holds only DROP (nobody reaches 80/443) and the script exits non-zero.
# - The unit runs before docker.service and creates DOCKER-USER itself, so after a reboot the
#   rules are in place before Docker starts any container.
# - A refresh builds the new chain next to the live one, points the DOCKER-USER rules at it, and
#   only then drops the old chain: there is no moment without the final DROP.
#
# Only IPv4 on ports 80 and 443: the stack publishes HTTP and HTTPS on 0.0.0.0 at those ports
# (docs/server-setup.md). Publishing them on other ports would bypass this filter.
set -euo pipefail

CHAIN=APP-CF
NEW="${CHAIN}-NEW"
PORTS=(80 443)
CACHE=/var/lib/cloudflare-only/ips-v4
URL=https://www.cloudflare.com/ips-v4

iface=$(ip -4 route show default | awk '{ print $5; exit }')
[[ -n "$iface" ]] || { echo "cloudflare-only: no default route" >&2; exit 2; }

rule() { # $1 = -C | -I | -D, $2 = port, $3 = chain
  iptables "$1" DOCKER-USER -i "$iface" -p tcp -m conntrack --ctorigdstport "$2" \
    --ctdir ORIGINAL -j "$3" 2>/dev/null
}

drop_chain() { # $1 = chain; detach it from DOCKER-USER, then delete it
  local port
  for port in "${PORTS[@]}"; do while rule -C "$port" "$1"; do rule -D "$port" "$1"; done; done
  if iptables -nL "$1" >/dev/null 2>&1; then iptables -F "$1" && iptables -X "$1"; fi
}

if [[ "${1:-}" == --remove ]]; then
  drop_chain "$NEW"
  drop_chain "$CHAIN"
  echo "cloudflare-only: removed"
  exit 0
fi

valid() { grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+$' || true; }

status=0
source="download"
if ranges=$(curl -fsS --max-time 15 --retry 3 --retry-connrefused "$URL" | valid) &&
  (($(wc -l <<<"$ranges") >= 5)); then
  install -d -m 755 "$(dirname "$CACHE")"
  printf '%s\n' "$ranges" >"$CACHE.tmp" && mv "$CACHE.tmp" "$CACHE"
elif [[ -s "$CACHE" ]]; then
  ranges=$(valid <"$CACHE")
  source="cache (download failed)"
  echo "cloudflare-only: download failed, using the cached ranges" >&2
else
  ranges=""
  source="none: DROP only"
  status=1
  echo "cloudflare-only: no ranges and no cache; 80/443 closed to everyone" >&2
fi

# DOCKER-USER may not exist yet (the unit runs before Docker); Docker keeps an existing one.
iptables -N DOCKER-USER 2>/dev/null || true

drop_chain "$NEW"
iptables -N "$NEW"
while read -r cidr; do
  [[ -n "$cidr" ]] && iptables -A "$NEW" -s "$cidr" -j RETURN
done <<<"$ranges"
iptables -A "$NEW" -j DROP

for port in "${PORTS[@]}"; do rule -I "$port" "$NEW"; done # new chain first, old still behind it
drop_chain "$CHAIN"
iptables -E "$NEW" "$CHAIN" # the DOCKER-USER rules follow the rename

count=$(grep -c . <<<"$ranges" || true)
echo "cloudflare-only: ${count} Cloudflare ranges (${source}) on ${iface}, ports ${PORTS[*]}"
exit "$status"
