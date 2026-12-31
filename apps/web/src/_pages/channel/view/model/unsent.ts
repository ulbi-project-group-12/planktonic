import { useStore } from 'zustand';
import { dropDiscussionDrafts, useHasDiscussionDraft } from '@/entities/task';
import {
  composerDraftsStore,
  draftKeysOf,
  noteChannelLeft,
  removePendingChannelSend,
  useHasFilesIn,
} from './composer-drafts';
import { bodyOf } from './kept-texts';
import { keyOf } from './outgoing-messages';

/** What a person loses with a channel they leave (UL-1021). */
interface Unsent {
  /** Messages and replies that did not go out: being sent right now, or failed. */
  messages: number;
  /**
   * Something is typed or chosen and not sent: in the composer of the channel or of one of its
   * threads, a file (also one still uploading), a changed text of an open edit, a call summary, a reply on
   * the card of a task made from one of its messages.
   */
  hasDraft: boolean;
}

type State = ReturnType<typeof composerDraftsStore.getState>;

const entriesOf = <T>(all: Record<string, T>, isOf: (key: string) => boolean) =>
  Object.entries(all).filter(([key]) => isOf(key));

function countMessages({ pendingSends, answeredSends }: State, channelId: string): number {
  return entriesOf(pendingSends, draftKeysOf(channelId))
    .flatMap(([, rows]) => rows)
    .filter((row) => !answeredSends.has(keyOf(row.clientMsgId))).length;
}

function hasText(state: State, channelId: string): boolean {
  const isOf = draftKeysOf(channelId);
  return (
    entriesOf(state.drafts, isOf).some(([, text]) => text.trim() !== '') ||
    entriesOf(state.callSummaries, isOf).some(([, { text }]) => text.trim() !== '') ||
    entriesOf(state.messageEdits, isOf).some(
      ([, edit]) => edit && edit.text !== edit.initialText,
    ) ||
    Object.values(state.replyEdits).some(
      (edit) => edit && isOf(edit.channelId) && edit.text !== edit.initialText,
    ) ||
    entriesOf(state.scheduledEdits, isOf).some(([, edits]) =>
      Object.values(edits ?? {}).some((edit) => bodyOf(edit) !== edit.item.body),
    )
  );
}

/**
 * What is unsent in the channel in this tab, followed as it changes. Another tab keeps its own. A
 * scheduled message is not unsent: the server has it.
 */
export function useUnsent(channelId: string): Unsent {
  const messages = useStore(composerDraftsStore, (state) => countMessages(state, channelId));
  const isTyped = useStore(composerDraftsStore, (state) => hasText(state, channelId));
  const hasFiles = useHasFilesIn(draftKeysOf(channelId));
  const hasCardReply = useHasDiscussionDraft(channelId);
  return { messages, hasDraft: isTyped || hasFiles || hasCardReply };
}

/**
 * Deletes what is unsent in the channel, with the stored copies this page holds. Only once the person
 * has confirmed the leave and the server has: `useLeaveChannel`. Open edits and call summaries go
 * with the access itself (`useKeptTextsOf`), and files with their composer. A request that is under
 * way is not aborted: its answer finds no row and changes nothing here.
 */
export function deleteUnsent(channelId: string): void {
  const isOf = draftKeysOf(channelId);
  // Also what storage still has and this page has not shown yet.
  noteChannelLeft(channelId);
  dropDiscussionDrafts(channelId);
  // One by one, as the person would remove them: that takes care of the stored copies.
  for (const [key, rows] of entriesOf(composerDraftsStore.getState().pendingSends, isOf)) {
    for (const { clientMsgId } of rows) removePendingChannelSend(key, clientMsgId);
  }
  const rest = <T>(all: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(all).filter(([key]) => !isOf(key)));
  composerDraftsStore.setState(({ drafts, mentions, scheduleAttempts }) => ({
    drafts: rest(drafts),
    mentions: rest(mentions),
    scheduleAttempts: rest(scheduleAttempts),
  }));
}
