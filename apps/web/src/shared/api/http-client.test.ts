import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import {
  authLogin,
  authTwoFactorDisable,
  authTwoFactorRecoveryCodes,
  authTwoFactorSetupConfirm,
  getAuthRegisterMutationOptions,
  type useAuthRegister,
  type useHealthReady,
} from './generated/api';
import { server } from '@/shared/api-mocks-node';
import type { AuthRegisterBody } from './generated/models';
import { refreshAccessToken, sessionStore, signIn, signOut } from './session';
import {
  ApiError,
  apiFetch,
  NetworkError,
  REQUEST_TIMEOUT_MS,
  RequestTimeoutError,
  setAccessTokenProvider,
  setRefreshHandler,
} from './http-client';
import { createQueryClient } from './query-client';

afterEach(() => {
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle' });
  setAccessTokenProvider(undefined);
  setRefreshHandler(undefined);
  vi.restoreAllMocks();
});

it('passes a relative URL, caller headers, signal and the provided bearer token to fetch', async () => {
  const fetcher = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementationOnce(() => Promise.resolve(Response.json({ status: 'ok' })));
  const { signal } = new AbortController();
  setAccessTokenProvider(() => 'demo-token');

  try {
    await expect(
      apiFetch('/api/health', { headers: { Accept: 'application/json' }, signal }),
    ).resolves.toEqual({ status: 'ok' });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/health', {
      headers: new Headers({ Accept: 'application/json', Authorization: 'Bearer demo-token' }),
      signal: expect.any(AbortSignal) as AbortSignal,
      credentials: 'same-origin',
    });
  } finally {
    setAccessTokenProvider(undefined);
    fetcher.mockRestore();
  }
});
it('uses serverOrigin for relative /api/ URLs on server', async () => {
  const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: 1 }));
  await apiFetch('/api/health', { serverOrigin: 'http://api:3001' });
  expect(f.mock.calls[0]?.[0]).toBe('http://api:3001/api/health');
  expect(f.mock.calls[0]?.[1]).not.toHaveProperty('serverOrigin');
});

it('names the interface language in Accept-Language and keeps a caller-supplied one', async () => {
  const fetcher = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(() => Promise.resolve(Response.json({ status: 'ok' })));
  document.documentElement.lang = 'ru';

  try {
    await apiFetch('/api/health');
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('Accept-Language')).toBe('ru');

    await apiFetch('/api/health', { headers: { 'accept-language': 'en' } });
    expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('Accept-Language')).toBe('en');

    // A page whose language is not one of ours (none set yet) sends none.
    document.documentElement.lang = 'de';
    await apiFetch('/api/health');
    expect(new Headers(fetcher.mock.calls[2]?.[1]?.headers).has('Accept-Language')).toBe(false);
  } finally {
    document.documentElement.lang = '';
    fetcher.mockRestore();
  }
});

it('sends no Authorization header without a token and keeps a caller-supplied one', async () => {
  const fetcher = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(() => Promise.resolve(Response.json({ status: 'ok' })));

  try {
    setAccessTokenProvider(() => undefined);
    await apiFetch('/api/health');
    expect(fetcher).toHaveBeenLastCalledWith('/api/health', {
      headers: new Headers(),
      signal: expect.any(AbortSignal) as AbortSignal,
      credentials: 'same-origin',
    });

    setAccessTokenProvider(() => 'demo-token');
    await apiFetch('/api/health', { headers: { Authorization: 'Bearer caller' } });
    expect(fetcher).toHaveBeenLastCalledWith('/api/health', {
      headers: new Headers({ Authorization: 'Bearer caller' }),
      signal: expect.any(AbortSignal) as AbortSignal,
      credentials: 'same-origin',
    });
  } finally {
    setAccessTokenProvider(undefined);
    fetcher.mockRestore();
  }
});

it('preserves status and field issues in a JSON HTTP error', async () => {
  const body = { issues: [{ path: 'body', message: 'Invalid message' }] };
  const fetcher = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(body, { status: 400 }));

  try {
    const request = apiFetch('/api/channels/example/messages');
    await expect(request).rejects.toBeInstanceOf(ApiError);
    await expect(request).rejects.toMatchObject({ status: 400, body });
  } finally {
    fetcher.mockRestore();
  }
});

it('preserves non-JSON upstream errors', async () => {
  const fetcher = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('Bad gateway', { status: 502 }));

  try {
    await expect(apiFetch('/api/health')).rejects.toMatchObject({
      status: 502,
      body: 'Bad gateway',
    });
  } finally {
    fetcher.mockRestore();
  }
});

describe('refresh on 401', () => {
  const credentials = { email: 'demo@example.com', password: 'demo-password' };

  function tokenForUser(userId: string): string {
    const payload = btoa(JSON.stringify({ sub: userId }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    return `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${payload}.signature`;
  }

  it('runs one refresh for five parallel 401 requests and retries them with the new token', async () => {
    let refreshCount = 0;
    const attempts = new Map<string, number>();
    const retryAuthorizations: (string | null)[] = [];

    server.use(
      http.get('/api/resource/:id', ({ params, request }) => {
        const id = params.id as string;
        const attempt = (attempts.get(id) ?? 0) + 1;
        attempts.set(id, attempt);
        if (attempt === 1) {
          return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
        }
        retryAuthorizations.push(request.headers.get('authorization'));
        return HttpResponse.json({ ok: Number(id) });
      }),
      http.post('/api/auth/refresh', () => {
        refreshCount += 1;
        setAccessTokenProvider(() => 'new-token');
        return HttpResponse.json({ accessToken: 'new-token' });
      }),
    );

    setAccessTokenProvider(() => sessionStore.getState().accessToken);
    sessionStore.setState({ accessToken: 'old-token', restoreStatus: 'done' });
    setRefreshHandler(refreshAccessToken);

    const requests = Array.from({ length: 5 }, (_, i) => apiFetch(`/api/resource/${String(i)}`));
    const results = await Promise.all(requests);

    expect(results).toEqual([{ ok: 0 }, { ok: 1 }, { ok: 2 }, { ok: 3 }, { ok: 4 }]);
    expect(refreshCount).toBe(1);
    expect(retryAuthorizations).toHaveLength(5);
    expect(retryAuthorizations.every((h) => h === 'Bearer new-token')).toBe(true);
  });

  it('retries a late 401 with the already refreshed token without refreshing again', async () => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(promise)
      .mockResolvedValueOnce(Response.json({ accessToken: 'new-token' }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    sessionStore.setState({ accessToken: 'old-token' });
    setAccessTokenProvider(() => sessionStore.getState().accessToken);
    setRefreshHandler(refreshAccessToken);

    const request = apiFetch('/api/resource');
    await expect(refreshAccessToken()).resolves.toBe('refreshed');
    resolve(new Response(null, { status: 401 }));

    await expect(request).resolves.toEqual({ ok: true });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      '/api/resource',
      '/api/auth/refresh',
      '/api/resource',
    ]);
    expect(new Headers(fetcher.mock.calls[2]?.[1]?.headers).get('Authorization')).toBe(
      'Bearer new-token',
    );
  });

  it('retries with a refreshed JWT for the same user', async () => {
    const oldToken = tokenForUser('user-1');
    const newToken = tokenForUser('user-1');
    let currentToken = oldToken;
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    setAccessTokenProvider(() => currentToken);
    setRefreshHandler(() => {
      currentToken = newToken;
      return Promise.resolve('refreshed' as const);
    });

    await expect(apiFetch('/api/resource')).resolves.toEqual({ ok: true });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('Authorization')).toBe(
      `Bearer ${newToken}`,
    );
  });

  it('does not retry with a refreshed JWT for another user', async () => {
    let currentToken = tokenForUser('user-1');
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    setAccessTokenProvider(() => currentToken);
    setRefreshHandler(() => {
      currentToken = tokenForUser('user-2');
      return Promise.resolve('refreshed' as const);
    });

    await expect(apiFetch('/api/resource')).rejects.toMatchObject({ status: 401 });

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('clears the session when refresh is rejected', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch');
    fetcher
      .mockResolvedValueOnce(Response.json({ message: 'Unauthorized' }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ message: 'Unauthorized' }, { status: 401 }));

    let rejected: string | undefined;
    setAccessTokenProvider(
      () => 'old-token',
      (token) => {
        rejected = token;
      },
    );
    setRefreshHandler(refreshAccessToken);

    await expect(apiFetch('/api/resource')).rejects.toMatchObject({ status: 401 });

    expect(rejected).toBe('old-token');
  });

  it('keeps the refreshed session if the retried request still returns 401', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ accessToken: 'old-token' }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ accessToken: 'new-token' }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));

    await signIn(credentials);

    await expect(apiFetch('/api/resource')).rejects.toMatchObject({ status: 401 });
    expect(sessionStore.getState().accessToken).toBe('new-token');
  });

  it.each(['sign-in', 'sign-out'])('rejects a late 401 after %s', async (change) => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ accessToken: 'same-token' }))
      .mockReturnValueOnce(promise)
      .mockResolvedValueOnce(Response.json({ accessToken: 'same-token' }));

    await signIn(credentials);
    const request = apiFetch('/api/resource');
    if (change === 'sign-in') await signIn(credentials);
    else await signOut();
    resolve(new Response(null, { status: 401 }));

    await expect(request).rejects.toMatchObject({ status: 401 });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(sessionStore.getState().accessToken).toBe(
      change === 'sign-in' ? 'same-token' : undefined,
    );
  });

  it('keeps the new session when an older request was waiting for refresh', async () => {
    const refreshStarted = Promise.withResolvers<undefined>();
    const refresh = Promise.withResolvers<Response>();
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ accessToken: 'same-token' }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockImplementationOnce(() => {
        refreshStarted.resolve(undefined);
        return refresh.promise;
      })
      .mockResolvedValueOnce(Response.json({ accessToken: 'same-token' }));

    await signIn(credentials);
    const request = apiFetch('/api/resource');
    await refreshStarted.promise;
    const signingIn = signIn(credentials);
    expect(fetcher).toHaveBeenCalledTimes(3);
    refresh.resolve(Response.json({ accessToken: 'stale-token' }));
    await signingIn;

    await expect(request).rejects.toMatchObject({ status: 401 });
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(sessionStore.getState().accessToken).toBe('same-token');
  });

  it('does not refresh requests sent without a token', async () => {
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ message: 'Unauthorized' }, { status: 401 }));
    setRefreshHandler(vi.fn().mockResolvedValue('refreshed'));

    await expect(apiFetch('/api/resource')).rejects.toMatchObject({ status: 401 });

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not refresh the refresh request itself', async () => {
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ message: 'Unauthorized' }, { status: 401 }));
    setAccessTokenProvider(() => 'old-token');
    setRefreshHandler(vi.fn().mockResolvedValue('refreshed'));

    await expect(apiFetch('/api/auth/refresh', { method: 'POST' })).rejects.toMatchObject({
      status: 401,
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not refresh a rejected login', async () => {
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ message: 'Invalid credentials' }, { status: 401 }));
    const refresh = vi.fn().mockResolvedValue('refreshed');
    setAccessTokenProvider(() => 'old-token');
    setRefreshHandler(refresh);

    await expect(
      authLogin({ email: 'ada@example.com', password: 'wrong-password' }),
    ).rejects.toMatchObject({ status: 401 });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    '/api/auth/login/two-factor',
    '/api/auth/email-link/verify',
    '/api/auth/github/complete',
    '/api/auth/login/passkey',
    '/api/auth/google',
    '/api/auth/apple',
  ])('does not refresh a rejected sign-in at %s', async (url) => {
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ code: 'auth.two_factor_invalid' }, { status: 401 }));
    const refresh = vi.fn().mockResolvedValue('refreshed');
    setAccessTokenProvider(() => 'old-token');
    setRefreshHandler(refresh);

    await expect(apiFetch(url, { method: 'POST', body: '{}' })).rejects.toMatchObject({
      status: 401,
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  // The api answers a wrong password or code under a valid access token with 403, so one wrong
  // attempt is one request and spends one unit of the attempt budget, not two.
  it.each([
    ['confirm', 'auth.two_factor_invalid', () => authTwoFactorSetupConfirm({ code: '000000' })],
    [
      'disable',
      'auth.invalid_credentials',
      () => authTwoFactorDisable({ password: 'wrong-password', code: '000000' }),
    ],
    [
      'recovery-codes',
      'auth.two_factor_invalid',
      () => authTwoFactorRecoveryCodes({ password: 'correct-password', code: '000000' }),
    ],
  ])('sends a wrong factor at two-factor/%s once, without refresh', async (_, code, send) => {
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json(
          { statusCode: 403, code, message: 'Wrong', error: 'Forbidden' },
          { status: 403 },
        ),
      );
    const refresh = vi.fn().mockResolvedValue('refreshed');
    setAccessTokenProvider(() => 'current-token');
    setRefreshHandler(refresh);

    await expect(send()).rejects.toMatchObject({ status: 403, body: { code } });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('generated registration mutation', () => {
  const data: AuthRegisterBody = {
    name: 'Ada',
    email: 'ada@example.com',
    password: 'test-password',
    confirmPassword: 'test-password',
  };

  function mutation(request?: Parameters<typeof apiFetch>[1]) {
    const { mutationFn } = getAuthRegisterMutationOptions({ request });
    if (!mutationFn) throw new Error('Expected a generated mutation function');
    return mutationFn({ data }, { client: createQueryClient(), meta: undefined });
  }

  afterEach(() => vi.restoreAllMocks());

  it('keeps hook errors unknown until the caller narrows them', () => {
    expectTypeOf<ReturnType<typeof useAuthRegister>['error']>().toBeUnknown();
    expectTypeOf<ReturnType<typeof useHealthReady>['error']>().toBeUnknown();
  });

  it('rejects with ApiError and preserves the HTTP status and body', async () => {
    const body = { statusCode: 400, message: 'Invalid registration', issues: [] };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(body, { status: 400 }));

    const pending = mutation();
    await expect(pending).rejects.toBeInstanceOf(ApiError);
    await expect(pending).rejects.toMatchObject({ status: 400, body });
  });

  it.each([
    ['an AbortError', new DOMException('The operation was aborted', 'AbortError')],
    ['a custom abort reason', 'cancelled by caller'],
  ])('preserves %s', async (_, error) => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(error);

    await expect(mutation()).rejects.toBe(error);
  });

  it('tells a network failure by its class, in any wording of a browser', async () => {
    const error = new TypeError('Load failed');
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(error);

    const pending = mutation();
    await expect(pending).rejects.toBeInstanceOf(NetworkError);
    // Queries retry a `TypeError`.
    await expect(pending).rejects.toBeInstanceOf(TypeError);
    await expect(pending).rejects.toMatchObject({ message: 'Load failed', cause: error });
  });

  it.each([
    ['before the answer', false],
    ['during the body', true],
  ])('keeps the reason of a caller that leaves %s, a TypeError too', async (_, hasAnswered) => {
    const reason = new TypeError('Closed');
    const caller = new AbortController();
    const leave = (): Promise<never> => {
      caller.abort(reason);
      return Promise.reject(reason);
    };
    const response = new Response('{}');
    vi.spyOn(response, 'text').mockImplementation(leave);
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      hasAnswered ? Promise.resolve(response) : leave(),
    );

    await expect(apiFetch('/api/things', { signal: caller.signal })).rejects.toBe(reason);
  });

  const headerCases: { name: string; headers: HeadersInit; contentType: string }[] = [
    {
      name: 'Headers',
      headers: new Headers({ 'content-type': 'application/json', 'x-request-id': 'caller' }),
      contentType: 'application/json',
    },
    {
      name: 'record',
      headers: { 'cOnTeNt-TyPe': 'application/json; charset=utf-8', 'X-Request-Id': 'caller' },
      contentType: 'application/json; charset=utf-8',
    },
    {
      name: 'entries',
      headers: [
        ['content-type', 'application/json; charset=utf-8'],
        ['x-request-id', 'caller'],
      ],
      contentType: 'application/json; charset=utf-8',
    },
  ];

  it.each(headerCases)('keeps one Content-Type with $name', async ({ headers, contentType }) => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ id: '1' }));

    await mutation({ headers });

    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/auth/register', {
      method: 'POST',
      headers: new Headers({ 'content-type': contentType, 'x-request-id': 'caller' }),
      body: JSON.stringify(data),
      signal: expect.any(AbortSignal) as AbortSignal,
      credentials: 'same-origin',
    });
  });
});

describe('time limit (UL-827)', () => {
  /** A fetch that never answers and ends only with its signal, like the browser's. */
  const hang = (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => {
        reject(signal?.reason as Error);
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort);
    });

  /** What a request ended with so far, without waiting for it. */
  function watch(request: Promise<unknown>) {
    const outcome: { value?: unknown } = {};
    request.then(
      (value) => (outcome.value = value),
      (error: unknown) => (outcome.value = error),
    );
    return outcome;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ends a request without an answer, and not a moment before the limit', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(hang);
    const outcome = watch(apiFetch('/api/health'));

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    expect(outcome).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.value).toBeInstanceOf(RequestTimeoutError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('covers a body that stops half-way, whatever the browser rejects it with', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'));
          });
        },
      });
      return Promise.resolve(new Response(body));
    });
    const outcome = watch(apiFetch('/api/health'));

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(outcome.value).toBeInstanceOf(RequestTimeoutError);
  });

  /** An answer whose headers came and whose body never does; an abort ends it. */
  const stuckBody = (status: number) => (_url: unknown, init?: RequestInit) => {
    const body = new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener('abort', () => {
          controller.error(init.signal?.reason);
        });
      },
    });
    return Promise.resolve(new Response(body, { status }));
  };

  it.each([403, 404, 409, 503])(
    'keeps the status %i of a refusal whose body does not come in time',
    async (status) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(stuckBody(status));
      const outcome = watch(apiFetch('/api/health'));

      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      expect(outcome.value).toBeInstanceOf(ApiError);
      expect(outcome.value).toMatchObject({ status });
    },
  );

  it('does not read a sign-in refusal without its body, which may ask for the second factor', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(stuckBody(401));
    const outcome = watch(apiFetch('/api/auth/login', { method: 'POST' }));

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(outcome.value).toBeInstanceOf(RequestTimeoutError);
  });

  it.each([
    ['a 404', 404, 1],
    ['a 401 after a refresh', 401, 2],
  ])("keeps the caller's abort while the body of %s is read", async (_case, status, calls) => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(stuckBody(status));
    if (calls === 2) fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
    setAccessTokenProvider(() => 'demo-token');
    setRefreshHandler(() => Promise.resolve('refreshed'));
    const reason = new DOMException('Closed', 'AbortError');
    const caller = new AbortController();
    const outcome = watch(apiFetch('/api/health', { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(calls);
    expect(outcome).toEqual({});

    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.value).toBe(reason);
  });

  it('gives a slower endpoint the limit it asks for and does not pass it to fetch', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(hang);
    const outcome = watch(apiFetch('/api/health', { timeoutMs: 60_000 }));

    await vi.advanceTimersByTimeAsync(59_999);
    expect(outcome).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.value).toBeInstanceOf(RequestTimeoutError);
    expect(fetcher.mock.calls[0]?.[1]).not.toHaveProperty('timeoutMs');
  });

  it("keeps the caller's abort and its reason, before and during the request", async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(hang);
    const reason = new DOMException('Closed', 'AbortError');
    const caller = new AbortController();
    const during = watch(apiFetch('/api/health', { signal: caller.signal }));
    caller.abort(reason);
    const before = watch(apiFetch('/api/health', { signal: caller.signal }));

    await vi.advanceTimersByTimeAsync(0);
    expect(during.value).toBe(reason);
    expect(before.value).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer and no listener behind an answered request', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ status: 'ok' }));
    const { signal } = new AbortController();
    const remove = vi.spyOn(signal, 'removeEventListener');

    await apiFetch('/api/health', { signal });

    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledOnce();
  });

  it('does not count the wait for a token refresh', async () => {
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockImplementationOnce((url, init) =>
        Promise.race([
          hang(url, init),
          new Promise<Response>((resolve) => {
            setTimeout(() => {
              resolve(Response.json({ status: 'ok' }));
            }, 1000);
          }),
        ]),
      );
    setAccessTokenProvider(() => 'demo-token');
    setRefreshHandler(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve('refreshed');
          }, REQUEST_TIMEOUT_MS + 1);
        }),
    );
    const outcome = watch(apiFetch('/api/health'));

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1001);
    expect(outcome.value).toEqual({ status: 'ok' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('waits for a slow refresh, whose old cookie the api would not take again', async () => {
    const refreshes = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (url === '/api/auth/refresh') {
        refreshes();
        return Promise.race([
          hang(url, init),
          new Promise<Response>((resolve) => {
            setTimeout(() => {
              resolve(Response.json({ accessToken: 'new-token' }));
            }, 30_000);
          }),
        ]);
      }
      const isNew = new Headers(init?.headers).get('Authorization') === 'Bearer new-token';
      return Promise.resolve(
        isNew ? Response.json({ status: 'ok' }) : new Response(null, { status: 401 }),
      );
    });
    sessionStore.setState({ accessToken: 'demo-token', restoreStatus: 'done' });
    setAccessTokenProvider(() => sessionStore.getState().accessToken);
    setRefreshHandler(refreshAccessToken);
    const first = watch(apiFetch('/api/health'));
    await vi.advanceTimersByTimeAsync(20_000);
    const second = watch(apiFetch('/api/health'));
    const refresh = watch(refreshAccessToken());

    await vi.advanceTimersByTimeAsync(10_000);
    expect(refresh.value).toBe('refreshed');
    expect([first.value, second.value]).toEqual([{ status: 'ok' }, { status: 'ok' }]);
    expect(refreshes).toHaveBeenCalledOnce();
  });

  it('ends a refresh on a dead connection and keeps the session', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(hang);
    sessionStore.setState({ accessToken: 'demo-token', restoreStatus: 'done' });
    const outcome = watch(refreshAccessToken());

    await vi.advanceTimersByTimeAsync(120_000);
    expect(outcome.value).toBe('unavailable');
    expect(sessionStore.getState().accessToken).toBe('demo-token');
  });
});
