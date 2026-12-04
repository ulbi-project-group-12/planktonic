# apps/web image: multi-stage pnpm build of the Next.js standalone output (D-20).
# Build from the repo root: docker build -f apps/web/Dockerfile .
# No product name in this file, so it stays rename-proof (D-34). The apps take the name from
# @app/config/product at build time; the PRODUCT_NAME build-arg is exported for future runtime use.
# OCI labels come from docker/metadata-action in release.yml, not from this file.
# Base: node:26.13.0-alpine3.24, digest built 2026-11-05 (amd64 19:25Z, arm64 20:10Z). It is
# younger than 14 days until 2026-11-19 and kept under the Phase 1 D-29 exception until then
# (no older Node 26 image exists; re-check recorded in STATE.md).

# --- build: install the web's workspace graph and run next build (standalone) ---
FROM node:26.13.0-alpine3.24@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS build
# No NODE_ENV here: production would skip the devDependencies the build needs.
ENV HUSKY=0 CI=true NEXT_TELEMETRY_DISABLED=1
# Node 26 ships no corepack, so pnpm comes from npm at the exact root pin.
RUN npm install -g pnpm@12.15.0
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/ ./packages/
# Every app, so the frozen lockfile finds all of its importers; only the web app is built.
COPY apps/ ./apps/
RUN pnpm install --frozen-lockfile --ignore-pnpmfile --filter "@app/web..."
# Outside Turbo the build order is explicit: @app/contracts first (the web imports its
# dist/index.js and .dockerignore drops dist), then next build.
RUN pnpm --filter @app/contracts build
# Plain next build. It type-checks on its own (Next runs tsc unless ignoreBuildErrors is set), so
# a type error fails the image too; ESLint runs only in CI through Turbo, not in the image.
# Source maps for GlitchTip (UL-177): with the optional `sentry_auth_token` BuildKit secret and the
# SENTRY_URL/ORG/PROJECT build args, next.config.ts uploads the browser source maps and deletes
# them. Without them (local builds, forks, a repo without the secret) nothing is uploaded and no
# browser maps are emitted. The secret is mounted for this step only and never lands in a layer.
# APP_VERSION names the release, the same value the runtime reports. Last, any .map left under
# .next/static is deleted, so the image cannot serve source maps whatever the build did.
ARG APP_VERSION=dev
ARG SENTRY_URL=""
ARG SENTRY_ORG=""
ARG SENTRY_PROJECT=""
# BuildKit leaves secrets out of the cache key, so a rerun after SENTRY_AUTH_TOKEN was added would
# reuse the cached build without uploading. CI passes a per-run value (run id and attempt) here to
# make this step run again; the token itself stays a secret. Local builds leave it empty.
ARG SENTRY_BUILD_ATTEMPT=""
RUN --mount=type=secret,id=sentry_auth_token,required=false \
    SENTRY_AUTH_TOKEN="$(cat /run/secrets/sentry_auth_token 2>/dev/null || true)" \
    SENTRY_BUILD_ATTEMPT="$SENTRY_BUILD_ATTEMPT" \
    APP_VERSION="$APP_VERSION" SENTRY_URL="$SENTRY_URL" SENTRY_ORG="$SENTRY_ORG" SENTRY_PROJECT="$SENTRY_PROJECT" \
    pnpm --filter @app/web build \
    && find apps/web/.next/static -name '*.map' -type f -delete

# --- runtime: the standalone server, its static assets and public files, non-root ---
FROM node:26.13.0-alpine3.24@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS runtime
ARG APP_VERSION=dev
ARG PRODUCT_NAME
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000 APP_VERSION=$APP_VERSION PRODUCT_NAME=$PRODUCT_NAME
WORKDIR /app
# Code stays root-owned: the runtime user can read it but not rewrite it.
# outputFileTracingRoot is the repo root, so the server sits at apps/web/server.js.
COPY --from=build /repo/apps/web/.next/standalone ./
COPY --from=build /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /repo/apps/web/public ./apps/web/public
# Next writes its cache here at runtime; this is the only directory the runtime user owns.
RUN mkdir -p apps/web/.next/cache && chown node:node apps/web/.next/cache
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
