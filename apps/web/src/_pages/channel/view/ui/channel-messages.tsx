import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useMemo, useRef } from 'react';
import { useWorkspaceMembers } from '@/entities/workspace';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { useChannelMessages, useLiveChannelMessages } from '../model/messages';

interface ChannelMessagesProps {
  workspaceSlug: string;
  channelId: string;
}

/** The newest fifty messages of the open channel, oldest first, with author and time. */
export function ChannelMessages({ workspaceSlug, channelId }: ChannelMessagesProps) {
  const t = useTranslations('chat.feed');
  const tCommon = useTranslations('common.actions');
  const format = useFormatter();
  const messages = useChannelMessages(channelId);
  useLiveChannelMessages(channelId);
  const members = useWorkspaceMembers(workspaceSlug);
  const listRef = useRef<HTMLOListElement>(null);
  const newestId = messages.data?.messages.at(-1)?.id;

  const memberNames = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.userId, member.name])),
    [members.data],
  );

  // The simple feed opens on its newest end. The effect runs when the newest message changes, so the
  // sender lands on the message they just posted too, also once the page is full (50 rows stay 50);
  // a background refetch with nothing new keeps the scroll. After an error the list mounts anew
  // (scrolled to the top) with the same newest message, so leaving the error state counts too.
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [channelId, newestId, messages.isError]);

  if (messages.isPending) {
    return (
      <div
        role="status"
        aria-label={t('loading')}
        className="flex min-h-0 flex-1 flex-col justify-end gap-3 py-2"
      >
        <Skeleton className="h-14 w-2/3" />
        <Skeleton className="h-14 w-4/5" />
        <Skeleton className="h-14 w-1/2" />
      </div>
    );
  }

  if (messages.isError) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-start justify-center gap-3">
        <Typography color="text-secondary">{t('loadFailed')}</Typography>
        <Button
          type="button"
          variant="secondary"
          loading={messages.isFetching}
          onClick={() => void messages.refetch()}
        >
          {tCommon('retry')}
        </Button>
      </div>
    );
  }

  if (messages.data.messages.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-center">
        <Typography weight="700">{t('emptyTitle')}</Typography>
        <Typography color="text-secondary">{t('emptyHint')}</Typography>
      </div>
    );
  }

  return (
    <ol
      ref={listRef}
      aria-label={t('label')}
      className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto py-2"
    >
      {messages.data.messages.map((message) => (
        <li key={message.id} className="rounded-button px-3 py-2 hover:bg-sunken">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <Typography weight="700" className="wrap-anywhere">
              {memberNames.get(message.authorId) ?? t('unknownAuthor')}
            </Typography>
            <Typography as="span" size="caption" color="text-muted">
              <time dateTime={message.createdAt}>
                {format.dateTime(new Date(message.createdAt), 'dateTime')}
              </time>
            </Typography>
          </div>
          <Typography as="p" size="body-s" className="wrap-anywhere whitespace-pre-wrap">
            {message.body}
          </Typography>
        </li>
      ))}
    </ol>
  );
}
