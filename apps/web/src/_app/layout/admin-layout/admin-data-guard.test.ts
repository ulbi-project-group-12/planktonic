import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, createQueryClient } from '@/shared/api';
import { useAdminDataGuard } from './admin-data-guard';

const LIST = ['/api/admin/users'];
const notFound = (code?: string) =>
  new ApiError(404, code === undefined ? undefined : { code, message: 'Not Found' });

function setup() {
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(LIST, ['anna@example.com']);
  renderHook(() => {
    useAdminDataGuard(queryClient, () => false, vi.fn());
  });
  const read = (key: string, error: Error) =>
    queryClient
      .query({ queryKey: [key], queryFn: () => Promise.reject(error) })
      .catch(() => undefined);
  return { queryClient, read };
}

describe('useAdminDataGuard', () => {
  it.each(['admin.user_not_found', 'admin.workspace_not_found'])(
    'takes nothing for a record that is not there: %s',
    async (code) => {
      const { queryClient, read } = setup();

      await read('/api/admin/users/gone', notFound(code));

      expect(queryClient.getQueryData(LIST)).toEqual(['anna@example.com']);
    },
  );

  it('takes nothing for a 404 outside the admin area', async () => {
    const { queryClient, read } = setup();

    await read('/api/workspaces/gone', notFound());

    expect(queryClient.getQueryData(LIST)).toEqual(['anna@example.com']);
  });

  it('keeps the data out when a read that was on its way is cancelled by the refusal', async () => {
    const { queryClient, read } = setup();
    // On screen, so that it is not simply removed, and being read again.
    const list = queryClient.getQueryCache().find({ queryKey: LIST })!;
    const observed = vi.spyOn(list, 'getObserversCount').mockReturnValue(1);
    void queryClient
      .query({ queryKey: LIST, queryFn: () => new Promise(() => undefined), staleTime: 0 })
      .catch(() => undefined);

    await read('/api/admin/stats', notFound());

    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(queryClient.getQueryData(LIST)).toBeUndefined();
    observed.mockRestore();
  });
});
