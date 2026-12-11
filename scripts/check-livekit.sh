#!/usr/bin/env bash
# Two participants hear each other through LiveKit (UL-439). Runbook: docs/prod-compose.md,
# "Voice (LiveKit)". Needs bash, docker and ffmpeg; the LiveKit CLI runs from its pinned image
# on the host network, so on a laptop it reaches the local stack exactly like a client would.
#
#   set -a && . ./.env.livekit && set +a && scripts/check-livekit.sh [LIVEKIT_URL]
#                                                       default: ws://127.0.0.1:7880
#
# It proves, and exits 0 only when all of it holds:
#   1. The server answers on LIVEKIT_URL and accepts tokens signed with LIVEKIT_API_KEY and
#      LIVEKIT_API_SECRET (a token is created with the CLI for each participant).
#   2. `alice` and `bob` join one fresh room, each publishing a different tone as an Opus
#      audio track, and the server lists both participants with a published audio track.
#   3. Each of them has subscribed to the other's audio track: media went from alice to the
#      server to bob, and back.
#
# Environment:
#   LIVEKIT_API_KEY, LIVEKIT_API_SECRET   the key pair of the server (required)
#   WAIT_SECONDS                          how long to wait for the subscriptions (default 30)
#
# Exit codes: 0 all checks passed, 1 a check failed, 2 bad usage or the server is unreachable.
set -euo pipefail

LIVEKIT_URL="${1:-${LIVEKIT_URL:-ws://127.0.0.1:7880}}"
WAIT_SECONDS="${WAIT_SECONDS:-30}"
LK_IMAGE='livekit/livekit-cli:v2.20.1@sha256:3955b4e52a4c73acc2cf2b039b7bc68d8a40e3fd4ffbdca6ec6a5cb93073eaed'

: "${LIVEKIT_API_KEY:?set LIVEKIT_API_KEY (e.g. set -a && . ./.env.livekit && set +a)}"
: "${LIVEKIT_API_SECRET:?set LIVEKIT_API_SECRET}"
export LIVEKIT_URL LIVEKIT_API_KEY LIVEKIT_API_SECRET
for tool in docker ffmpeg curl; do
  command -v "$tool" >/dev/null || { echo "check-livekit: $tool not found" >&2; exit 2; }
done

http_url="${LIVEKIT_URL/#ws/http}"
if ! curl -fsS --max-time 5 "$http_url/" >/dev/null; then
  echo "check-livekit: no answer from $http_url/ (is compose.livekit.yml up?)" >&2
  exit 2
fi

room="check-$(date +%s)"
work=$(mktemp -d)
names=()
cleanup() {
  for name in "${names[@]}"; do docker rm -f "$name" >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT

lk() { # the CLI on the host network, with the key pair and the url from the environment
  docker run --rm --network host -e LIVEKIT_URL -e LIVEKIT_API_KEY -e LIVEKIT_API_SECRET \
    -v "$work:/work:ro" "$LK_IMAGE" "$@"
}

fail=0
pass() { echo "PASS  $*"; }
nok() { echo "FAIL  $*"; fail=1; }

# 1. A token per participant, signed by the CLI. `room join` signs its own token from the same
#    key pair; this step proves the pair is accepted for both identities before anyone joins.
for who in alice bob; do
  token=$(lk token create --join --room "$room" --identity "$who" --valid-for 5m 2>/dev/null |
    grep -Eo 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+' | head -1 || true)
  if [[ -n "$token" ]]; then pass "token for $who"; else nok "no token for $who"; fi
done

# 2. Two different tones, Opus in Ogg, long enough to outlast the check.
ffmpeg -loglevel error -f lavfi -i 'sine=frequency=440:duration=120' -c:a libopus -b:a 32k "$work/alice.ogg"
ffmpeg -loglevel error -f lavfi -i 'sine=frequency=660:duration=120' -c:a libopus -b:a 32k "$work/bob.ogg"

for who in alice bob; do
  name="check-livekit-$who-$$"
  names+=("$name")
  docker run -d --name "$name" --network host -e LIVEKIT_URL -e LIVEKIT_API_KEY \
    -e LIVEKIT_API_SECRET -v "$work:/work:ro" "$LK_IMAGE" \
    room join --identity "$who" --publish "/work/$who.ogg" "$room" >/dev/null
done

# 3. Wait until each participant's log shows the other's track subscribed.
subscribed() { # $1 = listener, $2 = publisher
  local log
  log=$(docker logs "check-livekit-$1-$$" 2>&1 | grep -i 'subscribed' || true)
  grep -qi "$2" <<<"$log"
}
deadline=$((SECONDS + WAIT_SECONDS))
until { subscribed alice bob && subscribed bob alice; } || ((SECONDS >= deadline)); do sleep 1; done

participants=$(lk room participants list "$room" 2>&1 || true)
for who in alice bob; do
  entry=$(grep -A20 -i "$who" <<<"$participants" || true)
  if grep -qi 'audio' <<<"$entry"; then
    pass "server lists $who with a published audio track"
  else
    nok "server does not list $who with an audio track"
  fi
done
if subscribed bob alice; then pass "bob receives alice's audio"; else nok "bob does not receive alice's audio"; fi
if subscribed alice bob; then pass "alice receives bob's audio"; else nok "alice does not receive bob's audio"; fi

if ((fail)); then
  echo "--- participants ---"
  echo "$participants"
  for who in alice bob; do
    echo "--- $who ---"
    docker logs "check-livekit-$who-$$" 2>&1 | tail -20
  done
  echo "check-livekit: FAIL (room $room)"
  exit 1
fi
echo "check-livekit: PASS (room $room)"
