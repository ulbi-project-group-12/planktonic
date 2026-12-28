import { useEffect, useState } from 'react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useStore } from 'zustand';
import type { ScheduledMessageResponse, ThreadReplyResponse } from '@app/contracts';
import { onChannelsLost } from '@/entities/channel';
import { composerDraftsStore } from './composer-drafts';
import { encodeMentions, type MentionPick } from './mention-input';

/**
 * What is typed in a channel outside its composer (UL-1040): the open edit of a message, of a reply
 * and of a scheduled message, and the summary of a call. Another channel in the address is another
 * page, which takes the state of the components with it, so these live beside the drafts: they
 * survive the way to another channel and back, and go with the session. Unlike a draft they also go
 * once access to the channel is lost (`useKeptTextsOf`).
 *
 * In memory only and without a limit, like the drafts: nothing is dropped to make room.
 */

/** The stored text (its mentions as `@Name`) and version read after a version conflict. */
export interface LatestVersion {
  body: string;
  version: number;
}

/** One edit of a message: what the user typed and the version that text is based on. */
export interface MessageEdit {
  /** Distinguishes edits of the same message: a late answer applies only to its own session. */
  session: number;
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
  /** Its save is on the way, whichever screen sent it. */
  saving: boolean;
  /** Why the last save failed, until the text changes. */
  error: unknown;
}

/** One edit of a thread reply. */
export interface ReplyEdit {
  /** As in `MessageEdit`. */
  session: number;
  channelId: string;
  /** The reply as the edit is based on it. */
  reply: ThreadReplyResponse;
  text: string;
  picks: MentionPick[];
  saving: boolean;
  error: unknown;
}

/** One edit of a scheduled message. */
export interface ScheduledEdit {
  /** The message as the edit began: it keeps its place in the list after it has left it. */
  item: ScheduledMessageResponse;
  /** The stored text the author has seen: another one in the list was written elsewhere. */
  base: string;
  text: string;
  picks: MentionPick[];
  saving: boolean;
}

export type ScheduledEdits = Readonly<Record<string, ScheduledEdit>>;
export type CallSummaries = Record<string, string>;

let lastSession = 0;

/** A number no other edit has had in this tab. */
export function nextEditSession(): number {
  lastSession += 1;
  return lastSession;
}

function without<T>(all: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(all).filter(([other]) => other !== key));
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
  return useStore(composerDraftsStore, (state) => state.callSummaries[channelId] ?? '');
}

export function setCallSummary(channelId: string, text: string): void {
  composerDraftsStore.setState(({ callSummaries }) => ({
    callSummaries: { ...callSummaries, [channelId]: text },
  }));
}

/** Erases what is kept of a channel (a lower-case id). */
export function eraseKeptTexts(channelId: string): void {
  composerDraftsStore.setState(({ messageEdits, replyEdits, scheduledEdits, callSummaries }) => ({
    messageEdits: without(messageEdits, channelId),
    replyEdits: Object.fromEntries(
      Object.entries(replyEdits).filter(([, edit]) => edit?.channelId !== channelId),
    ),
    scheduledEdits: without(scheduledEdits, channelId),
    callSummaries: without(callSummaries, channelId),
  }));
}

const watched = new WeakSet<QueryClient>();

/**
 * Erases what is kept of a channel once the user has lost access to it: at once when the server says
 * so, whichever page is open then, and when the api answers that the channel is not there (`denied`),
 * for a loss nobody told of.
 */
export function useKeptTextsOf(channelId: string, denied: boolean): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    // Never stopped: the texts outlive the page that has them, and the client lives as long as the tab.
    if (watched.has(queryClient)) return;
    watched.add(queryClient);
    onChannelsLost(queryClient, (channelIds) => {
      for (const id of channelIds) eraseKeptTexts(id);
    });
  }, [queryClient]);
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
