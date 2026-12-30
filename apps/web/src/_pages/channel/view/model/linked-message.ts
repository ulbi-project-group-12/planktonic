import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getApiErrorCode,
  getSessionStamp,
  isAccessRefusal,
  messagesList,
  type MessagesList200,
} from '@/shared/api';
import { type FollowedChanges, followMessageChanges, reactionMoment } from './message-copies';
import { UNREAD_WINDOW_LIMIT } from './unread-window';

/** The window around the message of a link: the answer to `aroundMessageId`, and the row's `seq`. */
export interface LinkedMessage {
  seq: string;
  page: MessagesList200;
  /** The session the answer belongs to: a sign-out in another tab can come before it is used. */
  sessionStamp: ReturnType<typeof getSessionStamp>;
  /** When it was asked for, for `withHeard`. */
  since: number;
}

function unfollow(followed: { current: FollowedChanges | null }): void {
  followed.current?.stop();
  followed.current = null;
}

/** Every lookup in one channel. */
export function linkedMessagesKey(channelId: string) {
  return ['channel-linked-message', channelId] as const;
}

async function fetchLinkedMessage(
  channelId: string,
  messageId: string,
  signal: AbortSignal,
): Promise<LinkedMessage> {
  const sessionStamp = getSessionStamp();
  const since = reactionMoment();
  const page = await messagesList(
    channelId,
    { aroundMessageId: messageId, limit: String(UNREAD_WINDOW_LIMIT) },
    { signal },
  );
  const row = page.messages.find((message) => message.id === messageId);
  // An api older than the parameter drops it and answers with the newest page: not "not found".
  if (!row) throw new Error('The answer does not hold the linked message');
  return { seq: row.seq, page, sessionStamp, since };
}

interface LinkState {
  key: string | null;
  asked: boolean;
  outcome: 'failed' | 'notFound' | null;
  /** Where the window for this link was opened. */
  seq: string | null;
  /** The reader closed the notice, or went somewhere else before the answer came. */
  closed: boolean;
  /** How many times Retry was pressed. */
  retries: number;
}

/**
 * The message of a `?message=` link that is not among the loaded rows (UL-861). Such a link carries
 * only an id, and the window (`useUnreadWindow`) opens at a `seq`: this asks the api for the page
 * around the id once, and the caller opens the window with that page. A pin takes the same way
 * (UL-865); `target.key` tells one press of it from the next.
 *
 * `shown`: the live feed holds the message and shows it by itself (UL-859), nothing is asked.
 * `feedReady`: the feed has its newest page, so a message missing there is really not in it, or
 * could not load it and an open window stands in for it (`feedLoaded` then too).
 *
 * `refused`: the api refuses the channel (`useChannelRefused`). Nothing is asked until that is over,
 * and an answer from before it waits as well.
 *
 * What came of a link is kept until the address changes, so a refetch of everything (a reconnect)
 * does not ask again, and a feed that reaches the message later does not pull the reader to it.
 */
export function useLinkedMessage({
  channelId,
  target,
  shown,
  feedLoaded,
  feedReady,
  refused,
}: {
  channelId: string;
  target: { key: string; messageId: string } | null;
  shown: boolean;
  feedLoaded: boolean;
  feedReady: boolean;
  refused: boolean;
}) {
  const key = target?.key ?? null;
  const messageId = target?.messageId ?? '';
  const opened: LinkState = {
    key,
    asked: false,
    outcome: null,
    seq: null,
    closed: false,
    retries: 0,
  };
  const [state, setState] = useState<LinkState>(opened);
  let current = state.key === key ? state : opened;
  const open = key !== null && !shown && current.seq === null && !current.closed;
  if (open && !refused && feedReady && !current.asked) current = { ...current, asked: true };

  const query = useQuery({
    queryKey: [...linkedMessagesKey(channelId), key ?? ''],
    // Not switched off by a failure: a request paused offline has not been sent, and is only sent
    // later while somebody still wants it.
    enabled: open && !refused && current.asked && current.outcome !== 'notFound',
    queryFn: ({ signal }) => fetchLinkedMessage(channelId, messageId, signal),
    staleTime: Number.POSITIVE_INFINITY,
    // The same link opened again asks again: the message can have changed since.
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (open && current.asked && current.outcome !== 'notFound') {
    if (getApiErrorCode(query.error)?.code === 'message.not_found') {
      current = { ...current, outcome: 'notFound' };
    } else if (isAccessRefusal(query.error)) {
      // Says nothing about the message: it is looked up once the channel can be read again.
    } else if ((query.failureCount > 0 || query.isPaused) && current.outcome === null) {
      // Said at the first failure: the attempts after it can take a minute, and a channel that is
      // being opened waits for the link. They go on by themselves, and so does a request paused
      // offline once the network is back.
      current = { ...current, outcome: 'failed' };
    }
  }
  if (current !== state) setState(current);

  // What is edited or deleted while an answer is on its way, until it is used. Nothing is kept once
  // there is none to come: not found, or the last attempt failed.
  const queryClient = useQueryClient();
  const followedRef = useRef<FollowedChanges | null>(null);
  const follow = useCallback(() => {
    followedRef.current ??= followMessageChanges(queryClient, channelId);
  }, [channelId, queryClient]);
  const awaited =
    open && current.outcome !== 'notFound' && !(query.isError && query.fetchStatus === 'idle');
  useEffect(() => {
    // Asked again at each Retry too: one that failed at once has changed nothing else.
    if (awaited) follow();
    else unfollow(followedRef);
  }, [awaited, current.retries, follow]);
  useEffect(
    () => () => {
      unfollow(followedRef);
    },
    [follow],
  );

  const { refetch } = query;
  const resolving = open && feedLoaded && current.outcome === null;
  // Read at the call, so `giveUp` keeps its identity: effects of the feed depend on it.
  const waitingRef = useRef(false);
  const offline = open && query.isPaused;
  // Also before the first page of the feed: nothing has been asked yet, but it will be.
  waitingRef.current = (open && current.outcome === null) || offline || (open && query.isFetching);
  const close = useCallback(() => {
    setState((previous) => ({ ...previous, closed: true }));
  }, []);
  return {
    /** The answer is still to come: what the feed shows meanwhile is not where the link leads. */
    resolving,
    /** What to tell the reader about the link. */
    notice: open ? current.outcome : null,
    retrying: open && query.isFetching,
    /** The lookup waits for a connection. */
    offline,
    /** The answer, until `markOpened` says that the window was opened with it. */
    found: open && !refused ? query.data : undefined,
    /** What was edited or deleted since `found` was asked for: it may be from before that. */
    changes: useCallback(() => followedRef.current?.changes() ?? [], []),
    /** The rows of `found` with the reactions heard since then. */
    withReactions: useCallback(
      ({ page, since }: LinkedMessage) =>
        followedRef.current?.withHeard(page.messages, since) ?? page.messages,
      [],
    ),
    /** Where the window for this link was opened, `null` before that. */
    seq: current.seq,
    /** The link has led somewhere, or the reader is done with it: the live feed leaves it alone. */
    done: current.seq !== null || current.closed,
    markOpened: useCallback((seq: string) => {
      setState((previous) => ({ ...previous, seq }));
    }, []),
    retry: useCallback(() => {
      setState((previous) => ({ ...previous, retries: previous.retries + 1 }));
      follow();
      void refetch();
    }, [follow, refetch]),
    /** Changes with every press of Retry. */
    retries: current.retries,
    close,
    /** The answer is still to come, by itself: nobody has to ask again. */
    isWaiting: useCallback(() => waitingRef.current, []),
    /**
     * The reader went on to something else in the feed: a late answer must not take them away.
     * Nothing to give up once every attempt has failed: the notice stays, and its Retry works.
     * Returns whether there was.
     */
    giveUp: useCallback(() => {
      const waiting = waitingRef.current;
      if (waiting) close();
      return waiting;
    }, [close]),
  };
}
