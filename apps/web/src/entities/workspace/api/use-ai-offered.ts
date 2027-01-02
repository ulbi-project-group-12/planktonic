'use client';

import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  getApiErrorCode,
  getWorkspaceGetBySlugQueryKey,
  useWorkspaceGetBySlug,
} from '@/shared/api';

/** An api from before `aiEnabled` is asked again: during a deploy it may answer beside the new one. */
export const AI_OFFER_UNKNOWN_INTERVAL_MS = 30_000;

/**
 * Whether the AI assistant is offered in the workspace. `false` until the server has said `true`,
 * so that no entry flashes; the caller keeps the entry's place, so that nothing moves.
 */
export function useAiOffered(slug: string): boolean {
  const { data } = useWorkspaceGetBySlug(slug, {
    query: {
      // A failed read is `WorkspaceAccess`'s to repeat: an entry that mounts late must not send
      // the open page back to its loading state.
      retryOnMount: false,
      refetchInterval: ({ state }) =>
        state.data && typeof state.data.aiEnabled !== 'boolean'
          ? AI_OFFER_UNKNOWN_INTERVAL_MS
          : false,
    },
  });
  return data?.aiEnabled === true;
}

/** `ApiError` of a refused `POST`, or the stored error of a request that ended. */
function isAiDisabled(failure: unknown): boolean {
  const stored = (failure as { code?: unknown } | null | undefined)?.code;
  return (getApiErrorCode(failure)?.code ?? stored) === 'ai.disabled';
}

/**
 * Reads the workspace again when an AI call was refused because the assistant is switched off: its
 * entries then leave. For the callbacks of a mutation, which run after its window has closed too.
 */
export function recheckAiOffered(queryClient: QueryClient, slug: string, failure: unknown): void {
  if (!isAiDisabled(failure)) return;
  void queryClient.invalidateQueries({ queryKey: getWorkspaceGetBySlugQueryKey(slug) });
}

/** The same for a request that has ended so, once for each such failure on screen. */
export function useAiDisabledRecheck(slug: string, failure: unknown): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    recheckAiOffered(queryClient, slug, failure);
  }, [queryClient, slug, failure]);
}
