// @vitest-environment node
import type { NextConfig } from 'next';
import { afterEach, describe, expect, it, vi } from 'vitest';

async function configFor(env: Record<string, string>): Promise<NextConfig> {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const loaded = await import('./next.config');
  return loaded.default;
}

async function sources(config: NextConfig): Promise<string[]> {
  const rules = (await config.rewrites?.()) ?? [];
  return Array.isArray(rules) ? rules.map((rule) => `${rule.source} ${rule.destination}`) : [];
}

const PROXY = [
  '/api/:path* http://127.0.0.1:3101/api/:path*',
  '/socket\\.io/ http://127.0.0.1:3101/socket.io/',
  '/socket\\.io/:path+ http://127.0.0.1:3101/socket.io/:path+',
];

describe('the proxy to a local api', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Staging and production run one image, built with NODE_ENV=production and without the switch.
  it.each(['', 'false', '0', '1', 'TRUE', 'yes', ' true'])(
    'is off in a production build when the switch is "%s"',
    async (value) => {
      const config = await configFor({
        NODE_ENV: 'production',
        E2E_API_PROXY: value,
        API_PORT: '3101',
      });
      expect(await sources(config)).toEqual([]);
      expect(config.skipTrailingSlashRedirect).toBe(false);
    },
  );

  it('is on in the build the browser tests run', async () => {
    const config = await configFor({
      NODE_ENV: 'production',
      E2E_API_PROXY: 'true',
      API_PORT: '3101',
    });
    expect(await sources(config)).toEqual(PROXY);
    expect(config.skipTrailingSlashRedirect).toBe(true);
  });

  it('stays on under next dev without the switch', async () => {
    const config = await configFor({
      NODE_ENV: 'development',
      E2E_API_PROXY: '',
      API_PORT: '3101',
    });
    expect(await sources(config)).toEqual(PROXY);
    expect(config.skipTrailingSlashRedirect).toBe(true);
  });
});
