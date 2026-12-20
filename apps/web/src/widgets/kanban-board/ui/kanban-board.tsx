'use client';

import { useId } from 'react';
import { useTranslations } from 'next-intl';
import type { BoardColumnWithTasks, BoardResponse } from '@app/contracts';
import { columnLabel, TaskBoardCard } from '@/entities/task';
import { Typography } from '@/shared/ui';

interface KanbanBoardProps {
  board: BoardResponse;
  workspaceSlug: string;
  projectKey: string;
}

/**
 * The kanban board of a project (UL-293): the columns side by side, each with its task cards.
 * The api answers both in board order (`position`), so nothing is sorted here. Moving cards
 * comes with UL-296–UL-298; until then a card is a link to the task.
 */
export function KanbanBoard({ board, workspaceSlug, projectKey }: KanbanBoardProps) {
  const t = useTranslations('task');
  return (
    <div
      role="region"
      aria-label={t('board.label')}
      // A board is wider than a phone: the columns scroll sideways and snap one by one.
      className="flex snap-x snap-mandatory gap-4 overflow-x-auto pb-2"
      tabIndex={0}
    >
      {board.columns.map((column) => (
        <KanbanColumn
          key={column.id}
          column={column}
          workspaceSlug={workspaceSlug}
          projectKey={projectKey}
        />
      ))}
    </div>
  );
}

interface KanbanColumnProps {
  column: BoardColumnWithTasks;
  workspaceSlug: string;
  projectKey: string;
}

function KanbanColumn({ column, workspaceSlug, projectKey }: KanbanColumnProps) {
  const t = useTranslations('task');
  const headingId = useId();
  const name = columnLabel(column, (key) => t(`status.${key}`));
  return (
    <section
      aria-labelledby={headingId}
      className="flex w-72 shrink-0 snap-start flex-col gap-3 rounded-xl bg-sunken p-3"
    >
      <header className="flex items-baseline justify-between gap-2 px-1">
        <Typography as="h2" size="body-s" weight="700" id={headingId} className="truncate">
          {name}
        </Typography>
        <Typography as="span" size="caption" color="text-secondary">
          {t('board.taskCount', { count: column.tasks.length })}
        </Typography>
      </header>
      {column.tasks.length === 0 ? (
        <Typography size="caption" color="text-secondary" className="px-1 py-4 text-center">
          {t('board.emptyColumn')}
        </Typography>
      ) : (
        <ol className="flex flex-col gap-2">
          {column.tasks.map((task) => (
            <li key={task.id}>
              <TaskBoardCard
                task={task}
                columnCategory={column.category}
                workspaceSlug={workspaceSlug}
                projectKey={projectKey}
              />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
