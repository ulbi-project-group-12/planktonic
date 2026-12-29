import { MutationObserver, onlineManager, QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { ApiError, apiFetch, RequestTimeoutError, SessionRefreshError } from './http-client';
import { createQueryClient, shouldRetryQuery } from './query-client';

afterEach(() => vi.restoreAllMocks());

it('does not retry a client error', () => {
  for (const status of [400, 404, 408, 429, 499]) {
    expect(shouldRetryQuery(0, new ApiError(status, undefined))).toBe(false);
  }
});

it('retries server and network errors and a missing answer twice', () => {
  for (const error of [
    new ApiError(500, undefined),
    new TypeError('Failed to fetch'),
    new RequestTimeoutError(),
  ]) {
    expect(shouldRetryQuery(0, error)).toBe(true);
    expect(shouldRetryQuery(1, error)).toBe(true);
    expect(shouldRetryQuery(2, error)).toBe(false);
  }
});

it('does not retry failures that cannot go away', async () => {
  expect(shouldRetryQuery(0, new DOMException('Aborted', 'AbortError'))).toBe(false);
  expect(shouldRetryQuery(0, new SyntaxError('Unexpected token'))).toBe(false);
  // Waits for the new token instead of a timer (`refresh-outage.test.ts`).
  expect(shouldRetryQuery(0, new SessionRefreshError())).toBe(false);
  // A URL the client refuses is a bug in the caller, not a network failure.
  const refused: unknown = await apiFetch('https://example.com/api/health').catch(
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(Error);
  expect(shouldRetryQuery(0, refused)).toBe(false);
});

/** Runs one query on a real client and counts how often TanStack Query calls its function. */
async function attempts(error: unknown, options?: { retry: false }): Promise<number> {
  const queryFn = vi.fn(() => Promise.reject(error as Error));
  const client = createQueryClient(options);
  const observer = new QueryObserver(client, { queryKey: ['probe'], queryFn, retryDelay: 0 });
  const unsubscribe = observer.subscribe(() => undefined);
  await vi.waitFor(() => {
    expect(observer.getCurrentResult().isError).toBe(true);
  });
  unsubscribe();
  client.clear();
  return queryFn.mock.calls.length;
}

it('makes three attempts for a 503 and one for a 404 on a real client', async () => {
  await expect(attempts(new ApiError(503, undefined))).resolves.toBe(3);
  await expect(attempts(new ApiError(404, undefined))).resolves.toBe(1);
});

it('makes one attempt when retries are switched off for tests and stories', async () => {
  await expect(attempts(new ApiError(503, undefined), { retry: false })).resolves.toBe(1);
  expect(createQueryClient({ retry: false }).getDefaultOptions().queries?.retry).toBe(false);
});

it('never retries mutations', () => {
  expect(createQueryClient().getDefaultOptions().mutations?.retry).toBe(false);
});

it('fails a mutation at once without a network, and sends nothing when it is back (UL-843)', async () => {
  const client = createQueryClient();
  client.mount();
  onlineManager.setOnline(false);
  onTestFinished(() => {
    onlineManager.setOnline(true);
    client.unmount();
  });
  const mutationFn = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
  const mutation = new MutationObserver(client, { mutationFn });
  mutation.mutate().catch(() => undefined);
  await vi.waitFor(() => {
    expect(mutation.getCurrentResult()).toMatchObject({ status: 'error', isPaused: false });
  });

  onlineManager.setOnline(true);
  await client.resumePausedMutations();
  expect(mutationFn).toHaveBeenCalledOnce();
});

it('still holds a read back until the network is there', async () => {
  const client = createQueryClient();
  client.mount();
  onlineManager.setOnline(false);
  onTestFinished(() => {
    onlineManager.setOnline(true);
    client.unmount();
  });
  const queryFn = vi.fn(() => Promise.resolve('read'));
  const observer = new QueryObserver(client, { queryKey: ['probe'], queryFn });
  onTestFinished(observer.subscribe(() => undefined));
  expect(observer.getCurrentResult().fetchStatus).toBe('paused');
  expect(queryFn).not.toHaveBeenCalled();

  onlineManager.setOnline(true);
  await vi.waitFor(() => {
    expect(observer.getCurrentResult().data).toBe('read');
  });
});
