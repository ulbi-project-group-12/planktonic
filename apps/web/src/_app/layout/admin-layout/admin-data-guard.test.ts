import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, createQueryClient } from '@/shared/api';
import { useAdminDataGuard } from './admin-data-guard';

const LIST = ['/api/admin/users'];
const notFound = (code?: string) =>
  new ApiError(404, code === undefined ? undefined : { code, message: 'Not Found' });
/** What the api's platform gate answers, like a path no controller serves. */
const roleGone = () => notFound('resource.not_found');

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
  // Every 404 code an admin route can send besides the gate's own.
  it.each([
    'admin.user_not_found',
    'admin.workspace_not_found',
    'settings.unknown_key',
    'impersonation.not_found',
    undefined,
  ])('takes nothing for a 404 with the code %s', async (code) => {
    const { queryClient, read } = setup();

    await read('/api/admin/users/gone', notFound(code));

    expect(queryClient.getQueryData(LIST)).toEqual(['anna@example.com']);
  });

  it('takes nothing for a 404 outside the admin area', async () => {
    const { queryClient, read } = setup();

    await read('/api/workspaces/gone', roleGone());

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

    await read('/api/admin/stats', roleGone());

    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(queryClient.getQueryData(LIST)).toBeUndefined();
    observed.mockRestore();
  });

  it.each([
    ['on screen', 1],
    ['left behind', 0],
  ])('never shows a first read %s that answers after the refusal', async (_name, observers) => {
    const { queryClient, read } = setup();
    let answer: (rows: string[]) => void = () => undefined;
    const key = ['/api/admin/workspaces'];
    const slow = queryClient
      .query({ queryKey: key, queryFn: () => new Promise<string[]>((done) => (answer = done)) })
      .catch(() => undefined);
    const pending = queryClient.getQueryCache().find({ queryKey: key })!;
    vi.spyOn(pending, 'getObserversCount').mockReturnValue(observers);

    await read('/api/admin/stats', roleGone());
    answer(['late@example.com']);
    await slow;

    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(pending.state.data).toBeUndefined();
  });
});
