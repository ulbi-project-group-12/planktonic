import { QueryClientProvider, useMutation } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../api';
import { destinationAfterSignIn } from './after-sign-in';
import { useFinishSignIn } from './use-finish-sign-in';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const NEXT = '/w/team';

describe('signing in over a live session', () => {
  it.each(['useFinishSignIn', 'destinationAfterSignIn'])(
    'never sends what still waits in a queue (%s)',
    async (path) => {
      const queryClient = createQueryClient({ retry: false });
      let release: () => void = () => undefined;
      const send = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const { result } = renderHook(
        () => ({
          mutation: useMutation({ mutationFn: send, scope: { id: 'queue' } }),
          finish: useFinishSignIn(NEXT),
        }),
        {
          wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
          ),
        },
      );
      result.current.mutation.mutate();
      result.current.mutation.mutate();
      await waitFor(() => {
        expect(send).toHaveBeenCalledOnce();
      });
      const [first] = queryClient.getMutationCache().getAll();

      if (path === 'useFinishSignIn') await result.current.finish();
      else await destinationAfterSignIn(queryClient, NEXT);
      release();
      await waitFor(() => {
        expect(first?.state.status).toBe('success');
      });

      expect(send).toHaveBeenCalledOnce();
    },
  );
});
