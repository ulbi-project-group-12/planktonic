'use client';

import { useTranslations } from 'next-intl';
import { type TaskPullRequest, useTaskPullRequests } from '@/entities/task';
import { Button, Skeleton, Typography } from '@/shared/ui';

interface TaskPullRequestsProps {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
}

const GITHUB_URL_PREFIX = 'https://github.com/';

/** Its number and title. The title comes from GitHub and is only ever text. */
function PullRequestRow({ pullRequest: { number, title, url } }: { pullRequest: TaskPullRequest }) {
  const name = `#${String(number)} ${title}`;
  return url.startsWith(GITHUB_URL_PREFIX) ? (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="wrap-anywhere text-brand-text hover:underline"
    >
      {name}
    </a>
  ) : (
    <span className="wrap-anywhere">{name}</span>
  );
}

/**
 * The "Pull requests" block of the task card (UL-333). The server answers an empty list both when
 * nothing is linked and to a reader who may not see the repository, so the empty text claims
 * neither. A failed read hides what was loaded: it may be the reader's lost access.
 */
export function TaskPullRequests({ workspaceSlug, projectKey, taskKey }: TaskPullRequestsProps) {
  const t = useTranslations('task.pullRequests');
  const tCommon = useTranslations('common');
  const pullRequests = useTaskPullRequests(workspaceSlug, projectKey, taskKey);

  return (
    <section aria-label={t('title')}>
      <Typography as="h2" size="h5" className="pb-2">
        {t('title')}
      </Typography>
      {pullRequests.isPending ? (
        <div role="status" aria-label={t('loading')}>
          <Skeleton className="h-10 w-full" />
        </div>
      ) : pullRequests.isError ? (
        <div className="flex flex-col items-start gap-2">
          <Typography as="p" color="text-secondary">
            {t('loadFailed')}
          </Typography>
          <Button
            type="button"
            variant="secondary"
            size="s"
            loading={pullRequests.isFetching}
            onClick={() => {
              void pullRequests.refetch();
            }}
          >
            {tCommon('actions.retry')}
          </Button>
        </div>
      ) : pullRequests.data.length === 0 ? (
        <Typography as="p" color="text-secondary">
          {t('empty', { taskKey })}
        </Typography>
      ) : (
        <ul className="flex flex-col gap-3">
          {pullRequests.data.map((pullRequest) => (
            <li key={pullRequest.number} className="flex min-w-0 flex-col gap-1">
              <PullRequestRow pullRequest={pullRequest} />
              {pullRequest.drives ? null : (
                <Typography as="p" size="caption" color="text-secondary">
                  {t('mentionOnly')}
                </Typography>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
