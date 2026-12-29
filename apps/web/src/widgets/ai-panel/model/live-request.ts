import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import { useStore } from 'zustand';
import {
  AI_DELTA_EVENT,
  AI_STATUS_EVENT,
  AiDeltaEvent,
  AiStatusEvent,
  CHANNEL_REMOVED_EVENT,
  isAiTerminalStatus,
  PROJECT_REMOVED_EVENT,
} from '@app/contracts';
import {
  getAiRequestGetQueryKey,
  getSessionStamp,
  getSocket,
  registerCatchUp,
  runCatchUp,
  sessionStore,
  type AiRequest,
  type AppSocket,
} from '@/shared/api';
import {
  addAnswerPiece,
  breakAnswerPreviews,
  FOLLOWED_LIMITS,
  keepAnswerPreview,
  restartAnswerPreview,
  UNNAMED_LIMITS,
} from './answer-preview';
import { getAskDraft } from './ask-drafts';
import { readStoredRequestId } from './stored-request';

/** What the panel is busy with, asked anew at every event. */
export interface FollowedQuestion {
  /** The question on screen. */
  requestId: () => string | null;
  /** A question is on its way: its id is not known yet, and its events may come first. */
  isSending: () => boolean;
  /** A valid event of the question on screen came: the api can be heard, whatever the reads do. */
  onHeard: (requestId: string) => void;
  /** `false` while the wait a `429` asked for lasts; the poll reads once it is over. */
  mayRead: (requestId: string) => boolean;
}

/**
 * Reads the request, whatever read is under way: that one may be older than what is known now. Not
 * while the api has asked to wait.
 */
async function readAgain(
  queryClient: QueryClient,
  requestId: string,
  session: string,
  followed: FollowedQuestion,
): Promise<void> {
  if (session !== getSessionStamp() || !followed.mayRead(requestId)) return;
  const filters = { queryKey: getAiRequestGetQueryKey(requestId), exact: true };
  await queryClient.cancelQueries(filters);
  // Again after the wait: the session may end during it.
  if (session !== getSessionStamp()) return;
  await queryClient.refetchQueries({ ...filters, type: 'active' });
}

/**
 * `ai:status`. Only a request this tab has asked for is touched, and never one that has ended.
 *
 * | Event               | Cached              | Action                                          |
 * |---------------------|---------------------|-------------------------------------------------|
 * | any                 | nothing, no query   | ignored                                         |
 * | any                 | terminal            | ignored                                         |
 * | terminal            | anything else       | read: the event carries no answer               |
 * | `QUEUED`            | `RUNNING`           | read: a late event, or the api runs it again    |
 * | `RUNNING`           | `RUNNING`           | written, preview anew: `QUEUED` may be lost     |
 * | `QUEUED`, `RUNNING` | `QUEUED`            | written; a read under way is replaced           |
 * | `QUEUED`, `RUNNING` | first read under way| that read is replaced: it may be older          |
 * | `QUEUED`, `RUNNING` | first read failed   | ignored: the next poll reads                    |
 */
export function applyAiStatus(
  queryClient: QueryClient,
  payload: unknown,
  session: string,
  followed: FollowedQuestion,
): void {
  if (session !== getSessionStamp()) return;
  const parsed = AiStatusEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('ai:status: ignored an invalid payload', parsed.error);
    return;
  }
  const { requestId, ...state } = parsed.data;
  if (requestId === followed.requestId()) followed.onHeard(requestId);
  const queryKey = getAiRequestGetQueryKey(requestId);
  const query = queryClient.getQueryCache().find<AiRequest>({ queryKey });
  const cached = query?.state.data;
  if (cached && isAiTerminalStatus(cached.status)) return;
  // The api says `RUNNING` once per run.
  if (state.status === 'QUEUED' || (state.status === 'RUNNING' && cached?.status === 'RUNNING')) {
    restartAnswerPreview(requestId);
  }
  if (!query) return;

  const isReading = query.state.fetchStatus !== 'idle';
  const isNews =
    isAiTerminalStatus(state.status) || (state.status === 'QUEUED' && cached?.status === 'RUNNING');
  if (cached && !isNews) {
    queryClient.setQueryData<AiRequest>(queryKey, (request) =>
      request ? { ...request, etaMs: undefined, ...state } : undefined,
    );
  }
  if (isNews || isReading) {
    void runCatchUp(() => readAgain(queryClient, requestId, session, followed));
  }
}

/** `ai:delta`: a piece for the question on screen, or for one whose id is not known yet. */
export function applyAiDelta(
  queryClient: QueryClient,
  payload: unknown,
  session: string,
  followed: FollowedQuestion,
): void {
  if (session !== getSessionStamp()) return;
  const parsed = AiDeltaEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('ai:delta: ignored an invalid payload', parsed.error);
    return;
  }
  const { requestId, ...piece } = parsed.data;
  if (requestId === followed.requestId()) {
    followed.onHeard(requestId);
    const cached = queryClient.getQueryData<AiRequest>(getAiRequestGetQueryKey(requestId));
    if (cached && isAiTerminalStatus(cached.status)) return;
    addAnswerPiece(requestId, piece, FOLLOWED_LIMITS);
  } else if (followed.isSending()) {
    addAnswerPiece(requestId, piece, UNNAMED_LIMITS);
  }
}

/**
 * Listens to the events of the session it is called in. What is sent while the connection is down is
 * never repeated: the preview goes with the connection, and every `connect` reads the question on
 * screen; a finished one is read by the catch-up of the access events (`entities/channel`). With a
 * lost channel or project goes what was written before: the api checks each piece only as it sends it.
 */
export function subscribeToAiEvents(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
  followed: FollowedQuestion,
): () => void {
  const session = getSessionStamp();
  const onStatus = (payload: unknown) => {
    applyAiStatus(queryClient, payload, session, followed);
  };
  const onDelta = (payload: unknown) => {
    applyAiDelta(queryClient, payload, session, followed);
  };
  const unregister = registerCatchUp(async () => {
    const requestId = followed.requestId();
    if (requestId === null || session !== getSessionStamp()) return;
    const cached = queryClient.getQueryData<AiRequest>(getAiRequestGetQueryKey(requestId));
    if (cached && isAiTerminalStatus(cached.status)) return;
    await readAgain(queryClient, requestId, session, followed);
  });
  socket.on('disconnect', breakAnswerPreviews);
  socket.on(CHANNEL_REMOVED_EVENT, breakAnswerPreviews);
  socket.on(PROJECT_REMOVED_EVENT, breakAnswerPreviews);
  socket.on(AI_STATUS_EVENT, onStatus);
  socket.on(AI_DELTA_EVENT, onDelta);
  return () => {
    unregister();
    socket.off('disconnect', breakAnswerPreviews);
    socket.off(CHANNEL_REMOVED_EVENT, breakAnswerPreviews);
    socket.off(PROJECT_REMOVED_EVENT, breakAnswerPreviews);
    socket.off(AI_STATUS_EVENT, onStatus);
    socket.off(AI_DELTA_EVENT, onDelta);
    // Nobody hears the pieces from here on.
    keepAnswerPreview(null);
  };
}

/**
 * Follows the questions of a workspace over the socket while the panel is open and somebody is
 * signed in. Tied to the session and not only to "signed in": an account can follow another one
 * without a sign-out between them. `onHeard` and `mayRead` must be stable.
 */
export function useAiLiveRequest(
  workspaceSlug: string,
  onHeard: FollowedQuestion['onHeard'],
  mayRead: FollowedQuestion['mayRead'],
): void {
  const queryClient = useQueryClient();
  const signedIn = useStore(sessionStore, (state) => state.accessToken !== undefined);
  const session = useSyncExternalStore(sessionStore.subscribe, getSessionStamp, () => '');
  useEffect(
    () =>
      signedIn
        ? subscribeToAiEvents(queryClient, getSocket(), {
            requestId: () => readStoredRequestId(workspaceSlug),
            isSending: () => getAskDraft(workspaceSlug).sending,
            onHeard,
            mayRead,
          })
        : undefined,
    [queryClient, signedIn, session, workspaceSlug, onHeard, mayRead],
  );
}
