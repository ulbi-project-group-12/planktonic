'use client';

import { useFormatter, useTranslations } from 'next-intl';
import Link from 'next/link';
import type { DecisionResponse } from '@app/contracts';
import { useDecisions } from '@/entities/decision';
import { hasApiStatus, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Skeleton, Typography } from '@/shared/ui';

interface ProjectDecisionsProps {
  workspaceSlug: string;
  projectKey: string;
}

const columnClass = 'mx-auto flex w-full max-w-3xl flex-col gap-6 p-8';

function DecisionSource({
  workspaceSlug,
  source,
}: {
  workspaceSlug: string;
  source: NonNullable<DecisionResponse['sourceMessage']>;
}) {
  const t = useTranslations('project.decisions');
  // The link is only worth following when the reader may read the channel: a project member
  // outside a private channel sees the decision, not the discussion.
  if (!source.channelReadable) {
    return (
      <Typography size="caption" color="text-secondary">
        {t('source.noAccess')}
      </Typography>
    );
  }
  return (
    <Link
      href={routes.channel(workspaceSlug, source.channelId, { message: source.messageId })}
      className="w-fit text-body-s text-brand-text hover:underline"
    >
      {source.deleted ? t('source.openDeleted') : t('source.open')}
    </Link>
  );
}

/** The project's decision log (UL-377): newest first, each record readable on its own. */
export function ProjectDecisions({ workspaceSlug, projectKey }: ProjectDecisionsProps) {
  const t = useTranslations('project.decisions');
  const tCommon = useTranslations('common');
  const format = useFormatter();
  const errorText = useApiErrorText();
  const decisions = useDecisions(workspaceSlug, projectKey);

  if (decisions.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('list.loading')}>
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-32 w-full" />
      </main>
    );
  }

  const notFound = decisions.isError && hasApiStatus(decisions.error, 404);
  const forbidden = decisions.isError && hasApiStatus(decisions.error, 403);
  if (decisions.isError && (decisions.data === undefined || notFound || forbidden)) {
    return (
      <main className={columnClass}>
        <Typography as="h1" size="h3">
          {notFound ? t('list.notFound') : forbidden ? t('list.forbidden') : t('list.loadFailed')}
        </Typography>
        <Typography color="text-secondary">
          {notFound
            ? t('list.notFoundHint')
            : forbidden
              ? errorText({ code: 'decision.read_forbidden' })
              : errorText({ code: 'server.internal' })}
        </Typography>
        {notFound || forbidden ? (
          <Link
            href={routes.project(workspaceSlug, projectKey)}
            className="w-fit text-brand-text hover:underline"
          >
            {t('list.backToProject')}
          </Link>
        ) : (
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            loading={decisions.isFetching}
            onClick={() => {
              void decisions.refetch();
            }}
          >
            {tCommon('actions.retry')}
          </Button>
        )}
      </main>
    );
  }

  return (
    <main className={columnClass}>
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          {t('list.title')}
        </Typography>
        <Typography size="caption" color="text-secondary">
          {t('list.subtitle', { project: projectKey })}
        </Typography>
      </div>
      {decisions.isError ? (
        <Alert
          palette="warning"
          title={t('list.refreshFailed')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void decisions.refetch();
            },
          }}
        />
      ) : null}
      {decisions.data.length === 0 ? (
        <Typography color="text-secondary">{t('list.empty')}</Typography>
      ) : (
        <ul className="flex flex-col gap-4" aria-label={t('list.title')}>
          {decisions.data.map((decision) => (
            <li
              key={decision.id}
              id={`decision-${decision.id}`}
              className="flex flex-col gap-2 rounded-lg border border-line p-4"
            >
              <Typography as="h2" size="h5" className="wrap-anywhere">
                {decision.title}
              </Typography>
              <Typography size="caption" color="text-secondary">
                {t('list.meta', {
                  author: decision.author.name,
                  date: format.dateTime(new Date(decision.createdAt), 'dateTime'),
                })}
              </Typography>
              <Typography as="p" className="wrap-anywhere whitespace-pre-wrap">
                {decision.body}
              </Typography>
              {decision.sourceMessage ? (
                <DecisionSource workspaceSlug={workspaceSlug} source={decision.sourceMessage} />
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
