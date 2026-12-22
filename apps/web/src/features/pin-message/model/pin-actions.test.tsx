import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { createQueryClient, getPinsListQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { usePinActions } from './pins';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const MESSAGE = '00000000-0000-7000-8000-00000000000a';

describe('usePinActions after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('makes no list %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const queryClient = createQueryClient({ retry: false });
    const held = holdAnswer(() => HttpResponse.json({ messageId: MESSAGE }));
    server.use(http.put(`*/api/channels/${CHANNEL}/pins/${MESSAGE}`, held.handler));
    const { result } = renderHook(() => usePinActions(CHANNEL), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });

    const pinned = result.current.pin.mutateAsync({ channelId: CHANNEL, messageId: MESSAGE });
    await held.asked;
    await leaveFromAnotherTab({ queryClient, nextUserSignsIn });
    held.answer();
    await pinned;

    expect(queryClient.getQueryData(getPinsListQueryKey(CHANNEL))).toBeUndefined();
  });
});
