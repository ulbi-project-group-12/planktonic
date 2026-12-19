import type { QueryClient } from '@tanstack/react-query';
import type { ChannelUnread } from '@app/contracts';
import { getAuthMeQueryKey } from '@/shared/api';

/** Every sidebar list that carries unread counts (UL-229): project channels, DMs and groups. */
const UNREAD_LIST_KEY =
  /^\/api\/workspaces\/[^/]+\/(projects\/[^/]+\/channels|direct-messages|group-conversations)$/;

type ListEntry = ChannelUnread & { id?: string; channelId?: string };

/**
 * Foreign and own messages and mentions this tab has seen as live events. The list entry has only
 * aggregate counts; these positions are the difference between arithmetic and facts. They make a
 * repeated event idempotent, decide whether a delayed own send may move its pointer, and keep a
 * message that reached the tab after the server computed a read mark from being erased by that
 * mark's older count. Seqs are stored in canonical decimal form.
 */
interface LiveUnreadPositions {
  foreign: Set<string>;
  /**
   * Own positions are facts too: an event stream that may arrive out of order cannot otherwise
   * prove that a gap before an own send holds no foreign message.
   */
  own: Set<string>;
  mentions: Set<string>;
  /** Deleted messages: their mentions are gone, also one whose event is still on its way. */
  deleted: Set<string>;
}

/** `userId` is `undefined` until the signed-in user is known. */
interface UserPositions {
  userId: string | undefined;
  byChannel: Map<string, LiveUnreadPositions>;
}

const liveUnreadPositions = new WeakMap<QueryClient, UserPositions>();

/** The signed-in user, `undefined` while `auth/me` is not loaded. */
export function signedInUserId(queryClient: QueryClient): string | undefined {
  return queryClient.getQueryData<{ id: string }>(getAuthMeQueryKey())?.id.toLowerCase();
}

/**
 * The positions of whoever is signed in. The query client outlives a sign-out, and what is own for
 * one user is foreign for the next one in the same tab: another user starts with none.
 */
function currentPositions(queryClient: QueryClient): UserPositions | undefined {
  const known = liveUnreadPositions.get(queryClient);
  if (!known) return undefined;
  const userId = signedInUserId(queryClient);
  if (userId === undefined || userId === known.userId) return known;
  if (known.userId === undefined) {
    known.userId = userId;
    return known;
  }
  liveUnreadPositions.delete(queryClient);
  return undefined;
}

function positionsFor(
  queryClient: QueryClient,
  channelId: string,
  create = false,
): LiveUnreadPositions | undefined {
  const id = channelId.toLowerCase();
  let current = currentPositions(queryClient);
  if (!current) {
    if (!create) return undefined;
    current = { userId: signedInUserId(queryClient), byChannel: new Map() };
    liveUnreadPositions.set(queryClient, current);
  }
  const { byChannel } = current;
  let positions = byChannel.get(id);
  if (!positions && create) {
    positions = { foreign: new Set(), own: new Set(), mentions: new Set(), deleted: new Set() };
    byChannel.set(id, positions);
  }
  return positions;
}

function canonicalSeq(seq: string): string {
  return BigInt(seq).toString();
}

/** Records a foreign live position; `true` when this is the first time this tab saw it. */
function noteForeign(queryClient: QueryClient, channelId: string, seq: string): boolean {
  const positions = positionsFor(queryClient, channelId, true);
  if (!positions) return false;
  const canonical = canonicalSeq(seq);
  if (positions.foreign.has(canonical)) return false;
  positions.foreign.add(canonical);
  return true;
}

function noteOwn(queryClient: QueryClient, channelId: string, seq: string): void {
  positionsFor(queryClient, channelId, true)?.own.add(canonicalSeq(seq));
}

function noteMention(queryClient: QueryClient, channelId: string, seq: string): boolean {
  const positions = positionsFor(queryClient, channelId, true);
  if (!positions) return false;
  const canonical = canonicalSeq(seq);
  if (positions.mentions.has(canonical) || positions.deleted.has(canonical)) return false;
  positions.mentions.add(canonical);
  return true;
}

function liveAbove(
  positions: LiveUnreadPositions | undefined,
  values: 'foreign' | 'mentions',
  readSeq: bigint,
): string[] {
  if (!positions) return [];
  return [...positions[values]].filter((seq) => BigInt(seq) > readSeq);
}

function pruneThrough(positions: LiveUnreadPositions | undefined, readSeq: bigint): void {
  if (!positions) return;
  for (const seq of positions.foreign) if (BigInt(seq) <= readSeq) positions.foreign.delete(seq);
  for (const seq of positions.own) if (BigInt(seq) <= readSeq) positions.own.delete(seq);
  for (const seq of positions.mentions) if (BigInt(seq) <= readSeq) positions.mentions.delete(seq);
  for (const seq of positions.deleted) if (BigInt(seq) <= readSeq) positions.deleted.delete(seq);
}

/** The newest foreign position this tab knows from a live event; `0n` when there is none. */
export function newestLiveForeign(queryClient: QueryClient, channelId: string): bigint {
  let newest = 0n;
  for (const seq of positionsFor(queryClient, channelId)?.foreign ?? []) {
    if (BigInt(seq) > newest) newest = BigInt(seq);
  }
  return newest;
}

/** Whether a live foreign seq is known in `(from, to)`, half-open like a read interval. */
function liveForeignBetween(
  positions: LiveUnreadPositions | undefined,
  from: bigint,
  to: bigint,
): boolean {
  if (!positions) return false;
  for (const seq of positions.foreign) {
    const value = BigInt(seq);
    if (value > from && value < to) return true;
  }
  return false;
}

/**
 * The furthest position reachable from `from` through consecutive known own rows. Because seq is
 * gapless, every position in `(from, result]` is proven to be the reader's own.
 */
function provenOwnThrough(positions: LiveUnreadPositions | undefined, from: bigint): bigint {
  if (!positions) return from;
  let furthest = from;
  while (positions.own.has((furthest + 1n).toString())) furthest += 1n;
  return furthest;
}

/** Whether a query key is one of the sidebar lists that carry unread counts. */
export function isUnreadListKey(queryKey: readonly unknown[]): boolean {
  const [first] = queryKey;
  return typeof first === 'string' && UNREAD_LIST_KEY.test(first);
}

/**
 * The caller's cached unread state of one channel, from whichever sidebar list has it (UL-232,
 * UL-233), only the lists of `workspaceSlug` when given. `undefined` while no list with the channel
 * is loaded: the feed then opens at the newest messages, as it would without unread ones.
 */
export function findChannelUnread(
  queryClient: QueryClient,
  channelId: string,
  workspaceSlug?: string,
): ChannelUnread | undefined {
  const id = channelId.toLowerCase();
  const prefix =
    workspaceSlug === undefined ? '/api/workspaces/' : `/api/workspaces/${workspaceSlug}/`;
  const lists = queryClient.getQueriesData<ListEntry[]>({
    predicate: (query) =>
      isUnreadListKey(query.queryKey) && String(query.queryKey[0]).startsWith(prefix),
  });
  for (const [, entries] of lists) {
    const entry = entries?.find((item) => (item.id ?? item.channelId)?.toLowerCase() === id);
    if (entry) {
      const { lastReadSeq, unreadCount, mentionCount } = entry;
      return { lastReadSeq, unreadCount, mentionCount };
    }
  }
  return undefined;
}

/**
 * Rewrites the entry of `channelId` in every cached unread list (channel ids are unique across
 * workspaces, so no slug is needed). The server is the truth for the counts; these edits only
 * keep the sidebar current between list loads (UL-229, UL-230).
 */
function updateEntries(
  queryClient: QueryClient,
  channelId: string,
  update: (entry: ListEntry) => ListEntry,
): void {
  const id = channelId.toLowerCase();
  queryClient.setQueriesData<ListEntry[]>(
    {
      predicate: (query) => isUnreadListKey(query.queryKey),
    },
    (cached) =>
      cached?.map((entry) =>
        (entry.id ?? entry.channelId)?.toLowerCase() === id ? update(entry) : entry,
      ),
  );
}

/**
 * The channel was read up to `lastReadSeq`: a mark's reply, or `read:updated` from another tab
 * (UL-230, UL-788). Only forward: an older pointer — a reply that lost a race, an event that
 * arrived after a fresher list load — changes nothing. The server's counts are exact for the
 * snapshot they were computed in and replace every distance-based local estimate. They are only
 * raised by foreign positions this tab already knows as facts and the server snapshot cannot have
 * counted (a message or mention that arrived while the mark was in flight); never by
 * `seq − lastReadSeq`, because own positions are not unread (UL-787).
 *
 * `uncertain`: nobody knows whether the counts include the live positions above. The entry then gets
 * the most that can be unread, and the caller loads the lists again.
 */
export function applyChannelRead(
  queryClient: QueryClient,
  state: { channelId: string; lastReadSeq: string; unreadCount?: number; mentionCount?: number },
  uncertain = false,
): void {
  const next = BigInt(state.lastReadSeq);
  const positions = positionsFor(queryClient, state.channelId);
  // Until the user is known the positions may be the previous user's: they never lower a count then.
  const ownPositions =
    currentPositions(queryClient)?.userId === signedInUserId(queryClient) ? positions : undefined;
  updateEntries(queryClient, state.channelId, (entry) => {
    const previous = BigInt(entry.lastReadSeq);
    if (next <= previous) return entry;

    const foreignAbove = liveAbove(positions, 'foreign', next).length;
    const mentionsAbove = liveAbove(positions, 'mentions', next).length;
    // During a rolling deploy an older api may omit the counts. Do not reintroduce seq-distance
    // arithmetic there either: subtract only foreign positions this tab knows were read, and
    // otherwise keep the conservative server/list count until the next list load.
    const knownReadForeign = ownPositions
      ? [...ownPositions.foreign].filter((seq) => {
          const value = BigInt(seq);
          return value > previous && value <= next;
        }).length
      : 0;
    const knownReadMentions = ownPositions
      ? [...ownPositions.mentions].filter((seq) => {
          const value = BigInt(seq);
          return value > previous && value <= next;
        }).length
      : 0;
    const settle = (counted: number | undefined, liveAboveRead: number, kept: number) => {
      if (counted === undefined) return Math.max(0, kept);
      const least = Math.max(counted, liveAboveRead);
      return uncertain ? Math.max(least, Math.min(kept, counted + liveAboveRead)) : least;
    };
    const unreadCount = settle(
      state.unreadCount,
      foreignAbove,
      entry.unreadCount - knownReadForeign,
    );
    const mentions = settle(
      state.mentionCount,
      mentionsAbove,
      entry.mentionCount - knownReadMentions,
    );
    const mentionCount = Math.min(mentions, unreadCount);
    return {
      ...entry,
      lastReadSeq: canonicalSeq(state.lastReadSeq),
      unreadCount,
      mentionCount,
    };
  });
  pruneThrough(positions, next);
}

/**
 * `mention:new` (UL-236): a message with `seq` names the user; in the open channel too, since it is
 * read only once on screen (UL-231). A mention is always a foreign unread message, so its position
 * is counted exactly like `message:new` (UL-788); whichever of the two events arrives first owns
 * the single increment. A mention at or below the read pointer is already read and adds nothing.
 * The caller reloads the lists after it, so a count the list already had settles on the server.
 */
export function applyChannelMention(
  queryClient: QueryClient,
  mention: { channelId: string; seq: string },
): void {
  const seq = BigInt(mention.seq);
  const firstForeign = noteForeign(queryClient, mention.channelId, mention.seq);
  const firstMention = noteMention(queryClient, mention.channelId, mention.seq);
  updateEntries(queryClient, mention.channelId, (entry) => {
    if (seq <= BigInt(entry.lastReadSeq)) return entry;
    const unreadCount = entry.unreadCount + (firstForeign ? 1 : 0);
    const mentionCount = Math.min(entry.mentionCount + (firstMention ? 1 : 0), unreadCount);
    return { ...entry, unreadCount, mentionCount };
  });
}

/**
 * A foreign `message:new` adds exactly one unread position above the pointer (UL-788). It never
 * uses `seq − lastReadSeq`: that distance contains the reader's own messages. The live-position
 * set makes a repeated event idempotent. A list loaded just before the event may have counted the
 * message already: the caller loads such a list again (and restarts one still in flight).
 */
export function applyChannelMessage(
  queryClient: QueryClient,
  message: { channelId: string; seq: string },
): void {
  const seq = BigInt(message.seq);
  const first = noteForeign(queryClient, message.channelId, message.seq);
  updateEntries(queryClient, message.channelId, (entry) => {
    if (!first || seq <= BigInt(entry.lastReadSeq)) return entry;
    return { ...entry, unreadCount: entry.unreadCount + 1 };
  });
}

/** What the cache could prove about the sender's own live message. */
export type ChannelOwnMessageEffect = 'moved' | 'blocked' | 'uncertain' | 'absent';

/**
 * The caller's own `message:new` (UL-787, UL-788). The server moves the sender's pointer in the
 * send transaction only when no foreign position lies between the old pointer and the new message.
 * The local cache may mirror that move only when it can prove the same interval foreign-free:
 * events are allowed to arrive out of order, so an empty unread count or the absence of a delayed
 * foreign event is not proof. Every position in the interval must be a known own row (an adjacent
 * send has an empty interval and needs none). Otherwise the pointer stays conservative and the
 * caller reloads the server state; moving it on a guess would rebase the read tracker over a
 * foreign message whose event is still in flight.
 *
 * The count itself is never cleared by an own send. Foreign positions that arrive out of order
 * after the own message do not block it, because they are not in that interval.
 */
export function applyChannelOwnMessage(
  queryClient: QueryClient,
  message: { channelId: string; seq: string },
): ChannelOwnMessageEffect {
  const seq = BigInt(message.seq);
  noteOwn(queryClient, message.channelId, message.seq);
  const positions = positionsFor(queryClient, message.channelId);
  const hadEntry = findChannelUnread(queryClient, message.channelId) !== undefined;
  const effects: ({ effect: 'moved'; target: bigint } | { effect: 'uncertain' | 'blocked' })[] = [];
  updateEntries(queryClient, message.channelId, (entry) => {
    const previous = BigInt(entry.lastReadSeq);
    if (seq <= previous) {
      effects.push({ effect: 'blocked' });
      return entry;
    }

    // A live foreign position inside the open interval blocks the move once a positive pointer
    // proves that a read-state row exists. At zero it may not: UL-787 starts a first own send at
    // its own seq unconditionally, so only the server can settle this case. A foreign position
    // after the own row does not block it, even when it overtook the own event on the way here.
    if (liveForeignBetween(positions, previous, seq)) {
      effects.push({ effect: previous === 0n ? 'uncertain' : 'blocked' });
      return entry;
    }

    // Seq is gapless. A consecutive chain of known own rows proves the interval foreign-free;
    // without it, an event for a foreign one can still be on its way and the server state has to
    // answer instead. Known own rows overtaking this event advance with it in the same proof. The
    // aggregate unread count is not part of this decision: once the chain reaches the own row,
    // every foreign position in that count is necessarily after it.
    const target = provenOwnThrough(positions, previous);
    if (target < seq) {
      effects.push({ effect: 'uncertain' });
      return entry;
    }
    effects.push({ effect: 'moved', target });
    return { ...entry, lastReadSeq: target.toString() };
  });
  if (!hadEntry) return 'absent';
  const movedTo = effects.reduce<bigint | undefined>(
    (furthest, effect) =>
      effect.effect === 'moved' && (furthest === undefined || effect.target > furthest)
        ? effect.target
        : furthest,
    undefined,
  );
  // One stale copy of the same channel can have an older pointer than another. When that copy
  // cannot prove its interval, the server state has to settle the channel even if the fresher
  // copy moved: reloading is cheap, a guessed rebase is not.
  if (effects.some((effect) => effect.effect === 'uncertain')) return 'uncertain';
  if (movedTo !== undefined) {
    pruneThrough(positions, movedTo);
    return 'moved';
  }
  return 'blocked';
}

/**
 * `message:deleted` can overtake the `mention:new` of the same message. The message keeps its unread
 * position, but its mention must not be counted when that event comes.
 */
export function noteDeletedMessage(
  queryClient: QueryClient,
  message: { channelId: string; seq: string },
): void {
  positionsFor(queryClient, message.channelId, true)?.deleted.add(canonicalSeq(message.seq));
}

/**
 * `message:updated` / `message:deleted` (UL-587): the server drops a mention row when its message is
 * deleted or edited so that it no longer names the user, and the change can only lower a mention
 * badge that is still showing. The lists that show mentions above the pointer for the message's
 * channel are reloaded, and the server count wins. Every other edit or delete (the common case)
 * costs nothing: no badge to fix, no request. The position is forgotten either way, or the next mark
 * would count the mention again.
 */
export function reloadMentionedUnreadLists(
  queryClient: QueryClient,
  message: { channelId: string; seq: string },
): void {
  const id = message.channelId.toLowerCase();
  const seq = BigInt(message.seq);
  positionsFor(queryClient, message.channelId)?.mentions.delete(canonicalSeq(message.seq));
  void queryClient.invalidateQueries({
    predicate: (query) => {
      if (!isUnreadListKey(query.queryKey)) return false;
      const entries = query.state.data as ListEntry[] | undefined;
      const entry = entries?.find((item) => (item.id ?? item.channelId)?.toLowerCase() === id);
      return entry !== undefined && entry.mentionCount > 0 && seq > BigInt(entry.lastReadSeq);
    },
  });
}

/**
 * A list request still in flight read the database before the change just written into the cache
 * and would undo it when it lands: drop that answer and load the list again.
 */
export function refetchLoadingUnreadLists(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({
    predicate: (query) => isUnreadListKey(query.queryKey) && query.state.fetchStatus === 'fetching',
  });
}
