'use client';

import { useEffect, useRef } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { MY_MENTION_EXCERPT_LENGTH, type MyMention } from '@app/contracts';
import { getMentionListMineQueryKey, isAccessRefusal, useIsQueryInvalidated } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, KeepHeight, Skeleton, Typography } from '@/shared/ui';
import { isRefusal, useMyMentions } from '../api/my-mentions';

interface MyMentionsSectionProps {
  workspaceSlug: string;
}

/**
 * Where a mention leads. A channel message opens the channel around its number, so an old one is
 * found too (`?message=` only looks through the loaded pages); a thread reply has no number.
 */
function mentionHref(slug: string, { id, channelId, seq, threadRootId }: MyMention['message']) {
  if (threadRootId !== null) {
    return routes.channel(slug, channelId, { thread: threadRootId, message: id });
  }
  return routes.channel(slug, channelId, seq === null ? { message: id } : { aroundSeq: seq });
}

/** The server cuts the text without a mark; a text of the full length is taken as cut. */
function excerptText(excerpt: string): string {
  return Array.from(excerpt).length >= MY_MENTION_EXCERPT_LENGTH ? `${excerpt}…` : excerpt;
}

function MentionRow({ workspaceSlug, mention }: { workspaceSlug: string; mention: MyMention }) {
  const t = useTranslations('task.myWork');
  const format = useFormatter();
  const { message, channel } = mention;
  const channelLabel =
    channel.type === 'DM'
      ? t('mentionDirect')
      : channel.type === 'GROUP'
        ? t('mentionGroup')
        : `#${channel.name ?? ''}`;

  return (
    <li>
      <Link
        href={mentionHref(workspaceSlug, message)}
        prefetch={false}
        className="flex flex-col gap-1 rounded-button border border-line bg-surface p-3 outline-none transition-colors hover:bg-sunken focus-visible:ring-3 focus-visible:ring-brand-ring"
      >
        {/* The spaces keep the words apart in the link's accessible name. */}
        <span className="flex flex-wrap items-baseline gap-x-2 text-body-s">
          <span className="font-bold wrap-anywhere text-fg-primary">{message.author.name}</span>{' '}
          <span className="wrap-anywhere text-fg-secondary">{channelLabel}</span>{' '}
          <time dateTime={mention.createdAt} className="text-fg-secondary">
            {format.dateTime(new Date(mention.createdAt), 'dateTime')}
          </time>{' '}
          {mention.kind === 'HERE' ? (
            <span className="text-fg-secondary">{t('mentionHere')}</span>
          ) : null}
        </span>{' '}
        <span className="line-clamp-2 text-body-s wrap-anywhere text-fg-primary">
          {excerptText(message.excerpt)}
        </span>
      </Link>
    </li>
  );
}

/**
 * The "Mentions" section of "My work" (UL-311): the messages that mention the caller, newest first,
 * each a link to the message in its channel. The server leaves out channels the user can no longer
 * read and deleted messages; this only renders the pages.
 */
export function MyMentionsSection({ workspaceSlug }: MyMentionsSectionProps) {
  const list = useMyMentions(workspaceSlug);
  return (
    // Not for the next workspace: it has not been on the screen yet.
    <KeepHeight key={workspaceSlug} isOut={list.data === undefined && !isAccessRefusal(list.error)}>
      <MyMentionsSectionBody workspaceSlug={workspaceSlug} />
    </KeepHeight>
  );
}

function MyMentionsSectionBody({ workspaceSlug }: MyMentionsSectionProps) {
  const t = useTranslations('task.myWork');
  const tCommon = useTranslations('common.actions');
  const mentions = useMyMentions(workspaceSlug);
  const isUnconfirmed = useIsQueryInvalidated(getMentionListMineQueryKey(workspaceSlug));
  const items = mentions.data?.pages.flatMap((page) => page.items) ?? [];

  // "Show older" is disabled while it loads and goes away with the last page, which would drop the
  // keyboard focus: it moves on to the first of the added rows, unless the user went elsewhere.
  const listRef = useRef<HTMLUListElement>(null);
  const loadedBeforeRef = useRef<number | null>(null);
  const count = items.length;
  useEffect(() => {
    const before = loadedBeforeRef.current;
    if (before === null || count <= before) return;
    loadedBeforeRef.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body && !active.matches('[data-load-more]')) return;
    listRef.current?.querySelectorAll('a')[before]?.focus({ preventScroll: true });
  }, [count]);

  if (mentions.isPending) {
    return (
      <section role="status" aria-label={t('mentionsLoading')} className="flex flex-col gap-4">
        <Skeleton className="h-6 w-32" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </section>
    );
  }

  // The tasks section above already says that the workspace is not found.
  if (isRefusal(mentions.error)) return null;

  const heading = (
    <Typography as="h2" size="h5">
      {t('mentionsSection')}
    </Typography>
  );

  if (mentions.data === undefined) {
    return (
      <section className="flex flex-col items-start gap-3">
        {heading}
        <Alert palette="warning" title={t('mentionsLoadFailed')} />
        <Button
          type="button"
          variant="secondary"
          loading={mentions.isFetching}
          onClick={() => {
            void mentions.refetch();
          }}
        >
          {tCommon('retry')}
        </Button>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-4">
      {heading}
      {mentions.isRefetchError ? (
        <Alert
          palette="warning"
          title={t('mentionsRefreshFailed')}
          action={{
            label: tCommon('retry'),
            onClick: () => {
              void mentions.refetch();
            },
          }}
        />
      ) : null}
      {count === 0 ? (
        // Rows of a lost channel are taken out by hand: only the server can say that none is left.
        <Typography
          as="p"
          size="body-s"
          color="text-secondary"
          className={isUnconfirmed ? 'invisible' : undefined}
        >
          {t('mentionsEmpty')}
        </Typography>
      ) : (
        <ul ref={listRef} className="flex flex-col gap-2">
          {items.map((mention) => (
            <MentionRow key={mention.id} workspaceSlug={workspaceSlug} mention={mention} />
          ))}
        </ul>
      )}
      {mentions.isFetchNextPageError ? (
        <Alert palette="warning" title={t('mentionsMoreFailed')} />
      ) : null}
      {mentions.hasNextPage ? (
        <Button
          type="button"
          variant="secondary"
          className="w-fit"
          data-load-more
          loading={mentions.isFetchingNextPage}
          onClick={() => {
            loadedBeforeRef.current = count;
            void mentions.fetchNextPage().then((result) => {
              // Nothing was added (a failure, or the rest is gone meanwhile): a later refresh must
              // not take the focus instead.
              const loaded = result.data?.pages.flatMap((page) => page.items).length ?? 0;
              if (loaded <= count) loadedBeforeRef.current = null;
            });
          }}
        >
          {t('mentionsLoadMore')}
        </Button>
      ) : null}
    </section>
  );
}
