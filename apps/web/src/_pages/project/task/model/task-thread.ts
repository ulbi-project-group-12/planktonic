import { useEffect, useMemo } from 'react';
import {
  type QueryClient,
  type QueryKey,
  skipToken,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  isStaleCopy,
  MESSAGE_DELETED_EVENT,
  MESSAGE_UPDATED_EVENT,
  type MessageResponse,
  MessageUpdatedEvent,
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  ThreadReplyChangedEvent,
  type ThreadReplyResponse,
} from '@app/contracts';
import { dropTaskSources, refreshTaskSources } from '@/entities/task';
import {
  assertSessionStamp,
  getApiErrorCode,
  getSessionStamp,
  getSocket,
  hasApiStatus,
  registerCatchUp,
  runCatchUp,
  threadsList,
} from '@/shared/api';

/** Replies one request asks for. */
const PAGE = 50;

/** The thread of a task as its card shows it. */
export interface TaskThreadView {
  root: MessageResponse;
  /** By `threadSeq`, each once. Past the first gap stand only own replies (`splitAtGap`). */
  replies: ThreadReplyResponse[];
  /** The thread goes on after the replies that are loaded without a gap. */
  hasMore: boolean;
  /** When the read it comes from was asked for (`nextMoment`). */
  askedAt: number;
  /** The last reply there was when the end was first loaded: what is after it came later. */
  openedAtSeq: number | null;
}

export const taskThreadKey = (channelId: string, rootId: string): QueryKey => [
  'task-thread',
  channelId,
  rootId,
];

let moment = 0;

/** Orders what is asked and what is heard: a later call gives a greater number. */
export function nextMoment(): number {
  moment += 1;
  return moment;
}

/** The thread is gone or closed to the reader. A refusal of the account (`auth.*`) says neither. */
export function isThreadRefusal(error: unknown): boolean {
  return (
    (hasApiStatus(error, 403) || hasApiStatus(error, 404)) &&
    getApiErrorCode(error)?.code.startsWith('auth.') !== true
  );
}

/** The replies loaded without a gap (`threadSeq` counts from 1), and those after one. */
export function splitAtGap(replies: readonly ThreadReplyResponse[]) {
  const gap = replies.findIndex(({ threadSeq }, index) => threadSeq !== index + 1);
  const end = gap === -1 ? replies.length : gap;
  return { loaded: replies.slice(0, end), after: replies.slice(end) };
}

const endOf = (replies: readonly ThreadReplyResponse[]) => splitAtGap(replies).loaded.length;

/** Both lists as one; of two copies of a reply the newer stays. */
function union(
  replies: readonly ThreadReplyResponse[],
  others: readonly ThreadReplyResponse[],
): ThreadReplyResponse[] {
  const byId = new Map(replies.map((reply) => [reply.id, reply]));
  for (const reply of others) {
    const known = byId.get(reply.id);
    if (!known || !isStaleCopy(known, reply)) byId.set(reply.id, reply);
  }
  return [...byId.values()].sort((a, b) => a.threadSeq - b.threadSeq);
}

/**
 * The view after an event about `reply`: a known reply changes in place, the next one is added, and
 * one past a gap only tells that there is more to read. An own reply shows at once, also past a gap.
 */
function withHeard(
  view: TaskThreadView,
  reply: ThreadReplyResponse,
  isOwn: boolean,
): TaskThreadView {
  const isKnown = view.replies.some(({ id }) => id === reply.id);
  const isNext = !view.hasMore && reply.threadSeq === endOf(view.replies) + 1;
  const hasMore = view.hasMore || !(isKnown || isNext);
  if (isOwn || isKnown || isNext) {
    return { ...view, hasMore, replies: union(view.replies, [reply]) };
  }
  return view.hasMore ? view : { ...view, hasMore };
}

/** The card shows no reactions (their events are not followed here). */
const withoutReactions = (root: MessageResponse): MessageResponse => ({
  ...root,
  reactions: undefined,
});

const newerRoot = (known: MessageResponse | null | undefined, root: MessageResponse) =>
  known && isStaleCopy(known, root) ? known : root;

const isSameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

interface ReaderOptions {
  channelId: string;
  rootId: string;
  /** A read has brought the thread. */
  onShown: () => void;
  /** The api refused the thread. Nothing of it is in the cache any more. */
  onRefused: (channelId: string) => void;
  /** An own reply is stored; called before it shows. */
  onOwnReply: () => void;
}

/** The readers of the open cards, by thread: a reply may be answered on another card than it left. */
const following = new Map<string, Set<ThreadReader>>();
const followingKey = (channelId: string, rootId: string) => `${channelId}/${rootId}`.toLowerCase();

/** When the last read that brought a thread was asked for, by thread: it outlives the card. */
const shownAt = new Map<string, number>();

export function readersOf(channelId: string, rootId: string): ThreadReader[] {
  return [...(following.get(followingKey(channelId, rootId)) ?? [])];
}

export interface ThreadReader {
  options: {
    queryKey: QueryKey;
    gcTime: number;
    queryFn: (context: { signal: AbortSignal }) => Promise<TaskThreadView | null>;
  };
  readAgain: () => Promise<void>;
  /** Reads the replies after those loaded. */
  readMore: () => Promise<void>;
  /** Puts the answer to an own reply into the thread. */
  addOwn: (reply: ThreadReplyResponse) => void;
  /**
   * Takes in a refusal of something sent at `sentAt`: the card lets the thread go, and with it the
   * entry and a read on its way. False, with nothing done, when what is shown was asked for later.
   */
  refuse: (sentAt: number) => boolean;
  /** Follows the thread until the returned function is called. */
  follow: () => () => void;
}

/**
 * Takes in a refusal of a reply sent at `sentAt`, whether or not a card is open. True when an open
 * card lets the thread go, and shows it by that.
 *
 * With no card to do it, the cached tasks of the channel lose the message here: a card opened again
 * would show it from the cache, offline for as long as that lasts.
 *
 * When the thread was read after the reply had left, that answer may be the newer one, or access was
 * lost after it. Then nothing is hidden, and the thread of an open card and the tasks are read once
 * more. A read on its way is replaced: it too may be from before the loss.
 */
export function refuseThread(
  queryClient: QueryClient,
  { channelId, rootId }: { channelId: string; rootId: string },
  sentAt: number,
): boolean {
  const readers = readersOf(channelId, rootId);
  const channelIds = [channelId.toLowerCase()];
  if (readers.filter((reader) => reader.refuse(sentAt)).length > 0) return true;
  if (readers.length === 0 && (shownAt.get(followingKey(channelId, rootId)) ?? 0) < sentAt) {
    void dropTaskSources(queryClient, channelIds);
    return false;
  }
  // The cards of one thread share the entry, so one of them reads for all.
  void readers[0]?.readAgain();
  void refreshTaskSources(queryClient, channelIds);
  return false;
}

/**
 * Reads one thread into the cache and keeps it up to date. A second, deliberately smaller reader of
 * the thread api next to the one of the channel page, which a task page may not import; the two share
 * no cache entry. The entry is `null` once the api has refused the thread, and goes with the card.
 */
export function createThreadReader(
  queryClient: QueryClient,
  { channelId, rootId, onShown, onRefused, onOwnReply }: ReaderOptions,
): ThreadReader {
  const queryKey = taskThreadKey(channelId, rootId);
  // What came while a read was on its way: its answer may be from before.
  const heard = new Map<string, { reply: ThreadReplyResponse; isOwn: boolean }>();
  let heardRoot: MessageResponse | null = null;
  /** The next read may start at the end of what is loaded. */
  let isTailRead = false;
  /** A read from the start has failed, so what is loaded may be out of date: the next one is it. */
  let isWholeOwed = false;
  /** The reply a read must reach, if there is one. */
  let goal = 0;

  const cached = () => queryClient.getQueryData<TaskThreadView | null>(queryKey);
  const isReading = () => queryClient.getQueryState(queryKey)?.fetchStatus === 'fetching';
  const write = (view: TaskThreadView | null) => {
    queryClient.setQueryData<TaskThreadView | null>(queryKey, view);
  };

  const options = {
    queryKey,
    gcTime: 0,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<TaskThreadView | null> => {
      const stamp = getSessionStamp();
      const askedAt = nextMoment();
      const before = cached();
      const end = before ? endOf(before.replies) : 0;
      const isWhole = !isTailRead || isWholeOwed;
      let after = isWhole ? 0 : end;
      isTailRead = false;
      isWholeOwed = isWhole;
      goal = Math.max(goal, end);
      // An own reply waits for the first view: its field is cleared already, so it must show.
      for (const [id, { isOwn }] of heard) if (!isOwn) heard.delete(id);
      // Own replies the pages below do not reach. Their edit or delete may have been missed.
      let apart = isWhole
        ? union(
            [...heard.values()].map(({ reply }) => reply),
            before?.replies ?? [],
          ).filter(({ threadSeq }) => threadSeq > goal)
        : [];
      heardRoot = null;
      const read: ThreadReplyResponse[] = [];
      try {
        while (apart[0]) {
          const from = apart[0].threadSeq;
          const page = await threadsList(
            channelId,
            rootId,
            { afterThreadSeq: String(from - 1), limit: String(PAGE) },
            { signal },
          );
          assertSessionStamp(stamp);
          // Only these: past the gap stand own replies alone, the rest comes when it is read up to.
          const ids = new Set(apart.map(({ id }) => id));
          read.push(...page.replies.filter(({ id }) => ids.has(id)));
          const last = Math.max(from, page.replies.at(-1)?.threadSeq ?? 0);
          apart = apart.filter(({ threadSeq }) => threadSeq > last);
        }
        for (;;) {
          const page = await threadsList(
            channelId,
            rootId,
            { afterThreadSeq: String(after), limit: String(PAGE) },
            { signal },
          );
          // A late page must not reach the next account.
          assertSessionStamp(stamp);
          read.push(...page.replies);
          const known = cached();
          const replies = union(read, known?.replies ?? []);
          let view: TaskThreadView = {
            root: withoutReactions(newerRoot(heardRoot, newerRoot(known?.root, page.root))),
            replies,
            hasMore: page.hasMore || endOf(replies) < replies.length,
            askedAt,
            openedAtSeq: null,
          };
          const news = [...heard.values()].sort((a, b) => a.reply.threadSeq - b.reply.threadSeq);
          for (const { reply, isOwn } of news) view = withHeard(view, reply, isOwn);
          const last = page.replies.at(-1)?.threadSeq ?? 0;
          // A page that brings nothing further, whatever it says of more, would be asked for for ever.
          const isStuck = last <= after;
          after = Math.max(after, last);
          // On to the goal, and past the end of the page when more has been heard of meanwhile.
          const isDone = isStuck || (page.hasMore && after >= goal);
          if (!view.hasMore || isDone) {
            shownAt.set(followingKey(channelId, rootId), askedAt);
            isWholeOwed = false;
            onShown();
            const openedAtSeq = known?.openedAtSeq ?? (view.hasMore ? null : endOf(view.replies));
            return { ...view, openedAtSeq };
          }
        }
      } catch (error) {
        if (signal.aborted || stamp !== getSessionStamp() || !isThreadRefusal(error)) throw error;
        onRefused(channelId);
        return null;
      }
    },
  };

  /** Reads on from the end. A read on its way does it too: it takes in what is heard meanwhile. */
  const readTail = async () => {
    if (isReading()) return;
    isTailRead = true;
    await queryClient.refetchQueries({ queryKey, exact: true });
  };

  /** Reads everything that is loaded again: an edit or a delete may have been missed. */
  const readAgain = async () => {
    // Also a first read: it may be from before the connection that the events come by.
    await queryClient.cancelQueries({ queryKey, exact: true });
    isTailRead = false;
    await queryClient.refetchQueries({ queryKey, exact: true });
  };

  const apply = (reply: ThreadReplyResponse, isOwn: boolean) => {
    const other = heard.get(reply.id);
    const view = cached();
    const wasOwn = isOwn || other?.isOwn === true;
    // An own reply is kept for a later read when there is nothing to show it in.
    if (isReading() || (wasOwn && !view)) {
      const isStale = other && isStaleCopy(other.reply, reply);
      heard.set(reply.id, { reply: isStale ? other.reply : reply, isOwn: wasOwn });
    }
    if (!view) return;
    const next = withHeard(view, reply, isOwn);
    write(next);
    if (next.hasMore && !view.hasMore) void runCatchUp(readTail);
  };

  const reader: ThreadReader = {
    options,
    readAgain,
    readMore: () => {
      goal = endOf(cached()?.replies ?? []) + 1;
      return readTail();
    },
    addOwn: (reply) => {
      onOwnReply();
      apply(reply, true);
    },
    refuse: (sentAt) => {
      const view = cached();
      if (view && view.askedAt > sentAt) return false;
      onRefused(channelId);
      return true;
    },
    follow: () => {
      const key = followingKey(channelId, rootId);
      const readers = following.get(key) ?? new Set();
      following.set(key, readers.add(reader));
      const socket = getSocket();
      const onReply = (payload: unknown) => {
        const event = ThreadReplyChangedEvent.safeParse(payload);
        if (!event.success) {
          console.warn('task thread: ignored an invalid reply event', event.error);
          return;
        }
        const { reply } = event.data;
        if (isSameId(reply.channelId, channelId) && isSameId(reply.parentId, rootId)) {
          apply(reply, false);
        }
      };
      const onMessage = (payload: unknown) => {
        const event = MessageUpdatedEvent.safeParse(payload);
        if (!event.success || !isSameId(event.data.message.id, rootId)) return;
        heardRoot = newerRoot(heardRoot, event.data.message);
        const view = cached();
        if (view) write({ ...view, root: withoutReactions(newerRoot(view.root, heardRoot)) });
      };
      socket.on(THREAD_REPLY_NEW_EVENT, onReply);
      socket.on(THREAD_REPLY_UPDATED_EVENT, onReply);
      socket.on(THREAD_REPLY_DELETED_EVENT, onReply);
      socket.on(MESSAGE_UPDATED_EVENT, onMessage);
      socket.on(MESSAGE_DELETED_EVENT, onMessage);
      const unregister = registerCatchUp(readAgain);
      return () => {
        socket.off(THREAD_REPLY_NEW_EVENT, onReply);
        socket.off(THREAD_REPLY_UPDATED_EVENT, onReply);
        socket.off(THREAD_REPLY_DELETED_EVENT, onReply);
        socket.off(MESSAGE_UPDATED_EVENT, onMessage);
        socket.off(MESSAGE_DELETED_EVENT, onMessage);
        unregister();
        readers.delete(reader);
        if (readers.size > 0) return;
        following.delete(key);
        // What was shown must not come back unread when the thread is offered again at once.
        if (cached()) write(null);
      };
    },
  };
  return reader;
}

/** The thread of an open card, kept live; nothing is asked for without a `target`. */
export function useTaskThread(
  target: { channelId: string; rootId: string } | null,
  onShown: ReaderOptions['onShown'],
  onRefused: ReaderOptions['onRefused'],
  onOwnReply: ReaderOptions['onOwnReply'],
) {
  const queryClient = useQueryClient();
  const channelId = target?.channelId;
  const rootId = target?.rootId;
  const reader = useMemo(
    () =>
      channelId !== undefined && rootId !== undefined
        ? createThreadReader(queryClient, { channelId, rootId, onShown, onRefused, onOwnReply })
        : null,
    [queryClient, channelId, rootId, onShown, onRefused, onOwnReply],
  );
  const query = useQuery<TaskThreadView | null>(
    reader?.options ?? { queryKey: ['task-thread'], queryFn: skipToken },
  );
  useEffect(() => reader?.follow(), [reader]);
  return { reader, query };
}
