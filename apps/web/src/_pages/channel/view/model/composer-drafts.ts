import { useEffect } from 'react';
import { createStore, useStore } from 'zustand';
import type { MessageResponse } from '@app/contracts';
import {
  claimStoredSend,
  deleteAbandonedSend,
  deleteHeldSend,
  deleteStoredSend,
  getSessionGeneration,
  liveOutboxTabs,
  OUTBOX_TAB_ID,
  readStoredSends,
  releaseStoredSend,
  saveStoredSend,
  sessionStore,
  type StoredSend,
} from '@/shared/api';
import type { CallSummaries, MessageEdit, ReplyEdit, ScheduledEdits } from './kept-texts';
import { encodeMentions, type MentionPick } from './mention-input';
import {
  isMessageOf,
  keyOf,
  type OutgoingMessage,
  type OutgoingMessageFailure,
} from './outgoing-messages';

/** One request that schedules a draft. */
export interface ScheduleRequest {
  /** As sent, with the mentions encoded. */
  readonly body: string;
  /** The same as the author saw it in the field. */
  readonly text: string;
  readonly sendAt: string;
}

/**
 * A scheduling of a draft that is not settled (UL-1039): its request is running, or its answer was
 * lost and the server may store the message at any later moment. "Not there now" does not settle it:
 * only the stored message does, or a refusal that leaves no room for a late store.
 */
export interface ScheduleAttempt {
  readonly clientMsgId: string;
  /**
   * Every request under the key, the first one first: any of them may be the one that is stored. An
   * ordinary send may use the key only for exactly their text (`isSameMessage`).
   */
  readonly requests: readonly ScheduleRequest[];
  /** The request that runs under the key: it schedules, or it only asks what the server has. */
  readonly busy: 'scheduling' | 'asking' | false;
  /** The author knows that the earlier text may still go out and chose to send another one. */
  readonly told?: boolean;
}

interface ComposerDraftsState {
  drafts: Record<string, string>;
  /** Mentions picked from the suggestions in each channel's draft (UL-253), kept with the text. */
  mentions: Record<string, MentionPick[]>;
  /** The unsettled scheduling of each draft, kept with the text: it survives a channel change. */
  scheduleAttempts: Record<string, ScheduleAttempt | undefined>;
  /** The open edit of a message, by channel: one at a time in each (`kept-texts.ts`). */
  messageEdits: Record<string, MessageEdit | undefined>;
  /** The open edit of a reply, by the root of its thread: one at a time in each. */
  replyEdits: Record<string, ReplyEdit | undefined>;
  /** The open edits of scheduled messages, by channel and then by scheduled message. */
  scheduledEdits: Record<string, ScheduledEdits | undefined>;
  /** The call summary being written, by channel. */
  callSummaries: CallSummaries;
  /** Backup of sends that have not been confirmed by the server yet. Kept outside the query cache
   * so a failed or pending send can be restored even if the channel page is evicted from the cache. */
  pendingSends: Record<string, OutgoingMessage[]>;
  /** Keys of sends under a scheduled key that the server has answered with their message. */
  answeredSends: ReadonlySet<string>;
  /** Keys of the user's own messages seen in the feeds (`<channelId>:<key>`), the oldest first. */
  publishedKeys: ReadonlySet<string>;
}

/** Everything typed and not sent yet. Its parts are read and written by the functions below and
 * those of `kept-texts.ts` only. */
export const composerDraftsStore = createStore<ComposerDraftsState>()(() => ({
  drafts: {},
  mentions: {},
  scheduleAttempts: {},
  messageEdits: {},
  replyEdits: {},
  scheduledEdits: {},
  callSummaries: {},
  pendingSends: {},
  answeredSends: new Set(),
  publishedKeys: new Set(),
}));

/**
 * The account whose sends this page mirrors into IndexedDB (UL-194). Unknown until the page
 * restores the stored sends for the signed-in user; until then nothing is written, and the restore
 * saves what was sent meanwhile.
 */
let outboxOwner: string | undefined;
/** The user the stored sends were (or are being) restored for in this session. */
let restoredFor: string | undefined;
/** Counts session resets, so a restore that started before one never brings old sends back. */
let sessionResets = 0;
/** Restored sends that are shown although this page could not take their copy over. */
const unclaimed = new Map<string, StoredSend>();
/**
 * Sends confirmed or removed here before this session's restore was done: it may have read them
 * before that, and drops them. Nobody needs them afterwards.
 */
const settledHere = new Set<string>();
/**
 * Channels left for good in this session, and when: the restore drops what was unsent there by then
 * instead of bringing it back (UL-1021).
 */
const leftAt = new Map<string, number>();
let restoreDone = false;
/** Set while a store update must not reach IndexedDB (a session reset, a restore). */
let mirrorSuspended = false;

/**
 * The channel (lower-case) of each thread that had a composer here or an unsent reply in storage: the
 * key of a thread's draft does not name it. Ids only, and a thread never changes its channel.
 */
const channelOfThread = new Map<string, string>();

/** Notes which channel the drafts and the sends under this key of a thread belong to. */
export function noteThreadChannel(threadKey: string, channelId: string): void {
  channelOfThread.set(threadKey, channelId.toLowerCase());
}

/** Tells the draft keys of the channel: its own, however the address spells it, and its threads'. */
export function draftKeysOf(channelId: string): (draftKey: string) => boolean {
  const id = channelId.toLowerCase();
  return (draftKey) => draftKey.toLowerCase() === id || channelOfThread.get(draftKey) === id;
}

/**
 * The person has left the channel for good. A restore that is not done yet has sends that nobody has
 * seen here: it drops those of the channel, except what was sent after a return.
 */
export function noteChannelLeft(channelId: string): void {
  leftAt.set(channelId, Date.now());
}

/** Whether a send that the restore has read is done with here: settled, or left with its channel. */
function isDoneWith(channelId: string, { clientMsgId, createdAt }: OutgoingMessage): boolean {
  if (settledHere.has(keyOf(clientMsgId))) return true;
  // Sent again here since.
  if (hasPendingChannelSend(channelId, clientMsgId)) return false;
  return [...leftAt].some(([id, at]) => createdAt <= at && draftKeysOf(id)(channelId));
}

function withoutMirror(update: () => void): void {
  mirrorSuspended = true;
  try {
    update();
  } finally {
    mirrorSuspended = false;
  }
}

// Drafts and unconfirmed sends belong to the signed-in session only. When the
// session ends (sign-out, here or in another tab, or a rejected refresh) or a new
// one starts (sign-in bumps the session generation) drop them so the next user
// never sees the previous user's unsent text. A routine token refresh swaps the
// access token within the same session and must keep the drafts.
// The IndexedDB copy stays: sign-out drops the account's records (`signOut`, on any page), and
// otherwise they are tied to their account, so only that account gets them back. This page no longer
// shows them, so it lets go of them: another tab of the account may (UL-837).
let draftsGeneration = getSessionGeneration();
sessionStore.subscribe((state, prevState) => {
  const generation = getSessionGeneration();
  const sessionEnded = prevState.accessToken !== undefined && state.accessToken === undefined;
  if (sessionEnded || generation !== draftsGeneration) {
    draftsGeneration = generation;
    sessionResets += 1;
    outboxOwner = undefined;
    restoredFor = undefined;
    unclaimed.clear();
    settledHere.clear();
    leftAt.clear();
    restoreDone = false;
    const { pendingSends } = composerDraftsStore.getState();
    withoutMirror(() => {
      composerDraftsStore.setState(composerDraftsStore.getInitialState(), true);
    });
    for (const { clientMsgId } of Object.values(pendingSends).flat()) {
      void releaseStoredSend(keyOf(clientMsgId));
    }
  }
});

/**
 * Saves a new or changed row (UL-808). A copy that went missing under the page (a failed save, a
 * cleared storage) is written again, but not once the send is settled or the user signed out. An
 * expired session is no reason: the same account gets its sends back.
 */
function saveSend(owner: string, channelId: string, row: OutgoingMessage): void {
  // A sign-out has emptied the storage already, before it ends the session here.
  if (getSessionGeneration() !== draftsGeneration) return;
  const key = keyOf(row.clientMsgId);
  const resets = sessionResets;
  // Storage may let this page take the closed page's copy over now.
  const late = unclaimed.get(key);
  if (late) void claimStoredSend(late);
  const threadIn = channelOfThread.get(channelId);
  const send = { clientMsgId: key, channelId, userId: owner, row };
  void saveStoredSend(threadIn === undefined ? send : { ...send, threadIn }, () =>
    sessionResets === resets
      ? hasPendingChannelSend(channelId, key)
      : sessionStore.getState().signedOut !== true,
  );
}

/**
 * Mirrors every change of the unconfirmed sends into IndexedDB (UL-194): a new or changed row is
 * saved, a row that left the list (confirmed or removed by the user) is deleted, neither in a copy
 * another page holds (UL-808). Rows are compared by reference, since every store update replaces
 * the rows it changes.
 */
function mirrorPendingSends(
  owner: string,
  prev: Record<string, OutgoingMessage[]>,
  next: Record<string, OutgoingMessage[]>,
): void {
  for (const channelId of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    const before = prev[channelId] ?? [];
    const after = next[channelId] ?? [];
    if (before === after) continue;
    const kept = new Set(after.map((row) => keyOf(row.clientMsgId)));
    for (const row of before) {
      const key = keyOf(row.clientMsgId);
      if (kept.has(key)) continue;
      const closedPages = unclaimed.get(key);
      if (closedPages) void deleteAbandonedSend(closedPages);
      void deleteHeldSend(key);
    }
    for (const row of after) {
      if (!before.includes(row)) saveSend(owner, channelId, row);
    }
  }
}

composerDraftsStore.subscribe((state, prevState) => {
  if (mirrorSuspended || outboxOwner === undefined) return;
  if (state.pendingSends !== prevState.pendingSends) {
    mirrorPendingSends(outboxOwner, prevState.pendingSends, state.pendingSends);
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Shape check for a row written by this or an older build; anything else is dropped. */
function isOutgoingRow(row: unknown): row is OutgoingMessage {
  if (!isRecord(row)) return false;
  if (typeof row.clientMsgId !== 'string' || typeof row.body !== 'string') return false;
  if (typeof row.createdAt !== 'number') return false;
  if (row.status === 'pending') return true;
  return (
    row.status === 'failed' &&
    isRecord(row.failure) &&
    typeof row.failure.retryable === 'boolean' &&
    typeof row.failure.reason === 'string'
  );
}

/**
 * A send that was still in flight when the page went away may or may not have reached the server.
 * It comes back as failed with an unknown outcome: Retry is safe (the server deduplicates by
 * `clientMsgId`), and the row can only be hidden, never deleted as if it was certainly not sent.
 */
function restoredRow(row: OutgoingMessage): OutgoingMessage {
  if (row.status === 'failed') {
    // The clocks of a rate limit belonged to the page that stored them.
    const { wait, ...failure } = row.failure;
    return wait === undefined ? row : { ...row, failure };
  }
  return {
    clientMsgId: row.clientMsgId,
    body: row.body,
    ...(row.attachmentIds === undefined ? {} : { attachmentIds: row.attachmentIds }),
    createdAt: row.createdAt,
    status: 'failed',
    failure: { retryable: true, reason: 'interrupted', outcomeUnknown: true },
    uncertain: true,
    ...(row.draft === undefined ? {} : { draft: row.draft }),
  };
}

/**
 * Loads the sends that closed pages left unconfirmed for this user back into the store (UL-194),
 * ahead of anything sent since this page started, oldest first. Runs once per user and session.
 *
 * - Records of another page that is still open (it holds its tab lock) stay with that page,
 *   whoever is signed in there (UL-808): its in-flight send is not interrupted, and this page must
 *   not show, rewrite or delete it. Not so once that page has let go of them (`releasedBy`).
 * - Records of another account are never shown to this one, and never deleted: they wait for their
 *   owner, who did not sign out (UL-837).
 * - A send already in the store under the same key wins.
 * - A restored record only changes hands: from now on it is this open page's, and it is shown only
 *   once that is certain. Of two tabs that restore at once, one gets it (UL-808). Its row is not
 *   written back, so a delete or sign-out that lands meanwhile in another tab is not undone. Rows
 *   sent before the user was known are saved now.
 * - A record that went missing after it was read is shown, and saved with its next change: the
 *   browser may have dropped it. If it was settled in another tab, its canonical copy or the same
 *   `clientMsgId` keeps a Retry from sending a second message.
 *
 * A restored send the server did store is confirmed by its canonical copy (`useOutbox`).
 */
export async function restorePendingSends(userId: string): Promise<void> {
  if (restoredFor === userId) return;
  restoredFor = userId;
  restoreDone = false;
  const resetsAtStart = sessionResets;
  const stored = await readStoredSends();
  // After the records: a page takes its lock before it writes one, so none looks abandoned.
  const liveTabs = await liveOutboxTabs();
  if (sessionResets !== resetsAtStart) return;
  outboxOwner = userId;

  const comeBack: (StoredSend & { readonly row: OutgoingMessage })[] = [];
  for (const send of stored) {
    const isHeld = send.tabId !== OUTBOX_TAB_ID && liveTabs?.has(send.tabId) === true;
    if (isHeld && send.releasedBy !== send.tabId) continue;
    if (send.userId !== userId) continue;
    if (!isOutgoingRow(send.row)) {
      void deleteAbandonedSend(send);
    } else {
      // This page's own records come back too: after a session reset (an expired session, the
      // same account signing in again) the store was emptied but the sends are still unsent.
      comeBack.push({ ...send, row: send.row });
      if (typeof send.threadIn === 'string') noteThreadChannel(send.channelId, send.threadIn);
    }
  }
  comeBack.sort((a, b) => a.row.createdAt - b.row.createdAt);

  const claims = Promise.all(comeBack.map(claimStoredSend));
  // After the claims, so that a newer copy of one of them is written over it.
  for (const [channelId, rows] of Object.entries(composerDraftsStore.getState().pendingSends)) {
    for (const row of rows) saveSend(userId, channelId, row);
  }
  const claimed = await claims;
  const wasReset = sessionResets !== resetsAtStart;
  // The generation is ahead of the session while a sign-in or a sign-out is under way: the reset
  // comes next and knows nothing of these. A sign-out has emptied the storage already.
  if (wasReset || getSessionGeneration() !== draftsGeneration) {
    // Nobody sees them here, so another tab may have them. A restore that runs by now, after the
    // reset, has read them as this page's own.
    if (!wasReset || restoredFor !== userId) {
      for (const [index, send] of comeBack.entries()) {
        if (claimed[index]) void releaseStoredSend(send.clientMsgId);
      }
    }
    return;
  }

  for (const [index, send] of comeBack.entries()) {
    if (isDoneWith(send.channelId, send.row)) {
      void deleteAbandonedSend(send);
      void deleteHeldSend(send.clientMsgId);
    } else if (claimed[index] === undefined) unclaimed.set(send.clientMsgId, send);
  }
  withoutMirror(() => {
    composerDraftsStore.setState((state) => {
      const restored: Record<string, OutgoingMessage[]> = {};
      for (const [index, { channelId, row: read }] of comeBack.entries()) {
        const copy = claimed[index];
        const row = copy && isOutgoingRow(copy.row) ? copy.row : read;
        // A copy that is gone, or that storage did not let it take (`undefined`), does not hide the
        // message. Should another tab show it too, both send it under one key.
        if (copy === false || isDoneWith(channelId, read)) continue;
        const known = [...(state.pendingSends[channelId] ?? []), ...(restored[channelId] ?? [])];
        if (known.some((r) => keyOf(r.clientMsgId) === keyOf(row.clientMsgId))) continue;
        restored[channelId] = [...(restored[channelId] ?? []), restoredRow(row)];
      }
      if (Object.keys(restored).length === 0) return state;
      const pendingSends = { ...state.pendingSends };
      for (const [channelId, rows] of Object.entries(restored)) {
        pendingSends[channelId] = [...rows, ...(pendingSends[channelId] ?? [])];
      }
      return { pendingSends };
    });
  });
  settledHere.clear();
  restoreDone = true;
}

/**
 * Restores the stored sends once the signed-in user is known, and settles any outgoing row of this
 * channel whose canonical copy is already in the loaded feed. The feed's own confirmation runs when
 * its data changes; a row restored after that would otherwise wait for the next message.
 */
export function useOutbox(
  channelId: string,
  currentUserId: string | undefined,
  confirmed: readonly MessageResponse[],
): void {
  const pendingSends = usePendingChannelSends(channelId);
  useEffect(() => {
    if (currentUserId !== undefined) void restorePendingSends(currentUserId);
  }, [currentUserId]);
  useEffect(() => {
    if (currentUserId === undefined || pendingSends.length === 0) return;
    const own = confirmed.filter((message) => message.authorId === currentUserId);
    const keys = new Set(pendingSends.map((row) => keyOf(row.clientMsgId)));
    for (const message of own) {
      if (keys.has(keyOf(message.clientMsgId))) confirmFromFeed(channelId, message);
    }
  }, [channelId, confirmed, currentUserId, pendingSends]);
}

/** Current draft text for one channel. */
export function useComposerDraft(channelId: string): string {
  return useStore(composerDraftsStore, (state) => state.drafts[channelId] ?? '');
}

/** Replaces one channel's draft. */
export function setChannelDraft(channelId: string, value: string): void {
  composerDraftsStore.setState((state) => ({
    drafts: { ...state.drafts, [channelId]: value },
  }));
}

/**
 * Clears one channel's draft and its mentions, but only while the draft, as it would be sent now
 * (mentions encoded), is still `body`: text typed while the request was in flight is not in what the
 * server stored, so it stays (UL-201). Returns whether it was cleared.
 */
export function clearChannelDraftIf(channelId: string, body: string): boolean {
  const { drafts, mentions } = composerDraftsStore.getState();
  if (encodeMentions(drafts[channelId] ?? '', mentions[channelId] ?? NO_MENTIONS) !== body) {
    return false;
  }
  composerDraftsStore.setState((state) => ({
    drafts: { ...state.drafts, [channelId]: '' },
    mentions: { ...state.mentions, [channelId]: [] },
  }));
  return true;
}

/**
 * Whether a send of `body` with `fileIds` is the very message requested under the key. Only then may
 * it use the key: whichever of the two the server takes first, the same message goes out, once.
 */
export function isSameMessage(
  { requests }: ScheduleAttempt,
  body: string,
  fileIds: readonly string[],
): boolean {
  // A scheduled message has no files.
  return fileIds.length === 0 && requests.every((request) => request.body === body);
}

/**
 * The request to name when the author sends `body` although an earlier one may still be stored:
 * rather another text than this one, and rather one whose time has not passed, since a request that
 * comes after its time is refused. `others` counts the other versions that may be stored instead:
 * another text or another time, to the minute, as the author sees it.
 */
export function requestToName(
  { requests }: ScheduleAttempt,
  body: string,
): { readonly named: ScheduleRequest | undefined; readonly others: number } {
  const ahead = requests.filter((request) => Date.parse(request.sendAt) > Date.now());
  const possible = ahead.length > 0 ? ahead : requests;
  const versions = new Set(
    possible.map(
      (request) => `${request.sendAt.slice(0, 'YYYY-MM-DDTHH:mm'.length)} ${request.body}`,
    ),
  );
  return {
    named: possible.findLast((request) => request.body !== body) ?? possible.at(-1),
    others: Math.max(0, versions.size - 1),
  };
}

/** The drafts that have files beside the text in an open composer. The files themselves live there. */
const draftsWithFiles = createStore<ReadonlySet<string>>()(() => new Set());

/** Notes whether the open composer of this draft holds files, whatever their state. */
export function noteDraftFiles(draftKey: string, hasFiles: boolean): void {
  const before = draftsWithFiles.getState();
  if (before.has(draftKey) === hasFiles) return;
  const others = [...before].filter((key) => key !== draftKey);
  draftsWithFiles.setState(new Set(hasFiles ? [...others, draftKey] : others), true);
}

/** Whether the draft has files now, also in a composer opened after the asking one was closed. */
export function hasDraftFiles(draftKey: string): boolean {
  return draftsWithFiles.getState().has(draftKey);
}

/** Whether an open composer whose draft key `isOne` holds files, followed as they come and go. */
export function useHasFilesIn(isOne: (draftKey: string) => boolean): boolean {
  return useStore(draftsWithFiles, (keys) => [...keys].some(isOne));
}

/** The unsettled scheduling of one draft, if any. */
export function useScheduleAttempt(draftKey: string): ScheduleAttempt | undefined {
  return useStore(composerDraftsStore, (state) => state.scheduleAttempts[draftKey]);
}

/** The same as of now: a second click in one frame must see what the first one started. */
export function getScheduleAttempt(draftKey: string): ScheduleAttempt | undefined {
  return composerDraftsStore.getState().scheduleAttempts[draftKey];
}

/** Notes the scheduling of one draft; `undefined` once it is settled. */
export function setScheduleAttempt(draftKey: string, attempt: ScheduleAttempt | undefined): void {
  composerDraftsStore.setState((state) => ({
    scheduleAttempts: { ...state.scheduleAttempts, [draftKey]: attempt },
  }));
}

/** More than anybody sends in a session; it only keeps the memory bounded. */
const PUBLISHED_KEYS_MAX = 2_000;

const publishedKey = (channelId: string, clientMsgId: string) =>
  `${channelId}:${keyOf(clientMsgId)}`;

/**
 * Remembers that these keys are messages of the channel: the feed keeps only some of its pages, but
 * a key once used stays used. Kept here to go with the session.
 */
export function notePublishedKeys(channelId: string, clientMsgIds: readonly string[]): void {
  const { publishedKeys } = composerDraftsStore.getState();
  const added = clientMsgIds
    .map((clientMsgId) => publishedKey(channelId, clientMsgId))
    .filter((key) => !publishedKeys.has(key));
  if (added.length === 0) return;
  composerDraftsStore.setState({
    publishedKeys: new Set([...publishedKeys, ...added].slice(-PUBLISHED_KEYS_MAX)),
  });
}

/** Whether a message with this key has been seen in the channel in this session. */
export function useIsKeyPublished(channelId: string, clientMsgId: string): boolean {
  return useStore(composerDraftsStore, (state) =>
    state.publishedKeys.has(publishedKey(channelId, clientMsgId)),
  );
}

const NO_MENTIONS: readonly MentionPick[] = [];

/** Mentions picked in one channel's draft. */
export function useComposerMentions(channelId: string): readonly MentionPick[] {
  return useStore(composerDraftsStore, (state) => state.mentions[channelId] ?? NO_MENTIONS);
}

/** Replaces the mentions picked in one channel's draft. */
export function setChannelMentions(channelId: string, mentions: readonly MentionPick[]): void {
  composerDraftsStore.setState((state) => ({
    mentions: { ...state.mentions, [channelId]: [...mentions] },
  }));
}

const NO_PENDING_SENDS: readonly OutgoingMessage[] = [];

/** Backed-up sends for one channel that have not been confirmed by the server yet. */
export function usePendingChannelSends(channelId: string): readonly OutgoingMessage[] {
  // A selector, so typing in the composer (a draft change) does not re-render the feed.
  return useStore(
    composerDraftsStore,
    (state) => state.pendingSends[channelId] ?? NO_PENDING_SENDS,
  );
}

/** Keys (`keyOf`) of the sends that `noteSendAnswered` was told of. */
export function useAnsweredSends(): ReadonlySet<string> {
  return useStore(composerDraftsStore, (state) => state.answeredSends);
}

/** The backed-up outgoing send of one channel under this `clientMsgId`, if any. */
export function getPendingChannelSend(
  channelId: string,
  clientMsgId: string,
): OutgoingMessage | undefined {
  const rows = composerDraftsStore.getState().pendingSends[channelId] ?? [];
  return rows.find((row) => keyOf(row.clientMsgId) === keyOf(clientMsgId));
}

/** Whether one channel still has a backed-up outgoing send under this `clientMsgId`. */
export function hasPendingChannelSend(channelId: string, clientMsgId: string): boolean {
  const rows = composerDraftsStore.getState().pendingSends[channelId] ?? [];
  return rows.some((row) => keyOf(row.clientMsgId) === keyOf(clientMsgId));
}

/**
 * Backs up one outgoing send outside the query cache. If a row with the same `clientMsgId` already
 * exists, its `createdAt` is preserved so retries keep the original position in the feed.
 */
export function addPendingChannelSend(channelId: string, row: OutgoingMessage): void {
  settledHere.delete(keyOf(row.clientMsgId));
  composerDraftsStore.setState((state) => {
    const existing = state.pendingSends[channelId] ?? [];
    const index = existing.findIndex((r) => keyOf(r.clientMsgId) === keyOf(row.clientMsgId));
    if (index === -1) {
      return {
        pendingSends: { ...state.pendingSends, [channelId]: [...existing, row] },
      };
    }
    const next = [...existing];
    const old = existing[index];
    if (!old) return state;
    next[index] = {
      ...row,
      createdAt: old.createdAt,
      ...(old.uncertain || row.uncertain ? { uncertain: true } : {}),
      ...(old.draft === undefined ? {} : { draft: old.draft }),
    };
    return { pendingSends: { ...state.pendingSends, [channelId]: next } };
  });
}

/** Removes a send from the backup store, for example when the user dismisses it. */
export function removePendingChannelSend(channelId: string, clientMsgId: string): void {
  if (!restoreDone && hasPendingChannelSend(channelId, clientMsgId)) {
    settledHere.add(keyOf(clientMsgId));
  }
  composerDraftsStore.setState((state) => {
    const existing = state.pendingSends[channelId] ?? [];
    const next = existing.filter((r) => keyOf(r.clientMsgId) !== keyOf(clientMsgId));
    if (next.length === existing.length) return state;
    return { pendingSends: { ...state.pendingSends, [channelId]: next } };
  });
}

/** Removes a confirmed send from the backup store, and its stored copy whichever page holds it. */
export function confirmPendingChannelSend(channelId: string, clientMsgId: string): void {
  if (!hasPendingChannelSend(channelId, clientMsgId)) return;
  removePendingChannelSend(channelId, clientMsgId);
  if (outboxOwner !== undefined) void deleteStoredSend(keyOf(clientMsgId));
}

/** Confirms the send that this own message of the feed is, if there is one (`isMessageOf`). */
export function confirmFromFeed(channelId: string, message: MessageResponse): void {
  const row = getPendingChannelSend(channelId, message.clientMsgId);
  if (row && isMessageOf(message, row)) confirmPendingChannelSend(channelId, row.clientMsgId);
}

/**
 * The server has answered a send with its message. From here on the key alone confirms it, as for any
 * other send, in the feed and in what is announced: the message may be edited or deleted by now, or
 * before the feed is read (UL-1051).
 */
export function noteSendAnswered(channelId: string, clientMsgId: string): void {
  const row = getPendingChannelSend(channelId, clientMsgId);
  if (row?.draft === undefined) return;
  composerDraftsStore.setState(({ pendingSends, answeredSends }) => ({
    answeredSends: new Set([...answeredSends, keyOf(clientMsgId)]),
    pendingSends: {
      ...pendingSends,
      [channelId]: (pendingSends[channelId] ?? []).map((other) =>
        other === row ? { ...row, draft: undefined } : other,
      ),
    },
  }));
}

/**
 * The key of a send went out with the other text of its scheduled message (UL-1051), so this text was
 * never sent. It goes back to the field if that is empty, with its mentions, and the row goes. What
 * was typed or added there meanwhile is left alone: then the row stays, failed for good, with the
 * text. Returns whether it is back in the field; null when the send was no such one.
 */
export function giveBackUnsent(
  channelId: string,
  clientMsgId: string,
  failure: OutgoingMessageFailure,
): boolean | null {
  const row = getPendingChannelSend(channelId, clientMsgId);
  if (row?.draft === undefined) return null;
  const { text, mentions } = row.draft;
  if (
    (composerDraftsStore.getState().drafts[channelId] ?? '') === '' &&
    !hasDraftFiles(channelId)
  ) {
    setChannelDraft(channelId, text);
    setChannelMentions(channelId, mentions);
    removePendingChannelSend(channelId, clientMsgId);
    return true;
  }
  // Certain now, whatever became of the earlier tries: the server has this key with another text.
  composerDraftsStore.setState(({ pendingSends }) => ({
    pendingSends: {
      ...pendingSends,
      [channelId]: (pendingSends[channelId] ?? []).map((other) =>
        other === row ? { ...row, status: 'failed', failure, uncertain: undefined } : other,
      ),
    },
  }));
  return false;
}

/** Marks a backed-up send as failed. */
export function failPendingChannelSend(
  channelId: string,
  clientMsgId: string,
  failure: OutgoingMessageFailure,
): void {
  composerDraftsStore.setState((state) => {
    const existing = state.pendingSends[channelId] ?? [];
    const index = existing.findIndex((r) => keyOf(r.clientMsgId) === keyOf(clientMsgId));
    if (index === -1) return state;
    const next = [...existing];
    const row = next[index];
    if (!row) return state;
    // Once any attempt of this send had an unknown outcome, later failures keep it unknown.
    const uncertain = row.uncertain === true || failure.outcomeUnknown === true;
    next[index] = {
      ...row,
      status: 'failed',
      failure: uncertain ? { ...failure, outcomeUnknown: true } : failure,
      ...(uncertain ? { uncertain: true } : {}),
    };
    return { pendingSends: { ...state.pendingSends, [channelId]: next } };
  });
}

/**
 * Turns a failed send back into a pending one synchronously, before its retry request starts, so a
 * second click in the same frame finds no failed row and cannot start a duplicate request. Returns
 * whether the row was failed (and is now pending).
 */
export function retryPendingChannelSend(channelId: string, clientMsgId: string): boolean {
  let retried = false;
  composerDraftsStore.setState((state) => {
    const existing = state.pendingSends[channelId] ?? [];
    const index = existing.findIndex((r) => keyOf(r.clientMsgId) === keyOf(clientMsgId));
    const row = existing[index];
    if (row?.status !== 'failed') return state;
    retried = true;
    const next = [...existing];
    next[index] = {
      clientMsgId: row.clientMsgId,
      body: row.body,
      ...(row.attachmentIds === undefined ? {} : { attachmentIds: row.attachmentIds }),
      createdAt: row.createdAt,
      status: 'pending',
      ...(row.uncertain || row.failure.outcomeUnknown ? { uncertain: true } : {}),
      ...(row.draft === undefined ? {} : { draft: row.draft }),
    };
    return { pendingSends: { ...state.pendingSends, [channelId]: next } };
  });
  return retried;
}

/** Test-only: drops every channel draft, idempotency key and pending-send backup. Not re-exported from the page slice. */
export function resetComposerDrafts(): void {
  unclaimed.clear();
  settledHere.clear();
  leftAt.clear();
  restoreDone = false;
  outboxOwner = undefined;
  restoredFor = undefined;
  withoutMirror(() => {
    composerDraftsStore.setState(composerDraftsStore.getInitialState(), true);
  });
}
