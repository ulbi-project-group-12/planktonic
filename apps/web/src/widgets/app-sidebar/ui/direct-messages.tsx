'use client';

import { Mail } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import {
  groupConversationTitle,
  useDirectMessages,
  useGroupConversations,
} from '@/entities/channel';
import { useWorkspacePresence } from '@/entities/workspace';
import { routes } from '@/shared/config';
import { Avatar, Skeleton } from '@/shared/ui';
import { CreateGroupConversation } from './create-group-conversation';
import { NavItem } from './nav-item';
import { UnreadBadge } from './unread-badge';

export function DirectMessages({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('layout.sidebar');
  const tChannel = useTranslations('channel.view');
  const pathname = usePathname();
  const conversations = useDirectMessages(workspaceSlug);
  const groups = useGroupConversations(workspaceSlug);
  const { presenceOf } = useWorkspacePresence(workspaceSlug);
  const entries: {
    channelId: string;
    title: string;
    peer?: { userId: string; name: string };
    unreadCount: number;
    mentionCount: number;
  }[] = [
    ...(conversations.isSuccess ? conversations.data : []).map(
      ({ channelId, peer, unreadCount, mentionCount }) => ({
        channelId,
        title: peer.name,
        peer,
        unreadCount,
        mentionCount,
      }),
    ),
    ...(groups.isSuccess ? groups.data : []).map(
      ({ channelId, participants, unreadCount, mentionCount }) => ({
        channelId,
        title: groupConversationTitle(participants, tChannel('groupConversation')),
        unreadCount,
        mentionCount,
      }),
    ),
  ];

  return (
    <section aria-label={t('directMessages')}>
      <div className="flex items-center justify-between gap-2 px-3 py-1">
        <h2 className="flex items-center gap-2 text-caption font-bold text-fg-secondary">
          <Mail className="size-4 shrink-0" aria-hidden />
          {t('directMessages')}
        </h2>
        <CreateGroupConversation key={workspaceSlug} workspaceSlug={workspaceSlug} />
      </div>
      {conversations.isPending || groups.isPending ? (
        <div className="px-3 pl-7" role="status" aria-label={t('directMessagesLoading')}>
          <Skeleton className="h-9 rounded-button" />
        </div>
      ) : null}
      {conversations.isError || groups.isError ? (
        <p role="status" className="px-3 py-1 pl-7 text-caption text-fg-muted">
          {t('directMessagesLoadFailed')}
        </p>
      ) : null}
      {entries.length > 0 ? (
        <ul className="flex flex-col gap-1 pl-4">
          {entries.map(({ channelId, title, peer, unreadCount, mentionCount }) => {
            const href = routes.channel(workspaceSlug, channelId);
            return (
              <li key={channelId}>
                <NavItem
                  href={href}
                  active={pathname === href}
                  badge={
                    pathname === href ? null : (
                      <UnreadBadge count={unreadCount} mentionCount={mentionCount} />
                    )
                  }
                >
                  {peer ? (
                    // Decorative: the link is named by the text beside it, not by the initials.
                    <span aria-hidden className="contents">
                      <Avatar name={peer.name} size="s" presence={presenceOf(peer.userId)} />
                    </span>
                  ) : null}
                  <span className="truncate" title={title}>
                    {title}
                  </span>
                </NavItem>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
