import { useQueryClient } from '@tanstack/react-query';
import type { ThreadReplyResponse } from '@app/contracts';
import { getApiErrorCode, getSessionStamp } from '@/shared/api';
import { useEditNotices } from './edit-notices';
import { bodyOf, getReplyEdit, isEditShown, setReplyEdit } from './kept-texts';
import { getCachedReply, threadDraftKey, useEditReply } from './thread';

/** The text was saved as `saved`: ends the edit in this thread, unless there is more in it. */
function applySaved(rootId: string, session: number, saved: ThreadReplyResponse, body: string) {
  const current = getReplyEdit(rootId);
  if (!current) return;
  const saving = current.session === session ? false : current.saving;
  // An answer older than what the editor stands on (another save was quicker, or the edit was
  // opened anew) says nothing about it.
  if (current.reply.id !== saved.id || saved.version <= current.reply.version) {
    setReplyEdit(rootId, { ...current, saving });
    return;
  }
  // Typed on while it was being saved: the rest stays, on the version just saved.
  setReplyEdit(rootId, bodyOf(current) === body ? null : { ...current, reply: saved, saving });
}

/**
 * Saves the open edit of a thread. What comes of it is kept with the edit, so it counts after the
 * panel or the channel has been left too; a failure is then told by a toast (UL-1040).
 */
export function useSaveReplyEdit(rootId: string): () => void {
  const queryClient = useQueryClient();
  const { mutateAsync } = useEditReply();
  const { tellNotSaved } = useEditNotices();

  return () => {
    // As of now: a second click in one frame must see what the first one started.
    const edit = getReplyEdit(rootId);
    if (!edit || edit.saving) return;
    const { session, channelId, reply } = edit;
    const body = bodyOf(edit);
    const stamp = getSessionStamp();
    setReplyEdit(rootId, { ...edit, saving: true, error: null });
    // `mutate`'s own callbacks are dropped once the panel closes; the promise is not.
    mutateAsync({ channelId, rootId, replyId: reply.id, body, version: reply.version }).then(
      (saved) => {
        if (stamp === getSessionStamp()) applySaved(rootId, session, saved, body);
      },
      (error: unknown) => {
        const current = getReplyEdit(rootId);
        // Cancelled, or gone with the session or the access to the channel.
        if (stamp !== getSessionStamp() || current?.session !== session) return;
        const isConflict = getApiErrorCode(error)?.code === 'message.version_conflict';
        // An earlier save whose answer was lost has come back as an event: it is saved.
        const stored = isConflict ? getCachedReply(queryClient, channelId, rootId, reply.id) : null;
        if (stored && stored.version > reply.version && stored.body === body) {
          applySaved(rootId, session, stored, body);
          return;
        }
        setReplyEdit(rootId, { ...current, saving: false, error });
        if (!isEditShown(threadDraftKey(rootId))) tellNotSaved(error, isConflict);
      },
    );
  };
}
