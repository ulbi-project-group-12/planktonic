'use client';

import { Mail } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import {
  groupConversationTitle,
  useDirectMessages,
  useGroupConversations,
} from '@/entities/channel';
import { useWorkspacePresence } from '@/entities/workspace';
import { isAccessRefusal } from '@/shared/api';
import { routes } from '@/shared/config';
import { Avatar, KeepHeight, Skeleton } from '@/shared/ui';
import { CreateGroupConversation } from './create-group-conversation';
import { NavItem } from './nav-item';
import { UnreadBadge } from './unread-badge';

interface Entry {
  channelId: string;
  title: string;
  peer?: { userId: string; name: string };
  unreadCount: number;
  mentionCount: number;
}

export function DirectMessages({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('layout.sidebar');
  const tChannel = useTranslations('channel.view');
  const pathname = usePathname();
  const conversations = useDirectMessages(workspaceSlug);
  const groups = useGroupConversations(workspaceSlug);
  const { presenceOf } = useWorkspacePresence(workspaceSlug);
  // Each list keeps its own place: after a reconnect one may be out while the other is back.
  const lists: { name: string; query: typeof conversations | typeof groups; entries: Entry[] }[] = [
    {
      name: 'people',
      query: conversations,
      entries: (conversations.isSuccess ? conversations.data : []).map(
        ({ channelId, peer, unreadCount, mentionCount }) => ({
          channelId,
          title: peer.name,
          peer,
          unreadCount,
          mentionCount,
        }),
      ),
    },
    {
      name: 'groups',
      query: groups,
      entries: (groups.isSuccess ? groups.data : []).map(
        ({ channelId, participants, unreadCount, mentionCount }) => ({
          channelId,
          title: groupConversationTitle(participants, tChannel('groupConversation')),
          unreadCount,
          mentionCount,
        }),
      ),
    },
  ];
  // One line for both lists, in the place of the first; of the groups when there were no people,
  // whose place then has no height for it.
  const [hadPeople, setHadPeople] = useState(true);
  const hasPeople = conversations.isSuccess ? conversations.data.length > 0 : hadPeople;
  if (hasPeople !== hadPeople) setHadPeople(hasPeople);
  const places = hasPeople ? lists : [...lists].reverse();
  const pending = places.find(({ query }) => query.isPending);
  const failed = places.find(({ query }) => query.isError);

  return (
    <section aria-label={t('directMessages')}>
      <div className="flex items-center justify-between gap-2 px-3 py-1">
        <h2 className="flex items-center gap-2 text-caption font-bold text-fg-secondary">
          <Mail className="size-4 shrink-0" aria-hidden />
          {t('directMessages')}
        </h2>
        <CreateGroupConversation key={workspaceSlug} workspaceSlug={workspaceSlug} />
      </div>
      <div className="flex flex-col gap-1">
        {lists.map((list) => (
          <KeepHeight
            key={`${workspaceSlug}/${list.name}`}
            isExact
            isOut={!list.query.isSuccess && !isAccessRefusal(list.query.error)}
          >
            {list === pending ? (
              <div className="px-3 pl-7" role="status" aria-label={t('directMessagesLoading')}>
                <Skeleton className="h-9 rounded-button" />
              </div>
            ) : null}
            {list === failed ? (
              <p role="status" className="px-3 py-1 pl-7 text-caption text-fg-muted">
                {t('directMessagesLoadFailed')}
              </p>
            ) : null}
            {list.entries.length > 0 ? (
              <ul className="flex flex-col gap-1 pl-4">
                {list.entries.map(({ channelId, title, peer, unreadCount, mentionCount }) => {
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
          </KeepHeight>
        ))}
      </div>
    </section>
  );
}
