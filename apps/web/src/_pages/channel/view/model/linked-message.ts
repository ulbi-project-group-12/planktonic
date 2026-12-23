import { useCallback, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getSessionStamp, hasApiStatus, messagesList, type MessagesList200 } from '@/shared/api';
import { UNREAD_WINDOW_LIMIT } from './unread-window';

/** The window around the message of a link: the answer to `aroundMessageId`, and the row's `seq`. */
export interface LinkedMessage {
  seq: string;
  page: MessagesList200;
  /** The session the answer belongs to: a sign-out in another tab can come before it is used. */
  sessionStamp: ReturnType<typeof getSessionStamp>;
}

async function fetchLinkedMessage(
  channelId: string,
  messageId: string,
  signal: AbortSignal,
): Promise<LinkedMessage> {
  const sessionStamp = getSessionStamp();
  const page = await messagesList(
    channelId,
    { aroundMessageId: messageId, limit: String(UNREAD_WINDOW_LIMIT) },
    { signal },
  );
  const row = page.messages.find((message) => message.id === messageId);
  // An api older than the parameter drops it and answers with the newest page: not "not found".
  if (!row) throw new Error('The answer does not hold the linked message');
  return { seq: row.seq, page, sessionStamp };
}

interface LinkState {
  key: string | null;
  asked: boolean;
  outcome: 'failed' | 'notFound' | null;
  /** Where the window for this link was opened. */
  seq: string | null;
  /** The reader closed the notice, or went somewhere else before the answer came. */
  closed: boolean;
}

/**
 * The message of a `?message=` link that is not among the loaded rows (UL-861). Such a link carries
 * only an id, and the window (`useUnreadWindow`) opens at a `seq`: this asks the api for the page
 * around the id once, and the caller opens the window with that page.
 *
 * `shown`: the live feed holds the message and shows it by itself (UL-859), nothing is asked.
 * `feedReady`: the feed has its newest page, so a message missing there is really not in it.
 *
 * What came of a link is kept until the address changes, so a refetch of everything (a reconnect)
 * does not ask again, and a feed that reaches the message later does not pull the reader to it.
 */
export function useLinkedMessage({
  channelId,
  messageId,
  shown,
  feedLoaded,
  feedReady,
}: {
  channelId: string;
  messageId: string | null;
  shown: boolean;
  feedLoaded: boolean;
  feedReady: boolean;
}) {
  const key = messageId === null ? null : `${channelId}:${messageId}`;
  const opened: LinkState = { key, asked: false, outcome: null, seq: null, closed: false };
  const [state, setState] = useState<LinkState>(opened);
  let current = state.key === key ? state : opened;
  const open = key !== null && !shown && current.seq === null && !current.closed;
  if (open && feedReady && !current.asked) current = { ...current, asked: true };

  const query = useQuery({
    queryKey: ['channel-linked-message', channelId, messageId ?? ''],
    // Not switched off by a failure: a request paused offline has not been sent, and is only sent
    // later while somebody still wants it.
    enabled: open && current.asked && current.outcome !== 'notFound',
    queryFn: ({ signal }) => fetchLinkedMessage(channelId, messageId ?? '', signal),
    staleTime: Number.POSITIVE_INFINITY,
    // The same link opened again asks again: the message can have changed since.
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (open && current.asked && current.outcome !== 'notFound') {
    if (hasApiStatus(query.error, 404)) {
      current = { ...current, outcome: 'notFound' };
    } else if ((query.failureCount > 0 || query.isPaused) && current.outcome === null) {
      // Said at the first failure: the attempts after it can take a minute, and a channel that is
      // being opened waits for the link. They go on by themselves, and so does a request paused
      // offline once the network is back.
      current = { ...current, outcome: 'failed' };
    }
  }
  if (current !== state) setState(current);

  const { refetch } = query;
  const resolving = open && feedLoaded && current.outcome === null;
  // Read at the call, so `giveUp` keeps its identity: effects of the feed depend on it.
  const waitingRef = useRef(false);
  waitingRef.current = resolving || (open && (query.isFetching || query.isPaused));
  const close = useCallback(() => {
    setState((previous) => ({ ...previous, closed: true }));
  }, []);
  return {
    /** The answer is still to come: what the feed shows meanwhile is not where the link leads. */
    resolving,
    /** What to tell the reader about the link. */
    notice: open ? current.outcome : null,
    retrying: open && query.isFetching,
    offline: query.isPaused,
    /** The answer, until `markOpened` says that the window was opened with it. */
    found: open ? query.data : undefined,
    /** Where the window for this link was opened, `null` before that. */
    seq: current.seq,
    /** The link has led somewhere, or the reader is done with it: the live feed leaves it alone. */
    done: current.seq !== null || current.closed,
    markOpened: useCallback((seq: string) => {
      setState((previous) => ({ ...previous, seq }));
    }, []),
    retry: useCallback(() => void refetch(), [refetch]),
    close,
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
