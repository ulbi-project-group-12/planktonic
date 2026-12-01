'use client';

import { useTranslations } from 'next-intl';
import { usePathname } from 'next/navigation';
import { Hash, Lock } from 'lucide-react';
import { useChannels } from '@/entities/channel';
import { routes } from '@/shared/config';
import { Skeleton } from '@/shared/ui';
import { NavItem } from './nav-item';

interface ProjectChannelsProps {
  workspaceSlug: string;
  projectKey: string;
}

/**
 * The channels of one project, nested under its nav item (UL-178). A channel the caller may
 * not see never reaches the api response, so nothing has to be hidden here. Failed loading
 * is quiet — a muted caption instead of a retry: the sidebar is auxiliary, and the real
 * state is on the channel page itself.
 */
export function ProjectChannels({ workspaceSlug, projectKey }: ProjectChannelsProps) {
  const t = useTranslations('channel');
  const pathname = usePathname();
  const channels = useChannels(workspaceSlug, projectKey);

  if (channels.isPending) {
    return (
      <div className="px-1 pl-7" role="status" aria-label="Загружаем каналы">
        <Skeleton className="h-9 rounded-button" />
      </div>
    );
  }

  if (channels.isError) {
    return (
      <p role="alert" className="px-3 py-1 pl-7 text-caption text-fg-muted">
        Не удалось загрузить каналы.
      </p>
    );
  }

  if (channels.data.length === 0) return null;

  return (
    <nav aria-label="Каналы проекта" className="flex flex-col gap-1 pl-4">
      {channels.data.map((channel) => {
        const href = routes.channel(workspaceSlug, channel.id);
        const Icon = channel.type === 'PUBLIC' ? Hash : Lock;
        return (
          <NavItem key={channel.id} href={href} active={pathname === href}>
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            {/* A name can be 80 characters without a space: one line, the rest in the title. */}
            <span className="truncate" title={channel.name}>
              {channel.name}
              {channel.type === 'PRIVATE' ? (
                <span className="sr-only"> ({t('privateChannel')})</span>
              ) : null}
            </span>
          </NavItem>
        );
      })}
    </nav>
  );
}
