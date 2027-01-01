'use client';

import { hashKey, type QueryClient, type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import {
  getSessionStamp,
  getStandupGetSummaryQueryKey,
  hasApiStatus,
  isApiError,
  keepRefusedDataOut,
  type StandupSummary,
  useStandupGenerateSummary,
  useStandupGetSummary,
} from '@/shared/api';
import { rereadStandupSummary } from './reread-summary';
import { isStandupRunRefused } from './standup';

/** How often a summary that is being prepared is read, should its socket event be lost. */
export const STANDUP_SUMMARY_POLL_MS = 5_000;
/** The api calls a start lost after 15 minutes: one read past that sees `ERROR`, then no more. */
export const STANDUP_SUMMARY_POLL_LIMIT_MS = 15 * 60_000 + 30_000;

export const standupSummaryKey = getStandupGetSummaryQueryKey;

/**
 * Since when a start was accepted while nothing was read, for the polling to go on. Kept by the
 * query itself, so it leaves with the page, the day and the session's cache.
 */
const acceptedStarts = new WeakMap<object, number>();

/**
 * The AI summary of a standup day (UL-407). Its text is a copy of the answers, so it is shown only
 * while the server confirms it: a read that failed for any reason (a refusal, a reconnect, an event
 * after an edit) takes it off the screen until a read succeeds. Nothing is kept after the page.
 */
export function useStandupSummary(
  slug: string,
  key: string,
  localDate: string,
  { enabled }: { enabled: boolean },
) {
  const queryClient = useQueryClient();
  const queryHash = hashKey(standupSummaryKey(slug, key, localDate));
  useEffect(
    () =>
      keepRefusedDataOut(queryClient, {
        covers: (query) => query.queryHash === queryHash,
        refuses: () => true,
      }),
    [queryClient, queryHash],
  );
  // Since when it has been seen being prepared; a failed poll does not restart the count.
  const pendingRef = useRef<{ queryHash: string; since: number } | null>(null);
  return useStandupGetSummary(slug, key, localDate, {
    query: {
      enabled,
      gcTime: 0,
      staleTime: 0,
      refetchOnMount: 'always',
      refetchOnWindowFocus: 'always',
      refetchInterval: (query) => {
        const { data, error } = query.state;
        if (pendingRef.current?.queryHash !== queryHash) pendingRef.current = null;
        if (data) {
          pendingRef.current =
            data.status === 'PENDING'
              ? (pendingRef.current ?? { queryHash, since: Date.now() })
              : null;
          acceptedStarts.delete(query);
        } else if (isStandupRunRefused(error)) {
          pendingRef.current = null;
          acceptedStarts.delete(query);
        } else {
          const since = acceptedStarts.get(query);
          if (since !== undefined) pendingRef.current ??= { queryHash, since };
        }
        const since = pendingRef.current?.since;
        if (since === undefined || Date.now() - since >= STANDUP_SUMMARY_POLL_LIMIT_MS) {
          return false;
        }
        // A `429` may ask for longer.
        const asked =
          isApiError(error) && error.status === 429
            ? (error.body as { retryAfterMs?: number } | undefined)?.retryAfterMs
            : undefined;
        return Math.max(STANDUP_SUMMARY_POLL_MS, asked ?? 0);
      },
    },
  });
}

/** Takes the summary off the screen at once, and reads what may still be shown. */
export function dropStandupSummary(queryClient: QueryClient, queryKey: QueryKey): Promise<void> {
  return queryClient.resetQueries({ queryKey, exact: true });
}

/**
 * Asks for a summary. The body of the answer is not cached: it may be older than a read made
 * meanwhile, and bring back text that is gone. Only its `PENDING` is taken, also when nothing is
 * read to put it on, and the summary is read again.
 */
export function useGenerateStandupSummary() {
  const queryClient = useQueryClient();
  return useStandupGenerateSummary({
    mutation: {
      // Offline the request must fail and say so, not wait in silence for the network.
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: async (started, { slug, key, localDate }, sent) => {
        if (sent.session !== getSessionStamp()) return;
        const queryKey = standupSummaryKey(slug, key, localDate);
        // A read asked before this answer may not know of the start: it must not land.
        await queryClient.cancelQueries({ queryKey, exact: true });
        if (sent.session !== getSessionStamp()) return;
        // Only the status is taken: the text is the last one read, never the answer's.
        if (started.status === 'PENDING') {
          const query = queryClient.getQueryCache().find({ queryKey, exact: true });
          // Where something is read, the `PENDING` written on it says the same and drops this.
          if (query) acceptedStarts.set(query, Date.now());
          queryClient.setQueryData<StandupSummary>(
            queryKey,
            (read) => read && { ...read, status: 'PENDING', error: null, canGenerate: false },
          );
        }
        await rereadStandupSummary(queryClient, queryKey);
      },
      onError: (error, { slug, key, localDate }, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        const queryKey = standupSummaryKey(slug, key, localDate);
        if (hasApiStatus(error, 403) || hasApiStatus(error, 404)) {
          void dropStandupSummary(queryClient, queryKey);
        } else if (!hasApiStatus(error, 429)) {
          // The day is not what the page showed, or the answer was lost after the start.
          void rereadStandupSummary(queryClient, queryKey);
        }
      },
    },
  });
}
