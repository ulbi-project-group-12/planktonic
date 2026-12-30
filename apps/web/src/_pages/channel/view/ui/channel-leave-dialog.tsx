'use client';

import { useRouter } from 'next/navigation';
import { type RefObject, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useLeaveChannel } from '@/entities/channel';
import { hasApiStatus } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Modal, Typography } from '@/shared/ui';
import { type DialogOpener, useExternalOpen } from './use-external-open';

interface ChannelLeaveDialogProps {
  workspaceSlug: string;
  channelId: string;
  /** A PRIVATE channel (UL-463) or a group conversation (UL-475): only the wording differs. */
  kind?: 'channel' | 'group';
  openRef?: RefObject<DialogOpener | null>;
  /** False where only the `⋯` menu opens the dialog (UL-1081). */
  withTrigger?: boolean;
  triggerClassName?: string;
}

function isOnChannel(workspaceSlug: string, channelId: string): boolean {
  const current = window.location.pathname.replace(/\/+$/, '').toLowerCase();
  return current === routes.channel(workspaceSlug, channelId).toLowerCase();
}

export function ChannelLeaveDialog({
  workspaceSlug,
  channelId,
  kind = 'channel',
  openRef,
  withTrigger = true,
  triggerClassName,
}: ChannelLeaveDialogProps) {
  const t = useTranslations(kind === 'group' ? 'channel.leaveGroup' : 'channel.leave');
  const tCommon = useTranslations('common.actions');
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const leave = useLeaveChannel({
    onLeft: () => {
      setOpen(false);
      // Runs even after this page unmounted: redirect only while the browser is still on the
      // channel that was left, read now rather than from a render, so a user who went elsewhere
      // during a slow request stays where they are.
      if (isOnChannel(workspaceSlug, channelId)) router.replace(routes.workspace(workspaceSlug));
    },
  });
  // A 404 means the user is already out of the channel: no failure to report.
  const failed = leave.isError && !hasApiStatus(leave.error, 404);
  const show = () => {
    setOpen(true);
  };
  useExternalOpen(openRef, open, show);

  function close() {
    if (leave.isPending) return;
    setOpen(false);
    leave.reset();
  }

  return (
    <>
      {withTrigger ? (
        <Button type="button" variant="secondary" className={triggerClassName} onClick={show}>
          {t('button')}
        </Button>
      ) : null}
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
            leave.mutate({ slug: workspaceSlug, channelId });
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
