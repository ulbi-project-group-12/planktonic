import type { QueryClient } from '@tanstack/react-query';
import { isStaleCopy, type MessageResponse } from '@app/contracts';

/**
 * The same rows, each in the newest copy there is: a row of `messages` that `known` holds in a newer
 * one (a tombstone, a higher version, see `isStaleCopy`) takes that one. Nothing is added, and with
 * nothing to replace `messages` itself is returned.
 *
 * `keepExtras` gives the copy what only the row it replaces carries (chips, plaques).
 */
export function withNewerCopies(
  messages: MessageResponse[],
  known: Iterable<MessageResponse>,
  keepExtras: (row: MessageResponse, copy: MessageResponse) => MessageResponse = (_, copy) => copy,
): MessageResponse[] {
  const newest = new Map<string, MessageResponse>();
  for (const copy of known) {
    const other = newest.get(copy.id);
    if (other === undefined || !isStaleCopy(other, copy)) newest.set(copy.id, copy);
  }
  const rows = messages.map((row) => {
    const copy = newest.get(row.id);
    return copy !== undefined && isStaleCopy(copy, row) ? keepExtras(row, copy) : row;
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

/**
 * Collects the edits and deletes in a channel while a page of it is being read. The api may have
 * read that page before they were made, and the cache holds none of its rows yet to be patched:
 * `withNewerCopies` puts them right as the page comes into use.
 */
export function followMessageChanges(queryClient: QueryClient, channelId: string) {
  const changes: MessageResponse[] = [];
  const id = channelId.toLowerCase();
  const follower: Follower = (changedIn, message) => {
    if (changedIn.toLowerCase() === id) changes.push(message);
  };
  const all = followers.get(queryClient) ?? new Set<Follower>();
  followers.set(queryClient, all);
  all.add(follower);
  return {
    changes: changes as readonly MessageResponse[],
    stop: () => {
      all.delete(follower);
    },
  };
}
