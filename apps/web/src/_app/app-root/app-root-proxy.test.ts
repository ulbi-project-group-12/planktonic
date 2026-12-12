import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appRootProxy } from './app-root-proxy';

function open(host: string) {
  return appRootProxy(
    new NextRequest('http://127.0.0.1:3000/', {
      headers: { host, 'x-forwarded-proto': 'https' },
    }),
  );
}

function stubHosts(appHost: string, landingHost: string) {
  vi.stubEnv('APP_HOST', appHost);
  vi.stubEnv('LANDING_HOST', landingHost);
}

describe('appRootProxy', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['production, next to the landing host', 'app.example.com', 'example.com'],
    ['staging, without a landing host', 'staging.example.com', ''],
  ])('opens the app on the app host: %s', (_name, appHost, landingHost) => {
    stubHosts(appHost, landingHost);

    const response = open(appHost);

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(`https://${appHost}/workspaces`);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it.each([
    ['the landing host', 'example.com'],
    ['the container health check', '127.0.0.1:3000'],
  ])('keeps the landing for %s', (_name, host) => {
    stubHosts('app.example.com', 'example.com');
    expect(open(host).headers.get('location')).toBeNull();
  });

  it('keeps the landing when one host serves both', () => {
    stubHosts('example.com', 'example.com');
    expect(open('example.com').headers.get('location')).toBeNull();
  });

  it('keeps the landing when APP_HOST is not set (development, e2e)', () => {
    stubHosts('', '');
    expect(open('localhost:3000').headers.get('location')).toBeNull();
  });
});
