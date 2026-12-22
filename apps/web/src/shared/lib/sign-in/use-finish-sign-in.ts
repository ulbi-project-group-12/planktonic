'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useCallback } from 'react';
import { getWorkspaceListQueryOptions } from '@/shared/api';
import { consumeVerificationContinuation, routes } from '@/shared/config';

/** After the session starts: the return address, or the workspaces (creating one if none). */
export function useFinishSignIn(next: string | undefined): () => Promise<void> {
  const router = useRouter();
  const queryClient = useQueryClient();
  return useCallback(async () => {
    // Answers cached for whoever used this tab before belong to another account, and so do the
    // mutations still waiting (offline, or queued): they would be sent as the new one.
    queryClient.clear();
    const destination = routes.afterLogin(next);
    if (destination !== routes.workspaces()) {
      consumeVerificationContinuation(destination);
      router.push(destination);
      return;
    }
    const workspaces = await queryClient
      .query(getWorkspaceListQueryOptions())
      .catch(() => undefined);
    const fallback = workspaces?.length === 0 ? routes.workspaceCreate() : destination;
    consumeVerificationContinuation(fallback);
    router.push(fallback);
  }, [next, queryClient, router]);
}
