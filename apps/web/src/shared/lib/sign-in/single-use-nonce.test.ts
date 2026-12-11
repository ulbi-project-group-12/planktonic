import { describe, expect, it, vi } from 'vitest';
import { createSingleUseNonceCache } from './single-use-nonce';

function cache(maxAgeMs = 1000) {
  let issued = 0;
  const fetchNonce = vi.fn(() => {
    issued += 1;
    return Promise.resolve({ nonce: `nonce-${String(issued)}` });
  });
  return { nonces: createSingleUseNonceCache(fetchNonce, maxAgeMs), fetchNonce };
}

describe('createSingleUseNonceCache', () => {
  it('shares one request between callers that ask at the same time', async () => {
    const { nonces, fetchNonce } = cache();
    const [a, b] = await Promise.all([nonces.get(), nonces.get()]);
    expect(a.nonce).toBe('nonce-1');
    expect(b.nonce).toBe('nonce-1');
    expect(fetchNonce).toHaveBeenCalledTimes(1);
  });

  it('replaces a nonce at its maximum age and after it is spent', async () => {
    const { nonces } = cache(1000);
    let now = 0;
    const clock = () => now;

    expect((await nonces.get(clock)).nonce).toBe('nonce-1');
    now = 999;
    expect((await nonces.get(clock)).nonce).toBe('nonce-1');
    now = 1000;
    expect((await nonces.get(clock)).nonce).toBe('nonce-2');

    nonces.spend('nonce-2');
    expect((await nonces.get(clock)).nonce).toBe('nonce-3');
    // Spending a nonce that is no longer the cached one changes nothing.
    nonces.spend('nonce-1');
    expect((await nonces.get(clock)).nonce).toBe('nonce-3');
  });

  it('asks again after a failed request', async () => {
    const fetchNonce = vi
      .fn<() => Promise<{ nonce: string }>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ nonce: 'ok' });
    const nonces = createSingleUseNonceCache(fetchNonce);

    await expect(nonces.get()).rejects.toThrow('offline');
    expect((await nonces.get()).nonce).toBe('ok');
  });
});
