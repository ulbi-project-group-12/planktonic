#!/usr/bin/env bash
# Loads infra/grafana/provisioning/ into the Grafana image pinned in
# compose.prod.observability.yml, with placeholder alert variables, and checks that the alert
# rules, the contact point `team` (its token read through $__file{}) and the policy are
# provisioned (UL-429). Three times: without ALERT_TELEGRAM_THREAD_ID (the alerts go to the group
# itself), with it (a forum topic of the group), since the variable is optional, and with the
# placeholders of .env.prod.example (token 0:none, chat id 0), which must still start Grafana
# on a stack without the real values. Needs Docker;
# no network for the containers beyond the default bridge, and nothing is sent: the token is a
# placeholder. CI job `alerts`; runbook docs/prod-compose.md, "Alerts".
set -euo pipefail

cd "$(dirname "$0")/.."
image=$(sed -n 's/^ *image: *\(grafana\/grafana:[^ ]*\).*/\1/p' compose.prod.observability.yml | head -n 1)
[ -n "$image" ] || { echo "check-alerts-grafana: no grafana image in compose.prod.observability.yml" >&2; exit 1; }

work=$(mktemp -d)
prefix="check-alerts-grafana-$$"
# shellcheck disable=SC2329 # called by the trap
cleanup() {
  docker rm -f "$prefix-group" "$prefix-topic" "$prefix-placeholder" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT


fail=0
check() {
  if grep -q -- "$3" <<<"$2"; then echo "ok   $1"; else echo "FAIL $1" >&2; fail=1; fi
}

# start <container> <bot token> <chat id> <thread id, empty for none>: runs Grafana with these
# alert variables and waits until it answers.
start() {
  local name=$1 token=$2 chat=$3 thread=$4
  printf '%s' "$token" > "$work/$name.token"
  chmod 644 "$work/$name.token"
  docker run -d --name "$name" \
    -e GF_SECURITY_ADMIN_PASSWORD=check \
    -e GF_PLUGINS_PREINSTALL_DISABLED=true \
    -e GF_ANALYTICS_REPORTING_ENABLED=false \
    -e GF_ANALYTICS_CHECK_FOR_UPDATES=false \
    -e "ALERT_TELEGRAM_CHAT_ID=$chat" \
    -e "ALERT_TELEGRAM_THREAD_ID=$thread" \
    -v "$PWD/infra/grafana/provisioning:/etc/grafana/provisioning:ro" \
    -v "$PWD/infra/grafana/dashboards:/etc/grafana/dashboards:ro" \
    -v "$work/$name.token:/run/secrets/alert_telegram_bot_token:ro" \
    "$image" >/dev/null
  for _ in $(seq 90); do
    if docker exec "$name" wget -q -O /dev/null http://127.0.0.1:3000/api/health 2>/dev/null; then return 0; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$name")" != true ]; then
      docker logs "$name" 2>&1 | tail -n 30 >&2
      echo "check-alerts-grafana: Grafana ($name) exited during start (provisioning error?)" >&2
      exit 1
    fi
    sleep 2
  done
}

api() { docker exec "$1" wget -q -O - --header 'Authorization: Basic YWRtaW46Y2hlY2s=' "http://127.0.0.1:3000$2"; }

# check_contact_point <container> <case> <chat id>: the contact point loaded with that chat id, and
# nothing failed to provision. Leaves the contact point's JSON in $contacts for the case's own
# checks.
contacts=''
check_contact_point() {
  local name=$1 case=$2 chat=$3 errors
  contacts=$(api "$name" '/api/v1/provisioning/contact-points?name=team' || true)
  check "$case: contact point team is telegram" "$contacts" '"type":"telegram"'
  # Provisioning turns an expanded value that parses as a number into a number, so the chat id
  # comes back as -1000000000000, not "-1000000000000"; the Telegram notifier takes either.
  check "$case: contact point chat id from the environment" "$contacts" "\"chatid\":\"*${chat}[\",}]"
  errors=$(docker logs "$name" 2>&1 | grep -i 'provisioning' | grep -iE 'level=error|failed' || true)
  if [ -n "$errors" ]; then
    printf '%s\n' "$errors" >&2
    echo "FAIL $case: provisioning errors in the log" >&2
    fail=1
  fi
}

# Without a thread id: the group itself. The rules and the policy are checked here.
start "$prefix-group" 0:placeholder-token -1000000000000 ''
check_contact_point "$prefix-group" 'no topic' -1000000000000
if grep -q '"message_thread_id":"*[0-9]' <<<"$contacts"; then
  echo "FAIL no topic: an empty ALERT_TELEGRAM_THREAD_ID gives a message_thread_id" >&2
  fail=1
else
  echo "ok   no topic: no message_thread_id"
fi
rules=$(api "$prefix-group" /api/v1/provisioning/alert-rules || true)
policies=$(api "$prefix-group" /api/v1/provisioning/policies || true)
check 'root policy routes to team' "$policies" '"receiver":"team"'
# Every rule of the files is loaded.
while read -r uid; do
  check "rule $uid provisioned" "$rules" "\"uid\":\"$uid\""
done < <(sed -n 's/^ *- uid: *\([^ ]*\) *$/\1/p' infra/grafana/provisioning/alerting/rules-*.yml)
docker rm -f "$prefix-group" >/dev/null

# With a thread id: the forum topic of the group (a number, like the chat id).
start "$prefix-topic" 0:placeholder-token -1000000000000 4242
check_contact_point "$prefix-topic" 'topic' -1000000000000
check 'topic: message_thread_id from the environment' "$contacts" '"message_thread_id":"*4242[",}]'
docker rm -f "$prefix-topic" >/dev/null

# The placeholders of .env.prod.example (and the chat id default of the compose file): Grafana
# starts, so a stack without the real values still deploys.
start "$prefix-placeholder" 0:none 0 ''
check_contact_point "$prefix-placeholder" 'placeholders' 0

exit "$fail"
