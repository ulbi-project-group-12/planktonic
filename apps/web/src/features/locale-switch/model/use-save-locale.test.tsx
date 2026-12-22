import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient, getAuthMeQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  IntlTestProvider,
  holdAnswer,
  leaveFromAnotherTab,
  startTestSession,
} from '@/shared/lib/testing';
import { useSaveLocale } from './use-save-locale';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

describe('useSaveLocale after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('writes nothing %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const queryClient = createQueryClient({ retry: false });
    const held = holdAnswer(() => HttpResponse.json({ id: 'ada', locale: 'ru' }));
    server.use(http.patch('*/api/users/me', held.handler));
    const { result } = renderHook(() => useSaveLocale(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <IntlTestProvider>
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        </IntlTestProvider>
      ),
    });

    const saved = result.current.mutateAsync({ data: { locale: 'ru' } });
    await held.asked;
    await leaveFromAnotherTab({ queryClient, nextUserSignsIn });
    held.answer();
    await saved;

    expect(queryClient.getQueryData(getAuthMeQueryKey())).toBeUndefined();
    expect(document.cookie).not.toContain('locale=ru');
    expect(refresh).not.toHaveBeenCalled();
  });
});
