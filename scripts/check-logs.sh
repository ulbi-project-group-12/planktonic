#!/usr/bin/env bash
# Logs check for the production stack with compose.prod.observability.yml (UL-170). Needs bash,
# the docker CLI and, for step 3, curl. Loki has no published port and no shell, so the script
# asks Loki's HTTP API from inside the Prometheus container (busybox wget on the `logs` network);
# run it on the machine that runs the stack.
#
#   scripts/check-logs.sh [PROJECT] [BASE_URL]   PROJECT default: $COMPOSE_PROJECT_NAME, else
#                                                app-prod; BASE_URL e.g. http://localhost:58180
#
# It exits 0 only when all of these hold:
#   1. Loki and Alloy answer /ready.
#   2. Every running api replica has its own stream {service="api", instance="<container>"} with
#      lines written since that container started.
#   3. (Only with BASE_URL.) REQUESTS requests to GET /api/health/ready, each with its own
#      x-request-id, are all found by `{service="api"} | requestId="..."`, spread over
#      EXPECTED_API_REPLICAS instances (no cookie, so Traefik balances them).
#   4. requestId and userId are not Loki labels.
#   5. Loki and Alloy are not reachable from outside: no published port, host network or
#      Traefik router.
#
# Environment:
#   EXPECTED_API_REPLICAS  number of api replicas (default 2)
#   REQUESTS               requests sent in step 3 (default 20, at most 1000: one query finds
#                          them all)
#   WAIT_SECONDS           how long to wait for steps 2 and 3 to hold (default 60; 0 = one look).
#                          Alloy finds a new container within 15 s.
#
# Exit codes: 0 all checks passed, 1 a check failed, 2 bad usage or the stack is not running.
set -euo pipefail

PROJECT="${1:-${COMPOSE_PROJECT_NAME:-app-prod}}"
BASE_URL="${2:-}"
EXPECTED_API_REPLICAS="${EXPECTED_API_REPLICAS:-2}"
REQUESTS="${REQUESTS:-20}"
WAIT_SECONDS="${WAIT_SECONDS:-60}"

if [[ ! "$PROJECT" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
  echo "usage: $0 [PROJECT] [BASE_URL]   e.g. $0 app-prod http://localhost:58180" >&2
  exit 2
fi
if [[ -n "$BASE_URL" && ! "$BASE_URL" =~ ^https?://[^[:space:]]+$ ]]; then
  echo "BASE_URL must be an http(s) URL" >&2
  exit 2
fi
for number in "$EXPECTED_API_REPLICAS" "$REQUESTS" "$WAIT_SECONDS"; do
  case "$number" in
    '' | *[!0-9]* | 0[0-9]*)
      echo "EXPECTED_API_REPLICAS, REQUESTS and WAIT_SECONDS must be non-negative integers" >&2
      exit 2
      ;;
  esac
done
# Step 3 reads all request lines in one answer of at most MAX_LINES lines (Loki's
# max_entries_limit_per_query is 5000); 5 lines per request leaves room for more than the request
# record.
MAX_LINES=5000
if [[ "$REQUESTS" -gt $((MAX_LINES / 5)) ]]; then
  echo "REQUESTS must be at most $((MAX_LINES / 5))" >&2
  exit 2
fi
command -v docker > /dev/null || {
  echo "docker is required" >&2
  exit 2
}
if [[ -n "$BASE_URL" ]] && ! command -v curl > /dev/null; then
  echo "curl is required for step 3" >&2
  exit 2
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

failures=0
pass() { echo "  ok    $1"; }
fail() {
  echo "  FAIL  $1"
  failures=$((failures + 1))
}

# Container ids of one compose service of the project.
containers() {
  docker ps -q --filter "label=com.docker.compose.project=${PROJECT}" \
    --filter "label=com.docker.compose.service=$1"
}

prometheus=$(containers prometheus | head -n 1)
if [[ -z "$prometheus" ]]; then
  echo "No running prometheus container in project ${PROJECT}. Start the stack with" >&2
  echo "compose.prod.observability.yml, or pass the project name." >&2
  exit 2
fi

# Percent-encodes $1 for a query string (ASCII).
urlencode() {
  local s=$1 out='' c i
  for ((i = 0; i < ${#s}; i++)); do
    c=${s:i:1}
    case "$c" in
      [A-Za-z0-9.~_-]) out+=$c ;;
      *) printf -v c '%%%02X' "'$c" && out+=$c ;;
    esac
  done
  printf '%s' "$out"
}

# GET http://<host:port><path> from inside the Prometheus container; only printable
# characters reach the caller. The host gets a trailing dot (an absolute name): busybox wget
# does not resolve a bare service name when the host's resolv.conf, which Docker copies into
# the container, says `search .` (Ubuntu with systemd-resolved, as on the server). Docker's DNS
# answers `loki.` the same as `loki`.
fetch() {
  local hostport=${1%%/*}
  local path=${1#"$hostport"}
  docker exec "$prometheus" wget -q -T 10 -O - "http://${hostport%%:*}.:${hostport#*:}${path}" 2> /dev/null |
    LC_ALL=C tr -cd '[:print:]\n'
}

# Streams of a LogQL query since $2 (RFC 3339), reading at most $3 lines (default 1000), one
# line per stream: its label map as JSON. Loki returns structured metadata among the stream
# labels, so a requestId filter gives one stream per request id.
streams() {
  fetch "loki:3100/loki/api/v1/query_range?query=$(urlencode "$1")&start=$(urlencode "$2")&limit=${3:-1000}&direction=forward" |
    grep -o '"stream":{[^}]*}' || true
}

# RFC 3339 UTC time $1 ago (a BSD or GNU date argument: 13d / "13 days").
ago() { date -u -v-"$1" +%Y-%m-%dT%H:%M:%SZ 2> /dev/null || date -u -d "$2 ago" +%Y-%m-%dT%H:%M:%SZ; }

# Loki refuses a range longer than 30 days (max_query_length) and keeps 14 (retention_period), so
# no query starts before 13 days ago.
oldest=$(ago 13d '13 days')

# The value of label $1 in the label map on stdin.
label() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p"; }

echo "Logs check for project ${PROJECT} (${EXPECTED_API_REPLICAS} api replicas expected)"

# --- 1. Loki and Alloy answer ---
echo "1. Ready"
# A fresh Loki answers 503 until its ingester has joined the ring, which takes a minute or two.
for target in loki:3100/ready alloy:12345/-/ready; do
  deadline=$((SECONDS + WAIT_SECONDS))
  until [[ "$(fetch "$target")" == *ready* || "$SECONDS" -ge "$deadline" ]]; do
    sleep 3
  done
  if [[ "$(fetch "$target")" == *ready* ]]; then
    pass "${target%%:*} is ready"
  else
    fail "${target%%:*} does not answer ${target#*/} on the logs network"
  fi
done

# --- 2. a stream per api replica ---
echo "2. A stream per api replica"
read -r -a api_ids <<< "$(containers api | tr '\n' ' ')"
: > "$work/replicas"
if [[ "${#api_ids[@]}" -gt 0 ]]; then
  # The start of the range: when the container started, or `oldest` for an older container.
  # Both are UTC RFC 3339, so they compare as strings.
  docker inspect --format '{{.Name}} {{.State.StartedAt}}' "${api_ids[@]}" | sed 's|^/||' |
    while read -r name started; do
      [[ "$started" < "$oldest" ]] && started=$oldest
      echo "$name $started"
    done | sort > "$work/replicas"
fi
deadline=$((SECONDS + WAIT_SECONDS))
while :; do
  : > "$work/missing"
  while read -r name started; do
    if [[ -z "$(streams "{service=\"api\", instance=\"${name}\"}" "$started")" ]]; then
      echo "$name" >> "$work/missing"
    fi
  done < "$work/replicas"
  [[ -s "$work/missing" && "$SECONDS" -lt "$deadline" ]] || break
  sleep 3
done
while read -r name started; do
  if grep -qx "$name" "$work/missing"; then
    fail "{service=\"api\", instance=\"${name}\"}: no lines since ${started}"
  else
    pass "{service=\"api\", instance=\"${name}\"}: lines since ${started}"
  fi
done < "$work/replicas"
replicas=$(grep -c . "$work/replicas" || true)
if [[ "$replicas" -ne "$EXPECTED_API_REPLICAS" ]]; then
  fail "${replicas} api replicas are running, expected ${EXPECTED_API_REPLICAS}"
fi

# --- 3. a request id finds its line and its replica ---
echo "3. Request ids"
if [[ -z "$BASE_URL" ]]; then
  echo "  skip  no BASE_URL given"
else
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  prefix="check-logs-$(date +%s)-$$"
  sent=0
  for ((i = 1; i <= REQUESTS; i++)); do
    if curl -fsS -o /dev/null --max-time 5 -H "x-request-id: ${prefix}-${i}" \
      "${BASE_URL%/}/api/health/ready"; then
      sent=$((sent + 1))
    fi
  done
  deadline=$((SECONDS + WAIT_SECONDS))
  while :; do
    streams "{service=\"api\"} | requestId=~\"${prefix}-[0-9]+\"" "$since" "$MAX_LINES" > "$work/requests"
    found=$(label requestId < "$work/requests" | sort -u | grep -c . || true)
    [[ "$found" -lt "$sent" && "$SECONDS" -lt "$deadline" ]] || break
    sleep 3
  done
  label instance < "$work/requests" | sort | uniq -c | while read -r count name; do
    echo "        ${name}: ${count} of ${sent}"
  done
  instances=$(label instance < "$work/requests" | sort -u | grep -c . || true)
  if [[ "$sent" -ne "$REQUESTS" ]]; then
    fail "${sent} of ${REQUESTS} requests to ${BASE_URL%/}/api/health/ready succeeded"
  elif [[ "$found" -ne "$sent" ]]; then
    fail "{service=\"api\"} | requestId=... found ${found} of ${sent} request ids"
  else
    pass "{service=\"api\"} | requestId=... found all ${sent} request ids"
  fi
  if [[ "$instances" -eq "$EXPECTED_API_REPLICAS" ]]; then
    pass "they were served by ${instances} instances, each in its own stream"
  else
    fail "they were served by ${instances} instances, expected ${EXPECTED_API_REPLICAS}"
  fi
fi

# --- 4. no high-cardinality labels ---
echo "4. Labels"
labels=$(fetch "loki:3100/loki/api/v1/labels?start=$(urlencode "$(ago 1H '1 hour')")" |
  sed -n 's/.*"data":\[\([^]]*\)\].*/\1/p' | tr -d '"' | tr ',' ' ')
echo "        labels of the last hour: ${labels:-<none>}"
if [[ -z "$labels" ]]; then
  fail "Loki returned no labels"
elif [[ " $labels " == *" requestId "* || " $labels " == *" userId "* ]]; then
  fail "requestId or userId is a label"
else
  pass "requestId and userId are not labels"
fi

# --- 5. nothing reachable from outside ---
echo "5. Not published"
for service in loki alloy; do
  ids=$(containers "$service")
  if [[ -z "$ids" ]]; then
    fail "${service}: no running container"
    continue
  fi
  for id in $ids; do
    # "<published ports>|<network mode>|<traefik.enable label>"
    facts=$(docker inspect --format \
      '{{range $port, $bindings := .NetworkSettings.Ports}}{{if $bindings}}{{$port}} {{end}}{{end}}|{{.HostConfig.NetworkMode}}|{{index .Config.Labels "traefik.enable"}}' "$id")
    IFS='|' read -r ports mode router <<< "$facts"
    if [[ -n "$ports" ]]; then
      fail "${service}: publishes ${ports}"
    elif [[ "$mode" == host ]]; then
      fail "${service}: runs on the host network"
    elif [[ -n "$router" && ! "$router" =~ ^([Ff]alse|FALSE|[Ff]|0)$ ]]; then
      fail "${service}: has traefik.enable=${router}"
    else
      pass "${service}: no published port, no host network, no Traefik router"
    fi
  done
done

if [[ "$failures" -eq 0 ]]; then
  echo "PASS: logs are collected"
else
  echo "FAIL: ${failures} check(s) failed"
  exit 1
fi
