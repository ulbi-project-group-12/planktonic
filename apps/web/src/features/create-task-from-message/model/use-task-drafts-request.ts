import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { isAiTerminalStatus } from '@app/contracts';
import { recheckAiOffered, useAiDisabledRecheck } from '@/entities/workspace';
import {
  aiRequestGet,
  getApiErrorCode,
  getAiRequestGetQueryKey,
  getSessionStamp,
  hasApiStatus,
  isApiError,
  useAiRequestCancel,
  useAiRequestCreate,
  useAiRequestGet,
  type AiRequest,
} from '@/shared/api';
import { loseDrafts } from './lost-drafts';
import {
  acceptRequest,
  beginRequest,
  getThreadDrafts,
  isToBeAsked,
  openForm,
  updateThreadDrafts,
  useThreadDrafts,
} from './task-drafts-store';

const POLL_MS = 1500;
const SLOW_POLL_MS = 5000;
/** Reads in a row that brought nothing new, after which the polling slows down. */
const SLOW_AFTER_READS = 20;
const MAX_POLL_MS = 15_000;
/** The longest wait of a `429` a poll follows: a timer over 2^31-1 ms would fire at once. */
const MAX_POLL_WAIT_MS = 5 * 60_000;
/** Failed reads in a row after which the window says so. */
const FAILURES_SHOWN = 3;

/** How long a `429` asks to wait; `0` for any other failure. */
function retryAfterMs(error: unknown): number {
  if (!isApiError(error) || error.status !== 429) return 0;
  const wait = (error.body as { retryAfterMs?: unknown } | null | undefined)?.retryAfterMs;
  return typeof wait === 'number' && wait > 0 ? wait : 0;
}

interface PollCounts {
  requestId: string | null;
  failures: number;
  unchanged: number;
  seen: string;
}

interface UseTaskDraftsRequestOptions {
  key: string;
  workspaceSlug: string;
  projectKey: string;
  channelId: string;
  rootId: string;
}

/**
 * The AI request behind the drafts of one thread (UL-410): sending it, following it by polling
 * and cancelling it. There is no text to stream, the drafts arrive whole with `DONE`. Once they
 * have opened the form nothing is read any more: the form is the person's.
 */
export function useTaskDraftsRequest({
  key,
  workspaceSlug,
  projectKey,
  channelId,
  rootId,
}: UseTaskDraftsRequestOptions) {
  const queryClient = useQueryClient();
  const drafts = useThreadDrafts(key);
  const requestId = drafts?.requestId ?? null;
  const hasForm = Boolean(drafts?.edited);

  // The callbacks are here and not in `mutate()`: they must run after the window has closed too.
  const create = useAiRequestCreate({
    mutation: {
      // Offline the request must fail and say so, not wait in silence for the network.
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: (created, _variables, sent) => {
        if (sent.session !== getSessionStamp()) return;
        // Drafts come from a read only: one is cancelled when access is lost, this answer is not.
        if (created.result === null) {
          queryClient.setQueryData(getAiRequestGetQueryKey(created.id), created);
        }
        acceptRequest(key, created.id);
      },
      onError: (error, { data }, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        recheckAiOffered(queryClient, data.scope.workspaceSlug, error);
        const waitMs = retryAfterMs(error);
        updateThreadDrafts(key, () => ({
          sending: false,
          sendError: error,
          retry: waitMs > 0 ? { waitMs, at: Date.now() + waitMs } : null,
        }));
        if (isThreadRefusal(error) && hasList(key)) loseDrafts(queryClient, [key]);
      },
    },
  });

  const countsRef = useRef<PollCounts>({ requestId, failures: 0, unchanged: 0, seen: '' });
  const [failures, setFailures] = useState({ requestId, count: 0 });
  const counts = (): PollCounts =>
    countsRef.current.requestId === requestId
      ? countsRef.current
      : { requestId, failures: 0, unchanged: 0, seen: '' };
  const count = (next: Partial<PollCounts>) => {
    countsRef.current = { ...counts(), ...next };
    setFailures({ requestId, count: countsRef.current.failures });
  };

  const request = useAiRequestGet(requestId ?? '', {
    query: {
      enabled: requestId !== null && !hasForm,
      // The next poll is the retry.
      retry: false,
      // Offline a read must fail, or the window would say "loading" for ever.
      networkMode: 'always',
      queryFn: async ({ signal }) => {
        try {
          const read = await aiRequestGet(requestId ?? '', { signal });
          const seen = `${read.status}:${String(read.position)}`;
          const unchanged = counts().seen === seen ? counts().unchanged + 1 : 0;
          count({ failures: 0, seen, unchanged });
          return read;
        } catch (error) {
          if (!signal.aborted) count({ failures: counts().failures + 1 });
          throw error;
        }
      },
      refetchInterval: (query) => {
        const status = query.state.data?.status;
        if (isLost(query.state.error) || (status && isAiTerminalStatus(status))) return false;
        const pace = counts().unchanged >= SLOW_AFTER_READS ? SLOW_POLL_MS : POLL_MS;
        const backoff = Math.min(pace * 2 ** counts().failures, MAX_POLL_MS);
        const asked = Math.min(retryAfterMs(query.state.error), MAX_POLL_WAIT_MS);
        return Math.max(backoff, asked);
      },
    },
  });

  const read = requestId === null ? undefined : request.data;
  useAiDisabledRecheck(workspaceSlug, read?.error);
  useEffect(() => {
    if (read?.status === 'DONE') openForm(key, read.id, read.result?.taskDrafts ?? []);
  }, [key, read]);

  // Hidden: the thread was deleted, or its reader has lost it. The list before it is of that thread.
  const isRefused =
    requestId !== null &&
    (isThreadRefusal(request.error) || (read?.status === 'DONE' && read.result === null));
  useEffect(() => {
    if (isRefused && hasList(key)) loseDrafts(queryClient, [key]);
  }, [queryClient, key, isRefused]);

  const cancel = useAiRequestCancel({
    mutation: {
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: async (cancelled, _variables, sent) => {
        if (sent.session !== getSessionStamp()) return;
        const queryKey = getAiRequestGetQueryKey(cancelled.id);
        // A poll still on its way must not bring the old status back.
        await queryClient.cancelQueries({ queryKey });
        // Again after the wait: the session may end during it.
        if (sent.session !== getSessionStamp()) return;
        queryClient.setQueryData<AiRequest>(queryKey, cancelled);
      },
      // Most often `409`: it finished first. The next read tells how.
      onError: (_error, { requestId: id }, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        void queryClient.invalidateQueries({ queryKey: getAiRequestGetQueryKey(id) });
      },
    },
  });

  const suggest = () => {
    const clientRequestId = beginRequest(key, { workspaceSlug, projectKey, channelId });
    if (clientRequestId === null) return;
    cancel.reset();
    create.mutate({
      data: {
        kind: 'TASKS',
        scope: { type: 'THREAD', workspaceSlug, channelId, rootMessageId: rootId },
        clientRequestId,
      },
    });
  };

  return {
    drafts,
    request: read,
    lost: requestId !== null && isLost(request.error),
    unreachable: failures.requestId === requestId && failures.count >= FAILURES_SHOWN,
    suggest,
    /** For an opened window: asks only when the thread has no drafts or request. */
    suggestOnce: () => {
      if (isToBeAsked(getThreadDrafts(key))) suggest();
    },
    cancelling: cancel.isPending,
    cancelFailed: cancel.isError && !hasApiStatus(cancel.error, 409),
    cancel: () => {
      if (requestId !== null) cancel.mutate({ requestId });
    },
  };
}

/** The request is gone, or was never ours. */
function isLost(error: unknown): boolean {
  return [400, 403, 404].some((status) => hasApiStatus(error, status));
}

/** The api refuses the thread itself. A support session is refused the assistant, not the thread. */
function isThreadRefusal(error: unknown): boolean {
  if (hasApiStatus(error, 404)) return true;
  return hasApiStatus(error, 403) && !getApiErrorCode(error)?.code.startsWith('impersonation.');
}

/** Whether there are drafts of the thread to hide, on screen or behind "Back to the previous list". */
function hasList(key: string): boolean {
  const drafts = getThreadDrafts(key);
  return Boolean(drafts?.edited ?? drafts?.previous);
}
