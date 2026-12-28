import { notifyManager, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { isStaleCopy, type MessageResponse, type MessageTask } from '@app/contracts';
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

type Change = { message: MessageCopy } | NewMessageTask;
type Follower = (channelId: string, change: Change) => void;
const followers = new WeakMap<QueryClient, Set<Follower>>();

/** Tells whoever is reading a page of the channel that a message or a reply was edited or deleted. */
export function noteMessageChange(
  queryClient: QueryClient,
  channelId: string,
  message: MessageCopy,
): void {
  for (const follower of followers.get(queryClient) ?? []) follower(channelId, { message });
}

/** Tells the same ones that a task was made from a message. */
export function noteMessageTask(
  queryClient: QueryClient,
  channelId: string,
  change: NewMessageTask,
): void {
  for (const follower of followers.get(queryClient) ?? []) follower(channelId, change);
}

function follow(
  queryClient: QueryClient,
  channelId: string,
  listener: (change: Change) => void,
): () => void {
  const id = channelId.toLowerCase();
  const follower: Follower = (changedIn, change) => {
    if (changedIn.toLowerCase() === id) listener(change);
  };
  const all = followers.get(queryClient) ?? new Set<Follower>();
  followers.set(queryClient, all);
  all.add(follower);
  return () => {
    all.delete(follower);
  };
}

/** Calls `listener` with every edit and delete in a channel; returns the unsubscribe. */
export function onMessageChange(
  queryClient: QueryClient,
  channelId: string,
  listener: (message: MessageCopy) => void,
): () => void {
  return follow(queryClient, channelId, (change) => {
    if ('message' in change) listener(change.message);
  });
}

/** Calls `listener` with every task made from a message of a channel; returns the unsubscribe. */
export function onMessageTask(
  queryClient: QueryClient,
  channelId: string,
  listener: (change: NewMessageTask) => void,
): () => void {
  return follow(queryClient, channelId, (change) => {
    if ('task' in change) listener(change);
  });
}

/** The edits and deletes since a page was asked for. */
export interface FollowedChanges {
  /** The newest copy of each message that has changed. */
  changes: () => MessageCopy[];
  /** The tasks made from messages of the channel. */
  tasks: () => NewMessageTask[];
  /** More messages have changed than are kept: what was read has to be read again. */
  isCut: () => boolean;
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
  const stamp = getSessionStamp();
  const stop = () => {
    unfollow();
    unfollowTasks();
    unsubscribe();
    newest.clear();
    tasks.length = 0;
  };
  const unsubscribe = sessionStore.subscribe(() => {
    if (stamp !== getSessionStamp()) stop();
  });
  return { changes: () => [...newest.values()], tasks: () => [...tasks], isCut: () => cut, stop };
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
  /** The pages the api has answered with. The other ones of its result are older cached pages. */
  pages: WeakSet<object>;
  /** Takes an answer of the api. Throws `ChangesLostError` when it cannot be put right. */
  take: <Page extends object>(page: Page) => Page;
}

/** More messages have changed during a read than it remembers (`READ_CHANGES_LIMIT`). */
export class ChangesLostError extends Error {
  constructor() {
    super('Too many messages changed during the read');
    this.name = 'ChangesLostError';
  }
}

const reads = new WeakMap<Query, QueryRead & { signal: AbortSignal; end: () => void }>();

/**
 * For the `queryFn` of a paged query, before its request: follows the changes in the channel until
 * the whole read is in the cache, has failed for good or was cancelled. `signal` is the same for all
 * pages and attempts of one read. `structuralSharing` finds them with `readUnderWay`. A read that
 * remembers too little fails, so the cache keeps its rows, which events have patched, and is read
 * again.
 */
export function followRead(
  queryClient: QueryClient,
  queryKey: QueryKey,
  signal: AbortSignal,
  channelId: string,
  isWanted?: FollowOptions['isWanted'],
): QueryRead {
  const cache = queryClient.getQueryCache();
  const query = cache.find({ queryKey });
  const before = query && reads.get(query);
  if (before?.signal === signal) return before;
  before?.end();
  const pages = new WeakSet<object>();
  const add = <Page extends object>(page: Page) => {
    pages.add(page);
    return page;
  };
  if (!query) return { changes: () => [], tasks: () => [], pages, take: add };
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
  const take = <Page extends object>(page: Page) => {
    if (followed.isCut()) throw new ChangesLostError();
    return add(page);
  };
  const read = { changes: followed.changes, tasks: followed.tasks, pages, take, signal, end };
  reads.set(query, read);
  return read;
}

/** The read of a query that is on its way, if it goes through `followRead`. */
export function readUnderWay(queryClient: QueryClient, queryKey: QueryKey): QueryRead | undefined {
  const query = queryClient.getQueryCache().find({ queryKey });
  return query && reads.get(query);
}
