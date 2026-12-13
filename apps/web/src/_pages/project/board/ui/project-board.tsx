'use client';

import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useBoard } from '@/entities/task';
import { KanbanBoard } from '@/widgets/kanban-board';
import { hasApiStatus, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Skeleton, Typography } from '@/shared/ui';

interface ProjectBoardProps {
  workspaceSlug: string;
  projectKey: string;
}

const pageClass = 'flex w-full min-w-0 flex-col gap-6 p-8';
const linkClass = 'w-fit text-brand-text hover:underline';

/**
 * The board page of a project (UL-293): the kanban board with loading, empty and no-access
 * states. The empty state still shows the columns, so a newcomer sees where tasks will go.
 */
export function ProjectBoard({ workspaceSlug, projectKey }: ProjectBoardProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const board = useBoard(workspaceSlug, projectKey);

  if (board.isPending) {
    return (
      <main className={pageClass} role="status" aria-label={t('board.loading')}>
        <Skeleton className="h-8 w-56" />
        <div className="flex gap-4 overflow-hidden">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-64 w-72 shrink-0" />
          ))}
        </div>
      </main>
    );
  }

  const notFound = board.isError && hasApiStatus(board.error, 404);
  const forbidden = board.isError && hasApiStatus(board.error, 403);
  // The full-page error is for a board that never loaded, or for a project the user lost; a
  // failed background refetch keeps the loaded board under a warning.
  if (board.isError && (board.data === undefined || notFound || forbidden)) {
    return (
      <main className={pageClass}>
        <Typography as="h1" size="h3">
          {notFound
            ? t('board.notFound')
            : forbidden
              ? t('board.forbidden')
              : t('board.loadFailed')}
        </Typography>
        <Typography color="text-secondary">
          {notFound
            ? t('board.notFoundHint')
            : forbidden
              ? errorText({ code: 'task.read_forbidden' })
              : errorText({ code: 'server.internal' })}
        </Typography>
        {notFound || forbidden ? (
          <Link href={routes.project(workspaceSlug, projectKey)} className={linkClass}>
            {t('board.backToProject')}
          </Link>
        ) : (
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            loading={board.isFetching}
            onClick={() => {
              void board.refetch();
            }}
          >
            {tCommon('actions.retry')}
          </Button>
        )}
      </main>
    );
  }

  const empty = board.data.columns.every((column) => column.tasks.length === 0);
  return (
    <main className={pageClass}>
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          {t('board.title')}
        </Typography>
        <Typography size="caption" color="text-secondary">
          {t('board.subtitle', { project: projectKey })}
        </Typography>
      </div>

      {board.isError ? (
        <Alert
          palette="warning"
          title={t('board.refreshFailed')}
          description={t('board.refreshFailedHint')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void board.refetch();
            },
          }}
        />
      ) : null}
      {empty ? (
        <div className="flex flex-col gap-1">
          <Typography as="p" weight="700">
            {t('board.empty')}
          </Typography>
          <Typography as="p" color="text-secondary">
            {t('board.emptyHint')}
          </Typography>
          <Link href={routes.projectTasks(workspaceSlug, projectKey)} className={linkClass}>
            {t('board.toTasks')}
          </Link>
        </div>
      ) : null}
      <KanbanBoard board={board.data} workspaceSlug={workspaceSlug} projectKey={projectKey} />
    </main>
  );
}
