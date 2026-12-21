import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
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
