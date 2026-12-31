'use client';

import { useRouter } from 'next/navigation';
import { type RefObject, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useLeaveChannel } from '@/entities/channel';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import { Alert, Button, Modal, Typography } from '@/shared/ui';
import { deleteUnsent, useUnsent } from '../model/unsent';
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

/** The block never gets lower than it has been: with a shorter text the buttons would move up. */
function keepTallest(block: HTMLElement | null) {
  if (!block || typeof ResizeObserver === 'undefined') return undefined; // jsdom
  const observer = new ResizeObserver(() => {
    block.style.minHeight = `${String(block.offsetHeight)}px`;
  });
  observer.observe(block);
  return () => {
    observer.disconnect();
  };
}

/**
 * Asks before leaving a private channel or a group. What is unsent there is named in the question
 * (UL-1021) and deleted once the leave is certain; after any other outcome it stays.
 */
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
  const descriptionId = useId();
  // Set by the press itself: a second one in the same frame comes before the next render.
  const isLeavingRef = useRef(false);
  const router = useRouter();
  const leave = useLeaveChannel({
    onLeft: () => {
      deleteUnsent(channelId);
      setOpen(false);
      // Runs even after this page unmounted: redirect only while the browser is still on the
      // channel that was left, read now rather than from a render, so a user who went elsewhere
      // during a slow request stays where they are.
      if (isOnChannel(workspaceSlug, channelId)) router.replace(routes.workspace(workspaceSlug));
    },
  });
  const { messages, hasDraft } = useUnsent(channelId);
  let unsent = '';
  if (messages > 0) unsent = t(hasDraft ? 'unsentBoth' : 'unsentMessages', { count: messages });
  else if (hasDraft) unsent = t('unsentDraft');
  // Once named, it keeps its place until the window closes: the buttons must not move under the
  // pointer when the last message goes out.
  const [named, setNamed] = useState('');
  if (open && unsent !== '' && unsent !== named) setNamed(unsent);
  const show = () => {
    setNamed('');
    setOpen(true);
  };
  // The own button opens it the same way as the `⋯` menu, so that the focus comes back to it too.
  const ownOpenRef = useRef<DialogOpener | null>(null);
  const openerRef = openRef ?? ownOpenRef;
  useExternalOpen(openerRef, open, show);

  function close() {
    if (isLeavingRef.current) return;
    setOpen(false);
    leave.reset();
  }

  return (
    <>
      {withTrigger ? (
        <Button
          type="button"
          variant="secondary"
          className={triggerClassName}
          onClick={(event) => openerRef.current?.(event.currentTarget)}
        >
          {t('button')}
        </Button>
      ) : null}
      <Modal
        isShown={open}
        onClose={close}
        title={t('title')}
        descriptionId={descriptionId}
        primaryAction={{
          label: leave.isPending ? t('pending') : t('confirm'),
          palette: 'danger',
          disabled: leave.isPending,
          onClick: () => {
            if (isLeavingRef.current) return;
            isLeavingRef.current = true;
            leave.mutate(
              { slug: workspaceSlug, channelId },
              {
                onSettled: () => {
                  isLeavingRef.current = false;
                },
              },
            );
          },
        }}
        secondaryAction={{ label: tCommon('cancel'), disabled: leave.isPending, onClick: close }}
      >
        <div className="flex flex-col gap-3" aria-busy={leave.isPending}>
          <div id={descriptionId}>
            <Typography as="p">{t('description')}</Typography>
            {/* Read with the title when the window opens, and by itself when it changes later. */}
            <div aria-live="polite">
              {named === '' ? null : (
                <div
                  ref={keepTallest}
                  className={cn('pt-3', unsent === '' && 'invisible')}
                  aria-hidden={unsent === ''}
                >
                  <Alert palette="warning" role={null} title={unsent === '' ? named : unsent} />
                </div>
              )}
            </div>
          </div>
          {leave.isError ? <Alert palette="danger" title={t('failed')} /> : null}
        </div>
      </Modal>
    </>
  );
}
