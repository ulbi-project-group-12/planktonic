'use client';

import Link from 'next/link';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useMemo } from 'react';
import { Hash, Lock, Mail } from 'lucide-react';
import type { ListSavedMessagesResponse, SavedMessageItem } from '@app/contracts';
import { MessageRow } from '@/entities/message';
import { useWorkspaceMembers } from '@/entities/workspace';
import { useToggleSavedMessage } from '@/features/save-message';
import {
  getSavedMessageListQueryKey,
  isAccessRefusal,
  savedMessageList,
  useAuthMe,
  useIsQueryInvalidated,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';

interface SavedMessagesListProps {
  workspaceSlug: string;
}

/**
 * The list of the "Saved" section. The server already hides messages from channels the user can
 * no longer read and sends a deleted message as a textless tombstone (UL-250); this only renders
 * the pages and offers to open or remove each one.
 */
export function SavedMessagesList({ workspaceSlug }: SavedMessagesListProps) {
  const t = useTranslations('chat.saved');
  const tFeed = useTranslations('chat.feed');
  const tCommon = useTranslations('common.actions');
  const me = useAuthMe();
  const members = useWorkspaceMembers(workspaceSlug);
  const toggle = useToggleSavedMessage();
  const saved = useInfiniteQuery({
    queryKey: getSavedMessageListQueryKey(workspaceSlug),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      savedMessageList(workspaceSlug, pageParam === undefined ? {} : { cursor: pageParam }, {
        signal,
      }) as Promise<ListSavedMessagesResponse>,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const isUnconfirmed = useIsQueryInvalidated(getSavedMessageListQueryKey(workspaceSlug));
  const names = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.userId, member.name])),
    [members.data],
  );

  if (saved.isPending) {
    return (
      <div role="status" aria-label={t('loading')} className="flex flex-col gap-3">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }
  const failure = saved.isError ? (
    <div className="flex flex-col items-start gap-2">
      <Typography color="text-secondary">{t('loadFailed')}</Typography>
      <Button
        type="button"
        variant="secondary"
        onClick={() => void (saved.isFetchNextPageError ? saved.fetchNextPage() : saved.refetch())}
      >
        {tCommon('retry')}
      </Button>
    </div>
  ) : null;

  // A failed refresh or later page keeps the rows, unless the server refused to show them.
  const items = saved.data?.pages.flatMap((page) => page.items) ?? [];
  if (failure && (items.length === 0 || isAccessRefusal(saved.error))) return failure;
  if (items.length === 0) {
    // Rows of a lost channel are taken out by hand: only the server can say that none is left.
    return (
      <Typography color="text-secondary" className={isUnconfirmed ? 'invisible' : undefined}>
        {t('empty')}
      </Typography>
    );
  }

  const channelLabel = (channel: SavedMessageItem['channel']) => {
    if (channel.type === 'DM') return t('directMessage');
    if (channel.type === 'GROUP') return t('groupConversation');
    return `# ${channel.name ?? ''}`;
  };

  return (
    <div className="flex flex-col gap-4">
      <ul className="flex flex-col gap-2">
        {items.map((item) => {
          const Icon =
            item.channel.type === 'PRIVATE' ? Lock : item.channel.type === 'PUBLIC' ? Hash : Mail;
          return (
            <li
              key={item.message.id}
              className="flex flex-col gap-1 rounded-button border border-line bg-surface p-2"
            >
              <div className="flex flex-wrap items-center gap-2 px-3 pt-1">
                <Icon className="size-3.5 text-fg-muted" aria-hidden />
                <Typography
                  as="span"
                  size="caption"
                  color="text-secondary"
                  className="wrap-anywhere"
                >
                  {channelLabel(item.channel)}
                </Typography>
                <div className="ml-auto flex gap-2">
                  <Link
                    href={routes.channel(workspaceSlug, item.channel.id, {
                      message: item.message.id,
                    })}
                    className="text-caption text-brand-text hover:underline"
                  >
                    {t('open')}
                  </Link>
                  <button
                    type="button"
                    className="text-caption text-fg-muted hover:underline"
                    onClick={() => {
                      toggle.mutate(
                        {
                          channelId: item.channel.id,
                          messageId: item.message.id,
                          saved: false,
                        },
                        {
                          onError: () => toast({ palette: 'danger', title: t('removeFailed') }),
                        },
                      );
                    }}
                  >
                    {t('remove')}
                  </button>
                </div>
              </div>
              <MessageRow
                message={item.message}
                workspaceSlug={workspaceSlug}
                authorName={
                  item.message.authorId === me.data?.id
                    ? me.data.name
                    : (names.get(item.message.authorId) ?? tFeed('unknownAuthor'))
                }
                isOwnMessage={item.message.authorId === me.data?.id}
              />
            </li>
          );
        })}
      </ul>
      {saved.hasNextPage ? (
        <Button
          type="button"
          variant="secondary"
          className="w-fit"
          loading={saved.isFetchingNextPage}
          onClick={() => void saved.fetchNextPage()}
        >
          {t('loadMore')}
        </Button>
      ) : null}
      {/* Under the rows, so that it does not move them. */}
      {failure}
    </div>
  );
}
