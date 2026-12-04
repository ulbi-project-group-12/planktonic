#!/usr/bin/env bash
# Metrics check for the production stack with compose.prod.observability.yml (UL-171). Needs bash
# and the docker CLI only. Prometheus has no published port, so the script asks its HTTP API from
# inside the Prometheus container (`docker exec`); run it on the machine that runs the stack.
#
#   scripts/check-metrics.sh [PROJECT]        default: $COMPOSE_PROJECT_NAME, else app-prod
#
# It exits 0 only when all of these hold:
#   1. Every scrape target is UP, and each job in EXPECTED_JOBS has at least one target.
#   2. Prometheus scrapes EXPECTED_API_REPLICAS api replicas as separate targets of job `api`;
#      Docker service discovery found them on the `metrics` network.
#   3. cAdvisor reports containers, not only the host: it measured the memory of at least
#      EXPECTED_API_REPLICAS api containers in the last two minutes. Its target is UP even when it cannot read the
#      container runtime, so step 1 does not cover this.
#   4. Prometheus, the exporters, Loki, Alloy and the api metrics listener are not reachable from
#      outside:
#      no published port or host network; the api Traefik router still points at port 3001.
#
# Environment:
#   EXPECTED_JOBS          jobs that must have a target (default "prometheus node cadvisor traefik
#                          api loki alloy")
#   EXPECTED_API_REPLICAS  number of api replicas (default 2)
#   PRIVATE_SERVICES       services checked in step 4 (default "prometheus node-exporter cadvisor
#                          loki alloy grafana")
#   WAIT_SECONDS           how long to wait for steps 1 to 3 to hold (default 90; 0 = one look).
#                          A new container is discovered within 15 s and scraped 15 s later.
#
# Exit codes: 0 all checks passed, 1 a check failed, 2 bad usage or Prometheus is not running.
set -euo pipefail

PROJECT="${1:-${COMPOSE_PROJECT_NAME:-app-prod}}"
EXPECTED_JOBS="${EXPECTED_JOBS:-prometheus node cadvisor traefik api loki alloy}"
EXPECTED_API_REPLICAS="${EXPECTED_API_REPLICAS:-2}"
PRIVATE_SERVICES="${PRIVATE_SERVICES:-prometheus node-exporter cadvisor loki alloy grafana}"
WAIT_SECONDS="${WAIT_SECONDS:-90}"

if [[ ! "$PROJECT" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
  echo "usage: $0 [PROJECT]   e.g. $0 app-prod" >&2
  exit 2
fi
for number in "$EXPECTED_API_REPLICAS" "$WAIT_SECONDS"; do
  case "$number" in
    '' | *[!0-9]* | 0[0-9]*)
      echo "EXPECTED_API_REPLICAS and WAIT_SECONDS must be non-negative integers" >&2
      exit 2
      ;;
  esac
done
for name in $EXPECTED_JOBS $PRIVATE_SERVICES; do
  if [[ ! "$name" =~ ^[A-Za-z0-9_-]+$ ]]; then
    echo "EXPECTED_JOBS and PRIVATE_SERVICES must be space-separated names" >&2
    exit 2
  fi
done
command -v docker > /dev/null || {
  echo "docker is required" >&2
  exit 2
}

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

# Runs inside the Prometheus container, so the tools are the image's busybox on every host. One
# line per target of the Prometheus targets API:
#   T <health> <job> <instance> <last error>   an active target
#   A <container name>                         an api container on the project's metrics
#                                              network ($1 is the project) that discovery
#                                              found and relabeling dropped
#   N <count>                                  active targets in the response; the caller
#                                              compares it with the number of T lines
#   C <count>                                  api containers of the project whose memory
#                                              cAdvisor measured in the last two minutes
#                                              (absent when none). cAdvisor timestamps its
#                                              samples, and a series stays in query results
#                                              for five minutes after its last one, so the
#                                              sample's own timestamp is compared. cAdvisor
#                                              measures an idle container once a minute.
# The API returns compact JSON with sorted label names, which the patterns rely on.
# shellcheck disable=SC2016
remote='
set -eu
json=$(wget -q -T 10 -O - "http://127.0.0.1:9090/api/v1/targets")
split() { printf "%s\n" "$1" | sed "s/{\"discoveredLabels\"/\n&/g"; }
active=${json%%\"droppedTargets\"*}
dropped=${json#*\"droppedTargets\"}
echo "N $(split "$active" | grep -c "^{\"discoveredLabels\"" || true)"
split "$active" | sed -n "s/.*\"labels\":{[^}]*\"instance\":\"\([^\"]*\)\"[^}]*\"job\":\"\([^\"]*\)\"[^}]*}.*\"lastError\":\"\(.*\)\",\"lastScrape\".*\"health\":\"\([a-z]*\)\".*/T \4 \2 \1 \3/p"
split "$dropped" |
  grep "\"__meta_docker_container_label_com_docker_compose_service\":\"api\"" |
  grep "\"__meta_docker_network_name\":\"$1_metrics\"" |
  sed -n "s/.*\"__meta_docker_container_name\":\"\/\([^\"]*\)\".*/A \1/p" | sort -u
promtool query instant http://127.0.0.1:9090 \
  "count(timestamp(container_memory_working_set_bytes{job=\"cadvisor\",compose_project=\"$1\",compose_service=\"api\"}) > time() - 120)" |
  sed -n "s/^{} => \([0-9][0-9]*\) .*/C \1/p"
'

# Reads the targets into $work: `targets` ("<health> <job> <instance> <last error>"), `count`
# and `discovered` (api container names). Returns 1 when Prometheus did not answer.
snapshot() {
  docker exec "$prometheus" sh -c "$remote" sh "$PROJECT" > "$work/raw" 2> "$work/error" || return 1
  # Only printable characters reach the terminal.
  LC_ALL=C tr -cd '[:print:]\n' < "$work/raw" > "$work/clean"
  sed -n 's/^T //p' "$work/clean" > "$work/targets"
  sed -n 's/^N \([0-9][0-9]*\)$/\1/p' "$work/clean" > "$work/count"
  sed -n 's/^A //p' "$work/clean" > "$work/discovered"
  sed -n 's/^C \([0-9][0-9]*\)$/\1/p' "$work/clean" > "$work/containers"
}

# api containers cAdvisor measured in the last two minutes; 0 when none.
cadvisor_containers() {
  local count
  count=$(head -n 1 "$work/containers")
  echo "${count:-0}"
}

# api replicas Prometheus actively scrapes. Dropped discovery entries are diagnostics only:
# counting them here would pass a replica that has no metrics listener.
api_replicas() {
  awk '$2 == "api" { print $3 }' "$work/targets" | sort -u
}

# True when steps 1 to 3 hold for the current snapshot.
settled() {
  [[ "$(cat "$work/count")" -eq "$(grep -c . "$work/targets" || true)" ]] || return 1
  [[ -z "$(awk '$1 != "up"' "$work/targets")" ]] || return 1
  local job
  for job in $EXPECTED_JOBS; do
    awk -v job="$job" '$2 == job { found = 1 } END { exit !found }' "$work/targets" || return 1
  done
  [[ "$(api_replicas | grep -c . || true)" -eq "$EXPECTED_API_REPLICAS" ]] || return 1
  [[ "$(cadvisor_containers)" -ge "$EXPECTED_API_REPLICAS" ]]
}

echo "Metrics check for project ${PROJECT} (${EXPECTED_API_REPLICAS} api replicas expected)"

deadline=$((SECONDS + WAIT_SECONDS))
while :; do
  if snapshot && settled; then
    break
  fi
  if [[ "$SECONDS" -ge "$deadline" ]]; then
    break
  fi
  sleep 3
done
if [[ ! -s "$work/count" ]]; then
  echo "Prometheus did not answer on its HTTP API: $(LC_ALL=C tr -cd '[:print:]' < "$work/error")" >&2
  exit 2
fi

# --- 1. every target is UP, every expected job has one ---
echo "1. Scrape targets"
parsed=$(grep -c . "$work/targets" || true)
if [[ "$(cat "$work/count")" -ne "$parsed" ]]; then
  fail "read ${parsed} of $(cat "$work/count") targets from the API response"
fi
while read -r health job instance error; do
  if [[ "$health" == up ]]; then
    pass "${job}: ${instance} is up"
  else
    fail "${job}: ${instance} is ${health}${error:+ (${error})}"
  fi
done < "$work/targets"
for job in $EXPECTED_JOBS; do
  if ! awk -v job="$job" '$2 == job { found = 1 } END { exit !found }' "$work/targets"; then
    fail "no target for the job ${job}"
  fi
done

# --- 2. both api replicas are separate scrape targets ---
echo "2. api replicas scraped by Prometheus"
api_replicas > "$work/replicas"
while read -r name; do
  echo "        ${name}: scraped"
done < "$work/replicas"
comm -23 <(sort -u "$work/discovered") "$work/replicas" | while read -r name; do
  echo "        ${name}: discovered, not scraped"
done
replicas=$(grep -c . "$work/replicas" || true)
if [[ "$replicas" -eq "$EXPECTED_API_REPLICAS" ]]; then
  pass "Prometheus scrapes ${replicas} api replicas"
else
  fail "Prometheus scrapes ${replicas} api replicas, expected ${EXPECTED_API_REPLICAS}"
fi

# --- 3. cAdvisor reports containers ---
# "At least": a replica that was just replaced or scaled away counts for two more minutes.
echo "3. Container metrics"
reported=$(cadvisor_containers)
if [[ "$reported" -ge "$EXPECTED_API_REPLICAS" ]]; then
  pass "cAdvisor reports ${reported} api containers"
else
  fail "cAdvisor reports ${reported} api containers, expected at least ${EXPECTED_API_REPLICAS}"
fi

# --- 4. nothing reachable from outside ---
echo "4. Not published"
for service in $PRIVATE_SERVICES; do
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

# The api deliberately has a Traefik router for port 3001, so it cannot join PRIVATE_SERVICES.
# Prove instead that no port is published and that the router cannot point at the metrics port.
for id in $(containers api); do
  # "<published ports>|<network mode>|<Traefik service port>|<Prometheus scrape port label>"
  facts=$(docker inspect --format \
    '{{range $port, $bindings := .NetworkSettings.Ports}}{{if $bindings}}{{$port}} {{end}}{{end}}|{{.HostConfig.NetworkMode}}|{{index .Config.Labels "traefik.http.services.api.loadbalancer.server.port"}}|{{index .Config.Labels "prometheus.port"}}' "$id")
  IFS='|' read -r ports mode traefik_port metrics_port <<< "$facts"
  name=$(docker inspect --format '{{.Name}}' "$id")
  name=${name#/}
  if [[ -n "$ports" ]]; then
    fail "${name}: publishes ${ports}"
  elif [[ "$mode" == host ]]; then
    fail "${name}: runs on the host network"
  elif [[ -z "$metrics_port" ]]; then
    fail "${name}: has no prometheus.port label"
  elif [[ "$traefik_port" == "$metrics_port" ]]; then
    fail "${name}: Traefik routes to the metrics port ${metrics_port}"
  elif [[ "$traefik_port" != "3001" ]]; then
    fail "${name}: Traefik routes to unexpected port ${traefik_port:-<missing>}"
  else
    pass "${name}: metrics port is internal and Traefik routes only to port 3001"
  fi
done

if [[ "$failures" -eq 0 ]]; then
  echo "PASS: metrics are collected"
else
  echo "FAIL: ${failures} check(s) failed"
  exit 1
fi
