'use client';

import NextLink from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import type { SearchMessages200ItemsItem } from '@/shared/api';
import { routes } from '@/shared/config';
import { Avatar } from '@/shared/ui';

interface SearchResultRowProps {
  workspaceSlug: string;
  hit: SearchMessages200ItemsItem;
}

/**
 * One found message: author, channel, time and the text. The text is rendered as a React text
 * node, never as HTML, so `<script>` in a message stays text. Highlighting (UL-365) and the jump
 * to the message (UL-366) build on this row.
 */
export function SearchResultRow({ workspaceSlug, hit }: SearchResultRowProps) {
  const t = useTranslations('search.result');
  const format = useFormatter();
  const createdAt = new Date(hit.createdAt);
  const channelLabel = hit.channel.name === null ? t('directMessage') : `#${hit.channel.name}`;

  return (
    <li className="flex gap-3 border-b border-line px-1 py-3 last:border-b-0">
      <Avatar name={hit.author.name} size="m" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-baseline gap-x-2 text-body-s">
          <span className="font-bold text-fg-primary">{hit.author.name}</span>
          <NextLink
            href={routes.channel(workspaceSlug, hit.channel.id)}
            className="truncate text-fg-secondary underline-offset-2 hover:underline"
          >
            {channelLabel}
          </NextLink>
          <time dateTime={hit.createdAt} className="text-fg-secondary">
            {format.dateTime(createdAt, 'dateTime')}
          </time>
          {hit.editedAt === null ? null : <span className="text-fg-secondary">{t('edited')}</span>}
        </div>
        <p className="whitespace-pre-line break-words text-body-s text-fg-primary">{hit.text}</p>
      </div>
    </li>
  );
}
