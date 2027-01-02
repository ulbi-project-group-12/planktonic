'use client';

import NextLink from 'next/link';
import { Fragment } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import type { SearchMessages200ItemsItem } from '@/shared/api';
import { routes } from '@/shared/config';
import { Avatar } from '@/shared/ui';

/** Each fragment with where it starts in the shown text: a stable, unique key for it. */
function withOffsets(fragments: SearchMessages200ItemsItem['fragments']) {
  let offset = 0;
  return fragments.map((fragment) => {
    const start = offset;
    offset += fragment.text.length;
    return { ...fragment, offset: start };
  });
}

interface SearchResultRowProps {
  workspaceSlug: string;
  hit: SearchMessages200ItemsItem;
}

/**
 * One found message: author, channel, time and the text with the matched words highlighted
 * (UL-365). Each fragment the server sent is rendered as a React text node, a matched one inside
 * `<mark>`, never as HTML, so `<script>` in a message stays text. The text links to the message in
 * its channel (UL-366); a reply, which has no `seq`, says so and opens its thread on it (UL-916).
 */
export function SearchResultRow({ workspaceSlug, hit }: SearchResultRowProps) {
  const t = useTranslations('search.result');
  const format = useFormatter();
  const createdAt = new Date(hit.createdAt);
  const channelLabel = hit.channel.name === null ? t('directMessage') : `#${hit.channel.name}`;
  const target =
    hit.seq === null
      ? { thread: hit.threadRootId ?? undefined, message: hit.id }
      : { aroundSeq: hit.seq };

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
          {hit.seq === null ? <span className="text-fg-secondary">{t('threadReply')}</span> : null}
          {hit.editedAt === null ? null : <span className="text-fg-secondary">{t('edited')}</span>}
        </div>
        <p className="whitespace-pre-line break-words text-body-s text-fg-primary">
          {hit.fragments.length === 0
            ? hit.text
            : withOffsets(hit.fragments).map(({ text, match, offset }) =>
                match ? (
                  <mark
                    key={offset}
                    className="rounded-sm bg-warning-subtle px-0.5 text-fg-primary"
                  >
                    {text}
                  </mark>
                ) : (
                  <Fragment key={offset}>{text}</Fragment>
                ),
              )}
        </p>
        {/* Opens the channel on this message (UL-366), or the thread on this reply (UL-916);
            "back" returns to these results, whose query and filters live in the URL. */}
        <NextLink
          href={routes.channel(workspaceSlug, hit.channel.id, target)}
          prefetch={false}
          className="self-start text-caption text-brand-text underline-offset-2 hover:underline"
        >
          {t(hit.seq === null ? 'openThread' : 'open')}
        </NextLink>
      </div>
    </li>
  );
}
