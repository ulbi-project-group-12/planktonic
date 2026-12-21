import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient, getStandupGetSettingsQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { useUpdateStandupSettings } from './standup';

describe('useUpdateStandupSettings after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('writes nothing %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const queryClient = createQueryClient({ retry: false });
    const held = holdAnswer(() => HttpResponse.json({ canManage: true }));
    server.use(http.put('*/api/workspaces/team/projects/WEB/standup', held.handler));
    const { result } = renderHook(() => useUpdateStandupSettings('team', 'WEB'), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });

    const cancel = vi.spyOn(queryClient, 'cancelQueries');
    const saved = result.current.mutateAsync({ slug: 'team', key: 'WEB', data: {} as never });
    await held.asked;
    await leaveFromAnotherTab({ queryClient, nextUserSignsIn });
    held.answer();
    await saved;

    expect(queryClient.getQueryData(getStandupGetSettingsQueryKey('team', 'WEB'))).toBeUndefined();
    // Nor did it cancel a load, which may be the next person's.
    expect(cancel).not.toHaveBeenCalled();
  });
});
