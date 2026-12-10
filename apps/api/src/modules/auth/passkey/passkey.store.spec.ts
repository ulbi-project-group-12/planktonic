import { describe, expect, it } from 'vitest';
import { PasskeyChallengeStore } from './passkey.store.js';

function fakeRedis() {
  const values = new Map<string, { value: string; ttl: number }>();
  return {
    values,
    set(key: string, value: string, options: { PX: number }) {
      values.set(key, { value, ttl: options.PX });
      return Promise.resolve('OK');
    },
    getDel(key: string) {
      const entry = values.get(key);
      values.delete(key);
      return Promise.resolve(entry?.value ?? null);
    },
  };
}

const CHALLENGE = 'Q2hhbGxlbmdlLWZvci10ZXN0cy0zMi1ieXRlcy1sb25n';

describe('PasskeyChallengeStore', () => {
  it('keeps a registration challenge under the account, with its TTL, for one answer', async () => {
    const redis = fakeRedis();
    const store = new PasskeyChallengeStore(redis);
    await store.saveRegistration('user-1', CHALLENGE, 360_000);

    expect(redis.values.get('passkey:registration:user-1')).toEqual({
      value: CHALLENGE,
      ttl: 360_000,
    });
    expect(await store.takeRegistration('user-1')).toBe(CHALLENGE);
    expect(await store.takeRegistration('user-1')).toBeNull();
  });

  it('answers a sign-in challenge once, and never a key-shaped injection', async () => {
    const store = new PasskeyChallengeStore(fakeRedis());
    await store.saveSignIn(CHALLENGE, 360_000);

    expect(await store.takeSignIn(CHALLENGE)).toBe(true);
    expect(await store.takeSignIn(CHALLENGE)).toBe(false);
    expect(await store.takeSignIn('x:*')).toBe(false);
  });
});
