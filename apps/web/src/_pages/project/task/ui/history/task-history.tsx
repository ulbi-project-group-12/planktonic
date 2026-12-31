'use client';

import { useEffect, useMemo, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useFormatter, useTranslations } from 'next-intl';
import type { TaskEventResponse } from '@app/contracts';
import { taskKeys, useTaskEvents } from '@/entities/task';
import { Button, GithubMark, Skeleton, Typography } from '@/shared/ui';
import { TaskEventRow } from './event-kinds';
import { groupTaskEvents, type TaskEventGroup } from './group-events';
import { cn } from '@/shared/lib';
import { wrappingButtonClass } from '../wrapping-button';

interface TaskHistoryProps {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
  /**
   * The card's current `version`. Every saved edit raises it, so a change here means the history
   * has new rows: the loaded pages are refetched without the editor having to know about them.
   */
  version: number;
}

const GITHUB_URL_PREFIX = 'https://github.com/';

/**
 * The pull request behind an automatic change (UL-329), by its number, with the title in the name
 * of the link. The title and the address come from GitHub: text only, and no other host is linked.
 */
function PullRequestLink({
  pullRequest: { number, title, url },
}: {
  pullRequest: NonNullable<TaskEventResponse['pullRequest']>;
}) {
  const t = useTranslations('task.history');
  const text = `#${String(number)}`;
  if (!url.startsWith(GITHUB_URL_PREFIX)) return <span>{text}</span>;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={t('pullRequest', { number: String(number), title })}
      className="text-brand-text hover:underline"
    >
      {text}
    </a>
  );
}

function GroupHeader({ group }: { group: TaskEventGroup }) {
  const t = useTranslations('task.history');
  const format = useFormatter();
  // Only a person has a name. GitHub and system changes are labelled by their source instead,
  // whatever else the row carries; a person whose account is gone from the row is «unknown», never
  // «system».
  const who =
    group.actorType === 'USER'
      ? (group.actor?.name ?? t('actor.unknown'))
      : group.actorType === 'GITHUB'
        ? t('actor.github')
        : t('actor.system');
  const name = <span className="font-medium wrap-anywhere">{who}</span>;
  const time = (
    <time dateTime={group.createdAt} className="text-caption text-fg-secondary">
      {format.dateTime(new Date(group.createdAt), 'dateTime')}
    </time>
  );
  if (group.actorType !== 'GITHUB') {
    return (
      <header className="flex flex-wrap items-baseline gap-x-2">
        {name}
        {time}
      </header>
    );
  }
  // The link has a line that the date is never on: the header is as high without it, at any width,
  // when the right to it ends on an open card (UL-836).
  return (
    <header className="flex flex-col">
      <div className="flex items-baseline gap-x-2">
        <GithubMark className="size-3.5 shrink-0 self-center" />
        {name}
        {group.pullRequest ? <PullRequestLink pullRequest={group.pullRequest} /> : null}
      </div>
      {time}
    </header>
  );
}

/**
 * The «History» tab of the task card (UL-282): who changed what and when, newest first, in groups
 * of one save each with a «field: old → new» row per change. Older pages load on demand.
 */
export function TaskHistory({ workspaceSlug, projectKey, taskKey, version }: TaskHistoryProps) {
  const t = useTranslations('task.history');
  const tCommon = useTranslations('common');
  const queryClient = useQueryClient();
  const history = useTaskEvents(workspaceSlug, projectKey, taskKey);

  const seenVersionRef = useRef(version);
  useEffect(() => {
    if (seenVersionRef.current === version) return;
    seenVersionRef.current = version;
    void queryClient.invalidateQueries({
      queryKey: taskKeys.events(workspaceSlug, projectKey, taskKey),
    });
  }, [queryClient, version, workspaceSlug, projectKey, taskKey]);

  const groups = useMemo(
    () => groupTaskEvents(history.data?.pages.flatMap((page) => page.events) ?? []),
    [history.data],
  );

  if (history.isPending) {
    return (
      <div role="status" aria-label={t('loading')} className="flex flex-col gap-3">
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-4 w-72 max-w-full" />
        <Skeleton className="h-4 w-64 max-w-full" />
      </div>
    );
  }

  if (history.isError && history.data === undefined) {
    return (
      <div className="flex flex-col gap-2">
        <Typography as="p" color="text-secondary">
          {t('loadFailed')}
        </Typography>
        <Button
          type="button"
          variant="secondary"
          className="w-fit"
          loading={history.isFetching}
          onClick={() => {
            void history.refetch();
          }}
        >
          {tCommon('actions.retry')}
        </Button>
      </div>
    );
  }

  if (groups.length === 0) {
    return (
      <Typography as="p" color="text-secondary">
        {t('empty')}
      </Typography>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <ol className="flex flex-col gap-4" aria-label={t('title')}>
        {groups.map((group) => (
          <li key={group.id} className="flex flex-col gap-1">
            <GroupHeader group={group} />
            <ul className="flex flex-col gap-2 text-body">
              {group.events.map((event) => (
                <TaskEventRow
                  key={event.id}
                  kind={event.kind}
                  before={event.before}
                  after={event.after}
                />
              ))}
            </ul>
          </li>
        ))}
      </ol>
      {history.isFetchNextPageError ? (
        <Typography as="p" color="text-secondary">
          {t('loadMoreFailed')}
        </Typography>
      ) : null}
      {history.hasNextPage ? (
        <Button
          type="button"
          variant="secondary"
          className={cn('w-fit', wrappingButtonClass, 'min-h-9 desktop-s:min-h-10')}
          loading={history.isFetchingNextPage}
          onClick={() => {
            void history.fetchNextPage();
          }}
        >
          {t('loadMore')}
        </Button>
      ) : null}
    </div>
  );
}
