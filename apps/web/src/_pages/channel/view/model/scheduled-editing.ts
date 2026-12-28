import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { getApiErrorCode, useApiErrorText } from '@/shared/api';
import { toastOfEdit } from './edit-notices';
import {
  bodyOf,
  isWaitingFor,
  scheduledSlot,
  type ScheduledEdit,
  settleSave,
  startSave,
} from './kept-texts';
import { decodeMentions } from './mention-input';
import {
  readScheduledNow,
  useInvalidateScheduled,
  useUpdateScheduledMessage,
} from './scheduled-messages';

/** How much of a text changed elsewhere a toast quotes. */
const QUOTE_MAX_LENGTH = 200;

/**
 * Saves the open edit of a scheduled message. Its outcome counts after the list or the channel has
 * been left too, for the edit that sent it, and is told by a toast.
 *
 * The api takes the last text without a word about an earlier one, so the list is read first: a text
 * written elsewhere is shown before it is replaced. That is a precaution, not a condition. When the
 * read fails or takes too long the save goes out all the same, or the old text could be sent at its
 * time; a change that this tab has not heard of is then replaced, and so is one made after the read.
 */
export function useSaveScheduledEdit(
  channelId: string,
  id: string,
  nameOf: (userId: string) => string | undefined,
): () => Promise<void> {
  const t = useTranslations('chat.schedule');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const { mutateAsync } = useUpdateScheduledMessage(channelId);
  const readListAgain = useInvalidateScheduled(channelId);

  return async () => {
    const slot = scheduledSlot(channelId, id);
    const current = slot.get();
    // The text of this try is the author's own: stored by a save whose answer was lost, it is no news.
    const started = current && startSave(slot, { seen: [...current.seen, bodyOf(current)] });
    if (!started) return;
    const { edit, attempt } = started;
    const body = bodyOf(edit);
    const about = { channelId, session: edit.session };
    const settle = (change?: Partial<ScheduledEdit>) =>
      settleSave(slot, attempt, (current) => ({ ...current, ...change }));
    const closeGone = () => {
      // Kept with the edit: the list on screen may be older, and its next read may fail.
      if (!settle({ isGone: true })) return;
      void readListAgain();
      toastOfEdit(about, { palette: 'warning', title: t('goneTitle'), description: t('goneText') });
    };

    const lists = await readScheduledNow(queryClient, channelId);
    if (!isWaitingFor(slot, attempt)) return;
    const stored = lists.map((list) => list.find((item) => item.id === id));
    // One that has left the list never comes back to it, so any list without it is right.
    if (stored.includes(undefined)) {
      closeGone();
      return;
    }
    const other = stored.find(
      (item) => item && item.body !== body && !edit.seen.includes(item.body),
    );
    if (other) {
      settle({ seen: [...edit.seen, other.body] });
      void readListAgain();
      const { text } = decodeMentions(other.body, nameOf);
      toastOfEdit(about, {
        palette: 'warning',
        title: t('changedElsewhere'),
        description: t('changedText', {
          text: text.length > QUOTE_MAX_LENGTH ? `${text.slice(0, QUOTE_MAX_LENGTH)}…` : text,
        }),
      });
      return;
    }
    try {
      await mutateAsync({ scheduledMessageId: id, data: { body } });
      settleSave(slot, attempt, () => null);
    } catch (error) {
      if (getApiErrorCode(error)?.code === 'scheduled_message.not_found') closeGone();
      // Nothing is told of an edit that has gone with the session or the access to its channel.
      else if (settle()) {
        toastOfEdit(about, {
          palette: 'danger',
          title: t('actionFailed'),
          description: errorText(error),
        });
      }
    }
  };
}
