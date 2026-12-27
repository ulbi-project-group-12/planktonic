'use client';

import { useTranslations } from 'next-intl';
import { PullRequestCard } from '@/entities/message';
import { useTaskPullRequests } from '@/entities/task';
import { Button, Skeleton, Typography } from '@/shared/ui';

interface TaskPullRequestsProps {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
}

/** Fills the block when there is no card to show, so its constant height looks meant. */
const placeholderClass =
  'flex size-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line p-4 text-center';

/**
 * The "Pull requests" block of the task card (UL-333). The server answers an empty list both when
 * nothing is linked and to a reader who may not see the repository, so the empty text claims
 * neither. A failed read hides what was loaded: it may be the reader's lost access.
 *
 * It has one height in every state, and a longer list scrolls inside: an answer or somebody else's
 * push must not move the history below it (UL-836).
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
      {/* Taller where the statuses of a card stand one under another. The ring of the focused list is
          here, as the fade of the list would cut it off. */}
      <div className="h-52 max-w-xl rounded-xl has-[>ul:focus-visible]:ring-3 has-[>ul:focus-visible]:ring-brand-ring sm:h-40">
        {pullRequests.isPending ? (
          <div role="status" aria-label={t('loading')} className="h-full">
            <Skeleton className="size-full rounded-xl" />
          </div>
        ) : pullRequests.isError ? (
          <div className={placeholderClass}>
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
          <div className={placeholderClass}>
            <Typography as="p" color="text-secondary">
              {t('empty', { taskKey })}
            </Typography>
          </div>
        ) : (
          <ul
            tabIndex={0}
            aria-label={t('title')}
            className="flex h-full flex-col gap-3 overflow-y-auto rounded-xl mask-b-from-[calc(100%-1rem)] pb-4 outline-none"
          >
            {pullRequests.data.map((pullRequest) => (
              <li key={pullRequest.number} className="flex min-w-0 shrink-0 flex-col gap-1">
                <PullRequestCard pullRequest={pullRequest} />
                {pullRequest.drives ? null : (
                  <Typography as="p" size="caption" color="text-secondary">
                    {t('mentionOnly')}
                  </Typography>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
