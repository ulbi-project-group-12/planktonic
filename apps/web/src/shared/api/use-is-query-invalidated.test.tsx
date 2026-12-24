import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from './query-client';
import { useIsQueryInvalidated } from './use-is-query-invalidated';

const KEY = ['/api/list', { q: 'a' }];

function setup() {
  const queryClient = createQueryClient({ retry: false });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  // A new array each time, as the generated key helpers return.
  const { result } = renderHook(() => useIsQueryInvalidated([...KEY]), { wrapper });
  return { queryClient, result };
}

describe('useIsQueryInvalidated', () => {
  it('holds from the invalidation through a failed read until one succeeds', async () => {
    const { queryClient, result } = setup();
    expect(result.current).toBe(false);
    act(() => {
      queryClient.setQueryData(KEY, []);
    });
    expect(result.current).toBe(false);

    await act(() => queryClient.invalidateQueries({ queryKey: KEY }));
    await waitFor(() => {
      expect(result.current).toBe(true);
    });

    const read = (queryFn: () => Promise<unknown>) =>
      act(() => queryClient.query({ queryKey: KEY, queryFn }).catch(() => undefined));
    await read(() => Promise.reject(new Error('offline')));
    expect(result.current).toBe(true);

    await read(() => Promise.resolve([]));
    await waitFor(() => {
      expect(result.current).toBe(false);
    });
  });

  it('keeps nothing of the query after the cache is cleared for the next account', async () => {
    const { queryClient, result } = setup();
    queryClient.setQueryData(KEY, []);
    await act(() => queryClient.invalidateQueries({ queryKey: KEY }));
    await waitFor(() => {
      expect(result.current).toBe(true);
    });

    act(() => {
      queryClient.clear();
    });

    await waitFor(() => {
      expect(result.current).toBe(false);
    });
  });
});
