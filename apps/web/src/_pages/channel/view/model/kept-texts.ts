import { useEffect, useState } from 'react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useStore } from 'zustand';
import type { ScheduledMessageResponse, ThreadReplyResponse } from '@app/contracts';
import { onChannelsLost } from '@/entities/channel';
import { channelGetById, getSessionStamp, hasApiStatus, registerCatchUp } from '@/shared/api';
import { composerDraftsStore } from './composer-drafts';
import { encodeMentions, type MentionPick } from './mention-input';

/**
 * What is typed in a channel outside its composer (UL-1040): the open edit of a message, of a reply
 * and of a scheduled message, and the summary of a call. Another channel in the address is another
 * page, which takes the state of the components with it, so these live beside the drafts: they
 * survive the way to another channel and back, and go with the session. Unlike a draft they also go
 * once access to the channel is lost (`useKeptTextsOf`).
 *
 * Each has an id of its own from its opening, and an edit holds the try of its save (`saving`). The
 * answer to a save changes only an edit that still waits for that very try (`settleSave`): one that was
 * cancelled, or erased and opened anew, is another edit, though it is of the same message.
 *
 * In memory only and without a limit, like the drafts: nothing is dropped to make room.
 */

/** The stored text (its mentions as `@Name`) and version read after a version conflict. */
export interface LatestVersion {
  body: string;
  version: number;
}

/** One try to save an edit, compared as an object, and the session it was made in. */
export interface SaveTry {
  readonly stamp: string;
}

interface KeptEdit {
  /** Its own from its opening: another edit of the same message has another one. */
  session: number;
  /** The try of its save that has no answer yet, whichever screen sent it. */
  saving: SaveTry | null;
}

/** One edit of a message: what the user typed and the version that text is based on. */
export interface MessageEdit extends KeptEdit {
  channelId: string;
  messageId: string;
  seq: string;
  /** What the editor shows: `@Name` for the mentions in `picks`, not the stored `<@userId>`. */
  text: string;
  picks: MentionPick[];
  /** The text the edit began with: nothing is lost with an edit that still has it. */
  initialText: string;
  version: number;
  /** The newest stored version seen since a conflict; never moves `version` by itself. */
  latest: LatestVersion | null;
  latestStatus: 'idle' | 'loading' | 'error';
  /** The number of the newest read of the stored version, whichever visit began it. */
  latestRead: number;
  /** Why the last save failed, until the text changes. */
  error: unknown;
}

/** One edit of a thread reply. */
export interface ReplyEdit extends KeptEdit {
  channelId: string;
  /** The reply as the edit is based on it. */
  reply: ThreadReplyResponse;
  text: string;
  picks: MentionPick[];
  /** As in `MessageEdit`. */
  initialText: string;
  error: unknown;
}

/** One edit of a scheduled message. */
export interface ScheduledEdit extends KeptEdit {
  /** The message as the edit began: it keeps its place in the list after it has left it. */
  item: ScheduledMessageResponse;
  /** The texts the author knows, from the list, a toast or an own save: any other is news to them. */
  seen: readonly string[];
  /** The api has said that the message is not scheduled any more: no list read says otherwise. */
  isGone: boolean;
  text: string;
  picks: MentionPick[];
}

/** A call summary being written. Posting it hands the text to the outbox: no answer comes back here. */
interface KeptSummary {
  session: number;
  text: string;
}

export type ScheduledEdits = Readonly<Record<string, ScheduledEdit>>;
export type CallSummaries = Record<string, KeptSummary>;

let lastId = 0;

/** A number that no other kept text has had in this tab. */
export function nextKeptId(): number {
  lastId += 1;
  return lastId;
}

function without<T>(all: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(all).filter(([other]) => other !== key));
}

/** Where one edit is kept. */
interface EditSlot<T extends KeptEdit> {
  get: () => T | null;
  set: (edit: T | null) => void;
}

export const messageSlot = (channelId: string): EditSlot<MessageEdit> => ({
  get: () => getMessageEdit(channelId),
  set: (edit) => {
    setMessageEdit(channelId, edit);
  },
});

export const replySlot = (rootId: string): EditSlot<ReplyEdit> => ({
  get: () => getReplyEdit(rootId),
  set: (edit) => {
    setReplyEdit(rootId, edit);
  },
});

export const scheduledSlot = (channelId: string, id: string): EditSlot<ScheduledEdit> => ({
  get: () => getScheduledEdit(channelId, id),
  set: (edit) => {
    setScheduledEdit(channelId, id, edit);
  },
});

/**
 * Begins a try to save the edit as it is now, with `change`, and names the try. Null when there is no
 * edit or its save is under way: a second click in one frame must see what the first one started.
 */
export function startSave<T extends KeptEdit>(
  slot: EditSlot<T>,
  change?: Partial<T>,
): { edit: T; attempt: SaveTry } | null {
  const current = slot.get();
  if (!current || current.saving !== null) return null;
  const attempt = { stamp: getSessionStamp() };
  const edit = { ...current, ...change, saving: attempt };
  slot.set(edit);
  return { edit, attempt };
}

/** Whether the edit still waits for this try. The start of a sign-out ends that for every try. */
export function isWaitingFor<T extends KeptEdit>(slot: EditSlot<T>, attempt: SaveTry): boolean {
  return slot.get()?.saving === attempt && attempt.stamp === getSessionStamp();
}

/**
 * Takes the outcome of the try `attempt`: `settle` gives what is left of the edit, null for nothing.
 * Returns false and changes nothing when no edit waits for that try any more.
 */
export function settleSave<T extends KeptEdit>(
  slot: EditSlot<T>,
  attempt: SaveTry,
  settle: (edit: T) => T | null,
): boolean {
  const current = slot.get();
  if (!current || !isWaitingFor(slot, attempt)) return false;
  slot.set(settle({ ...current, saving: null }));
  return true;
}

export function useMessageEdit(channelId: string): MessageEdit | null {
  return useStore(composerDraftsStore, (state) => state.messageEdits[channelId] ?? null);
}

export function getMessageEdit(channelId: string): MessageEdit | null {
  return composerDraftsStore.getState().messageEdits[channelId] ?? null;
}

export function setMessageEdit(channelId: string, edit: MessageEdit | null): void {
  composerDraftsStore.setState(({ messageEdits }) => ({
    messageEdits: edit ? { ...messageEdits, [channelId]: edit } : without(messageEdits, channelId),
  }));
}

export function useReplyEdit(rootId: string): ReplyEdit | null {
  return useStore(composerDraftsStore, (state) => state.replyEdits[rootId] ?? null);
}

export function getReplyEdit(rootId: string): ReplyEdit | null {
  return composerDraftsStore.getState().replyEdits[rootId] ?? null;
}

export function setReplyEdit(rootId: string, edit: ReplyEdit | null): void {
  composerDraftsStore.setState(({ replyEdits }) => ({
    replyEdits: edit ? { ...replyEdits, [rootId]: edit } : without(replyEdits, rootId),
  }));
}

const NO_EDITS: ScheduledEdits = {};

export function useScheduledEdits(channelId: string): ScheduledEdits {
  return useStore(composerDraftsStore, (state) => state.scheduledEdits[channelId] ?? NO_EDITS);
}

export function getScheduledEdit(channelId: string, id: string): ScheduledEdit | null {
  return composerDraftsStore.getState().scheduledEdits[channelId]?.[id] ?? null;
}

export function setScheduledEdit(channelId: string, id: string, edit: ScheduledEdit | null): void {
  composerDraftsStore.setState(({ scheduledEdits }) => {
    const edits = scheduledEdits[channelId] ?? NO_EDITS;
    return {
      scheduledEdits: {
        ...scheduledEdits,
        [channelId]: edit ? { ...edits, [id]: edit } : without(edits, id),
      },
    };
  });
}

/** What a save of an edit sends: its mentions are encoded again. */
export function bodyOf({ text, picks }: { text: string; picks: readonly MentionPick[] }): string {
  return encodeMentions(text, picks);
}

export function useCallSummary(channelId: string): string {
  return useStore(composerDraftsStore, (state) => state.callSummaries[channelId]?.text ?? '');
}

export function setCallSummary(channelId: string, text: string): void {
  composerDraftsStore.setState(({ callSummaries }) => {
    const session = callSummaries[channelId]?.session ?? nextKeptId();
    return {
      callSummaries: text
        ? { ...callSummaries, [channelId]: { session, text } }
        : without(callSummaries, channelId),
    };
  });
}

type ErasedListener = (channelId: string, lastSession: number) => void;
const erasedListeners = new Set<ErasedListener>();

/** Calls `listener` with what `eraseKeptTexts` erases: the (lower-case) channel and the same limit. */
export function onKeptTextsErased(listener: ErasedListener): () => void {
  erasedListeners.add(listener);
  return () => {
    erasedListeners.delete(listener);
  };
}

/**
 * Erases what is kept of a channel; an address may spell its id in upper case. Only what was opened up
 * to `lastSession`, for an answer that says nothing about a text begun after it was asked for.
 */
export function eraseKeptTexts(channelId: string, lastSession = Infinity): void {
  const id = channelId.toLowerCase();
  const isKept = (of: string, session: number) => of.toLowerCase() !== id || session > lastSession;
  composerDraftsStore.setState(({ messageEdits, replyEdits, scheduledEdits, callSummaries }) => ({
    messageEdits: Object.fromEntries(
      Object.entries(messageEdits).filter(([of, edit]) => edit && isKept(of, edit.session)),
    ),
    replyEdits: Object.fromEntries(
      Object.entries(replyEdits).filter(([, edit]) => edit && isKept(edit.channelId, edit.session)),
    ),
    scheduledEdits: Object.fromEntries(
      Object.entries(scheduledEdits).map(([of, edits = NO_EDITS]) => [
        of,
        Object.fromEntries(Object.entries(edits).filter(([, edit]) => isKept(of, edit.session))),
      ]),
    ),
    callSummaries: Object.fromEntries(
      Object.entries(callSummaries).filter(([of, summary]) => isKept(of, summary.session)),
    ),
  }));
  for (const listener of [...erasedListeners]) listener(id, lastSession);
}

/** The channels something is kept of. */
function keptChannels(): Set<string> {
  const { messageEdits, replyEdits, scheduledEdits, callSummaries } =
    composerDraftsStore.getState();
  return new Set([
    ...Object.keys(messageEdits),
    ...Object.values(replyEdits).flatMap((edit) => (edit ? [edit.channelId] : [])),
    ...Object.entries(scheduledEdits).flatMap(([id, edits = NO_EDITS]) =>
      Object.keys(edits).length > 0 ? [id] : [],
    ),
    ...Object.keys(callSummaries),
  ]);
}

/** The workspace each visited channel was opened in: the api asks for both. */
const workspaceOf = new Map<string, string>();

/**
 * After a reconnect: a `channel:removed` sent meanwhile is lost, and nothing else reads a channel that
 * is not open. So each channel that still has a text here is asked for. A failed read proves nothing.
 */
async function recheckKeptChannels(): Promise<void> {
  const stamp = getSessionStamp();
  const lastSession = lastId;
  await Promise.all(
    [...keptChannels()].map(async (channelId) => {
      const slug = workspaceOf.get(channelId);
      if (slug === undefined) return;
      try {
        await channelGetById(slug, channelId);
      } catch (error) {
        if (stamp === getSessionStamp() && hasApiStatus(error, 404)) {
          eraseKeptTexts(channelId, lastSession);
        }
      }
    }),
  );
}

const watched = new WeakSet<QueryClient>();

/**
 * Erases what is kept of a channel once the user has lost access to it: at once when the server says
 * so, whichever page is open then; after a reconnect, when it could not say so; and when the api
 * answers that the open channel is not there (`denied`).
 */
export function useKeptTextsOf(workspaceSlug: string, channelId: string, denied: boolean): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    // Never stopped: the texts outlive the page that has them, and the client lives as long as the tab.
    if (watched.has(queryClient)) return;
    watched.add(queryClient);
    onChannelsLost(queryClient, (channelIds) => {
      for (const id of channelIds) eraseKeptTexts(id);
    });
    // Not waited for: nothing on screen depends on it, and a token refresh in it may take without end.
    registerCatchUp(() => {
      void recheckKeptChannels();
      return Promise.resolve();
    });
  }, [queryClient]);
  useEffect(() => {
    workspaceOf.set(channelId, workspaceSlug);
  }, [channelId, workspaceSlug]);
  useEffect(() => {
    if (denied) eraseKeptTexts(channelId);
  }, [channelId, denied]);
}

/** How many screens show the edit of a place now: a channel's feed or a thread. */
const shown = new Map<string, number>();

/** Notes that the edit of this place is on screen, and so is what comes of its save. */
export function useShowsEditOf(place: string): void {
  useEffect(() => {
    shown.set(place, (shown.get(place) ?? 0) + 1);
    return () => {
      shown.set(place, (shown.get(place) ?? 1) - 1);
    };
  }, [place]);
}

/** Whether the person can see there what came of a save; otherwise a toast has to tell. */
export function isEditShown(place: string): boolean {
  return (shown.get(place) ?? 0) > 0;
}

/**
 * Whether the edit open in `place` was there before this screen came (`isOpen`: there is one now).
 * Such an edit is shown beside the list and not in it, where its row may be out of sight or not
 * loaded, and does not take the focus.
 */
export function useIsLeftEdit(place: string, isOpen: boolean): boolean {
  const [seen, setSeen] = useState({ place, isLeft: isOpen });
  let current = seen;
  if (seen.place !== place) current = { place, isLeft: isOpen };
  else if (seen.isLeft && !isOpen) current = { place, isLeft: false };
  if (current !== seen) setSeen(current);
  return current.isLeft;
}
