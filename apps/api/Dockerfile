# apps/api image: multi-stage pnpm build of the NestJS api (D-16).
# Build from the repo root: docker build -f apps/api/Dockerfile .
# No product name in this file, so it stays rename-proof (D-34). The apps take the name from
# @app/config/product at build time; the PRODUCT_NAME build-arg is exported and read at runtime (letters).
# OCI labels come from docker/metadata-action in release.yml, not from this file.
# Base: node:26.13.0-alpine3.24, digest built 2026-11-05 (amd64 19:25Z, arm64 20:10Z). It is
# younger than 14 days until 2026-11-19 and kept under the Phase 1 D-29 exception until then
# (no older Node 26 image exists; re-check recorded in STATE.md).
# Prisma: the generated client is compiled into dist, and @prisma/client, @prisma/adapter-pg and
# pg ship as production dependencies. So does the Prisma CLI (UL-162), with prisma/schema,
# prisma/migrations, prisma.config.ts and the one source file that config imports (package.json
# `files`): the one-shot `migrate` service of compose.prod.yml runs `prisma migrate deploy` from
# this same image, so a release tag always carries its own migrations and no third image exists.

# --- build: install the api's workspace graph, compile, then deploy prod deps to /out ---
FROM node:26.13.0-alpine3.24@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS build
# No NODE_ENV here: production would skip the devDependencies the build needs.
ENV HUSKY=0 CI=true
# Node 26 ships no corepack, so pnpm comes from npm at the exact root pin.
RUN npm install -g pnpm@12.15.0
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/ ./packages/
# Every app, so the frozen lockfile finds all of its importers; only the api is deployed.
COPY apps/ ./apps/
RUN pnpm install --frozen-lockfile --ignore-pnpmfile --filter "@app/api..."
# Outside Turbo the build order is explicit: @app/contracts first (the API imports its
# dist/index.js at runtime and .dockerignore drops dist), then generate -> build. No DATABASE_URL
# is needed for it.
RUN pnpm --filter @app/contracts build
RUN pnpm --filter @app/api generate
RUN pnpm --filter @app/api build
# Copies the package `files` (dist and the migration inputs), package.json and production
# node_modules only.
RUN pnpm --filter @app/api deploy --prod /out
# The entry points of the image: the api (CMD), the worker (UL-254), the server CLI (UL-543,
# `docker compose exec api node dist/cli.js platform-admin …`, docs/platform-admin.md) and the 2FA
# key re-encryption (UL-482, docs/two-factor-key-rotation.md).
RUN test -f /out/dist/main.js && test -f /out/dist/worker.js && test -f /out/dist/cli.js \
  && test -f /out/dist/reencrypt-two-factor.js
# The product's display name for letters, from the one place it is spelled (D-07). The runtime
# cannot import @app/config (a dev dependency with TypeScript source), so the name ships as a
# file next to dist; a PRODUCT_NAME env value still wins (core/mail/product-name.ts).
RUN sed -n "s/^export const PRODUCT_DISPLAY_NAME = '\\(.*\\)';$/\\1/p" packages/config/product.ts > /out/product-name \
  && test -s /out/product-name

# --- runtime: dist + production dependencies, non-root ---
FROM node:26.13.0-alpine3.24@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS runtime
ARG APP_VERSION=dev
ARG PRODUCT_NAME
# The api defaults both listeners to loopback (API_HOST, API_METRICS_HOST); a container must
# listen on every interface so Traefik and Prometheus can reach them. The metrics listener is
# off by default in the api and on in the image: a container has its own ports to bind.
ENV NODE_ENV=production API_HOST=0.0.0.0 API_METRICS_ENABLED=true API_METRICS_HOST=0.0.0.0 APP_VERSION=$APP_VERSION PRODUCT_NAME=$PRODUCT_NAME
WORKDIR /app
# Code stays root-owned: the runtime user can read it but not rewrite it. If the app ever
# needs a writable directory, create that one explicitly and chown only it.
COPY --from=build /out ./
USER node
EXPOSE 3001 9464
CMD ["node", "dist/main.js"]
