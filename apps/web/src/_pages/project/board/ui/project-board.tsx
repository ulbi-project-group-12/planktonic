'use client';

import { useTranslations } from 'next-intl';
import Link from 'next/link';
import type { BoardColumnWithTasks, BoardTask } from '@app/contracts';
import { dueAtTimeZone, useBoard } from '@/entities/task';
import { KanbanBoard } from '@/widgets/kanban-board';
import { hasApiStatus, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Typography } from '@/shared/ui';
import { hasBoardFilters, matchesBoardFilters } from '../model/board-filters';
import { useBoardFilters } from '../model/use-board-filters';
import { useDueClock } from '../model/use-due-clock';
import { BoardFilterPanel } from './board-filters';
import { BoardSkeleton, boardPageClass as pageClass } from './board-skeleton';

interface ProjectBoardProps {
  workspaceSlug: string;
  projectKey: string;
}

const linkClass = 'w-fit text-brand-text hover:underline';

/**
 * The board page of a project (UL-293): the kanban board with loading, empty and no-access
 * states. The empty state still shows the columns, so a newcomer sees where tasks will go.
 *
 * The filters of the address (UL-302) only choose which cards are drawn: the board that is read,
 * changed by events and moved on stays whole.
 */
export function ProjectBoard({ workspaceSlug, projectKey }: ProjectBoardProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const board = useBoard(workspaceSlug, projectKey);
  const [filters, setFilters] = useBoardFilters();
  // The card writes its deadline in this zone, so the due filter counts days in it too.
  const timeZone = dueAtTimeZone();
  const now = useDueClock(board.data, filters.due, timeZone);

  if (board.isPending) return <BoardSkeleton />;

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

  const { columns } = board.data;
  const empty = columns.every((column) => column.tasks.length === 0);
  const isShown = (task: BoardTask, column: BoardColumnWithTasks) =>
    matchesBoardFilters(task, column, filters, now, timeZone);
  const nothingShown =
    !empty &&
    hasBoardFilters(filters) &&
    !columns.some((column) => column.tasks.some((task) => isShown(task, column)));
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

      {/* Above all that comes and goes by itself, so the controls never move (UL-836). */}
      <div className="flex flex-col gap-2">
        <BoardFilterPanel
          workspaceSlug={workspaceSlug}
          projectKey={projectKey}
          filters={filters}
          onChange={setFilters}
        />
        {/* Always there, with its room: what comes here moves nothing. Two lines on a phone, where
            larger text does not fit one. */}
        <Typography
          as="p"
          size="caption"
          color="text-secondary"
          role="status"
          className="min-h-[2lh] mobile-l:min-h-[1lh]"
        >
          {nothingShown ? t('board.filters.noneOnBoard') : null}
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
      <KanbanBoard
        board={board.data}
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        isShown={isShown}
      />
    </main>
  );
}
