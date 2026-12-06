#!/usr/bin/env bash
# The demo stand: the realtime compose stack (two api replicas behind Traefik, web) under its own
# compose project and ports, so it never shares a database or a Traefik with another checkout.
#
#   tools/demo-walk/stand.sh up         build and start, migrate, seed
#   tools/demo-walk/stand.sh reset      empty the seeded test channel and remove the accounts and
#                                       workspaces a walk created (before every walk)
#   tools/demo-walk/stand.sh test-log   run the phase 2 exit test against the stand's Postgres and
#                                       Redis, output to $DEMO_OUT/test-run.log (the closing card)
#   tools/demo-walk/stand.sh down       stop, remove the volumes and the stand's images
#
# Override the project or ports with DEMO_PROJECT / DEMO_PG_PORT / DEMO_REDIS_PORT / DEMO_S3_PORT /
# DEMO_TRAEFIK_PORT / DEMO_MAILPIT_SMTP_PORT / DEMO_MAILPIT_UI_PORT. The walk's --base must match: http://127.0.0.1:$DEMO_TRAEFIK_PORT.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

export COMPOSE_PROJECT_NAME="${DEMO_PROJECT:-demo-walk}"
export POSTGRES_PORT="${DEMO_PG_PORT:-55190}"
export REDIS_PORT="${DEMO_REDIS_PORT:-56190}"
export S3_PORT="${DEMO_S3_PORT:-58190}"
export TRAEFIK_PORT="${DEMO_TRAEFIK_PORT:-58290}"
# Mailpit (the api's letters since UL-458) on its own ports too: the defaults clash with a dev stack.
export MAILPIT_SMTP_PORT="${DEMO_MAILPIT_SMTP_PORT:-51190}"
export MAILPIT_UI_PORT="${DEMO_MAILPIT_UI_PORT:-58390}"
COMPOSE=(docker compose -f compose.yaml -f tools/demo-walk/compose.demo.yaml --profile realtime)
# Compose reads the same variables, so the stand and every command here use one database.
export POSTGRES_USER="${POSTGRES_USER:-app}"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-app_dev_password}"
export POSTGRES_DB="${POSTGRES_DB:-app}"
DB_URL="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT}"
CHANNEL='00000000-0000-7000-8000-000000000001'
SEED_USER='00000000-0000-7000-8000-000000000002'

case "${1:-}" in
  up)
    # Traefik's Docker provider is scoped to this project by compose.demo.yaml, but another
    # stack's Traefik without that scope would still route here: say so before starting.
    others="$(docker ps --filter 'label=com.docker.compose.service=traefik' --format '{{.Label "com.docker.compose.project"}}' | grep -vx "$COMPOSE_PROJECT_NAME" || true)"
    if [ -n "$others" ]; then
      echo "another compose Traefik is running (project: $others); stop it first" >&2
      exit 1
    fi
    "${COMPOSE[@]}" up -d --build --wait api web traefik
    DATABASE_URL="$DB_URL/$POSTGRES_DB" pnpm --filter @app/api generate
    DATABASE_URL="$DB_URL/$POSTGRES_DB" pnpm db:migrate
    DATABASE_URL="$DB_URL/$POSTGRES_DB" pnpm db:seed
    echo "stand: http://127.0.0.1:${TRAEFIK_PORT}/prototype"
    ;;
  reset)
    "${COMPOSE[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c \
      "DELETE FROM messages WHERE channel_id = '$CHANNEL'; UPDATE channels SET last_seq = 0 WHERE id = '$CHANNEL';
       TRUNCATE invites, project_members, projects, workspace_members, workspaces CASCADE;
       DELETE FROM users WHERE id <> '$SEED_USER';"
    ;;
  test-log)
    : "${DEMO_OUT:?set DEMO_OUT to the output folder}"
    mkdir -p "$DEMO_OUT"
    pnpm --filter @app/contracts build
    DATABASE_URL="$DB_URL/${POSTGRES_DB}_test" pnpm db:migrate
    # Verbose, so the card lists the three tests; the checkout path is cut out of the log.
    DATABASE_URL="$DB_URL/${POSTGRES_DB}_test" REDIS_URL="redis://127.0.0.1:${REDIS_PORT}/1" NO_COLOR=1 \
      pnpm --filter @app/api exec vitest run --config vitest.integration.config.ts --reporter=verbose phase2-exit 2>&1 |
      sed "s|$ROOT|.|g" | tee "$DEMO_OUT/test-run.log"
    ;;
  down)
    "${COMPOSE[@]}" down -v --rmi local
    ;;
  *)
    echo "usage: $0 up|reset|test-log|down" >&2
    exit 2
    ;;
esac
