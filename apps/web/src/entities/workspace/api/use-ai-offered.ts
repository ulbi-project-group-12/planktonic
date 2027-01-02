'use client';

import { useQueryClient } from '@tanstack/react-query';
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
 * Reads the workspace again when an AI call was refused because the assistant is switched off,
 * once for each such failure: its entries then leave.
 */
export function useAiDisabledRecheck(slug: string, failure: unknown): void {
  const queryClient = useQueryClient();
  const refusal = isAiDisabled(failure) ? failure : undefined;
  useEffect(() => {
    if (refusal === undefined) return;
    void queryClient.invalidateQueries({ queryKey: getWorkspaceGetBySlugQueryKey(slug) });
  }, [queryClient, slug, refusal]);
}
