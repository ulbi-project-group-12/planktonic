'use client';

import { useTranslations } from 'next-intl';
import type { MessageResponse } from '@app/contracts';
import { Alert, Modal, Typography } from '@/shared/ui';
import { useDeleteMessage } from '../model/messages';

interface MessageDeleteDialogProps {
  channelId: string;
  message: MessageResponse | null;
  onClose: () => void;
  onDeleted?: (message: MessageResponse) => void;
}

export function MessageDeleteDialog({
  channelId,
  message,
  onClose,
  onDeleted,
}: MessageDeleteDialogProps) {
  const t = useTranslations('chat.feed.deleteDialog');
  const tCommon = useTranslations('common.actions');

  const remove = useDeleteMessage({
    onDeleted: (deleted) => {
      onClose();
      onDeleted?.(deleted);
    },
  });

  function handleClose() {
    if (remove.isPending) return;
    remove.reset();
    onClose();
  }

  return (
    <Modal
      isShown={message !== null}
      onClose={handleClose}
      title={t('title')}
      primaryAction={{
        label: remove.isPending ? t('pending') : t('confirm'),
        palette: 'danger',
        disabled: remove.isPending,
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
        <Typography as="p">{t('description')}</Typography>
        {remove.isError ? <Alert palette="danger" title={t('failed')} /> : null}
      </div>
    </Modal>
  );
}
