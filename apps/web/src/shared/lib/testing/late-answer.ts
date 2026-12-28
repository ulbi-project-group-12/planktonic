import type { QueryClient } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { onTestFinished, vi } from 'vitest';
import {
  clearSignedOutFlag,
  ensureSessionHandlers,
  sessionStore,
  setAccessTokenProvider,
  setRefreshHandler,
  SIGNED_OUT_FLAG_KEY,
  signIn,
} from '../../api';
import { COOKIE_USER_KEY } from '../../api/session';

/** Test-only: this tab is signed in, as one of its pages is. Undone when the test ends. */
export function startTestSession(): void {
  clearSignedOutFlag();
  localStorage.removeItem(COOKIE_USER_KEY);
  sessionStore.setState({ accessToken: 'first-token', restoreStatus: 'done', signedOut: false });
  ensureSessionHandlers();
  onTestFinished(() => {
    sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle', signedOut: false });
    setAccessTokenProvider(undefined);
    setRefreshHandler(undefined);
    clearSignedOutFlag();
  });
}

/**
 * Test-only: the token of `startTestSession` has run out and the refresh answers 503, until
 * `end()`. Give `handlers` to MSW: they answer 401 to the old token and let the rest through.
 */
export function testRefreshOutage() {
  let over = false;
  const handlers = [
    http.post('*/api/auth/refresh', () =>
      over
        ? HttpResponse.json({ accessToken: 'second-token' })
        : new HttpResponse(null, { status: 503 }),
    ),
    http.all('*/api/*', ({ request }) =>
      request.headers.get('authorization') === 'Bearer first-token'
        ? new HttpResponse(null, { status: 401 })
        : undefined,
    ),
  ];
  const end = async () => {
    over = true;
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => {
      if (sessionStore.getState().accessToken !== 'second-token') throw new Error('No new token');
    });
  };
  return { handlers, end };
}

/**
 * Test-only: the sign-out button is pressed in another tab, and this tab drops its cache as the
 * session gate does. With `nextUserSignsIn` somebody else then signs in here.
 */
export async function leaveFromAnotherTab({
  queryClient,
  nextUserSignsIn = false,
}: { queryClient?: QueryClient; nextUserSignsIn?: boolean } = {}): Promise<void> {
  const marker = crypto.randomUUID();
  localStorage.setItem(SIGNED_OUT_FLAG_KEY, marker);
  window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_FLAG_KEY, newValue: marker }));
  queryClient?.clear();
  if (nextUserSignsIn) await signIn({ email: 'bob@example.com', password: 'password-123' });
}

/**
 * Test-only: an api answer held back until `answer()`. Use `handler` as the MSW resolver;
 * `asked` resolves once the request has arrived.
 */
export function holdAnswer(respond: () => Response) {
  let answer: () => void = () => undefined;
  let arrive: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const asked = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const handler = async () => {
    arrive();
    await released;
    return respond();
  };
  return { asked, answer, handler };
}

/**
 * Test-only: keeps every `cancelQueries` of the client waiting until `release()`, so a mutation
 * stays in its `onMutate`, between the click and the request.
 */
export function holdCancelQueries(queryClient: QueryClient) {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cancel = vi.spyOn(queryClient, 'cancelQueries').mockReturnValue(released);
  return { cancel, release };
}
