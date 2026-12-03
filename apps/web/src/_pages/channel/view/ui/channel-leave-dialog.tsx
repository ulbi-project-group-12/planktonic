'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { useLeaveChannel } from '@/entities/channel';
import { hasApiStatus } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Modal, Typography } from '@/shared/ui';

interface ChannelLeaveDialogProps {
  workspaceSlug: string;
  channelId: string;
}

export function ChannelLeaveDialog({ workspaceSlug, channelId }: ChannelLeaveDialogProps) {
  const t = useTranslations('channel.leave');
  const tCommon = useTranslations('common.actions');
  const [open, setOpen] = useState(false);
  const leave = useLeaveChannel();
  const router = useRouter();
  // A 404 means the user is already out of the channel: no failure to report.
  const failed = leave.isError && !hasApiStatus(leave.error, 404);

  function left() {
    setOpen(false);
    router.replace(routes.workspace(workspaceSlug));
  }

  function close() {
    if (leave.isPending) return;
    setOpen(false);
    leave.reset();
  }

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          setOpen(true);
        }}
      >
        {t('button')}
      </Button>
      <Modal
        isShown={open}
        onClose={close}
        title={t('title')}
        primaryAction={{
          label: leave.isPending ? t('pending') : t('confirm'),
          palette: 'danger',
          disabled: leave.isPending,
          onClick: () => {
            if (leave.isPending) return;
            leave.mutate(
              { slug: workspaceSlug, channelId },
              {
                onSuccess: left,
                onError: (error) => {
                  if (hasApiStatus(error, 404)) left();
                },
              },
            );
          },
        }}
        secondaryAction={{ label: tCommon('cancel'), disabled: leave.isPending, onClick: close }}
      >
        <div className="flex flex-col gap-3" aria-busy={leave.isPending}>
          <Typography as="p">{t('description')}</Typography>
          {failed ? <Alert palette="danger" title={t('failed')} /> : null}
        </div>
      </Modal>
    </>
  );
}
