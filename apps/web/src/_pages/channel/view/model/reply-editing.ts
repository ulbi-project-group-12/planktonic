import { useQueryClient } from '@tanstack/react-query';
import type { ThreadReplyResponse } from '@app/contracts';
import { getApiErrorCode } from '@/shared/api';
import { useEditNotices } from './edit-notices';
import { bodyOf, isEditShown, replySlot, settleSave, startSave } from './kept-texts';
import { getCachedReply, threadDraftKey, useEditReply } from './thread';

/**
 * Saves the open edit of a thread. What comes of it is kept with the edit, so it counts after the
 * panel or the channel has been left too; a failure is then told by a toast (UL-1040). The cached
 * reply is updated by `useEditReply`, whatever has become of the edit.
 */
export function useSaveReplyEdit(rootId: string): () => void {
  const queryClient = useQueryClient();
  const { mutateAsync } = useEditReply();
  const { tellNotSaved } = useEditNotices();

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
        const isConflict = getApiErrorCode(error)?.code === 'message.version_conflict';
        // An earlier save whose answer was lost has come back as an event: it is saved.
        const stored = isConflict ? getCachedReply(queryClient, channelId, rootId, reply.id) : null;
        if (stored && stored.version > reply.version && stored.body === body) {
          applySaved(stored);
          return;
        }
        const isWaiting = settleSave(slot, attempt, (current) => ({ ...current, error }));
        if (isWaiting && !isEditShown(threadDraftKey(rootId)))
          tellNotSaved(channelId, error, isConflict);
      },
    );
  };
}
