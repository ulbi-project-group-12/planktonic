import * as Sentry from '@sentry/nextjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sentryTunnelRoute } from './sentry-tunnel-route';

const OUR_DSN = 'https://ourkey@errors.example.com/3';

function envelope(dsn: string): Request {
  const header = JSON.stringify({ event_id: '0'.repeat(32), dsn });
  const item = JSON.stringify({ type: 'event' });
  const body = `${header}\n${item}\n{"message":"boom"}\n`;
  return new Request('https://app.example.com/monitoring', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-sentry-envelope',
      'content-length': String(body.length),
    },
    body,
  });
}

describe('sentryTunnelRoute', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await Sentry.close();
  });

  it('forwards nothing while the SDK is off (no DSN)', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const response = await sentryTunnelRoute(envelope(OUR_DSN));
    expect(response.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is no open relay: an envelope for another DSN is refused', async () => {
    Sentry.init({ dsn: OUR_DSN, defaultIntegrations: false });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const response = await sentryTunnelRoute(envelope('https://other@evil.example.com/9'));
    expect(response.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('forwards an envelope for our own DSN to GlitchTip', async () => {
    Sentry.init({ dsn: OUR_DSN, defaultIntegrations: false });
    const fetchSpy = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(new Response('{}', { status: 200 })),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const response = await sentryTunnelRoute(envelope(OUR_DSN));
    expect(response.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[0]).toMatch(
      /^https:\/\/errors\.example\.com\/api\/3\/envelope\/\?/,
    );
  });
});
