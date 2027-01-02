'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useRef } from 'react';
import { useTaskDecisions } from '@/entities/decision';
import { hasApiStatus } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Skeleton, Typography } from '@/shared/ui';

interface TaskDecisionsProps {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
}

/**
 * The «Decisions» block of the task card (UL-380): the decisions linked to the task, each a link
 * to its place in the project's log. A reader without the right to the log sees no block at all.
 * It stands last on the page, so that its answer moves nothing.
 */
export function TaskDecisions({ workspaceSlug, projectKey, taskKey }: TaskDecisionsProps) {
  const t = useTranslations('task.decisions');
  const tCommon = useTranslations('common');
  const decisions = useTaskDecisions(workspaceSlug, projectKey, taskKey);
  const headingRef = useRef<HTMLHeadingElement>(null);

  if (
    decisions.isError &&
    (hasApiStatus(decisions.error, 403) || hasApiStatus(decisions.error, 404))
  ) {
    return null;
  }

  return (
    <section aria-label={t('title')}>
      <Typography
        as="h2"
        size="h5"
        ref={headingRef}
        tabIndex={-1}
        className="mb-2 rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
      >
        {t('title')}
      </Typography>
      {decisions.data !== undefined ? (
        decisions.data.length === 0 ? (
          <Typography as="p" color="text-secondary">
            {t('empty')}
          </Typography>
        ) : (
          <ul className="flex flex-col gap-2">
            {decisions.data.map((decision) => (
              <li key={decision.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <Link
                  href={`${routes.projectDecisions(workspaceSlug, projectKey)}#decision-${decision.id}`}
                  className="min-w-0 wrap-anywhere text-brand-text hover:underline"
                >
                  {decision.title}
                </Link>
                {decision.status === 'SUPERSEDED' ? (
                  <span className="rounded-full bg-sunken px-2 text-caption text-fg-secondary">
                    {t('replaced')}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )
      ) : decisions.isError ? null : (
        <div role="status" aria-label={t('loading')}>
          <Skeleton className="h-5 w-48 max-w-full" />
        </div>
      )}
      {/* Under the list, on the last block of the page: its coming moves nothing. */}
      {decisions.isError ? (
        <div className="mt-2 flex flex-col items-start gap-2">
          <Typography as="p" color="text-secondary" role="status">
            {t(decisions.data === undefined ? 'loadFailed' : 'refreshFailed')}
          </Typography>
          <Button
            type="button"
            variant="secondary"
            size="s"
            loading={decisions.isFetching}
            onClick={() => {
              // The button leaves with a read that succeeds.
              headingRef.current?.focus();
              void decisions.refetch();
            }}
          >
            {tCommon('actions.retry')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
