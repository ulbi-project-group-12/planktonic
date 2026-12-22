import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { createQueryClient, getWorkHoursGetQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { useSaveWorkHours } from './work-hours';

describe('useSaveWorkHours after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('writes nothing %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const queryClient = createQueryClient({ retry: false });
    const held = holdAnswer(() => HttpResponse.json({ workHours: null }));
    server.use(http.put('*/api/users/me/work-hours', held.handler));
    const { result } = renderHook(() => useSaveWorkHours(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });

    const saved = result.current.mutateAsync({ data: { workHours: null } });
    await held.asked;
    await leaveFromAnotherTab({ queryClient, nextUserSignsIn });
    held.answer();
    await saved;

    expect(queryClient.getQueryData(getWorkHoursGetQueryKey())).toBeUndefined();
  });
});
