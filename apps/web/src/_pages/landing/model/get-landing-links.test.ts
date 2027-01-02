import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRegistrationMode } from '@/shared/config';
import { getLandingLinks } from './get-landing-links';
import { SAME_HOST_LINKS } from './links';

const request = vi.hoisted(() => ({ host: '' }));

vi.mock('next/headers', () => ({
  headers: () => Promise.resolve(new Headers({ host: request.host, 'x-forwarded-proto': 'https' })),
}));

vi.mock('@/shared/config', async (original) => ({
  ...(await original<object>()),
  getRegistrationMode: vi.fn(),
}));
const mode = vi.mocked(getRegistrationMode);

function stubHosts(appHost: string, landingHost: string) {
  vi.stubEnv('APP_HOST', appHost);
  vi.stubEnv('LANDING_HOST', landingHost);
}

describe('getLandingLinks', () => {
  beforeEach(() => {
    request.host = 'example.com';
    mode.mockReset().mockResolvedValue('open');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('leads from the landing host to the app host', async () => {
    stubHosts('app.example.com', 'example.com');

    expect(await getLandingLinks()).toEqual({
      login: 'https://app.example.com/workspaces',
      register: 'https://app.example.com/register',
      privacy: 'https://app.example.com/privacy',
      external: true,
    });
  });

  it('offers no registration while it is closed (UL-962)', async () => {
    mode.mockResolvedValue('closed');
    expect(await getLandingLinks()).toEqual({ ...SAME_HOST_LINKS, register: null });
  });

  it.each([undefined, 'invite_only'] as const)('offers it when the mode is %s', async (value) => {
    mode.mockResolvedValue(value);
    expect(await getLandingLinks()).toEqual(SAME_HOST_LINKS);
  });

  it('does not wait for an api that hangs', async () => {
    vi.useFakeTimers();
    mode.mockReturnValue(new Promise(() => {}));
    const links = getLandingLinks();
    await vi.advanceTimersByTimeAsync(500);
    expect(await links).toEqual(SAME_HOST_LINKS);
    vi.useRealTimers();
  });

  it.each([
    ['the hosts are not set (development, e2e)', 'localhost:3000', '', ''],
    ['one host serves both', 'example.com', 'example.com', 'example.com'],
    ['there is no landing host', 'staging.example.com', 'staging.example.com', ''],
    ['the request came to another host', '127.0.0.1:3000', 'app.example.com', 'example.com'],
  ])('stays on the same host when %s', async (_name, host, appHost, landingHost) => {
    request.host = host;
    stubHosts(appHost, landingHost);

    expect(await getLandingLinks()).toEqual(SAME_HOST_LINKS);
  });
});
