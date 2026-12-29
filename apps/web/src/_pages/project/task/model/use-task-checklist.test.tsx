import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { taskKeys } from '@/entities/task';
import { createQueryClient } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdCancelQueries, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { useTaskChecklist } from './use-task-checklist';

it('does not send a deletion, or show it, when the session ends before the request', async () => {
  startTestSession();
  const sent = vi.fn(() => new HttpResponse(null, { status: 204 }));
  server.use(http.delete('*/api/workspaces/team/projects/WEB/tasks/WEB-1/checklist/one', sent));
  const queryClient = createQueryClient({ retry: false });
  const { result } = renderHook(
    () => useTaskChecklist({ workspaceSlug: 'team', projectKey: 'WEB', taskKey: 'WEB-1' }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    },
  );
  const settled = vi.fn();
  queryClient.getMutationCache().subscribe(({ mutation }) => {
    if (mutation?.state.status === 'error') settled(mutation.state.error);
  });
  const held = holdCancelQueries(queryClient);
  const item = { id: 'one', text: 'One', done: false, position: 'a' };
  act(() => {
    result.current.remove(item);
  });
  await waitFor(() => {
    expect(held.cancel).toHaveBeenCalled();
  });

  await leaveFromAnotherTab({ queryClient, nextUserSignsIn: true });
  const theirs = { checklist: [item] };
  queryClient.setQueryData(taskKeys.detail('team', 'WEB', 'WEB-1'), theirs);
  held.release();
  await waitFor(() => {
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }));
  });

  expect(sent).not.toHaveBeenCalled();
  expect(queryClient.getQueryData(taskKeys.detail('team', 'WEB', 'WEB-1'))).toEqual(theirs);
  expect(result.current.failure).toBeNull();
});

it("does not put a stored item on the next person's card when the session ends after the answer (UL-592)", async () => {
  startTestSession();
  const item = { id: 'one', text: 'One', done: false, position: 'a' };
  const answer = Promise.withResolvers<undefined>();
  const asked = vi.fn();
  server.use(
    http.post('*/api/workspaces/team/projects/WEB/tasks/WEB-1/checklist', async () => {
      asked();
      await answer.promise;
      return HttpResponse.json(item, { status: 201 });
    }),
  );
  const queryClient = createQueryClient({ retry: false });
  const { result } = renderHook(
    () => useTaskChecklist({ workspaceSlug: 'team', projectKey: 'WEB', taskKey: 'WEB-1' }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    },
  );
  act(() => {
    result.current.add('One');
  });
  await waitFor(() => {
    expect(asked).toHaveBeenCalled();
  });
  const mutation = queryClient.getMutationCache().getAll()[0]!;
  const held = holdCancelQueries(queryClient);
  answer.resolve(undefined);
  await waitFor(() => {
    expect(held.cancel).toHaveBeenCalled();
  });

  await leaveFromAnotherTab({ queryClient, nextUserSignsIn: true });
  const theirs = { checklist: [] };
  queryClient.setQueryData(taskKeys.detail('team', 'WEB', 'WEB-1'), theirs);
  held.release();
  await waitFor(() => {
    expect(mutation.state.status).toBe('success');
  });
  expect(queryClient.getQueryData(taskKeys.detail('team', 'WEB', 'WEB-1'))).toEqual(theirs);
});
