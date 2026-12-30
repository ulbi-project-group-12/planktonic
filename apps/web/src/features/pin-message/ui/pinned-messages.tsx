'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';
import { Pin, PinOff } from 'lucide-react';
import { useWorkspaceMembers } from '@/entities/workspace';
import { useApiErrorText } from '@/shared/api';
import { Alert, Button, Modal, Skeleton, Typography } from '@/shared/ui';
import { useChannelPins, usePinActions } from '../model/pins';

interface PinnedMessagesProps {
  workspaceSlug: string;
  channelId: string;
  /** False in an archived channel: the list stays readable, unpinning is not offered. */
  canChange: boolean;
  /** Called with the message id when a pin is chosen; the dialog closes first. */
  onJump: (messageId: string) => void;
}

/**
 * The "Pinned" button of the channel header and its panel (UL-248): every pin of the channel,
 * the newest pin first. Choosing one closes the panel and goes to the message in the feed.
 */
export function PinnedMessages({
  workspaceSlug,
  channelId,
  canChange,
  onJump,
}: PinnedMessagesProps) {
  const t = useTranslations('chat.pins');
  const tFeed = useTranslations('chat.feed');
  const tCommon = useTranslations('common.actions');
  const format = useFormatter();
  const errorText = useApiErrorText();
  const [open, setOpen] = useState(false);
  const pins = useChannelPins(channelId);
  const { unpin } = usePinActions(channelId);
  const members = useWorkspaceMembers(workspaceSlug);
  const authorName = (userId: string) =>
    members.data?.find((member) => member.userId === userId)?.name ?? tFeed('unknownAuthor');
  const count = pins.data?.pins.length ?? 0;

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        className="relative max-desktop-s:size-11 max-desktop-s:px-0"
        onClick={() => {
          setOpen(true);
          // The list is shared by the channel: opening the panel brings in pins made by others.
          void pins.refetch();
        }}
      >
        <Pin className="size-5 desktop-s:size-4" aria-hidden />
        <span aria-hidden className="max-desktop-s:hidden">
          {t('open')}
        </span>
        <span className="sr-only">{count > 0 ? t('openWithCount', { count }) : t('open')}</span>
        {/* Over the corner, not in line: the button keeps its width when the pins load. A wide one
            has words there, so the count sits further out. */}
        {count > 0 ? (
          <span
            aria-hidden
            className="absolute top-0.5 right-0.5 desktop-s:-top-2 desktop-s:-right-2 min-w-4 rounded-full bg-brand-primary px-1 text-micro leading-4 text-on-brand"
          >
            {count}
          </span>
        ) : null}
      </Button>
      <Modal
        isShown={open}
        title={t('title')}
        onClose={() => {
          setOpen(false);
          if (!unpin.isPending) unpin.reset();
        }}
      >
        {unpin.isError ? (
          <Alert
            palette="danger"
            title={t('unpinFailed')}
            description={errorText(unpin.error)}
            className="mb-3"
          />
        ) : null}
        {pins.isPending ? (
          <div role="status" aria-label={t('loading')} className="flex flex-col gap-2">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : pins.isError ? (
          <div className="flex flex-col items-start gap-3">
            <Typography color="text-secondary">{t('loadFailed')}</Typography>
            <Button
              type="button"
              variant="secondary"
              loading={pins.isFetching}
              onClick={() => void pins.refetch()}
            >
              {tCommon('retry')}
            </Button>
          </div>
        ) : pins.data.pins.length === 0 ? (
          <Typography color="text-secondary">{t('empty')}</Typography>
        ) : (
          <ul className="flex max-h-[60vh] flex-col gap-1 overflow-y-auto">
            {pins.data.pins.map((pin) => {
              const author = authorName(pin.message.authorId);
              return (
                <li key={pin.messageId} className="flex items-start gap-1">
                  <button
                    type="button"
                    className="min-w-0 flex-1 rounded-button px-3 py-2 text-left hover:bg-sunken focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:outline-none"
                    aria-label={t('jump', { author })}
                    onClick={() => {
                      setOpen(false);
                      onJump(pin.messageId);
                    }}
                  >
                    <span className="flex flex-wrap items-baseline gap-x-2">
                      <Typography as="span" size="body-s" weight="700" className="wrap-anywhere">
                        {author}
                      </Typography>
                      <Typography as="span" size="caption" color="text-muted">
                        <time dateTime={pin.message.createdAt}>
                          {format.dateTime(new Date(pin.message.createdAt), 'dateTime')}
                        </time>
                      </Typography>
                    </span>
                    <Typography
                      as="span"
                      size="body-s"
                      className="mt-0.5 line-clamp-3 block whitespace-pre-wrap wrap-anywhere"
                    >
                      {pin.message.body}
                    </Typography>
                  </button>
                  {canChange ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="icon"
                      className="mt-2 size-8 shrink-0"
                      aria-label={t('unpinFrom', { author })}
                      disabled={unpin.isPending}
                      onClick={() => {
                        unpin.mutate({ channelId, messageId: pin.messageId });
                      }}
                    >
                      <PinOff className="size-4" aria-hidden />
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </Modal>
    </>
  );
}
