'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { hasApiStatus, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { TaskActivity } from './task-activity';
import { TaskCard } from './task-card';
import { TaskDecisions } from './task-decisions';
import { TaskPullRequests } from './task-pull-requests';
import { taskKeys, useIsTaskSourceUnconfirmed, useTask } from '@/entities/task';
import { TaskLinkedMessages } from '@/features/link-message-to-task';

interface TaskViewProps {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
}

/** The side padding shrinks only where large text meets a narrow screen (UL-1104). */
const columnClass =
  'mx-auto flex w-full max-w-3xl flex-col gap-6 px-[clamp(1rem,100vw-18rem,2rem)] py-8';

/**
 * Task page states (UL-276), mirroring the channel view: a skeleton while loading, «not found»
 * with a way back to the task list on 404, «no access» on 403 and a retry for the rest. A failed
 * background refetch keeps the loaded card on screen.
 */
export function TaskView({ workspaceSlug, projectKey, taskKey }: TaskViewProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const task = useTask(workspaceSlug, projectKey, taskKey);
  const isUnconfirmed = useIsTaskSourceUnconfirmed(
    taskKeys.detail(workspaceSlug, projectKey, taskKey),
  );

  if (task.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('view.loading')}>
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-8 w-96 max-w-full" />
        <Skeleton className="h-5 w-64 max-w-full" />
        <Skeleton className="h-32 w-full" />
      </main>
    );
  }

  const notFound = task.isError && hasApiStatus(task.error, 404);
  const forbidden = task.isError && hasApiStatus(task.error, 403);
  if (task.isError && (task.data === undefined || notFound || forbidden)) {
    return (
      <main className={columnClass}>
        <Typography as="h1" size="h3">
          {notFound ? t('view.notFound') : forbidden ? t('view.forbidden') : t('view.loadFailed')}
        </Typography>
        <Typography color="text-secondary">
          {notFound
            ? t('view.notFoundHint')
            : forbidden
              ? t('view.forbiddenHint')
              : errorText({ code: 'server.internal' })}
        </Typography>
        {notFound || forbidden ? (
          <Link
            href={routes.projectTasks(workspaceSlug, projectKey)}
            className="w-fit text-brand-text hover:underline"
          >
            {t('view.backToTasks')}
          </Link>
        ) : (
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            loading={task.isFetching}
            onClick={() => {
              void task.refetch();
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
      <nav aria-label={t('view.breadcrumbs')}>
        <Link
          href={routes.projectTasks(workspaceSlug, projectKey)}
          className="w-fit text-caption text-brand-text hover:underline"
        >
          {t('view.backToTasks')}
        </Link>
      </nav>
      <TaskCard
        task={task.data}
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        sourceCheck={
          isUnconfirmed
            ? {
                isBusy: task.isFetching,
                ask: () => {
                  void task.refetch();
                },
              }
            : null
        }
      />
      <TaskLinkedMessages
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        taskKey={task.data.key}
      />
      <TaskPullRequests
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        taskKey={task.data.key}
      />
      <TaskActivity
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        taskKey={taskKey}
        version={task.data.version}
      />
      <TaskDecisions
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        taskKey={task.data.key}
      />
    </main>
  );
}
