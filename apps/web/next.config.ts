import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';

// The monorepo root: standalone tracing and Turbopack both need to see packages/ and the
// root node_modules, so the server lands at .next/standalone/apps/web/server.js.
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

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
  // Socket.IO uses /socket.io/ with a trailing slash; dev rewrites must see that exact path.
  skipTrailingSlashRedirect: process.env.NODE_ENV !== 'production',
  rewrites() {
    if (process.env.NODE_ENV === 'production') return [];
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

export default withNextIntl(nextConfig);
