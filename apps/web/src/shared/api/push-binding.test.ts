import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetPushSavesForTests } from './push-binding';
import { setAccessTokenProvider, setRefreshHandler } from './http-client';
import {
  clearSignedOutFlag,
  ensurePushBinding,
  ensureSessionHandlers,
  refreshAccessToken,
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
  vi.useRealTimers();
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

  // The api is asked to delete the row; the waiting save would bind it again.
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

/** A signed-in tab whose session start has sent the browser's subscription. */
async function startBound(accessToken = token('session-1', 1)) {
  sessionStore.setState({ accessToken, restoreStatus: 'done' });
  ensurePushBinding();
  await vi.waitFor(() => {
    expect(pushCalls()).toHaveLength(1);
  });
  calls.length = 0;
  events.length = 0;
}

/** Answers the logout with `answer`, everything else as `stubApi` does. */
function answerLogout(answer: (signal?: AbortSignal | null) => Promise<Response>) {
  const other = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const response = await other(input, init);
    return input === '/api/auth/logout' ? answer(init?.signal) : response;
  });
}

/** Holds `getSubscription` until `release`; `asked` counts the calls. */
function holdPushService() {
  const { getRegistration } = navigator.serviceWorker;
  const held = Promise.withResolvers<undefined>();
  const state = {
    asked: 0,
    tokenWhenAsked: '' as string | undefined,
    release: () => {
      held.resolve(undefined);
    },
  };
  navigator.serviceWorker.getRegistration = async () => {
    state.tokenWhenAsked = sessionStore.getState().accessToken;
    const registration = (await getRegistration())!;
    const getSubscription = () => {
      state.asked += 1;
      events.push('getSubscription');
      return held.promise.then(() => registration.pushManager.getSubscription());
    };
    return { pushManager: { getSubscription } } as unknown as ServiceWorkerRegistration;
  };
  return state;
}

/** Lets a clean-up that waits for nothing any more finish. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

const unsubscribeCalls = () => calls.filter(({ url }) => url === '/api/push/unsubscribe');
const signInAs = (email: string) => signIn({ email, password: 'example-passphrase' });

it('on sign-out sends the logout and the deletion at once, then drops the subscription in the browser', async () => {
  stubBrowser('granted');
  stubApi();
  await startBound();
  const push = holdPushService();
  push.release();

  const signedOut = signOut();
  await settle();
  await signedOut;
  await vi.waitFor(() => {
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  expect([...events].sort().slice(0, 2)).toEqual([
    'POST /api/auth/logout',
    'POST /api/push/unsubscribe',
  ]);
  expect(events.slice(2)).toEqual(['getSubscription', 'browser unsubscribe']);
  expect(unsubscribeCalls()).toEqual([
    {
      url: '/api/push/unsubscribe',
      method: 'POST',
      authorization: `Bearer ${token('session-1', 1)}`,
      body: { endpoint: ENDPOINT },
    },
  ]);
  // The local session was cleared before the browser was asked.
  expect(push.tokenWhenAsked).toBeUndefined();
  // Only the deletion outlives the tab: a late logout answer could clear a newer sign-in's cookie.
  const optionsOf = (url: string) =>
    vi.mocked(globalThis.fetch).mock.calls.find(([input]) => input === url)?.[1];
  expect(optionsOf('/api/push/unsubscribe')).toMatchObject({ keepalive: true });
  expect(optionsOf('/api/auth/logout')).toBeDefined();
  expect(optionsOf('/api/auth/logout')).not.toHaveProperty('keepalive');
});

it('signs out without waiting for a push service that never answers', async () => {
  stubBrowser('granted');
  stubApi();
  await startBound();
  const push = holdPushService();

  await signOut();

  expect(events).toContain('POST /api/auth/logout');
  expect(sessionStore.getState()).toMatchObject({ accessToken: undefined, signedOut: true });
  await pause();
  expect(push.asked).toBe(1);
  expect(unsubscribe).not.toHaveBeenCalled();

  // Nor does it hold up the saves of the next session.
  stubBrowser('granted');
  await signInAs('bea@example.com');
  await vi.waitFor(() => {
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', authorization: 'Bearer token-b' });
  });
});

it.each(['getRegistration', 'getSubscription'] as const)(
  'signs out when %s throws',
  async (method) => {
    stubBrowser('granted');
    stubApi();
    await startBound();
    const fail = () => {
      throw new DOMException('', 'IndexSizeError');
    };
    navigator.serviceWorker.getRegistration =
      method === 'getRegistration'
        ? fail
        : () =>
            Promise.resolve({
              pushManager: { getSubscription: fail },
            } as unknown as ServiceWorkerRegistration);

    await signOut();
    await pause();

    expect(events).toContain('POST /api/auth/logout');
    expect(sessionStore.getState()).toMatchObject({ accessToken: undefined, signedOut: true });
  },
);

it('does not ask the push service while the logout still waits for the session lock', async () => {
  stubBrowser('granted');
  stubApi();
  await startBound();
  const push = holdPushService();
  push.release();
  vi.useFakeTimers();
  const other = vi.mocked(globalThis.fetch).getMockImplementation()!;
  const refresh = Promise.withResolvers<Response>();
  vi.mocked(globalThis.fetch).mockImplementation((input, init) =>
    input === '/api/auth/refresh' ? refresh.promise : other(input, init),
  );
  const refreshing = refreshAccessToken();
  const signedOut = signOut();
  await vi.advanceTimersByTimeAsync(5_000);
  await signedOut;

  // Local state is cleared, and the row is deleted without the push service.
  expect(sessionStore.getState().accessToken).toBeUndefined();
  expect(events).toEqual(['POST /api/push/unsubscribe']);

  refresh.resolve(Response.json({ accessToken: 'late-token' }));
  await refreshing;
  await vi.advanceTimersByTimeAsync(10);
  expect(events).toEqual([
    'POST /api/push/unsubscribe',
    'POST /api/auth/logout',
    'getSubscription',
    'browser unsubscribe',
  ]);
});

it('drops the subscription 2 s after a logout that gets no answer', async () => {
  stubBrowser('granted');
  stubApi();
  await startBound();
  const push = holdPushService();
  push.release();
  vi.useFakeTimers();
  answerLogout(
    (signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('', 'AbortError'));
        });
      }),
  );

  const signedOut = signOut();
  await vi.advanceTimersByTimeAsync(1_900);
  expect(push.asked).toBe(0);
  await vi.advanceTimersByTimeAsync(200);
  expect(unsubscribe).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(3_000);
  await signedOut;
  expect(sessionStore.getState().accessToken).toBeUndefined();
});

it('still drops the subscription in the browser when the network is down', async () => {
  stubBrowser('granted');
  stubApi();
  await startBound();
  const fetcher = vi.mocked(globalThis.fetch);
  fetcher.mockClear().mockRejectedValue(new TypeError('Failed to fetch'));

  await signOut();

  await vi.waitFor(() => {
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
  expect(sessionStore.getState()).toMatchObject({ accessToken: undefined, signedOut: true });
  // The deletion of the same endpoint is not asked for twice.
  expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual([
    '/api/auth/logout',
    '/api/push/unsubscribe',
  ]);
});

it('still drops the subscription in the browser when the session lock is refused', async () => {
  stubBrowser('granted');
  stubApi();
  await startBound();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: () => Promise.reject(new DOMException('', 'InvalidStateError')) },
  });
  try {
    await signOut();
    await vi.waitFor(() => {
      expect(unsubscribe).toHaveBeenCalledOnce();
    });
    expect(sessionStore.getState().accessToken).toBeUndefined();
  } finally {
    Reflect.deleteProperty(navigator, 'locks');
  }
});

it('does not ask the push service once somebody has signed in while the logout was answered', async () => {
  stubBrowser('granted');
  stubApi();
  const answer = Promise.withResolvers<Response>();
  answerLogout(() => answer.promise);
  await startBound();
  const push = holdPushService();
  const signedOut = signOut();
  await settle();

  // In another tab: a finished sign-in there takes the shared marker away.
  clearSignedOutFlag();
  answer.resolve(Response.json({}));
  await signedOut;
  await pause();
  expect(push.asked).toBe(0);
});

it.each([
  ['asks the api to delete the row after a logout that failed', 503, 1],
  ['leaves the row to a logout that succeeded', 200, 0],
])('%s, when this tab has not sent the subscription', async (_name, status, count) => {
  stubBrowser('granted');
  stubApi();
  answerLogout(() => Promise.resolve(Response.json({}, { status })));
  sessionStore.setState({ accessToken: 'token-a', restoreStatus: 'done' });

  await signOut();
  await vi.waitFor(() => {
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  expect(unsubscribeCalls().map(({ authorization }) => authorization)).toEqual(
    Array.from({ length: count }, () => 'Bearer token-a'),
  );
});

it.each([
  ['here', () => signInAs('bea@example.com')],
  [
    'in another tab',
    () => {
      clearSignedOutFlag();
      return Promise.resolve();
    },
  ],
])(
  'keeps the subscription of whoever signed in %s while the clean-up ran',
  async (_name, enter) => {
    stubBrowser('granted');
    stubApi();
    answerLogout(() => Promise.resolve(Response.json({}, { status: 503 })));
    // Nothing sent from this tab: the row would be deleted only after the push service answers.
    sessionStore.setState({ accessToken: 'token-a', restoreStatus: 'done' });
    const push = holdPushService();
    await signOut();
    await vi.waitFor(() => {
      expect(push.asked).toBe(1);
    });

    await enter();
    push.release();
    await pause();

    expect(unsubscribe).not.toHaveBeenCalled();
    expect(unsubscribeCalls()).toEqual([]);
  },
);

it.each([
  ['drops the subscription after a sign-in that was refused', 401, 1],
  ['keeps it after a sign-in that was accepted', 200, 0],
])('without storage %s', async (_name, status, dropped) => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('', 'QuotaExceededError');
  });
  stubBrowser('granted');
  stubApi();
  sessionStore.setState({ accessToken: 'token-a', restoreStatus: 'done' });
  const push = holdPushService();
  await signOut();
  await vi.waitFor(() => {
    expect(push.asked).toBe(1);
  });
  if (status === 401) {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json({}, { status }));
    await expect(signInAs('bea@example.com')).rejects.toMatchObject({ status });
  } else {
    await signInAs('bea@example.com');
  }
  push.release();
  await pause();
  expect(unsubscribe).toHaveBeenCalledTimes(dropped);
});

it('binds the next session again after a deletion that was still on its way', async () => {
  stubBrowser('granted');
  stubApi();
  await startBound();
  const other = vi.mocked(globalThis.fetch).getMockImplementation()!;
  const deletion = Promise.withResolvers<Response>();
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const response = await other(input, init);
    return input === '/api/push/unsubscribe' ? deletion.promise : response;
  });
  const push = holdPushService();
  await signOut();
  // The clean-up asks the browser before anyone is back, and finds the next session afterwards.
  await vi.waitFor(() => {
    expect(push.asked).toBe(1);
  });
  await signInAs('ada@example.com');
  push.release();

  const saves = () => pushCalls().filter(({ method }) => method === 'PUT');
  await vi.waitFor(() => {
    expect(saves()).toHaveLength(1);
  });
  deletion.resolve(new Response(null, { status: 204 }));
  await vi.waitFor(() => {
    expect(saves()).toHaveLength(2);
  });
  expect(saves().map(({ authorization }) => authorization)).toEqual([
    'Bearer token-b',
    'Bearer token-b',
  ]);
  expect(unsubscribe).not.toHaveBeenCalled();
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

    await signOut();
    await pause();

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
    const push = holdPushService();
    const signedOut = signOut();
    // Allowed again before the waiting save runs: only the sign-out keeps it back.
    vi.stubGlobal('Notification', { permission: 'granted' });
    saves.release();
    saves.release();
    await signedOut;
    await pause();

    expect(pushCalls().filter(({ method }) => method === 'PUT')).toHaveLength(2);
    // The push service is asked by the clean-up only, not by the save that will not be sent.
    expect(push.asked).toBe(permission === 'granted' ? 1 : 0);
  },
);
