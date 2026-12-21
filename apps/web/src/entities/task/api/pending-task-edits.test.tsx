import { type ReactNode, useEffect } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskResponse } from '@app/contracts';
import { createQueryClient, sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  addPendingEdit,
  clearPendingTaskEdits,
  lastServerTask,
  removePendingEdit,
  withPendingEdits,
} from './pending-task-edits';
import { taskKeys, useTask } from './tasks';

const SLUG = 'pending-edits';
const KEY = 'WEB';
const detailKey = taskKeys.detail(SLUG, KEY, 'WEB-3');

const task: TaskResponse = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876fc1',
  key: 'WEB-3',
  number: 3,
  title: 'Ship it',
  description: '',
  status: 'TODO',
  column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876fa1', name: 'To do', category: 'TODO' },
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876fc2', name: 'Ann' },
  assignee: null,
  version: 4,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'MEDIUM',
  dueAt: null,
  sourceMessage: null,
};

/** A client with a save of the card in flight, as far as `withPendingEdits` can tell. */
function savingClient() {
  const queryClient = createQueryClient({ retry: false });
  vi.spyOn(queryClient, 'isMutating').mockReturnValue(1);
  const token = {};
  addPendingEdit(queryClient, detailKey, task, token, (current) => ({ ...current, title: 'Mine' }));
  return { queryClient, token };
}

describe('pending task edits (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('keeps the newest server task only, a later read of an older one does not move it back', () => {
    const { queryClient } = savingClient();

    expect(withPendingEdits(queryClient, detailKey, { ...task, version: 6 }).title).toBe('Mine');
    withPendingEdits(queryClient, detailKey, { ...task, title: 'Old', version: 5 });

    expect(lastServerTask(queryClient, detailKey)).toMatchObject({ title: 'Ship it', version: 6 });
  });

  it('puts two edits of one field over a server task in the order they were made', () => {
    const { queryClient } = savingClient();
    addPendingEdit(queryClient, detailKey, task, {}, (current) => ({
      ...current,
      title: 'Second',
    }));

    expect(withPendingEdits(queryClient, detailKey, { ...task, version: 5 }).title).toBe('Second');
  });

  it('keeps no server task of a card nobody is saving', () => {
    const queryClient = createQueryClient({ retry: false });
    vi.spyOn(queryClient, 'isMutating').mockReturnValue(1);

    expect(withPendingEdits(queryClient, detailKey, task)).toBe(task);
    expect(lastServerTask(queryClient, detailKey)).toBeUndefined();
  });

  it('drops the server task once the last save of the card answered', () => {
    const { queryClient, token } = savingClient();
    withPendingEdits(queryClient, detailKey, { ...task, version: 5 });

    removePendingEdit(queryClient, detailKey, token);

    expect(lastServerTask(queryClient, detailKey)).toBeUndefined();
  });

  it('drops the edits and the server task when the session ends', () => {
    const { queryClient } = savingClient();
    withPendingEdits(queryClient, detailKey, { ...task, version: 5 });

    clearPendingTaskEdits(queryClient);

    expect(lastServerTask(queryClient, detailKey)).toBeUndefined();
    expect(withPendingEdits(queryClient, detailKey, task).title).toBe('Ship it');
  });

  it('drops the server task when the card query is removed (a revoked project)', () => {
    const { queryClient } = savingClient();
    queryClient.setQueryData(detailKey, task);
    withPendingEdits(queryClient, detailKey, { ...task, version: 5 });

    queryClient.removeQueries({ queryKey: detailKey });

    expect(lastServerTask(queryClient, detailKey)).toBeUndefined();
  });

  it('drops the server task when a read of the card is refused', async () => {
    server.use(
      http.get(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-3`, () =>
        HttpResponse.json(
          { statusCode: 404, code: 'task.not_found', message: 'Not found' },
          { status: 404 },
        ),
      ),
    );
    const { queryClient } = savingClient();
    withPendingEdits(queryClient, detailKey, { ...task, version: 5 });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const card = renderHook(() => useTask(SLUG, KEY, 'WEB-3'), { wrapper });

    await waitFor(() => {
      expect(card.result.current.isError).toBe(true);
    });
    expect(lastServerTask(queryClient, detailKey)).toBeUndefined();
  });

  it('keeps a task loaded between the render of a refusal and its cleanup', async () => {
    server.use(
      http.get(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-3`, () =>
        HttpResponse.json({ message: 'Not found' }, { status: 404 }),
      ),
    );
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(detailKey, task);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const loaded = { ...task, version: 5 };
    const card = renderHook(
      () => {
        // Runs before the effect of `useTask` in the same commit.
        useEffect(() => {
          if (queryClient.getQueryState(detailKey)?.error) {
            queryClient.setQueryData(detailKey, loaded);
          }
        });
        return useTask(SLUG, KEY, 'WEB-3');
      },
      { wrapper },
    );

    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));

    await waitFor(() => {
      expect(card.result.current.data).toEqual(loaded);
    });
    expect(queryClient.getQueryData(detailKey)).toEqual(loaded);
  });
});
