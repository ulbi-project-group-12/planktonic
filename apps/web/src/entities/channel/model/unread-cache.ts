import type { Query, QueryClient } from '@tanstack/react-query';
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
  /** Positions counted without their event: a later event of the channel proved that they exist. */
  guessed: Set<string>;
  /** The newest position of a live event, anyone's; `undefined` before the first one. */
  newest?: bigint;
  /** The same since the last list load: everything older is in the count of that load. */
  newestSinceLoad?: bigint;
  /**
   * The furthest position the server has shown to exist: a pointer plus its unread count, as it
   * answered, or the newest message it returned. Never a count this tab has changed or guessed.
   */
  shownEnd?: bigint;
  /**
   * What a list load has shown about the user's own messages this tab got no event of: at least
   * `count` of the positions above `read`, up to `through`, are own (UL-796).
   */
  ownFloor?: { read: bigint; through: bigint; count: number };
}

/** A longer gap (a night offline) is not remembered one by one: the next list load settles it. */
const MAX_GUESSED = 500;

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
    positions = {
      foreign: new Set(),
      own: new Set(),
      mentions: new Set(),
      deleted: new Set(),
      guessed: new Set(),
    };
    byChannel.set(id, positions);
  }
  return positions;
}

function canonicalSeq(seq: string): string {
  return BigInt(seq).toString();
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
  values: 'foreign' | 'mentions' | 'guessed',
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
  for (const seq of positions.guessed) if (BigInt(seq) <= readSeq) positions.guessed.delete(seq);
}

/** Positions from the first to the second, both included. */
type PositionRange = [bigint, bigint];

/** How many positions of `range` lie above `readSeq`. */
function countAbove([first, last]: PositionRange, readSeq: bigint): number {
  const from = first > readSeq ? first : readSeq + 1n;
  return last >= from ? Number(last - from) + 1 : 0;
}

/**
 * What arrived while a list was loading. The answer may or may not count it: `settleLoadedList` adds
 * it, so a load does not have to start again for each message.
 */
interface LoadNotes {
  /** Who was signed in when the load started: its answer says nothing about anybody else. */
  userId: string | undefined;
  byChannel: Map<
    string,
    {
      foreign: PositionRange[];
      mentions: bigint[];
      newest: bigint;
      /** The newest position known before the first of them: the answer has counted up to it. */
      before?: bigint;
    }
  >;
  /** Reads that came meanwhile: a list loading for the first time has no entry to write them to. */
  reads: Map<string, ReadState>;
  /** The list as the last edit during the load left it, with the read pointers moved meanwhile. */
  edited?: ListEntry[];
}

const loadingLists = new WeakMap<QueryClient, Map<string, LoadNotes>>();

/** A list load has started: notes what its answer may miss. */
export function beginListLoad(queryClient: QueryClient, queryHash: string): void {
  let loads = loadingLists.get(queryClient);
  if (!loads) loadingLists.set(queryClient, (loads = new Map<string, LoadNotes>()));
  loads.set(queryHash, {
    userId: signedInUserId(queryClient),
    byChannel: new Map(),
    reads: new Map(),
  });
}

/** The cached list was edited while it was loading. */
export function noteListEdit(queryClient: QueryClient, query: Query): void {
  const notes = loadingLists.get(queryClient)?.get(query.queryHash);
  if (notes) notes.edited = query.state.data as ListEntry[] | undefined;
}

/** The load failed or was given up: no answer will come. Without a hash, every load. */
export function endListLoad(queryClient: QueryClient, queryHash?: string): void {
  if (queryHash === undefined) loadingLists.delete(queryClient);
  else loadingLists.get(queryClient)?.delete(queryHash);
}

/** What one live event says about the positions of its channel. */
interface Sighting {
  seq: bigint;
  positions: LiveUnreadPositions;
  own: boolean;
  /** It changes the count: a foreign position adds one, an own one takes back a wrong guess. */
  added: boolean;
  /** No event of this channel came since the last list load. */
  firstSinceLoad: boolean;
  /** Positions between the previous event and this one that no event has named. */
  unseen?: PositionRange;
  /** The event skipped a position, or is the first one of the channel in this tab. */
  skipped: boolean;
}

/** Records the position of a live message, a foreign one or the user's own. */
function sight(
  queryClient: QueryClient,
  message: { channelId: string; seq: string },
  own: boolean,
): Sighting | undefined {
  const positions = positionsFor(queryClient, message.channelId, true);
  if (!positions) return undefined;
  const seq = BigInt(message.seq);
  const canonical = seq.toString();
  const { newest, newestSinceLoad } = positions;
  const guessed = positions.guessed.delete(canonical);
  const kind = own ? positions.own : positions.foreign;
  // An own message takes back the guess that counted it; a foreign one was counted by its guess.
  const added = !kind.has(canonical) && guessed === own;
  const first = !kind.has(canonical);
  kind.add(canonical);
  // A load in between may have counted the gap already: then the upper bound keeps it from counting
  // twice, and only the user's own messages from elsewhere can leave the count too high for a while.
  const last = newestSinceLoad ?? newest;
  const unseen: PositionRange | undefined =
    last !== undefined && seq > last + 1n ? [last + 1n, seq - 1n] : undefined;
  if (unseen && !own && unseen[1] - unseen[0] < MAX_GUESSED) {
    for (let guess = unseen[0]; guess <= unseen[1]; guess += 1n) {
      const position = guess.toString();
      const known = positions.own.has(position) || positions.foreign.has(position);
      if (!known) positions.guessed.add(position);
    }
  }
  if (newest === undefined || seq > newest) positions.newest = seq;
  // The gap before an own message is not counted, so it stays open: the next foreign message counts
  // it, unless the reload the own message asks for has answered by then.
  const gapLeftOpen = own && unseen !== undefined;
  if (!gapLeftOpen && (newestSinceLoad === undefined || seq > newestSinceLoad)) {
    positions.newestSinceLoad = seq;
  }
  for (const { byChannel } of loadingLists.get(queryClient)?.values() ?? []) {
    const id = message.channelId.toLowerCase();
    const notes = byChannel.get(id) ?? { foreign: [], mentions: [], newest: 0n, before: newest };
    if (first && !own) notes.foreign.push([seq, seq]);
    if (unseen && !own) notes.foreign.push(unseen);
    if (seq > notes.newest) notes.newest = seq;
    byChannel.set(id, notes);
  }
  const skipped = newest === undefined || seq > newest + 1n;
  return {
    seq,
    positions,
    own,
    added,
    firstSinceLoad: newestSinceLoad === undefined,
    unseen,
    skipped,
  };
}

/**
 * The most that can be unread above `readSeq`, as far as this tab knows: every position up to the
 * newest one, without the user's own. A list may count more: messages whose events are on the way.
 */
function mostUnread(positions: LiveUnreadPositions, readSeq: bigint): number {
  const { newest } = positions;
  if (newest === undefined || newest <= readSeq) return 0;
  return Number(newest - readSeq) - leastOwn(positions, readSeq);
}

/** The own messages above `readSeq` this tab knows of, by their events or from a list load. */
function leastOwn({ own, ownFloor }: LiveUnreadPositions, readSeq: bigint): number {
  const floor = ownFloor?.read === readSeq ? ownFloor : { through: readSeq, count: 0 };
  let within = 0;
  let after = 0;
  for (const seq of own) {
    if (BigInt(seq) > floor.through) after += 1;
    else if (BigInt(seq) > readSeq) within += 1;
  }
  return Math.max(floor.count, within) + after;
}

/**
 * The server counted `unreadCount` messages of others above `read`, among them every one up to
 * `through`: the other positions there are the user's own. It keeps an event the count had included
 * from counting twice (UL-796). The lists of a channel share the bound: an answer that a newer one has
 * overtaken does not move it back, or own messages in between would be left out twice.
 */
function noteOwnFloor(
  positions: LiveUnreadPositions,
  read: bigint,
  through: bigint | undefined,
  unreadCount: number,
): void {
  if (through === undefined || through <= read) return;
  const { own, ownFloor } = positions;
  const end = ownFloor?.read === read && ownFloor.through > through ? ownFloor.through : through;
  const ownThrough = [...own].filter((seq) => BigInt(seq) <= end);
  const after = ownThrough.filter((seq) => BigInt(seq) > through).length;
  // What is known already can be more: the count may include messages after `through`.
  const known = leastOwn({ ...positions, own: new Set(ownThrough) }, read);
  const count = Math.max(known, Number(through - read) - unreadCount + after);
  positions.ownFloor = { read, through: end, count };
}

/**
 * Whether live events alone prove the count: every position above `readSeq` that is not known to be
 * the user's own is a foreign message this tab got. No load can say more (UL-796).
 */
function isProven(positions: LiveUnreadPositions, readSeq: bigint, unreadCount: number): boolean {
  return (
    unreadCount === mostUnread(positions, readSeq) &&
    unreadCount === liveAbove(positions, 'foreign', readSeq).length
  );
}

/** A list that is not known to be good: a load of it failed, or is still owed. */
function isOwedLoad(query: Query): boolean {
  const { status, isInvalidated, fetchFailureCount } = query.state;
  return status === 'error' || isInvalidated || fetchFailureCount > 0;
}

/** The last attempt to load the list failed: an answer may be a long way off. */
function isFailing(query: Query): boolean {
  return query.state.status === 'error' || query.state.fetchFailureCount > 0;
}

/**
 * The unread count after a live event: never below what the server counts, and at most every position
 * that is not the user's own. Positions no event has named count as unread until a list load says
 * otherwise; after a failed load with no event since, so does everything above the pointer.
 *
 * The gap before an own message is most likely the user's own too, written on another device or while
 * this tab was offline. Counting it would flash a wrong badge at everyone who does that, so the caller
 * asks the server at once instead; only while the list fails to load does the gap count. `failed`: the
 * last load failed, which the query itself no longer shows once an event was written into it during
 * the next attempt.
 */
function countAfter(entry: ListEntry, sighting: Sighting, query: Query, failed = false): number {
  const { seq, positions, own, added, unseen } = sighting;
  const read = BigInt(entry.lastReadSeq);
  if (seq <= read) return entry.unreadCount;
  const most = mostUnread(positions, read);
  // `most` leaves this message out: a count that is not above it has done so already, by what a load
  // has shown. One further above holds messages of the server whose events are on the way.
  if (own && added) return entry.unreadCount === most + 1 ? most : entry.unreadCount;
  if (own && !failed && !isFailing(query)) return entry.unreadCount;
  if (sighting.firstSinceLoad && isOwedLoad(query)) {
    return Math.max(entry.unreadCount, most);
  }
  const more = (added ? 1 : 0) + (unseen ? countAbove(unseen, read) : 0);
  return Math.max(entry.unreadCount, Math.min(entry.unreadCount + more, most));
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

/** The same for a query, as a predicate. */
export function isUnreadList(query: { queryKey: readonly unknown[] }): boolean {
  return isUnreadListKey(query.queryKey);
}

function idOf(entry: ListEntry): string | undefined {
  return (entry.id ?? entry.channelId)?.toLowerCase();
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
    const entry = entries?.find((item) => idOf(item) === id);
    if (entry) {
      const { lastReadSeq, unreadCount, mentionCount } = entry;
      return { lastReadSeq, unreadCount, mentionCount };
    }
  }
  return undefined;
}

/** The lists that show the channel, and those that have not answered yet, by query hash. */
export function listsWith(queryClient: QueryClient, channelId: string): string[] {
  const id = channelId.toLowerCase();
  return queryClient
    .getQueryCache()
    .findAll({ predicate: isUnreadList })
    .filter(({ state }) => {
      const entries = state.data as ListEntry[] | undefined;
      return entries?.some((entry) => idOf(entry) === id) ?? true;
    })
    .map((query) => query.queryHash);
}

/** The pointer and the messages of others above it: the channel has at least this many. */
function endOf(unread: Pick<ChannelUnread, 'lastReadSeq' | 'unreadCount'>): bigint {
  return BigInt(unread.lastReadSeq) + BigInt(unread.unreadCount);
}

/** The server has shown that the channel reaches `seq`. */
export function noteChannelEnd(queryClient: QueryClient, channelId: string, seq: bigint): void {
  const positions = positionsFor(queryClient, channelId, true);
  if (positions && seq > (positions.shownEnd ?? -1n)) positions.shownEnd = seq;
}

/**
 * The newest position of the channel that surely exists, from live events and the server's answers
 * (UL-803). The real end may lie further. The cached count is used only as long as nothing has
 * changed it here: a guess in it could name a message that does not exist yet.
 */
export function provenChannelEnd(queryClient: QueryClient, channelId: string): bigint {
  const positions = positionsFor(queryClient, channelId);
  const unread = findChannelUnread(queryClient, channelId);
  const ends = [
    positions?.newest ?? 0n,
    positions?.shownEnd ?? (unread ? endOf(unread) : 0n),
    BigInt(unread?.lastReadSeq ?? 0),
  ];
  return ends.reduce((furthest, end) => (end > furthest ? end : furthest));
}

/**
 * Rewrites the entry of `channelId` in every cached unread list (channel ids are unique across
 * workspaces, so no slug is needed). The server is the truth for the counts; these edits only
 * keep the sidebar current between list loads (UL-229, UL-230).
 */
function updateEntries(
  queryClient: QueryClient,
  channelId: string,
  update: (entry: ListEntry, query: Query) => ListEntry,
): void {
  const id = channelId.toLowerCase();
  // Before the first edit the entry is still what the server answered.
  if (positionsFor(queryClient, id)?.shownEnd === undefined) {
    const answered = findChannelUnread(queryClient, id);
    if (answered) noteChannelEnd(queryClient, id, endOf(answered));
  }
  for (const query of queryClient.getQueryCache().findAll({ predicate: isUnreadList })) {
    const cached = query.state.data as ListEntry[] | undefined;
    const next = cached?.map((entry) => (idOf(entry) === id ? update(entry, query) : entry));
    // Nothing new: an edit would only make the list look freshly loaded.
    if (!next?.some((entry, index) => entry !== cached?.[index])) continue;
    queryClient.setQueryData(query.queryKey, next);
  }
}

/** A mark's reply or `read:updated`; an older api sends no counts. */
interface ReadState {
  lastReadSeq: string;
  unreadCount?: number;
  mentionCount?: number;
}

/**
 * The entry after a read, and whether its count is still in doubt. Live messages above the pointer
 * may be missing from the server's count when they are newer than `countedThrough`, the newest one
 * known when the server was asked. The entry then gets the most that can be unread; it is in doubt
 * unless the live events prove the number.
 */
function readEntry(
  entry: ListEntry,
  state: ReadState,
  positions: LiveUnreadPositions | undefined,
  /** The positions are the signed-in user's: until that is known they never lower a count. */
  ownPositions: boolean,
  countedThrough: bigint,
): { entry: ListEntry; open: boolean } {
  const previous = BigInt(entry.lastReadSeq);
  const next = BigInt(state.lastReadSeq);
  const readHere = (kind: 'foreign' | 'mentions') =>
    ownPositions
      ? liveAbove(positions, kind, previous).length - liveAbove(positions, kind, next).length
      : 0;
  const settle = (counted: number | undefined, live: string[], kept: number, most: number) => {
    // During a rolling deploy an older api may omit the counts. Do not reintroduce seq-distance
    // arithmetic there either: subtract only foreign positions this tab knows were read, and
    // otherwise keep the conservative server/list count until the next list load.
    if (counted === undefined) return Math.max(0, kept);
    const uncounted = live.filter((seq) => BigInt(seq) > countedThrough).length;
    // A count here below the server's was too low, so it limits nothing.
    const limit = kept < counted ? most : Math.min(kept, most);
    return Math.max(counted, live.length, Math.min(counted + uncounted, limit));
  };
  const most = positions && ownPositions ? mostUnread(positions, next) : Number.POSITIVE_INFINITY;
  const unreadCount = settle(
    state.unreadCount,
    [...liveAbove(positions, 'foreign', next), ...liveAbove(positions, 'guessed', next)],
    entry.unreadCount - readHere('foreign'),
    most,
  );
  const mentionCount = settle(
    state.mentionCount,
    liveAbove(positions, 'mentions', next),
    entry.mentionCount - readHere('mentions'),
    most,
  );
  const proven = positions !== undefined && ownPositions && isProven(positions, next, unreadCount);
  return {
    entry: {
      ...entry,
      lastReadSeq: canonicalSeq(state.lastReadSeq),
      unreadCount,
      mentionCount: Math.min(mentionCount, unreadCount),
    },
    open:
      state.unreadCount === undefined ||
      state.mentionCount === undefined ||
      (unreadCount > state.unreadCount && !proven),
  };
}

/**
 * The channel was read up to `lastReadSeq`: a mark's reply, or `read:updated` from another tab
 * (UL-230, UL-788). Only forward: an older pointer — a reply that lost a race, an event that
 * arrived after a fresher list load — changes nothing. The server's counts are exact for the
 * snapshot they were computed in and replace every distance-based local estimate. They are only
 * raised by foreign positions this tab knows from live events and that snapshot may not have
 * counted (`readEntry`); never by `seq − lastReadSeq`, because own positions are not unread
 * (UL-787). A list that is loading for the first time takes the read with its answer.
 *
 * `countedThrough`: the newest live message known when the mark was sent. Without it nobody knows
 * which of the live messages above the pointer the server had counted.
 * Returns the lists whose count only a load can confirm.
 */
export function applyChannelRead(
  queryClient: QueryClient,
  state: ReadState & { channelId: string },
  countedThrough = 0n,
): string[] {
  const id = state.channelId.toLowerCase();
  const next = BigInt(state.lastReadSeq);
  const positions = positionsFor(queryClient, id);
  const ownPositions = currentPositions(queryClient)?.userId === signedInUserId(queryClient);
  const open: string[] = [];
  updateEntries(queryClient, id, (entry, query) => {
    if (next <= BigInt(entry.lastReadSeq)) return entry;
    const read = readEntry(entry, state, positions, ownPositions, countedThrough);
    if (read.open) open.push(query.queryHash);
    return read.entry;
  });
  for (const { reads } of loadingLists.get(queryClient)?.values() ?? []) {
    if (next > BigInt(reads.get(id)?.lastReadSeq ?? 0)) reads.set(id, state);
  }
  pruneThrough(positions, next);
  noteChannelEnd(queryClient, id, next + BigInt(state.unreadCount ?? 0));
  return open;
}

/**
 * A list load has been answered. The answer wins, with three exceptions, so that it never takes back
 * what is already known: messages and mentions that arrived during the load are added as far as they
 * can be unread, and a channel that was read further meanwhile keeps its entry.
 * Returns whether the result needs another load, `false` when it is exact.
 */
export function settleLoadedList(queryClient: QueryClient, query: Query): boolean {
  const notes = loadingLists.get(queryClient)?.get(query.queryHash);
  endListLoad(queryClient, query.queryHash);
  // Asked for by whoever was signed in before: it teaches nothing about this user's channels.
  if (notes?.userId !== undefined && notes.userId !== signedInUserId(queryClient)) return true;
  let open = false;
  const answer = query.state.data as ListEntry[] | undefined;
  const settled = answer?.map((entry) => {
    const id = idOf(entry) ?? '';
    noteChannelEnd(queryClient, id, endOf(entry));
    const positions = positionsFor(queryClient, id);
    const arrived = notes?.byChannel.get(id);
    if (positions) {
      positions.guessed.clear();
      positions.newestSinceLoad = arrived?.newest;
    }
    const read = BigInt(entry.lastReadSeq);
    if (positions) {
      const countedAtLeast = arrived ? arrived.before : positions.newest;
      noteOwnFloor(positions, read, countedAtLeast, entry.unreadCount);
    }
    const edited = notes?.edited?.find((item) => idOf(item) === id);
    if (edited && BigInt(edited.lastReadSeq) > read) {
      const { lastReadSeq, unreadCount, mentionCount } = edited;
      const end = BigInt(lastReadSeq);
      if (!positions || !isProven(positions, end, unreadCount)) open = true;
      // A mention can be counted by an earlier answer and by its event.
      else if (mentionCount !== liveAbove(positions, 'mentions', end).length) open = true;
      return { ...entry, lastReadSeq, unreadCount, mentionCount };
    }
    const readMeanwhile = notes?.reads.get(id);
    if (readMeanwhile && BigInt(readMeanwhile.lastReadSeq) > read) {
      const ownPositions = currentPositions(queryClient)?.userId === signedInUserId(queryClient);
      const later = readEntry(entry, readMeanwhile, positions, ownPositions, 0n);
      const { lastReadSeq, unreadCount } = later.entry;
      // Messages may have come after that read: live events have to prove the whole count.
      if (later.open || !positions || !isProven(positions, BigInt(lastReadSeq), unreadCount)) {
        open = true;
      }
      return later.entry;
    }
    if (!positions || !arrived) return entry;
    const more = arrived.foreign.reduce((sum, range) => sum + countAbove(range, read), 0);
    const most = mostUnread(positions, read);
    const unreadCount = Math.max(entry.unreadCount, Math.min(entry.unreadCount + more, most));
    const mentions = arrived.mentions.filter(
      (seq) => seq > read && positions.mentions.has(seq.toString()),
    ).length;
    const mentionCount = Math.min(entry.mentionCount + mentions, unreadCount);
    if (unreadCount > entry.unreadCount && !isProven(positions, read, unreadCount)) open = true;
    if (unreadCount === entry.unreadCount && mentionCount === entry.mentionCount) return entry;
    return { ...entry, unreadCount, mentionCount };
  });
  if (settled?.some((entry, index) => entry !== answer?.[index])) {
    queryClient.setQueryData(query.queryKey, settled);
  }
  return open;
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
  const sighting = sight(queryClient, mention, false);
  const firstMention = noteMention(queryClient, mention.channelId, mention.seq);
  if (!sighting) return;
  if (firstMention) {
    for (const { byChannel } of loadingLists.get(queryClient)?.values() ?? []) {
      byChannel.get(mention.channelId.toLowerCase())?.mentions.push(seq);
    }
  }
  updateEntries(queryClient, mention.channelId, (entry, query) => {
    if (seq <= BigInt(entry.lastReadSeq)) return entry;
    const unreadCount = countAfter(entry, sighting, query);
    const mentionCount = Math.min(entry.mentionCount + (firstMention ? 1 : 0), unreadCount);
    return { ...entry, unreadCount, mentionCount };
  });
}

/** The lists, by query hash, whose count a live event left open. */
export interface UnreadDoubt {
  /** The event skipped positions: the count holds guesses until the list is loaded. */
  skipped: string[];
  /**
   * The count went up, and live events alone do not prove it. A list loaded shortly before may have
   * counted the message already.
   */
  raised: string[];
}

/**
 * A foreign `message:new` adds one unread position above the pointer (UL-788), and the positions
 * its `seq` skipped: their events were lost or are late (UL-800). The distance from the pointer is
 * only the upper bound, because it contains own messages this tab may not know; it also keeps a
 * message the list had counted before its event from counting twice. A repeated event adds nothing.
 * Returns the lists whose count only a load can confirm.
 */
export function applyChannelMessage(
  queryClient: QueryClient,
  message: { channelId: string; seq: string },
): UnreadDoubt {
  const doubt: UnreadDoubt = { skipped: [], raised: [] };
  const sighting = sight(queryClient, message, false);
  if (!sighting) return doubt;
  updateEntries(queryClient, message.channelId, (entry, query) => {
    const read = BigInt(entry.lastReadSeq);
    if (sighting.seq <= read) return entry;
    const unreadCount = countAfter(entry, sighting, query);
    const unexplained = unreadCount < mostUnread(sighting.positions, read);
    const guessed = unreadCount > entry.unreadCount + 1;
    if (guessed || (sighting.skipped && unexplained)) doubt.skipped.push(query.queryHash);
    else if (unreadCount > entry.unreadCount && !isProven(sighting.positions, read, unreadCount)) {
      doubt.raised.push(query.queryHash);
    }
    return unreadCount === entry.unreadCount ? entry : { ...entry, unreadCount };
  });
  return doubt;
}

/** A list has been asked for and never answered yet. */
function isLoadingFirst(queryClient: QueryClient): boolean {
  return queryClient
    .getQueryCache()
    .findAll({ predicate: isUnreadList })
    .some(({ state }) => state.data === undefined && state.fetchStatus !== 'idle');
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
 * The count itself is never cleared by an own send. Positions its `seq` skipped make the effect
 * 'uncertain', also where a foreign message blocks the pointer (UL-800). Foreign positions that
 * arrive out of order after the own message do not block it, because they are not in that interval.
 * `hasFailed` tells by query hash whether the last load of a list failed (see `countAfter`).
 */
export function applyChannelOwnMessage(
  queryClient: QueryClient,
  message: { channelId: string; seq: string },
  hasFailed: (hash: string) => boolean = () => false,
): ChannelOwnMessageEffect {
  const seq = BigInt(message.seq);
  const sighting = sight(queryClient, message, true);
  const positions = positionsFor(queryClient, message.channelId);
  const hadEntry = findChannelUnread(queryClient, message.channelId) !== undefined;
  const effects: ({ effect: 'moved'; target: bigint } | { effect: 'uncertain' | 'blocked' })[] = [];
  updateEntries(queryClient, message.channelId, (cached, query) => {
    const unreadCount = sighting
      ? countAfter(cached, sighting, query, hasFailed(query.queryHash))
      : cached.unreadCount;
    const mentionCount = Math.min(cached.mentionCount, unreadCount);
    const entry =
      unreadCount === cached.unreadCount ? cached : { ...cached, unreadCount, mentionCount };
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
      // Blocked either way, but positions no event has named may be unread (UL-800).
      // The count before this event decides: counting the gap here settles nothing, because the
      // answer of a load under way may be older than the gap and take it back.
      const gap =
        sighting?.unseen !== undefined &&
        cached.unreadCount < mostUnread(sighting.positions, previous);
      effects.push({ effect: previous === 0n || gap ? 'uncertain' : 'blocked' });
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
  if (!hadEntry) {
    // The answer of the first load may be older than the messages lost before this one (UL-796).
    return sighting?.skipped && isLoadingFirst(queryClient) ? 'uncertain' : 'absent';
  }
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
 * Forgets the mention of a message that was deleted or edited, or the next mark would count it again
 * (UL-587). Returns the lists that still show mentions above the pointer for its channel: only a
 * load can say whether the badge goes down. Every other edit or delete costs no request.
 */
export function forgetMention(
  queryClient: QueryClient,
  message: { channelId: string; seq: string },
): string[] {
  const id = message.channelId.toLowerCase();
  const seq = BigInt(message.seq);
  positionsFor(queryClient, message.channelId)?.mentions.delete(canonicalSeq(message.seq));
  return queryClient
    .getQueryCache()
    .findAll({ predicate: isUnreadList })
    .filter((query) => {
      const entries = query.state.data as ListEntry[] | undefined;
      const entry = entries?.find((item) => idOf(item) === id);
      return entry !== undefined && entry.mentionCount > 0 && seq > BigInt(entry.lastReadSeq);
    })
    .map((query) => query.queryHash);
}
