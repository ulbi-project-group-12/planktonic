'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { isAiTerminalStatus, RATE_LIMITED_CODE } from '@app/contracts';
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
import { getAskDraft, updateAskDraft, useAskDraft } from './ask-drafts';
import { remainingWaitMs, startRateLimitWait, type RateLimitWait } from './rate-limit-wait';
import {
  clearStoredRequestId,
  countEarlierRequests,
  readStoredRequestId,
  returnToEarlierRequest,
  setStoredRequestAside,
  storeRequestId,
  subscribeStoredRequestId,
} from './stored-request';

export const AI_POLL_INTERVAL_MS = 1500;
const AI_POLL_MAX_INTERVAL_MS = 15_000;
/** The longest wait of a `429` a poll follows: a timer over 2^31-1 ms would fire at once. */
const AI_POLL_MAX_WAIT_MS = 5 * 60_000;
/** Failed reads in a row after which the panel says so. */
const AI_POLL_FAILURES_SHOWN = 3;

/** The id is gone, or was never ours: another account, or a value the api cannot read. */
function isLost(error: unknown): boolean {
  return hasApiStatus(error, 404) || hasApiStatus(error, 400);
}

/** How long a `429` asks to wait; `0` for any other failure. */
function retryAfterMs(error: unknown): number {
  if (!isApiError(error) || error.status !== 429) return 0;
  const wait = (error.body as { retryAfterMs?: unknown } | null | undefined)?.retryAfterMs;
  return typeof wait === 'number' && wait > 0 ? wait : 0;
}

/** When the per-user limit lets the next question through; the daily quota has its own text. */
function rateLimitWait(error: unknown): RateLimitWait | null {
  const wait = retryAfterMs(error);
  if (wait === 0 || getApiErrorCode(error)?.code !== RATE_LIMITED_CODE) return null;
  return startRateLimitWait(wait);
}

/**
 * One question of the panel: sending it, following its status and cancelling it. The status
 * lives in the query cache under the key of `GET /ai/requests/:id`; only the id is kept outside.
 */
export function useAiQuestion(workspaceSlug: string) {
  const queryClient = useQueryClient();
  const requestId = useSyncExternalStore(
    subscribeStoredRequestId,
    () => readStoredRequestId(workspaceSlug),
    () => null,
  );
  const earlierCount = useSyncExternalStore(
    subscribeStoredRequestId,
    () => countEarlierRequests(workspaceSlug),
    () => 0,
  );
  const draft = useAskDraft(workspaceSlug);

  const put = (request: AiRequest) => {
    queryClient.setQueryData(getAiRequestGetQueryKey(request.id), request);
  };

  // Callbacks here and not in `mutate()`: they must run even if the panel was closed meanwhile.
  // The answer of a session that has ended since belongs to nobody, so each one checks.
  const create = useAiRequestCreate({
    mutation: {
      // Offline the request must fail and say so, not wait in silence for the network.
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: (created, { data }, sent) => {
        if (sent.session !== getSessionStamp()) return;
        const { text } = getAskDraft(workspaceSlug);
        updateAskDraft(workspaceSlug, {
          // Text typed while the request was on its way was not sent: it stays.
          text: text.trim() === data.question ? '' : text,
          attempt: null,
          sending: false,
        });
        put(created);
        storeRequestId(workspaceSlug, created.id);
      },
      onError: (error, _variables, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        updateAskDraft(workspaceSlug, { error, wait: rateLimitWait(error), sending: false });
      },
    },
  });

  // Failed reads in a row. The query does not count them across polls itself.
  const failuresRef = useRef({ requestId, count: 0 });
  const [failures, setFailures] = useState({ requestId, count: 0 });
  const countRead = (count: number) => {
    failuresRef.current = { requestId, count };
    setFailures(failuresRef.current);
  };
  const failedInARow = () =>
    failuresRef.current.requestId === requestId ? failuresRef.current.count : 0;

  const request = useAiRequestGet(requestId ?? '', {
    query: {
      enabled: requestId !== null,
      // The next poll is the retry, so the pauses below are the only ones.
      retry: false,
      queryFn: async ({ signal }) => {
        try {
          const read = await aiRequestGet(requestId ?? '', { signal });
          countRead(0);
          return read;
        } catch (error) {
          if (!signal.aborted) countRead(failedInARow() + 1);
          throw error;
        }
      },
      // A failed read keeps the last state and goes on, ever more slowly; a finished request
      // stops, and a lost one is forgotten below.
      refetchInterval: (query) => {
        const status = query.state.data?.status;
        if (status && isAiTerminalStatus(status)) return false;
        const backoff = Math.min(
          AI_POLL_INTERVAL_MS * 2 ** failedInARow(),
          AI_POLL_MAX_INTERVAL_MS,
        );
        const asked = Math.min(retryAfterMs(query.state.error), AI_POLL_MAX_WAIT_MS);
        return Math.max(backoff, asked);
      },
    },
  });

  const lost = requestId !== null && isLost(request.error);
  useEffect(() => {
    if (lost) clearStoredRequestId(workspaceSlug);
  }, [lost, workspaceSlug]);

  const cancel = useAiRequestCancel({
    mutation: {
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: async (cancelled, _variables, sent) => {
        if (sent.session !== getSessionStamp()) return;
        // A poll still on its way must not bring the old status back.
        await queryClient.cancelQueries({ queryKey: getAiRequestGetQueryKey(cancelled.id) });
        // Again after the wait: the session may end during it.
        if (sent.session !== getSessionStamp()) return;
        put(cancelled);
        // The api has just answered for this question; no further read will say so.
        if (failuresRef.current.requestId === cancelled.id) {
          failuresRef.current = { requestId: cancelled.id, count: 0 };
          setFailures(failuresRef.current);
        }
      },
      // Most often `409`: it finished first. The next read tells how.
      onError: (_error, { requestId: id }, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        void queryClient.invalidateQueries({ queryKey: getAiRequestGetQueryKey(id) });
      },
    },
  });

  return {
    requestId,
    request: requestId === null ? undefined : request.data,
    unreachable: failures.requestId === requestId && failures.count >= AI_POLL_FAILURES_SHOWN,
    draft: draft.text,
    setDraft: (text: string) => {
      updateAskDraft(workspaceSlug, { text });
    },
    sending: draft.sending,
    sendError: draft.error,
    wait: draft.wait,
    send: (question: string) => {
      // Read from the store: two key presses can arrive before the form reacts.
      const current = getAskDraft(workspaceSlug);
      if (current.sending) return;
      if (current.wait !== null && remainingWaitMs(current.wait) > 0) return;
      const attempt =
        current.attempt?.question === question
          ? current.attempt
          : { question, clientRequestId: crypto.randomUUID() };
      updateAskDraft(workspaceSlug, { attempt, sending: true, error: null, wait: null });
      create.mutate({
        data: {
          kind: 'QA',
          scope: { type: 'WORKSPACE', workspaceSlug },
          question,
          clientRequestId: attempt.clientRequestId,
        },
      });
    },
    cancelling: cancel.isPending,
    cancelError:
      cancel.variables?.requestId === requestId && !hasApiStatus(cancel.error, 409)
        ? cancel.error
        : null,
    cancel: () => {
      if (requestId !== null) cancel.mutate({ requestId });
    },
    startNew: () => {
      cancel.reset();
      // Nothing is known of it yet: it may still be running, so the person can come back to it.
      if (request.data === undefined) setStoredRequestAside(workspaceSlug);
      else clearStoredRequestId(workspaceSlug);
    },
    /** For a question whose state cannot be read: the person gives it up. */
    forget: () => {
      cancel.reset();
      clearStoredRequestId(workspaceSlug);
    },
    earlierCount,
    returnToEarlier: () => {
      // Its reads that failed before it was left say nothing about the read that starts now.
      failuresRef.current = { requestId: null, count: 0 };
      setFailures(failuresRef.current);
      returnToEarlierRequest(workspaceSlug);
    },
  };
}
