'use client';

import { useQueryClient } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { isAiTerminalStatus } from '@app/contracts';
import {
  dropUnconfirmedAnswer,
  takeCatchUp,
  useCatchUpIntent,
  type RateLimitWait,
  rateLimitWait,
  remainingWaitMs,
  retryAfterMs,
  startRateLimitWait,
} from '@/entities/ai-request';
import { recheckAiOffered, useAiDisabledRecheck } from '@/entities/workspace';
import {
  aiRequestGet,
  getAiRequestGetQueryKey,
  getSessionStamp,
  hasApiStatus,
  unconfirmedState,
  useAiRequestCancel,
  useAiRequestCreate,
  useAiRequestGet,
  useConnectionStore,
  useUnconfirmed,
  type AiRequest,
  type AiRequestCreateBody,
} from '@/shared/api';
import { keepAnswerPreview, restartAnswerPreview, useAnswerPreview } from './answer-preview';
import {
  type CatchUp,
  catchUpPosition,
  getAskDraft,
  updateAskDraft,
  useAskDraft,
} from './ask-drafts';
import { useAiLiveRequest } from './live-request';
import { isRetryable } from './retryable';
import {
  clearStoredRequestId,
  countEarlierRequests,
  dropStoredRequest,
  findStoredCatchUp,
  readStoredRequestId,
  rememberCatchUp,
  returnToEarlierRequest,
  setStoredRequestAside,
  showStoredRequest,
  storeRequestId,
  subscribeStoredRequestId,
} from './stored-request';

/**
 * While the socket is connected its events drive the panel, and this read is only for one that got
 * lost: delivery is at most once.
 */
export const AI_WATCHDOG_INTERVAL_MS = 30_000;
/** Without the socket the panel polls: often at first, slower once the wait turns out long. */
export const AI_POLL_INTERVAL_MS = 1500;
export const AI_POLL_SLOW_INTERVAL_MS = 5000;
/** Reads in a row with the same status after which the wait is long: about a minute. */
const AI_POLL_SLOW_AFTER = 40;
/** A finished question changes only with its author's access: the answer or its sources may be hidden. */
const AI_FINISHED_STALE_MS = 30_000;
/** An event about lost access may itself get lost on a live connection; the feed reads as often. */
export const AI_FINISHED_INTERVAL_MS = 60_000;
const AI_POLL_MAX_INTERVAL_MS = 15_000;
/** The longest wait of a `429` a poll follows: a timer over 2^31-1 ms would fire at once. */
const AI_POLL_MAX_WAIT_MS = 5 * 60_000;
/**
 * Failed reads in a row after which the panel says so, unless an event came between them, and lets
 * go of a finished answer; one already hidden after a reconnect stays hidden in its place. Those of a
 * `429` count too: nobody has confirmed the answer either way.
 */
const AI_POLL_FAILURES_SHOWN = 3;

/** The id is gone, or was never ours: another account, or a value the api cannot read. */
function isLost(error: unknown): boolean {
  return hasApiStatus(error, 404) || hasApiStatus(error, 400);
}

/** It has ended without an answer: a press of "Catch me up" asks anew. */
function hasFailed(request: AiRequest | undefined): boolean {
  return request?.status === 'ERROR' || request?.status === 'CANCELLED';
}

/** The reads of one question so far, for the pause before the next one. */
interface Reads {
  requestId: string | null;
  /** Failed ones in a row. The query does not count them across polls itself. */
  failures: number;
  /** What the last failure asked to wait. Not from the query: an event clears its error. */
  wait: RateLimitWait | null;
  status: AiRequest['status'] | null;
  /** Ones in a row that found the same status. */
  unchanged: number;
}

const NO_READS: Reads = { requestId: null, failures: 0, wait: null, status: null, unchanged: 0 };

/** `0` when nothing was asked, or the wait is over. */
const askedWaitMs = ({ wait }: Reads) => (wait === null ? 0 : remainingWaitMs(wait));

function nextReadMs(reads: Reads, connected: boolean): number {
  const { failures, unchanged } = reads;
  // After a failed read the state is not known, connected or not.
  if (failures === 0 && connected) return AI_WATCHDOG_INTERVAL_MS;
  const usual = unchanged >= AI_POLL_SLOW_AFTER ? AI_POLL_SLOW_INTERVAL_MS : AI_POLL_INTERVAL_MS;
  const backoff = Math.min(usual * 2 ** failures, AI_POLL_MAX_INTERVAL_MS);
  return Math.max(backoff, askedWaitMs(reads));
}

/**
 * One question of the panel: sending it, following its status and cancelling it. The status
 * lives in the query cache under the key of `GET /ai/requests/:id`; only the id is kept outside.
 * The socket moves it (`./live-request`); the reads here start it and make up for lost events.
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
  const connected = useConnectionStore(({ state }) => state === 'connected');
  // Apart from the count that slows the reads down: an event takes the message away, not the pause.
  const [silent, setSilent] = useState<{ requestId: string | null; failures: number }>({
    requestId: null,
    failures: 0,
  });
  const onHeard = useCallback((heardId: string) => {
    setSilent((last) =>
      last.requestId === heardId && last.failures > 0 ? { requestId: heardId, failures: 0 } : last,
    );
  }, []);
  const readsRef = useRef<Reads>(NO_READS);
  const mayRead = useCallback(
    (id: string) => readsRef.current.requestId !== id || askedWaitMs(readsRef.current) === 0,
    [],
  );
  useAiLiveRequest(workspaceSlug, onHeard, mayRead);

  const put = (request: AiRequest) => {
    const queryKey = getAiRequestGetQueryKey(request.id);
    // An answer comes from a read only: when access is lost, a read under way is cancelled, and the
    // answer to a `POST` is not.
    if (request.result === null) queryClient.setQueryData(queryKey, request);
    else void queryClient.invalidateQueries({ queryKey });
  };

  // Callbacks here and not in `mutate()`: they must run even if the panel was closed meanwhile.
  // The answer of a session that has ended since belongs to nobody, so each one checks. The
  // workspace is the one asked about: a mutation under way takes the callbacks of the latest render.
  const create = useAiRequestCreate({
    mutation: {
      // Offline the request must fail and say so, not wait in silence for the network.
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: (created, { data }, sent) => {
        if (sent.session !== getSessionStamp()) return;
        const slug = data.scope.workspaceSlug;
        const { text } = getAskDraft(slug);
        updateAskDraft(slug, {
          // Text typed while the request was on its way was not sent: it stays.
          text: text.trim() === data.question ? '' : text,
          attempt: null,
          sending: false,
        });
        put(created);
        storeRequestId(slug, created.id);
      },
      onError: (error, { data }, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        recheckAiOffered(queryClient, data.scope.workspaceSlug, error);
        updateAskDraft(data.scope.workspaceSlug, {
          error,
          wait: rateLimitWait(error),
          sending: false,
        });
      },
    },
  });

  // A retry, or a catch-up. A mutation of its own: whatever it does, the text typed in the form stays.
  const resend = useAiRequestCreate({
    mutation: {
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: (created, { data }, sent) => {
        if (sent.session !== getSessionStamp()) return;
        const slug = data.scope.workspaceSlug;
        const { retrying, retryKeys } = getAskDraft(slug);
        updateAskDraft(slug, {
          retryKeys: Object.fromEntries(
            Object.entries(retryKeys).filter(([failedId]) => failedId !== retrying),
          ),
          retrying: null,
          catchUp: null,
          sending: false,
        });
        put(created);
        storeRequestId(slug, created.id);
        const { scope, afterSeq } = data;
        if (data.kind === 'CATCHUP' && scope.type === 'CHANNEL' && afterSeq != null) {
          const position = catchUpPosition({ channelId: scope.channelId, afterSeq });
          rememberCatchUp(slug, position, created.id);
        }
      },
      onError: (error, { data }, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        const slug = data.scope.workspaceSlug;
        recheckAiOffered(queryClient, slug, error);
        const { retrying } = getAskDraft(slug);
        updateAskDraft(slug, {
          retryError: retrying === null ? null : { requestId: retrying, error },
          wait: rateLimitWait(error),
          retrying: null,
          sending: false,
        });
      },
    },
  });

  // The question on screen now, for a read that answers late.
  const shownRef = useRef(requestId);
  useEffect(() => {
    shownRef.current = requestId;
  }, [requestId]);
  const readsSoFar = (): Reads =>
    readsRef.current.requestId === requestId ? readsRef.current : { ...NO_READS, requestId };
  const noteReads = (reads: Reads) => {
    readsRef.current = reads;
    setSilent((last) => ({
      requestId: reads.requestId,
      failures:
        reads.failures === 0 ? 0 : (last.requestId === reads.requestId ? last.failures : 0) + 1,
    }));
  };

  const request = useAiRequestGet(requestId ?? '', {
    query: {
      enabled: requestId !== null,
      // The next poll is the retry, so the pauses below are the only ones.
      retry: false,
      queryFn: async ({ signal }) => {
        // A read that was replaced, or whose question has left the screen, says nothing here.
        const counts = () => !signal.aborted && shownRef.current === requestId;
        try {
          const read = await aiRequestGet(requestId ?? '', { signal });
          if (counts()) {
            const { status, unchanged } = readsSoFar();
            noteReads({
              requestId,
              failures: 0,
              wait: null,
              status: read.status,
              unchanged: read.status === status ? unchanged + 1 : 0,
            });
            // As the event does, which may have got lost.
            if (read.status === 'QUEUED') restartAnswerPreview(read.id);
          }
          return read;
        } catch (error) {
          if (counts()) {
            const reads = readsSoFar();
            const asked = Math.min(retryAfterMs(error), AI_POLL_MAX_WAIT_MS);
            const wait = asked > 0 ? startRateLimitWait(asked) : null;
            noteReads({ ...reads, failures: reads.failures + 1, wait });
          }
          throw error;
        }
      },
      // What the cache says of a question under way may be old: nobody listened while the panel
      // was closed, and an event may have come before the answer to the `POST`. So it is read when
      // it comes on screen.
      staleTime: ({ state }) =>
        state.data && isAiTerminalStatus(state.data.status) ? AI_FINISHED_STALE_MS : 0,
      // Neither the way back to the tab nor the network cuts the wait of a `429` short.
      refetchOnWindowFocus: () => askedWaitMs(readsSoFar()) === 0,
      refetchOnReconnect: () => askedWaitMs(readsSoFar()) === 0,
      // A failed read keeps the last state and goes on, ever more slowly, a finished request
      // included: the read asked whether its answer may still be shown. While the tab is visible an
      // answer is read again now and then; a question that ended without one stops, and a lost one
      // is forgotten below.
      refetchInterval: (query) => {
        const { data, error } = query.state;
        if (data && isAiTerminalStatus(data.status)) {
          if (data.status !== 'DONE') return false;
          if (!error) return AI_FINISHED_INTERVAL_MS;
        }
        return nextReadMs(readsSoFar(), connected);
      },
    },
  });

  // The switch was turned off while the question waited or ran. A refused `POST` is seen above.
  useAiDisabledRecheck(workspaceSlug, request.data?.error);

  const lost = requestId !== null && isLost(request.error);
  useEffect(() => {
    if (lost) clearStoredRequestId(workspaceSlug);
  }, [lost, workspaceSlug]);

  // After a reconnect the answer is out of view until a read has confirmed it (UL-1128).
  const unconfirmed = useUnconfirmed([getAiRequestGetQueryKey(requestId ?? '')]);
  const isAnswerHidden = unconfirmed.isHidden && Boolean(request.data?.result);

  const { errorUpdatedAt } = request;
  useEffect(() => {
    // Not `silent`: an event says nothing about the access.
    const { requestId: readId, failures } = readsRef.current;
    if (requestId === null || readId !== requestId || failures < AI_POLL_FAILURES_SHOWN) return;
    // One that is hidden already stays in its place, so that it comes back where it was read.
    if (unconfirmedState(queryClient, getAiRequestGetQueryKey(requestId)) === null) {
      dropUnconfirmedAnswer(queryClient, requestId);
    }
  }, [queryClient, requestId, errorUpdatedAt]);
  // The next visit counts the failures anew, so an answer in doubt does not wait for it.
  useEffect(
    () => () => {
      if (requestId !== null) dropUnconfirmedAnswer(queryClient, requestId);
    },
    [queryClient, requestId],
  );

  // The preview lasts as long as its question is on screen and under way. While one is being sent
  // the pieces of a request nobody knows yet stay: the answer to the `POST` tells whose they are.
  const status = requestId === null ? undefined : request.data?.status;
  const previewId = status && isAiTerminalStatus(status) ? null : requestId;
  useEffect(() => {
    if (!draft.sending) keepAnswerPreview(previewId);
  }, [draft.sending, previewId]);
  const preview = useAnswerPreview(status === 'RUNNING' ? requestId : null);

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
        if (readsRef.current.requestId === cancelled.id) {
          noteReads({ ...NO_READS, requestId: cancelled.id });
        }
      },
      // Most often `409`: it finished first. The next read tells how.
      onError: (_error, { requestId: id }, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        void queryClient.invalidateQueries({ queryKey: getAiRequestGetQueryKey(id) });
      },
    },
  });

  /** Asks as a new request, unless something is on its way or has to wait. */
  const askAgain = (of: string, body: Omit<AiRequestCreateBody, 'clientRequestId'>) => {
    const current = getAskDraft(workspaceSlug);
    if (current.sending) return;
    if (current.wait !== null && remainingWaitMs(current.wait) > 0) return;
    const clientRequestId = current.retryKeys[of] ?? crypto.randomUUID();
    updateAskDraft(workspaceSlug, {
      retryKeys: { ...current.retryKeys, [of]: clientRequestId },
      retrying: of,
      sending: true,
      retryError: null,
      wait: null,
    });
    resend.mutate({ data: { ...body, clientRequestId } });
  };
  const sendCatchUp = (catchUp: CatchUp) => {
    const { channelId, afterSeq } = catchUp;
    askAgain(catchUpPosition(catchUp), {
      kind: 'CATCHUP',
      scope: { type: 'CHANNEL', workspaceSlug, channelId },
      afterSeq,
    });
  };

  const askCatchUpAnew = (catchUp: CatchUp) => {
    setStoredRequestAside(workspaceSlug);
    updateAskDraft(workspaceSlug, { catchUp });
    sendCatchUp(catchUp);
  };

  const pathname = usePathname();
  /**
   * A press that has opened a request whose state now is not known: after a reload, or one that was
   * under way when the panel last looked. The usual reads of the request on screen tell. It lasts
   * no longer than the panel, the page behind it and that request on screen.
   */
  const unsettledRef = useRef<{
    requestId: string;
    catchUp: CatchUp;
    pathname: string | null;
    /** How often the cache had heard of the request at the press. */
    heard: number;
  } | null>(null);
  const timesHeard = (id: string) =>
    queryClient.getQueryState(getAiRequestGetQueryKey(id))?.dataUpdateCount ?? 0;
  // Before the paint, so that the old failure is never seen. After every render: it does nothing
  // but for such a press.
  useLayoutEffect(() => {
    const unsettled = unsettledRef.current;
    if (unsettled === null) return;
    if (unsettled.requestId !== requestId || unsettled.pathname !== pathname) {
      unsettledRef.current = null;
      return;
    }
    // A failed read tells nothing, and the next one follows by itself.
    if (!lost && timesHeard(requestId) === unsettled.heard) return;
    unsettledRef.current = null;
    if (!lost && !hasFailed(request.data)) return;
    dropStoredRequest(workspaceSlug, requestId);
    askCatchUpAnew(unsettled.catchUp);
  });

  /** A press of "Catch me up": the summary of this position the panel has, or else a new one. */
  const startCatchUp = ({ channelId, afterSeq }: CatchUp) => {
    // The answer to what is on its way takes the screen over.
    if (getAskDraft(workspaceSlug).sending) return;
    const catchUp = { channelId, afterSeq };
    const known = findStoredCatchUp(workspaceSlug, catchUpPosition(catchUp));
    if (known !== null) {
      const cached = queryClient.getQueryData<AiRequest>(getAiRequestGetQueryKey(known));
      if (!hasFailed(cached)) {
        updateAskDraft(workspaceSlug, { catchUp: null });
        if (known !== requestId) noteReads(NO_READS);
        showStoredRequest(workspaceSlug, known);
        if (cached?.status !== 'DONE') {
          unsettledRef.current = { requestId: known, catchUp, pathname, heard: timesHeard(known) };
        }
        return;
      }
      dropStoredRequest(workspaceSlug, known);
    }
    askCatchUpAnew(catchUp);
  };
  const startCatchUpRef = useRef(startCatchUp);
  useEffect(() => {
    startCatchUpRef.current = startCatchUp;
  });
  const intent = useCatchUpIntent(workspaceSlug);
  useEffect(() => {
    // Taken from the store, so that an effect that runs twice asks once.
    const taken = intent && takeCatchUp(workspaceSlug);
    if (taken) startCatchUpRef.current(taken);
  }, [intent, workspaceSlug]);

  const { catchUp } = draft;
  const isOf = (id: string | null) => draft.retrying !== null && draft.retrying === id;
  const refusalOf = (id: string | null) =>
    draft.retryError?.requestId === id ? draft.retryError.error : null;

  return {
    requestId,
    /** The catch-up that has no request yet: on its way, or refused. */
    catchUp: catchUp && {
      sending: draft.sending && isOf(catchUpPosition(catchUp)),
      error: refusalOf(catchUpPosition(catchUp)),
      retry: () => {
        sendCatchUp(catchUp);
      },
      dismiss: () => {
        // Without its key: the server may have taken the attempt and failed it since, and would
        // answer the next press with that failure.
        const position = catchUpPosition(catchUp);
        updateAskDraft(workspaceSlug, {
          catchUp: null,
          retryKeys: Object.fromEntries(
            Object.entries(getAskDraft(workspaceSlug).retryKeys).filter(([of]) => of !== position),
          ),
        });
      },
    },
    request: requestId === null ? undefined : request.data,
    /** Set while the answer must not be seen: nobody has confirmed it since a reconnect. */
    unconfirmed: isAnswerHidden ? unconfirmed : null,
    /** The answer so far, while it is being written. */
    preview,
    unreachable: silent.requestId === requestId && silent.failures >= AI_POLL_FAILURES_SHOWN,
    draft: draft.text,
    setDraft: (text: string) => {
      updateAskDraft(workspaceSlug, { text });
    },
    sending: draft.sending,
    sendError: draft.error,
    wait: draft.wait,
    retrying: draft.sending && isOf(requestId),
    retryError: refusalOf(requestId),
    /** Asks the failed question on screen again, as a new request. */
    retry: () => {
      const failed = request.data;
      // Gone by now: replaced by another question, or the session has ended.
      if (failed?.id !== readStoredRequestId(workspaceSlug)) return;
      if (!isRetryable(failed)) return;
      const { kind, scope, question, afterSeq } = failed;
      askAgain(failed.id, { kind, scope, question, afterSeq });
    },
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
      // The person wants no summary now, so its end by this is no reason to ask for one.
      unsettledRef.current = null;
      if (requestId !== null) cancel.mutate({ requestId });
    },
    startNew: () => {
      cancel.reset();
      // Nothing is known of it yet, or its answer is out of view: the person can come back to it.
      if (request.data === undefined || isAnswerHidden) setStoredRequestAside(workspaceSlug);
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
      noteReads(NO_READS);
      returnToEarlierRequest(workspaceSlug);
    },
  };
}
