'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { formatStandupDate, useStandupHistory } from '@/entities/standup';
import { isAccessRefusal } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Spinner, Typography } from '@/shared/ui';

interface StandupHistoryProps {
  workspaceSlug: string;
  projectKey: string;
}

/**
 * Past standup days of the project, newest first, with how many answers each got (UL-375).
 * Every project member sees the list; the count is hidden for a channel the reader cannot open.
 */
export function StandupHistory({ workspaceSlug, projectKey }: StandupHistoryProps) {
  const t = useTranslations('project.standups.history');
  const locale = useLocale();
  const history = useStandupHistory(workspaceSlug, projectKey);

  const runs = history.data?.pages.flatMap((page) => page.runs) ?? [];
  const failure = history.isError ? <Alert palette="danger" title={t('loadFailed')} /> : null;

  let content;
  if (history.isPending) {
    content = (
      <div role="status" aria-label={t('loading')}>
        <Spinner size="m" />
      </div>
    );
  } else if (failure && (runs.length === 0 || isAccessRefusal(history.error))) {
    content = failure;
  } else {
    // A failed refresh or later page keeps the days, unless the server refused to show them.
    content =
      runs.length === 0 ? (
        <Typography color="text-secondary">{t('empty')}</Typography>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-line">
            {runs.map((run) => (
              <li key={run.id} className="flex items-center justify-between gap-4 py-3">
                <Link href={routes.projectStandupDay(workspaceSlug, projectKey, run.localDate)}>
                  {formatStandupDate(run.localDate, locale)}
                </Link>
                <Typography as="span" color="text-secondary">
                  {run.answerCount === null
                    ? t('answersHidden')
                    : t('answers', { count: run.answerCount })}
                </Typography>
              </li>
            ))}
          </ul>
          {history.hasNextPage && (
            <Button
              variant="secondary"
              loading={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              {t('loadMore')}
            </Button>
          )}
          {/* Under the days, so that it does not move them. */}
          {failure}
        </>
      );
  }

  return (
    <section className="flex flex-col gap-3" aria-labelledby="standup-history-title">
      <Typography as="h2" size="h4" id="standup-history-title">
        {t('title')}
      </Typography>
      {content}
    </section>
  );
}
