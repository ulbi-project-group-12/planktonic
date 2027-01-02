import { describe, expect, it, vi } from 'vitest';
import { GithubOAuthStore, type GithubOAuthStateData } from './github.store.js';

function fakeRedis() {
  const entries = new Map<string, string>();
  const set = vi.fn((key: string, value: string) => {
    entries.set(key, value);
    return Promise.resolve('OK');
  });
  const getDel = vi.fn((key: string) => {
    const value = entries.get(key);
    entries.delete(key);
    return Promise.resolve(value ?? null);
  });
  return { entries, set, getDel };
}

const stateData: GithubOAuthStateData = {
  verifier: 'the-verifier',
  nonce: 'the-nonce',
  next: '/invite/abc',
  mode: 'login',
  userId: null,
  locale: 'ru',
};

const nativeLinkSnapshot = { linkId: null, tombstoneCreatedAt: null };

describe('GithubOAuthStore', () => {
  it('returns the saved state once', async () => {
    const redis = fakeRedis();
    const store = new GithubOAuthStore(redis);

    await store.saveState('the-state', stateData, 600_000);

    expect(redis.set).toHaveBeenCalledWith(
      'oauth:github:state:the-state',
      JSON.stringify(stateData),
      { PX: 600_000 },
    );
    await expect(store.takeState('the-state')).resolves.toEqual(stateData);
    // Single use: a second take of the same state (double-click, two tabs) finds nothing.
    await expect(store.takeState('the-state')).resolves.toBeNull();
  });

  it('keeps a consent, whatever its versions, and reads a state saved without one (UL-759)', async () => {
    const store = new GithubOAuthStore(fakeRedis());
    // A version only the newer release knows: the older replica still finishes the flow.
    const consent = { privacyPolicyVersion: 'newer-policy', termsVersion: 'newer-terms' };
    await store.saveState('web', { ...stateData, consent }, 1000);
    await store.saveNativeState('app', { challenge: 'c', locale: 'en', consent }, 1000);
    await store.saveAppleAndroidState('apple', { codeChallenge: 'c', consent }, 1000);

    expect(await store.takeState('web')).toEqual({ ...stateData, consent });
    expect((await store.takeNativeState('app'))?.consent).toEqual(consent);
    expect((await store.takeAppleAndroidState('apple'))?.consent).toEqual(consent);

    await store.saveState('old', stateData, 1000);
    expect(await store.takeState('old')).toEqual(stateData);
  });

  it('reads an unknown state as absent', async () => {
    const store = new GithubOAuthStore(fakeRedis());
    await expect(store.takeState('no-such-state')).resolves.toBeNull();
  });

  it('keeps states, native states, sign-in tickets and link tickets in separate namespaces', async () => {
    const redis = fakeRedis();
    const store = new GithubOAuthStore(redis);

    await store.saveState('same', stateData, 1000);
    await store.saveNativeState('same', { challenge: 'sign-in-challenge', locale: 'en' }, 1000);
    await store.saveNativeLinkState(
      'same',
      { challenge: 'link-challenge', userId: 'u1', snapshot: nativeLinkSnapshot },
      1000,
    );
    const binding = { state: 'the-state', nonce: 'the-nonce' };
    await store.saveSigninTicket(
      'same',
      { userId: 'u1', providerAccountId: '42', linkId: 'link-1', next: null, ...binding },
      1000,
    );
    await store.saveLinkTicket(
      'same',
      { userId: 'u1', providerAccountId: '42', login: 'octocat', email: null, ...binding },
      1000,
    );

    await expect(store.takeSigninTicket('same')).resolves.toEqual({
      userId: 'u1',
      providerAccountId: '42',
      linkId: 'link-1',
      next: null,
      ...binding,
    });
    await expect(store.takeLinkTicket('same')).resolves.toEqual({
      userId: 'u1',
      providerAccountId: '42',
      login: 'octocat',
      email: null,
      ...binding,
    });
    await expect(store.takeNativeLinkState('same')).resolves.toEqual({
      challenge: 'link-challenge',
      userId: 'u1',
      snapshot: nativeLinkSnapshot,
    });
    await expect(store.takeNativeState('same')).resolves.toEqual({
      challenge: 'sign-in-challenge',
      locale: 'en',
    });
    await expect(store.takeState('same')).resolves.toEqual(stateData);
  });

  it('returns the saved native link state once', async () => {
    const redis = fakeRedis();
    const store = new GithubOAuthStore(redis);
    const data = { challenge: 'link-challenge', userId: 'u1', snapshot: nativeLinkSnapshot };

    await store.saveNativeLinkState('link-state', data, 600_000);

    expect(redis.set).toHaveBeenCalledWith(
      'oauth:github:native-link-state:link-state',
      JSON.stringify(data),
      { PX: 600_000 },
    );
    await expect(store.takeNativeLinkState('link-state')).resolves.toEqual(data);
    await expect(store.takeNativeLinkState('link-state')).resolves.toBeNull();
  });

  it('reads a corrupted payload as absent instead of throwing', async () => {
    const redis = fakeRedis();
    redis.entries.set('oauth:github:state:bad', 'not json');
    redis.entries.set(
      'oauth:github:signin-ticket:wrong-shape',
      JSON.stringify({ unexpected: true }),
    );
    const store = new GithubOAuthStore(redis);

    await expect(store.takeState('bad')).resolves.toBeNull();
    await expect(store.takeSigninTicket('wrong-shape')).resolves.toBeNull();
  });

  it('reads a null ticket payload as absent', async () => {
    const redis = fakeRedis();
    redis.entries.set('oauth:github:signin-ticket:nullish', 'null');
    const store = new GithubOAuthStore(redis);

    await expect(store.takeSigninTicket('nullish')).resolves.toBeNull();
  });
});
