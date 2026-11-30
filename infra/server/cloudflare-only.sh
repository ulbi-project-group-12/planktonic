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
# The ranges come from https://www.cloudflare.com/ips-v4. If the download fails the previous
# chain stays in place. Only IPv4: the stack publishes its ports on 0.0.0.0.
set -euo pipefail

CHAIN=PLANKTONIC-CF
PORTS=(80 443)
iface=$(ip -4 route show default | awk '{ print $5; exit }')
[[ -n "$iface" ]] || { echo "cloudflare-only: no default route" >&2; exit 2; }

rule() { # $1 = -C | -I | -D, $2 = port
  iptables "$1" DOCKER-USER -i "$iface" -p tcp -m conntrack --ctorigdstport "$2" \
    --ctdir ORIGINAL -j "$CHAIN" 2>/dev/null
}

if [[ "${1:-}" == --remove ]]; then
  for port in "${PORTS[@]}"; do while rule -C "$port"; do rule -D "$port"; done; done
  iptables -F "$CHAIN" 2>/dev/null && iptables -X "$CHAIN"
  echo "cloudflare-only: removed"
  exit 0
fi

iptables -nL DOCKER-USER >/dev/null 2>&1 || { echo "cloudflare-only: start Docker first" >&2; exit 2; }

ranges=$(curl -fsS --max-time 15 https://www.cloudflare.com/ips-v4) || {
  echo "cloudflare-only: could not download the ranges; keeping the current rules" >&2
  exit 1
}
mapfile -t cidrs < <(grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+$' <<<"$ranges")
(( ${#cidrs[@]} >= 5 )) || { echo "cloudflare-only: unexpected range list" >&2; exit 1; }

iptables -N "$CHAIN" 2>/dev/null || true
iptables -F "$CHAIN"
for cidr in "${cidrs[@]}"; do iptables -A "$CHAIN" -s "$cidr" -j RETURN; done
iptables -A "$CHAIN" -j DROP

for port in "${PORTS[@]}"; do rule -C "$port" || rule -I "$port"; done
echo "cloudflare-only: ${#cidrs[@]} Cloudflare ranges on ${iface}, ports ${PORTS[*]}"
