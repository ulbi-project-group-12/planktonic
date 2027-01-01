'use client';

import { useTranslations } from 'next-intl';
import type { MessageResponse } from '@app/contracts';
import { getApiErrorCode, useApiErrorText } from '@/shared/api';
import { Alert, Modal, Typography, useIsConcealed, WaitingNote } from '@/shared/ui';
import { useDeleteMessage } from '../model/messages';

interface MessageDeleteDialogProps {
  channelId: string;
  message: MessageResponse | null;
  /**
   * Set when the message belongs to someone else, so the caller deletes it as a channel manager
   * or workspace admin (UL-478): the dialog then names the author and warns that everyone sees
   * "deleted by admin".
   */
  foreignAuthorName?: string;
  onClose: () => void;
  onDeleted?: (message: MessageResponse) => void;
}

export function MessageDeleteDialog({
  channelId,
  message,
  foreignAuthorName,
  onClose,
  onDeleted,
}: MessageDeleteDialogProps) {
  const t = useTranslations('chat.feed.deleteDialog');
  const tCommon = useTranslations('common.actions');
  const tComposer = useTranslations('chat.composer');
  const isWaiting = useIsConcealed();
  const errorText = useApiErrorText();

  const remove = useDeleteMessage({
    onDeleted: (deleted) => {
      onClose();
      onDeleted?.(deleted);
    },
    onError: (error) => {
      // Nothing left to delete here: the feed is being refreshed (`useDeleteMessage`), and the
      // dialog would only offer a retry that cannot succeed.
      if (getApiErrorCode(error)?.code === 'message.not_found') {
        remove.reset();
        onClose();
      }
    },
  });
  // A coded answer (403 `message.delete_forbidden`, …) says why; a network or server failure
  // without a code keeps the generic "try again".
  const failure =
    remove.isError && getApiErrorCode(remove.error) ? errorText(remove.error) : t('failed');

  function handleClose() {
    if (remove.isPending) return;
    remove.reset();
    onClose();
  }

  return (
    <Modal
      isShown={message !== null}
      onClose={handleClose}
      title={foreignAuthorName === undefined ? t('title') : t('othersTitle')}
      primaryAction={{
        label: remove.isPending ? t('pending') : t('confirm'),
        palette: 'danger',
        disabled: remove.isPending || isWaiting,
        onClick: () => {
          if (!message || remove.isPending) return;
          remove.mutate({ channelId, messageId: message.id });
        },
      }}
      secondaryAction={{
        label: tCommon('cancel'),
        disabled: remove.isPending,
        onClick: handleClose,
      }}
    >
      <div className="flex flex-col gap-3" aria-busy={remove.isPending}>
        <Typography as="p">
          {foreignAuthorName === undefined
            ? t('description')
            : t('othersDescription', { author: foreignAuthorName })}
        </Typography>
        {/* Only this message's failure: the dialog stays mounted across messages and channels. */}
        {remove.isError && remove.variables.messageId === message?.id ? (
          <Alert palette="danger" title={failure} />
        ) : null}
        <WaitingNote isShown={isWaiting}>{tComposer('sendWaitsForPage')}</WaitingNote>
      </div>
    </Modal>
  );
}
