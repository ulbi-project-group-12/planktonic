import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { taskKeys } from '@/entities/task';
import { createQueryClient } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  holdCancelQueries,
  leaveFromAnotherTab,
  startTestSession,
} from '@/shared/lib/testing';
import { useTaskFiles } from './use-task-files';

describe('an attach that failed after the session ended', () => {
  it('is not sent again as the next person', async () => {
    startTestSession();
    const held = holdAnswer(() => new HttpResponse(null, { status: 500 }));
    const sent = vi.fn(held.handler);
    server.use(http.post('*/api/workspaces/team/projects/WEB/tasks/WEB-1/files', sent));
    const queryClient = createQueryClient({ retry: false });
    const { result } = renderHook(
      () => useTaskFiles({ workspaceSlug: 'team', projectKey: 'WEB', taskKey: 'WEB-1' }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      },
    );
    const refused = expect(result.current.attach('file')).rejects.toMatchObject({ status: 401 });
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn: true });
    held.answer();
    // The retry waits a second.
    await refused;

    expect(sent).toHaveBeenCalledOnce();
  });
});

describe('a detach whose session ends before it is sent', () => {
  it('is not sent as the next person and keeps the file on their card', async () => {
    startTestSession();
    const sent = vi.fn(() => new HttpResponse(null, { status: 204 }));
    server.use(http.delete('*/api/workspaces/team/projects/WEB/tasks/WEB-1/files/file', sent));
    const queryClient = createQueryClient({ retry: false });
    const { result } = renderHook(
      () => useTaskFiles({ workspaceSlug: 'team', projectKey: 'WEB', taskKey: 'WEB-1' }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      },
    );
    const held = holdCancelQueries(queryClient);
    result.current.detach('file');
    await waitFor(() => {
      expect(held.cancel).toHaveBeenCalled();
    });

    await leaveFromAnotherTab({ queryClient, nextUserSignsIn: true });
    const theirs = { files: [{ id: 'file' }] };
    queryClient.setQueryData(taskKeys.detail('team', 'WEB', 'WEB-1'), theirs);
    held.release();
    await waitFor(() => {
      expect(result.current.detachError).toMatchObject({ status: 401 });
    });

    expect(sent).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(taskKeys.detail('team', 'WEB', 'WEB-1'))).toEqual(theirs);
  });
});
