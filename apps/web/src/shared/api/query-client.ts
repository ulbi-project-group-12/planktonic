import { type Query, QueryCache, QueryClient } from '@tanstack/react-query';
import { ApiError, RequestTimeoutError, SessionRefreshError } from './http-client';
import { getSessionStamp, sessionStore } from './session';

/** Attempts after the first failure for errors worth retrying. */
const MAX_RETRIES = 2;

/**
 * Whether a failed query runs again (`failureCount` is 0 after the first failure). Only failures
 * that can go away by themselves get two more attempts: a 5xx answer, no answer in time, and the
 * `TypeError` fetch rejects with when the network fails. Everything else is final, because repeating it only
 * delays the error on screen: every 4xx (408 and 429 included: the screen offers the retry),
 * an aborted request, a response that is not JSON. A `SessionRefreshError` is not repeated on a
 * timer either: `readAfterRefresh` waits for the new token.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  const transient =
    error instanceof ApiError
      ? error.status >= 500
      : error instanceof TypeError || error instanceof RequestTimeoutError;
  return transient && failureCount < MAX_RETRIES;
}

/**
 * A read that failed because the session could not be refreshed runs again, once, when this session
 * gets its new token (UL-940). Until then it asks nothing, so an outage costs no requests per
 * query. A next page of a list that failed is asked alone; a list that failed while it was read
 * again starts from its first page.
 */
function readAfterRefresh(query: Query): void {
  const stamp = getSessionStamp();
  const { error } = query.state;
  const stop = sessionStore.subscribe(({ accessToken }, previous) => {
    if (accessToken === previous.accessToken) return;
    stop();
    // Signed out or in as somebody else meanwhile, or the page has written a value of its own.
    if (accessToken === undefined || stamp !== getSessionStamp()) return;
    if (query.state.error !== error || !query.isActive() || query.isDisabled()) return;
    query.fetch(undefined, { meta: query.state.fetchMeta ?? undefined }).catch(() => undefined);
  });
}

/**
 * The one way to create a QueryClient: the app, Storybook and tests share these defaults (ESLint
 * forbids `new QueryClient` elsewhere). The policy also applies to `fetchQuery` and
 * `prefetchQuery`. `retry: false` is for tests and stories, where an error state must show at once.
 */
export function createQueryClient({ retry = true }: { retry?: boolean } = {}): QueryClient {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (error instanceof SessionRefreshError) readAfterRefresh(query as Query);
      },
    }),
    defaultOptions: {
      queries: {
        retry: retry ? shouldRetryQuery : false,
        // Fresh data does not refetch when a new observer mounts. Without this, two components
        // subscribing to the same query (e.g. SessionGate and AppHeader for /api/auth/me) fire
        // two identical requests back-to-back.
        staleTime: 30 * 1000,
      },
      mutations: {
        // A repeated POST can create a duplicate; a screen that wants a retry asks for it.
        retry: false,
        // By default React Query holds a mutation back while the browser is offline and sends it
        // after the reconnect: its window can neither close nor say why, and the request goes out
        // behind the person's back (UL-843). This way it fails at once. A change that is better kept
        // waiting says `networkMode: 'online'` itself, with the reason.
        networkMode: 'always',
      },
    },
  });
}
