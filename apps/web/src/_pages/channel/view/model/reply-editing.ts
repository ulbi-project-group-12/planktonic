import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ThreadReplyResponse } from '@app/contracts';
import { getApiErrorCode } from '@/shared/api';
import { useEditNotices } from './edit-notices';
import {
  bodyOf,
  getReplyEdit,
  isEditShown,
  type ReplyEdit,
  replySlot,
  setReplyEdit,
  settleSave,
  startSave,
} from './kept-texts';
import { getCachedReply, threadDraftKey, useEditReply } from './thread';

/** Ends this edit: its reply is gone. A text of the person's own is offered. */
function closeGone(
  rootId: string,
  session: number,
  tellClosed: (edit: ReplyEdit, text: string) => void,
): void {
  const edit = getReplyEdit(rootId);
  if (edit?.session !== session) return;
  setReplyEdit(rootId, null);
  if (edit.text !== edit.initialText) tellClosed(edit, edit.text);
}

/** Closes the open edit once the thread shows that its reply was deleted, here or elsewhere. */
export function useCloseDeletedReplyEdit(
  rootId: string,
  edit: ReplyEdit | null,
  replies: readonly ThreadReplyResponse[],
): void {
  const { tellClosed } = useEditNotices();
  const session = edit?.session;
  const isDeleted =
    edit !== null &&
    replies.some(({ id, deletedAt }) => id === edit.reply.id && deletedAt !== null);
  useEffect(() => {
    if (isDeleted && session !== undefined) closeGone(rootId, session, tellClosed);
  }, [rootId, session, isDeleted, tellClosed]);
}

/**
 * Saves the open edit of a thread. What comes of it is kept with the edit, so it counts after the
 * panel or the channel has been left too; a failure is then told by a toast (UL-1040). The cached
 * reply is updated by `useEditReply`, whatever has become of the edit.
 */
export function useSaveReplyEdit(rootId: string): () => void {
  const queryClient = useQueryClient();
  const { mutateAsync } = useEditReply();
  const { tellNotSaved, tellClosed } = useEditNotices();

  return () => {
    const slot = replySlot(rootId);
    const started = startSave(slot, { error: null });
    if (!started) return;
    const { edit, attempt } = started;
    const { channelId, reply } = edit;
    const body = bodyOf(edit);
    const applySaved = (saved: ThreadReplyResponse) => {
      settleSave(slot, attempt, (current) =>
        // Typed on while it was being saved: the rest stays, on the version just saved.
        bodyOf(current) === body ? null : { ...current, reply: saved },
      );
    };
    // `mutate`'s own callbacks are dropped once the panel closes; the promise is not.
    mutateAsync({ channelId, rootId, replyId: reply.id, body, version: reply.version }).then(
      applySaved,
      (error: unknown) => {
        const code = getApiErrorCode(error)?.code;
        const isConflict = code === 'message.version_conflict';
        // The cache holds the newest version known. An earlier save whose answer was lost may have
        // come back as an event: then it is saved.
        const stored = isConflict ? getCachedReply(queryClient, channelId, rootId, reply.id) : null;
        if (stored && stored.version > reply.version && stored.body === body) {
          applySaved(stored);
          return;
        }
        if (!settleSave(slot, attempt, (current) => ({ ...current, error }))) return;
        if (code === 'message.not_found') closeGone(rootId, edit.session, tellClosed);
        else if (!isEditShown(threadDraftKey(rootId))) tellNotSaved(edit, error, isConflict);
      },
    );
  };
}
