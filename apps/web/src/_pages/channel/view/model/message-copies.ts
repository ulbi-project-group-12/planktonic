import type { QueryClient } from '@tanstack/react-query';
import { isStaleCopy, type MessageResponse } from '@app/contracts';

/**
 * The server's copy of a message, with the history-only fields of the cached one it replaces:
 * task plaques (UL-284), the thread summary (UL-242) and reaction chips (UL-246). A tombstone
 * shows no chips, so they are not carried onto one. Nor onto a copy from a history read
 * (`fromHistory`): a history read always has the chips, so a missing list means the last reaction
 * was taken back.
 */
export function keepReadOnlyFields(
  cached: MessageResponse,
  message: MessageResponse,
  fromHistory = false,
): MessageResponse {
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
export function withNewerCopies(
  messages: MessageResponse[],
  cached: Iterable<MessageResponse>,
  changes: Iterable<MessageResponse> = [],
): MessageResponse[] {
  const known = new Map<string, { copy: MessageResponse; complete: boolean }>();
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
      ? keepReadOnlyFields(row, newer.copy, newer.complete)
      : row;
  });
  return rows.some((row, index) => row !== messages[index]) ? rows : messages;
}

type Follower = (channelId: string, message: MessageResponse) => void;
const followers = new WeakMap<QueryClient, Set<Follower>>();

/** Tells whoever is reading a page of the channel that a message was edited or deleted. */
export function noteMessageChange(
  queryClient: QueryClient,
  channelId: string,
  message: MessageResponse,
): void {
  for (const follower of followers.get(queryClient) ?? []) follower(channelId, message);
}

/** The edits and deletes since a page was asked for. */
export interface FollowedChanges {
  /** The newest copy of each message that has changed. */
  changes: () => MessageResponse[];
  /** Ends it and forgets the messages. */
  stop: () => void;
}

/**
 * Collects the edits and deletes in a channel while a page of it is being read. The api may have
 * read that page before they were made, and the cache holds none of its rows yet to be patched:
 * `withNewerCopies` puts them right as the page comes into use.
 */
export function followMessageChanges(queryClient: QueryClient, channelId: string): FollowedChanges {
  const newest = new Map<string, MessageResponse>();
  const id = channelId.toLowerCase();
  const follower: Follower = (changedIn, message) => {
    if (changedIn.toLowerCase() !== id) return;
    const other = newest.get(message.id);
    if (!other || isStaleCopy(message, other)) newest.set(message.id, message);
  };
  const all = followers.get(queryClient) ?? new Set<Follower>();
  followers.set(queryClient, all);
  all.add(follower);
  return {
    changes: () => [...newest.values()],
    stop: () => {
      all.delete(follower);
      newest.clear();
    },
  };
}
