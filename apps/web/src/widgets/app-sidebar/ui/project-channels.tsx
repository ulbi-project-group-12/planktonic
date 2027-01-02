'use client';

import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Archive, Hash, Lock } from 'lucide-react';
import { useChannels } from '@/entities/channel';
import { isAccessRefusal } from '@/shared/api';
import { routes } from '@/shared/config';
import { KeepHeight, Skeleton } from '@/shared/ui';
import { NavItem } from './nav-item';
import { UnreadBadge } from './unread-badge';

interface ProjectChannelsProps {
  workspaceSlug: string;
  projectKey: string;
}

/**
 * The channels of one project, nested under its nav item (UL-178, UL-180). A channel the caller may
 * not see never reaches the api response, so nothing has to be hidden here. Failed loading
 * is quiet — a muted caption instead of a retry: the sidebar is auxiliary, and the real
 * state is on the channel page itself.
 */
export function ProjectChannels({ workspaceSlug, projectKey }: ProjectChannelsProps) {
  const channels = useChannels(workspaceSlug, projectKey);
  return (
    <KeepHeight isExact isOut={!channels.isSuccess && !isAccessRefusal(channels.error)}>
      <ChannelLinks workspaceSlug={workspaceSlug} projectKey={projectKey} />
    </KeepHeight>
  );
}

function ChannelLinks({ workspaceSlug, projectKey }: ProjectChannelsProps) {
  const t = useTranslations('channel.sidebar');
  const tChannel = useTranslations('channel');
  const pathname = usePathname();
  const channels = useChannels(workspaceSlug, projectKey);

  if (channels.isPending) {
    return (
      <div className="px-1 pl-7" role="status" aria-label={t('loading')}>
        <Skeleton className="h-9 rounded-button" />
      </div>
    );
  }

  if (channels.isError) {
    return (
      <p role="alert" className="px-3 py-1 pl-7 text-caption text-fg-muted">
        {t('loadFailed')}
      </p>
    );
  }

  if (channels.data.length === 0) return null;

  return (
    <nav aria-label={t('label')} className="flex flex-col gap-1 pl-4">
      {channels.data.map((channel) => {
        const href = routes.channel(workspaceSlug, channel.id);
        const Icon = channel.type === 'PUBLIC' ? Hash : Lock;
        const isArchived = channel.archivedAt !== null;
        return (
          <NavItem
            key={channel.id}
            href={href}
            active={pathname === href}
            badge={
              pathname === href ? null : (
                <UnreadBadge count={channel.unreadCount} mentionCount={channel.mentionCount} />
              )
            }
          >
            <Icon className="size-4 shrink-0" aria-hidden />
            {/* A name can be 80 characters without a space: one line, the rest in the title. */}
            <span className="truncate" title={channel.name}>
              {channel.name}
              {channel.type === 'PRIVATE' ? (
                <span className="sr-only"> ({tChannel('privateChannel')})</span>
              ) : null}
            </span>
            {isArchived ? (
              <span className="ml-auto inline-flex items-center gap-1 text-caption text-fg-muted">
                <Archive className="size-3.5" aria-hidden />
                {t('archived')}
              </span>
            ) : null}
          </NavItem>
        );
      })}
    </nav>
  );
}
