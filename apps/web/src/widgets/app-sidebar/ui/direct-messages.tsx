'use client';

import { Mail } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useDirectMessages } from '@/entities/channel';
import { routes } from '@/shared/config';
import { Skeleton } from '@/shared/ui';
import { NavItem } from './nav-item';

export function DirectMessages({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('layout.sidebar');
  const pathname = usePathname();
  const conversations = useDirectMessages(workspaceSlug);

  return (
    <section aria-label={t('directMessages')}>
      <h2 className="flex items-center gap-2 px-3 py-2 text-caption font-bold text-fg-secondary">
        <Mail className="size-4 shrink-0" aria-hidden />
        {t('directMessages')}
      </h2>
      {conversations.isPending ? (
        <div className="px-3 pl-7" role="status" aria-label={t('directMessagesLoading')}>
          <Skeleton className="h-9 rounded-button" />
        </div>
      ) : null}
      {conversations.isError ? (
        <p role="status" className="px-3 py-1 pl-7 text-caption text-fg-muted">
          {t('directMessagesLoadFailed')}
        </p>
      ) : null}
      {conversations.isSuccess && conversations.data.length > 0 ? (
        <ul className="flex flex-col gap-1 pl-4">
          {conversations.data.map(({ channelId, peer }) => {
            const href = routes.channel(workspaceSlug, channelId);
            return (
              <li key={channelId}>
                <NavItem href={href} active={pathname === href}>
                  <span className="truncate" title={peer.name}>
                    {peer.name}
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
