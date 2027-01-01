import { notifyManager, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query';
import {
  isStaleCopy,
  type MessageReaction,
  type MessageResponse,
  type MessageTask,
} from '@app/contracts';
import { getSessionStamp, sessionStore } from '@/shared/api';

/** What a channel message and a thread reply have in common: a reply has no `seq`. */
export type MessageCopy = Omit<MessageResponse, 'seq'>;

/**
 * The server's copy of a message, with the history-only fields of the cached one it replaces:
 * task plaques (UL-284), the thread summary (UL-242) and reaction chips (UL-246). A tombstone
 * shows no chips, so they are not carried onto one. Nor onto a copy from a history read
 * (`fromHistory`): a history read always has the chips, so a missing list means the last reaction
 * was taken back.
 */
export function keepReadOnlyFields<T extends MessageCopy>(
  cached: MessageCopy,
  message: T,
  fromHistory = false,
): T {
  let next = message;
  if (next.tasks === undefined && cached.tasks !== undefined) {
    next = { ...next, tasks: cached.tasks };
  }
  if (next.thread === undefined && cached.thread !== undefined) {
    next = { ...next, thread: cached.thread };
  }
  if (
    !fromHistory &&
    next.reactions === undefined &&
    cached.reactions !== undefined &&
    next.deletedAt === null
  ) {
    next = { ...next, reactions: cached.reactions };
  }
  // A tombstone comes without its pull request: the row stays signed "GitHub" (UL-332), not by
  // the stand-in, until the message is read from the server again.
  if (next.deletedAt !== null && next.pullRequest === undefined && cached.pullRequest) {
    next = { ...next, pullRequest: cached.pullRequest };
  }
  return next;
}

/**
 * The same rows, each in the newest copy there is: a row that is known in a newer one (a tombstone,
 * a higher version, see `isStaleCopy`) takes that one. Nothing is added, and with nothing to replace
 * `messages` itself is returned.
 *
 * `cached` are rows from another place in the cache, with all their read-only fields. `changes` come
 * from events and answers, which do not carry those: a change takes them from the copy it replaces.
 */
export function withNewerCopies<T extends MessageCopy>(
  messages: T[],
  cached: Iterable<T>,
  changes: Iterable<MessageCopy> = [],
): T[] {
  const known = new Map<string, { copy: MessageCopy; complete: boolean }>();
  for (const copy of cached) {
    const other = known.get(copy.id);
    if (!other || isStaleCopy(copy, other.copy)) known.set(copy.id, { copy, complete: true });
  }
  for (const change of changes) {
    const other = known.get(change.id);
    if (!other) {
      known.set(change.id, { copy: change, complete: false });
    } else if (isStaleCopy(change, other.copy)) {
      known.set(change.id, { ...other, copy: keepReadOnlyFields(other.copy, change) });
    }
  }
  const rows = messages.map((row) => {
    const newer = known.get(row.id);
    return newer && isStaleCopy(newer.copy, row)
      ? // The same id is the same kind of message.
        keepReadOnlyFields(row, newer.copy as T, newer.complete)
      : row;
  });
  return rows.some((row, index) => row !== messages[index]) ? rows : messages;
}

/** `withNewerCopies` for the pages of a feed that was read while `current` was in the cache. */
export function withNewerPages<Data extends { pages: { messages: MessageResponse[] }[] }>(
  current: Data | undefined,
  incoming: Data,
  changes: readonly MessageCopy[],
): Data {
  const cached = current?.pages.flatMap((page) => page.messages) ?? [];
  const pages = incoming.pages.map((page) => {
    const messages = withNewerCopies(page.messages, cached, changes);
    return messages === page.messages ? page : { ...page, messages };
  });
  return pages.some((page, index) => page !== incoming.pages[index])
    ? { ...incoming, pages }
    : incoming;
}

/** The message with the plaque of a task made from it, or itself when the plaque is there already. */
export function withTask<T extends MessageCopy>(message: T, task: MessageTask): T {
  const tasks = message.tasks ?? [];
  return tasks.some(({ key }) => key === task.key)
    ? message
    : { ...message, tasks: [...tasks, task] };
}

/** A task made from a message. */
export interface NewMessageTask {
  messageId: string;
  task: MessageTask;
}

/** Passes what is heard in a channel on to whoever reads a page of it. */
function channelNotes<T>() {
  type Follower = (channelId: string, value: T) => void;
  const followers = new WeakMap<QueryClient, Set<Follower>>();
  return {
    note: (queryClient: QueryClient, channelId: string, value: T): void => {
      for (const follower of followers.get(queryClient) ?? []) follower(channelId, value);
    },
    follow: (queryClient: QueryClient, channelId: string, listener: (value: T) => void) => {
      const id = channelId.toLowerCase();
      const follower: Follower = (changedIn, value) => {
        if (changedIn.toLowerCase() === id) listener(value);
      };
      const all = followers.get(queryClient) ?? new Set<Follower>();
      followers.set(queryClient, all);
      all.add(follower);
      return () => {
        all.delete(follower);
      };
    },
  };
}

const messageNotes = channelNotes<MessageCopy>();

/** Tells whoever is reading a page of the channel that a message or a reply was edited or deleted. */
export const noteMessageChange = messageNotes.note;

/** Calls the listener with every edit and delete in a channel; returns the unsubscribe. */
export const onMessageChange = messageNotes.follow;

const taskNotes = channelNotes<NewMessageTask>();

/** Tells the same ones that a task was made from a message. */
export const noteMessageTask = taskNotes.note;

/** Calls the listener with every task made from a message of a channel; returns the unsubscribe. */
export const onMessageTask = taskNotes.follow;

/** The reactions of a message after one of them was put or taken back. */
export interface ReactionChange {
  messageId: string;
  /** Which emojis this reader has now, as far as the change tells: nothing when it is another's. */
  mine?: ReadonlyMap<string, boolean>;
  /** All of them, without `mine` of the others, which a `reaction:changed` does not know. */
  reactions: readonly Pick<MessageReaction, 'emoji' | 'count'>[];
}

const reactionNotes = channelNotes<ReactionChange & { at: number }>();
let lastMoment = 0;

/** Tells whoever is reading a page of the channel that the reactions of a message have changed. */
export function noteReactionChange(
  queryClient: QueryClient,
  channelId: string,
  change: ReactionChange,
): void {
  lastMoment += 1;
  reactionNotes.note(queryClient, channelId, { ...change, at: lastMoment });
}

/**
 * The moment a request is sent, for `withHeard`. A reaction heard before it was stored before
 * it, so the answer has it; one heard after it may be missing there. Each call is a later moment,
 * so they also tell which of two requests was sent last.
 */
export function reactionMoment(): number {
  lastMoment += 1;
  return lastMoment;
}

/** What was heard about the reactions of one message. */
interface HeardReactions {
  at: number;
  reactions: ReactionChange['reactions'];
  /** This reader's own changes, by emoji. */
  own: Map<string, { at: number; mine: boolean }>;
}

function addHeardReactions(
  heard: Map<string, HeardReactions>,
  { messageId, mine, reactions, at }: ReactionChange & { at: number },
): void {
  const own = heard.get(messageId)?.own ?? new Map<string, { at: number; mine: boolean }>();
  for (const [emoji, has] of mine ?? []) own.set(emoji, { at, mine: has });
  heard.set(messageId, { at, reactions, own });
}

/**
 * The rows of an answer with the reactions heard since it was asked for, as if the rows had been
 * loaded by then: the counts of the last change, `mine` from the answer or a later own change.
 */
function withHeardReactions<T extends MessageCopy>(
  rows: T[],
  heard: ReadonlyMap<string, HeardReactions>,
  since: number,
): T[] {
  const next = rows.map((row) => {
    const last = heard.get(row.id);
    if (!last || last.at <= since || row.deletedAt !== null) return row;
    const reactions = last.reactions.map(({ emoji, count }) => {
      const own = last.own.get(emoji);
      const mine =
        own && own.at > since
          ? own.mine
          : (row.reactions?.some((chip) => chip.emoji === emoji && chip.mine) ?? false);
      return { emoji, count, mine };
    });
    return { ...row, reactions };
  });
  return next.some((row, index) => row !== rows[index]) ? next : rows;
}

/** The rows of an answer with the plaques of the tasks made while it was on its way. */
function withHeardTasks<T extends MessageCopy>(rows: T[], tasks: readonly NewMessageTask[]): T[] {
  const next = rows.map((row) =>
    tasks.reduce(
      (copy, { messageId, task }) => (messageId === copy.id ? withTask(copy, task) : copy),
      row,
    ),
  );
  return next.some((row, index) => row !== rows[index]) ? next : rows;
}

/** The edits and deletes since a page was asked for. */
export interface FollowedChanges {
  /** The newest copy of each message that has changed. */
  changes: () => MessageCopy[];
  /** The tasks made from messages of the channel. */
  tasks: () => NewMessageTask[];
  /** More messages have changed than are kept: what was read has to be read again. */
  isCut: () => boolean;
  /**
   * The rows of an answer asked for at `since` (`reactionMoment`) with the reactions heard after
   * it, and the plaques of the tasks made meanwhile. Neither changes `version`, so
   * `withNewerCopies` cannot tell. Goes before it: a newer copy of a row takes both from here, and
   * a tombstone takes no chips. To be called as the rows are written, before `stop`.
   */
  withHeard: <T extends MessageCopy>(rows: T[], since: number) => T[];
  /** Ends it and forgets the messages. */
  stop: () => void;
}

interface FollowOptions {
  /** Which messages the page can hold; by default those of the feed, so no replies in threads. */
  isWanted?: (message: MessageCopy) => boolean;
  /** How many messages are kept; the oldest go first. */
  limit?: number;
}

const isInFeed = (message: MessageCopy) => !('parentId' in message);

/**
 * Collects the edits and deletes in a channel while a page of it is being read. The api may have
 * read that page before they were made, and the cache holds none of its rows yet to be patched:
 * `withNewerCopies` puts them right as the page comes into use. The end of the session ends it too.
 * Reactions are collected for the feed only (replies have none), one small entry per message.
 */
export function followMessageChanges(
  queryClient: QueryClient,
  channelId: string,
  { isWanted = isInFeed, limit = Infinity }: FollowOptions = {},
): FollowedChanges {
  const newest = new Map<string, MessageCopy>();
  let cut = false;
  const unfollow = onMessageChange(queryClient, channelId, (message) => {
    if (!isWanted(message)) return;
    const other = newest.get(message.id);
    if (!other || isStaleCopy(message, other)) newest.set(message.id, message);
    const [oldest] = newest.keys();
    if (newest.size > limit && oldest !== undefined) {
      newest.delete(oldest);
      cut = true;
    }
  });
  const tasks: NewMessageTask[] = [];
  const unfollowTasks = onMessageTask(queryClient, channelId, (change) => {
    tasks.push(change);
  });
  const heard = new Map<string, HeardReactions>();
  const unfollowReactions =
    isWanted === isInFeed
      ? reactionNotes.follow(queryClient, channelId, (change) => {
          addHeardReactions(heard, change);
        })
      : undefined;
  const stamp = getSessionStamp();
  const stop = () => {
    unfollow();
    unfollowTasks();
    unfollowReactions?.();
    unsubscribe();
    newest.clear();
    tasks.length = 0;
    heard.clear();
  };
  const unsubscribe = sessionStore.subscribe(() => {
    if (stamp !== getSessionStamp()) stop();
  });
  return {
    changes: () => [...newest.values()],
    tasks: () => [...tasks],
    isCut: () => cut,
    withHeard: (rows, since) => withHeardTasks(withHeardReactions(rows, heard, since), tasks),
    stop,
  };
}

/**
 * How many changed messages one read remembers. With more of them its answer can hold an old copy
 * that nothing tells apart, so it is not used, and another read follows.
 */
export const READ_CHANGES_LIMIT = 200;

/** A read of a paged query that is on its way: one page, or all of them one after another. */
export interface QueryRead {
  /** What was edited or deleted since it began. */
  changes: () => MessageCopy[];
  /** The tasks made from messages of the channel since it began. */
  tasks: () => NewMessageTask[];
  /**
   * The pages the api has answered with, each with the moment it was asked for. The other ones of
   * its result are older cached pages.
   */
  pages: WeakMap<object, number>;
  /**
   * The result with the reactions and tasks heard meanwhile (`FollowedChanges.withHeard`). Without a
   * page of this read it is a write into the cache by hand, and stays as it is. A row that was
   * reread after its page was asked for is taken from `current`, where it has been written.
   */
  withHeard: <Data extends { pages: { messages: MessageResponse[] }[] }>(
    result: Data,
    current?: Data,
  ) => Data;
  /**
   * Another request, sent at `since`, has brought these rows into the cache. What does not raise
   * `version` (reactions, the thread summary) is newer there than in the pages asked for before.
   */
  noteReread: (rows: readonly MessageCopy[], since: number) => void;
}

/** One request of a read. */
export interface QueryReadRequest extends QueryRead {
  /**
   * Takes an answer of the api, or the page made of it. Throws `ChangesLostError` when it cannot be
   * put right.
   */
  take: <Page extends object>(page: Page) => Page;
}

/** More messages have changed during a read than it remembers (`READ_CHANGES_LIMIT`). */
export class ChangesLostError extends Error {
  constructor() {
    super('Too many messages changed during the read');
    this.name = 'ChangesLostError';
  }
}

const reads = new WeakMap<
  Query,
  QueryRead & { signal: AbortSignal; isCut: () => boolean; end: () => void }
>();

/**
 * For the `queryFn` of a paged query, before its request: follows the changes in the channel until
 * the whole read is in the cache, has failed for good or was cancelled. `signal` is the same for all
 * pages and attempts of one read. `structuralSharing` finds them with `readUnderWay`. A read that
 * remembers too little fails, so the cache keeps its rows, which events have patched, and is read
 * again. Called before each request: `take` belongs to that one.
 */
export function followRead(
  queryClient: QueryClient,
  queryKey: QueryKey,
  signal: AbortSignal,
  channelId: string,
  isWanted?: FollowOptions['isWanted'],
): QueryReadRequest {
  const cache = queryClient.getQueryCache();
  const query = cache.find({ queryKey });
  const before = query && reads.get(query);
  const since = reactionMoment();
  const forRequest = (read: QueryRead, isCut: () => boolean): QueryReadRequest => ({
    ...read,
    take: (page) => {
      if (isCut()) throw new ChangesLostError();
      read.pages.set(page, since);
      return page;
    },
  });
  if (before?.signal === signal) return forRequest(before, before.isCut);
  before?.end();
  const pages: QueryRead['pages'] = new WeakMap();
  if (!query) {
    return forRequest(
      {
        changes: () => [],
        tasks: () => [],
        pages,
        withHeard: (result) => result,
        noteReread: () => undefined,
      },
      () => false,
    );
  }
  const followed = followMessageChanges(queryClient, channelId, {
    isWanted,
    limit: READ_CHANGES_LIMIT,
  });
  const end = () => {
    unsubscribe();
    followed.stop();
    reads.delete(query);
  };
  const unsubscribe = cache.subscribe((event) => {
    if (event.query !== query) return;
    const isOver = event.type === 'updated' && query.state.fetchStatus === 'idle';
    if (!isOver && event.type !== 'removed') return;
    end();
    if (isOver && followed.isCut()) {
      notifyManager.schedule(() => {
        void queryClient.invalidateQueries({ queryKey, exact: true });
      });
    }
  });
  const reread = new Map<string, number>();
  const noteReread: QueryRead['noteReread'] = (rows, askedAt) => {
    for (const { id } of rows) reread.set(id, Math.max(askedAt, reread.get(id) ?? 0));
  };
  const withHeard: QueryRead['withHeard'] = (result, current) => {
    if (!result.pages.some((page) => pages.has(page))) return result;
    const cached = new Map(
      current?.pages.flatMap((page) => page.messages.map((row) => [row.id, row] as const)),
    );
    const next = result.pages.map((page) => {
      const askedAt = pages.get(page) ?? since;
      const heard = followed.withHeard(page.messages, askedAt);
      const rows = heard.map((row) => {
        const copy = (reread.get(row.id) ?? 0) > askedAt ? cached.get(row.id) : undefined;
        return copy && !isStaleCopy(row, copy) ? copy : row;
      });
      const messages = rows.some((row, index) => row !== heard[index]) ? rows : heard;
      return messages === page.messages ? page : { ...page, messages };
    });
    return { ...result, pages: next };
  };
  const { changes, tasks, isCut } = followed;
  const read = { changes, tasks, isCut, pages, withHeard, noteReread, signal, end };
  reads.set(query, read);
  return forRequest(read, isCut);
}

/** The read of a query that is on its way, if it goes through `followRead`. */
export function readUnderWay(queryClient: QueryClient, queryKey: QueryKey): QueryRead | undefined {
  const query = queryClient.getQueryCache().find({ queryKey });
  return query && reads.get(query);
}
