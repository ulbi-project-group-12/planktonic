import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { forgetPushSubscription, resetPushSavesForTests } from './push-binding';
import { setAccessTokenProvider, setRefreshHandler } from './http-client';
import {
  clearSignedOutFlag,
  ensurePushBinding,
  ensureSessionHandlers,
  resetPushBindingForTests,
  sessionStore,
  signIn,
  signOut,
} from './session';

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/browser-one';
const KEYS = { p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) };

interface Call {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
}

let calls: Call[];
let events: string[];
let unsubscribe: ReturnType<typeof vi.fn>;

/** A browser that already holds a push subscription, with the given notification permission. */
function stubBrowser(permission: NotificationPermission) {
  unsubscribe = vi.fn(() => {
    events.push('browser unsubscribe');
    return Promise.resolve(true);
  });
  const subscription = {
    endpoint: ENDPOINT,
    toJSON: () => ({ endpoint: ENDPOINT, keys: KEYS }),
    unsubscribe,
  };
  vi.stubGlobal('Notification', { permission });
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      getRegistration: () =>
        Promise.resolve({ pushManager: { getSubscription: () => Promise.resolve(subscription) } }),
    },
  });
}

function stubApi() {
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      authorization: headers.get('Authorization'),
      body,
    });
    events.push(`${init?.method ?? 'GET'} ${url}`);
    if (url === '/api/auth/login')
      return Promise.resolve(Response.json({ accessToken: 'token-b' }));
    if (url === '/api/auth/me') {
      return Promise.resolve(
        Response.json({ id: 'user-b', name: 'Bea', email: 'bea@example.com' }),
      );
    }
    if (url === '/api/auth/logout') return Promise.resolve(Response.json({ ok: true }));
    return Promise.resolve(new Response(null, { status: 204 }));
  });
}

/** An access token as the api issues it, unsigned: `n` tells the tokens of one session apart. */
const token = (sid: string, n: number) =>
  `header.${btoa(JSON.stringify({ sub: 'user-a', sid, n }))}.signature`;

const pushCalls = () => calls.filter((call) => call.url.startsWith('/api/push/'));

beforeEach(() => {
  calls = [];
  events = [];
  ensureSessionHandlers();
});

afterEach(() => {
  resetPushBindingForTests();
  resetPushSavesForTests();
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle', signedOut: false });
  setAccessTokenProvider(undefined);
  setRefreshHandler(undefined);
  clearSignedOutFlag();
  Reflect.deleteProperty(navigator, 'serviceWorker');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('rebinds the subscription to B after A’s session expired silently and B signed in', async () => {
  stubBrowser('granted');
  stubApi();
  // A is signed in when the app loads: the existing subscription is sent for A.
  sessionStore.setState({ accessToken: 'token-a' });
  ensurePushBinding();
  await vi.waitFor(() => {
    expect(pushCalls()).toHaveLength(1);
  });

  // A's session ends without a sign-out (the refresh token expired), then B signs in.
  sessionStore.setState({ accessToken: undefined });
  await expect(
    signIn({ email: 'bea@example.com', password: 'example-passphrase' }),
  ).resolves.toEqual({ kind: 'signed_in' });

  await vi.waitFor(() => {
    expect(pushCalls()).toHaveLength(2);
  });
  expect(pushCalls()).toEqual([
    {
      url: '/api/push/subscriptions',
      method: 'PUT',
      authorization: 'Bearer token-a',
      body: { endpoint: ENDPOINT, keys: KEYS },
    },
    {
      url: '/api/push/subscriptions',
      method: 'PUT',
      authorization: 'Bearer token-b',
      body: { endpoint: ENDPOINT, keys: KEYS },
    },
  ]);
  expect(unsubscribe).not.toHaveBeenCalled();
});

it('does not resend on a token refresh of the same session', async () => {
  stubBrowser('granted');
  stubApi();
  sessionStore.setState({ accessToken: 'token-a' });
  ensurePushBinding();
  await vi.waitFor(() => {
    expect(pushCalls()).toHaveLength(1);
  });
  sessionStore.setState({ accessToken: 'token-a-refreshed' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(pushCalls()).toHaveLength(1);
});

it('sends the subscription again when a tab that holds a token gets another session', async () => {
  stubBrowser('granted');
  stubApi();
  sessionStore.setState({ accessToken: token('session-1', 1) });
  ensurePushBinding();
  await vi.waitFor(() => {
    expect(pushCalls()).toHaveLength(1);
  });
  // A refresh of the same session keeps the binding.
  sessionStore.setState({ accessToken: token('session-1', 2) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(pushCalls()).toHaveLength(1);

  // The same user signed in again, here or in a neighbour tab whose cookie this tab refreshed with.
  sessionStore.setState({ accessToken: token('session-2', 1) });
  await vi.waitFor(() => {
    expect(pushCalls()).toHaveLength(2);
  });
  expect(pushCalls()[1]?.authorization).toBe(`Bearer ${token('session-2', 1)}`);
});

/** Holds the answers to the saves until `release`; everything else is answered by `stubApi`. */
function holdSaves() {
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  const held: (() => void)[] = [];
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const response = await answer(input, init);
    if (init?.method === 'PUT') await new Promise<void>((resolve) => held.push(resolve));
    return response;
  });
  return { release: () => held.shift()?.() };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

it('saves for the last session at once, and again after an earlier save that was slow', async () => {
  stubBrowser('granted');
  stubApi();
  const saves = holdSaves();
  sessionStore.setState({ accessToken: token('session-1', 1) });
  ensurePushBinding();
  await vi.waitFor(() => {
    expect(pushCalls()).toHaveLength(1);
  });

  // Both come from a refresh after a sign-in in a neighbour tab: the generation stays the same.
  sessionStore.setState({ accessToken: token('session-2', 1) });
  sessionStore.setState({ accessToken: token('session-3', 1) });
  const sentFor = () => pushCalls().map(({ authorization }) => authorization);
  const [first, last] = [`Bearer ${token('session-1', 1)}`, `Bearer ${token('session-3', 1)}`];
  // Not after the first one's answer: until this save the browser may get the old account's push.
  await vi.waitFor(() => {
    expect(sentFor()).toEqual([first, last]);
  });

  // The first may have reached the api last, so the browser is bound once more.
  saves.release();
  saves.release();
  await vi.waitFor(() => {
    expect(sentFor()).toEqual([first, last, last]);
  });
  saves.release();
  await settle();
  expect(pushCalls()).toHaveLength(3);
});

it('still saves for the session that stays after another sign-in was refused', async () => {
  stubBrowser('granted');
  stubApi();
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation((input, init) =>
    input === '/api/auth/login'
      ? Promise.resolve(Response.json({ statusCode: 401 }, { status: 401 }))
      : answer(input, init),
  );
  const { getRegistration } = navigator.serviceWorker;
  let read: () => void = () => undefined;
  const reading = new Promise<void>((resolve) => {
    read = resolve;
  });
  navigator.serviceWorker.getRegistration = () => reading.then(() => getRegistration());
  sessionStore.setState({ accessToken: token('session-1', 1) });
  ensurePushBinding();

  await expect(signIn({ email: 'bea@example.com', password: 'wrong' })).rejects.toThrow();
  read();
  await vi.waitFor(() => {
    expect(pushCalls().map(({ authorization }) => authorization)).toEqual([
      `Bearer ${token('session-1', 1)}`,
    ]);
  });
});

it('does not send a save that waited past the sign-out', async () => {
  stubBrowser('granted');
  stubApi();
  const saves = holdSaves();
  sessionStore.setState({ accessToken: token('session-1', 1) });
  ensurePushBinding();
  await vi.waitFor(() => {
    expect(pushCalls()).toHaveLength(1);
  });
  sessionStore.setState({ accessToken: token('session-2', 1) });

  // The api forgets the browser first; the waiting save would bind it again.
  const signedOut = signOut();
  saves.release();
  await signedOut;
  await settle();
  expect(pushCalls().map(({ method }) => method)).toEqual(['PUT', 'POST']);
});

it('goes on after a save that failed', async () => {
  stubBrowser('granted');
  stubApi();
  vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
  sessionStore.setState({ accessToken: token('session-1', 1) });
  ensurePushBinding();
  await vi.waitFor(() => {
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });
  sessionStore.setState({ accessToken: token('session-2', 1) });
  await vi.waitFor(() => {
    expect(pushCalls().at(-1)?.authorization).toBe(`Bearer ${token('session-2', 1)}`);
  });
});

it('sends nothing without the notification permission', async () => {
  stubBrowser('default');
  stubApi();
  ensurePushBinding();
  sessionStore.setState({ accessToken: 'token-a' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(pushCalls()).toEqual([]);
});

it('on sign-out deletes the subscription on the server first, then in the browser', async () => {
  stubBrowser('granted');
  stubApi();
  sessionStore.setState({ accessToken: 'token-a' });

  await signOut();

  expect(pushCalls()).toEqual([
    {
      url: '/api/push/unsubscribe',
      method: 'POST',
      authorization: 'Bearer token-a',
      body: { endpoint: ENDPOINT },
    },
  ]);
  expect(events).toEqual([
    'POST /api/push/unsubscribe',
    'browser unsubscribe',
    'POST /api/auth/logout',
  ]);
  expect(sessionStore.getState().accessToken).toBeUndefined();
});

it('still signs out when the push service or the api does not answer', async () => {
  stubBrowser('granted');
  vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === '/api/auth/logout') return Promise.resolve(Response.json({ ok: true }));
    return Promise.reject(new TypeError('Failed to fetch'));
  });
  sessionStore.setState({ accessToken: 'token-a' });

  await signOut();

  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(sessionStore.getState()).toMatchObject({ accessToken: undefined, signedOut: true });
});

it.each(['default', 'denied', undefined] as const)(
  'on sign-out does not ask the push service when the permission is %s',
  async (permission) => {
    stubBrowser('granted');
    stubApi();
    if (permission) vi.stubGlobal('Notification', { permission });
    else vi.stubGlobal('Notification', undefined);
    const getSubscription = vi.fn(() => Promise.resolve(null));
    const getRegistration = vi.fn(() => Promise.resolve({ pushManager: { getSubscription } }));
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistration },
    });
    sessionStore.setState({ accessToken: 'token-a' });

    expect(forgetPushSubscription()).toBeUndefined();
    await signOut();

    expect(getRegistration).not.toHaveBeenCalled();
    expect(getSubscription).not.toHaveBeenCalled();
    expect(events).toEqual(['POST /api/auth/logout']);
  },
);

it.each(['default', 'denied', 'granted'] as const)(
  'does not send a waiting save after a sign-out with the permission %s',
  async (permission) => {
    stubBrowser('granted');
    stubApi();
    const saves = holdSaves();
    sessionStore.setState({ accessToken: token('session-1', 1) });
    ensurePushBinding();
    await vi.waitFor(() => {
      expect(pushCalls()).toHaveLength(1);
    });
    // Sent at once, and once more after the slow one: that second one waits.
    sessionStore.setState({ accessToken: token('session-2', 1) });
    await vi.waitFor(() => {
      expect(pushCalls()).toHaveLength(2);
    });

    vi.stubGlobal('Notification', { permission });
    const forgotten = forgetPushSubscription();
    // Allowed again before the waiting save runs: only the sign-out keeps it back.
    vi.stubGlobal('Notification', { permission: 'granted' });
    saves.release();
    saves.release();
    await forgotten;
    await settle();

    expect(pushCalls().filter(({ method }) => method === 'PUT')).toHaveLength(2);
  },
);
