import { fileURLToPath } from 'node:url';
import { withSentryConfig } from '@sentry/nextjs/config';
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';

// The monorepo root: standalone tracing and Turbopack both need to see packages/ and the
// root node_modules, so the server lands at .next/standalone/apps/web/server.js.
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

// No frame may show a page (no clickjacking), no plugin content, no `<base>` that redirects
// relative addresses. Scripts are not restricted here: a full policy is a separate change.
const BASE_CSP = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'";

// `/api` and `/socket.io` go to an api on this machine: under `next dev`, and in the build the
// browser tests run, which has no Traefik in front (UL-932, scripts/e2e.mjs). Never set the
// switch anywhere else. Next bakes rewrites into the build, so setting it where a built image
// runs changes nothing, and no image build passes it (scripts/e2e-web.test.mjs).
function proxiesToLocalApi(): boolean {
  return process.env.NODE_ENV !== 'production' || process.env.E2E_API_PROXY === 'true';
}

const nextConfig: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  turbopack: {
    root: repoRoot,
    // Turbopack also resolves client imports for SSR. MSW's browser export is null
    // under the Node condition, so resolve the pinned browser entry explicitly.
    resolveAlias: { 'msw/browser': './node_modules/msw/lib/browser/index.js' },
  },
  // product.ts is TypeScript source in a workspace package.
  transpilePackages: ['@app/config'],
  poweredByHeader: false,
  reactStrictMode: true,
  // Socket.IO uses /socket.io/ with a trailing slash; the rewrites must see that exact path.
  skipTrailingSlashRedirect: proxiesToLocalApi(),
  headers() {
    return Promise.resolve([
      // Every response. When two entries match a path and set the same header, the later one
      // wins, so this entry stays first.
      {
        source: '/(.*)',
        headers: [
          { key: 'Content-Security-Policy', value: BASE_CSP },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
      // The service worker (UL-360): never served from a cache, so a new version reaches every
      // browser on its next visit, and limited to same-origin scripts.
      {
        source: '/sw.js',
        headers: [
          { key: 'Content-Type', value: 'application/javascript; charset=utf-8' },
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          {
            key: 'Content-Security-Policy',
            value: `default-src 'self'; script-src 'self'; ${BASE_CSP}`,
          },
        ],
      },
    ]);
  },
  rewrites() {
    if (!proxiesToLocalApi()) return [];
    // An empty API_PORT means the default, as in the api's own config.
    const apiPort =
      process.env.API_PORT === undefined || process.env.API_PORT === ''
        ? '3001'
        : process.env.API_PORT;
    const apiOrigin = `http://127.0.0.1:${apiPort}`;
    return [
      { source: '/api/:path*', destination: `${apiOrigin}/api/:path*` },
      { source: '/socket\\.io/', destination: `${apiOrigin}/socket.io/` },
      { source: '/socket\\.io/:path+', destination: `${apiOrigin}/socket.io/:path+` },
    ];
  },
};

// next-intl reads the request's language and catalogs from the shared i18n segment (UL-450).
const withNextIntl = createNextIntlPlugin('./src/shared/i18n/request.ts');

// Source maps for GlitchTip (UL-177). The upload runs only in a build that has the auth token
// (the release image build in CI); every other build, local and CI checks included, skips it
// silently and emits no browser source maps at all. When the token is there, the SDK turns browser
// source maps on, uploads them with debug IDs and then deletes every .map under .next/static, so
// the image never serves them; the Dockerfile deletes any leftover as a second guard.
// The DSN is not read here: it is runtime config (see src/shared/lib/sentry).
const sentryAuthToken =
  process.env.SENTRY_AUTH_TOKEN === undefined || process.env.SENTRY_AUTH_TOKEN.trim() === ''
    ? undefined
    : process.env.SENTRY_AUTH_TOKEN.trim();
const uploadSourceMaps =
  sentryAuthToken !== undefined &&
  Boolean(process.env.SENTRY_URL && process.env.SENTRY_ORG && process.env.SENTRY_PROJECT);

export default withSentryConfig(withNextIntl(nextConfig), {
  sentryUrl: process.env.SENTRY_URL,
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: sentryAuthToken,
  sourcemaps: uploadSourceMaps
    ? { deleteSourcemapsAfterUpload: true, filesToDeleteAfterUpload: ['.next/static/**/*.map'] }
    : { disable: true },
  release: {
    // The image's version (release tag or sha-<commit>), the same value the server reports.
    name: process.env.APP_VERSION,
    create: uploadSourceMaps,
    finalize: uploadSourceMaps,
    // No .git in the image build context.
    setCommits: false,
    deploy: false,
  },
  // A GlitchTip outage must not fail the release build: warn and ship without source maps.
  errorHandler: (error) => {
    console.warn(`[sentry] source map upload failed: ${error.message}`);
  },
  // No tracing and no replay in this app: drop their code from the browser bundle.
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
    excludeTracing: true,
    excludeReplayIframe: true,
    excludeReplayShadowDom: true,
    excludeReplayWorker: true,
  },
  // Only error capture; no build-time instrumentation of server packages for spans.
  buildTimeInstrumentation: false,
  // Sentry's own build telemetry goes to sentry.io: off.
  telemetry: false,
  silent: !process.env.CI,
});
