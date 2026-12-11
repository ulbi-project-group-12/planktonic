import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import {
  GOOGLE_NONCE_MAX_AGE_MS,
  getGoogleNonce,
  resetGoogleNonceCache,
  spendGoogleNonce,
} from './google-nonce';

let issued = 0;

beforeEach(() => {
  resetGoogleNonceCache();
  issued = 0;
  server.use(
    http.post('*/api/auth/google/nonce', () => {
      issued += 1;
      return HttpResponse.json({ nonce: `nonce-${String(issued)}`, webClientId: 'web' });
    }),
  );
});

describe('getGoogleNonce', () => {
  it('shares one request between callers that ask at the same time', async () => {
    const [a, b] = await Promise.all([getGoogleNonce(), getGoogleNonce()]);

    expect(a.nonce).toBe('nonce-1');
    expect(b.nonce).toBe('nonce-1');
    expect(issued).toBe(1);
  });

  it('reuses a fresh nonce and replaces one close to the api’s expiry', async () => {
    let now = 1_000;
    const clock = () => now;

    expect((await getGoogleNonce(clock)).nonce).toBe('nonce-1');
    now += GOOGLE_NONCE_MAX_AGE_MS - 1;
    expect((await getGoogleNonce(clock)).nonce).toBe('nonce-1');
    now += 1;
    expect((await getGoogleNonce(clock)).nonce).toBe('nonce-2');
  });

  it('never hands out a nonce that went with an attempt', async () => {
    const first = await getGoogleNonce();
    spendGoogleNonce(first.nonce);

    expect((await getGoogleNonce()).nonce).toBe('nonce-2');
  });

  it('asks again after a failed request', async () => {
    server.use(
      http.post('*/api/auth/google/nonce', () => HttpResponse.json({}, { status: 500 }), {
        once: true,
      }),
    );

    await expect(getGoogleNonce()).rejects.toBeDefined();
    expect((await getGoogleNonce()).nonce).toBe('nonce-1');
  });
});
