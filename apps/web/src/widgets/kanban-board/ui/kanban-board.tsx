'use client';

import { type ComponentProps, useId, useRef } from 'react';
import { useTranslations } from 'next-intl';
import type { BoardColumnWithTasks, BoardResponse } from '@app/contracts';
import { columnLabel } from '@/entities/task';
import {
  DraggableTask,
  TaskDropColumn,
  useIsDraggingTask,
  useMoveTask,
} from '@/features/move-task';
import { useApiErrorText } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Alert, Typography } from '@/shared/ui';

interface KanbanBoardProps {
  board: BoardResponse;
  workspaceSlug: string;
  projectKey: string;
}

/**
 * The kanban board of a project (UL-293): the columns side by side, each with its task cards.
 * The api answers both in board order (`position`), so nothing is sorted here. A card is a link to
 * the task, and can be dragged to the end of another column (UL-296).
 */
export function KanbanBoard({ board, workspaceSlug, projectKey }: KanbanBoardProps) {
  const t = useTranslations('task');
  const errorText = useApiErrorText();
  const { move, isBusy, pendingTaskKey, movedTaskKey, error, dismiss } = useMoveTask(
    workspaceSlug,
    projectKey,
  );
  const boardId = `${workspaceSlug}/${projectKey}`;
  const isDragging = useIsDraggingTask(boardId);
  /** Where the board stood when the drag started. */
  const pickupScrollRef = useRef(0);
  let announcement = '';
  if (pendingTaskKey) announcement = t('board.move.moving', { key: pendingTaskKey });
  else if (movedTaskKey) announcement = t('board.move.moved', { key: movedTaskKey });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {error ? (
        <Alert
          palette="danger"
          title={t('board.move.failed', { key: error.taskKey })}
          description={error.source ? errorText(error.source) : t('board.move.noAnswer')}
          closable
          onClose={dismiss}
        />
      ) : null}
      {/* Mounted all the time, so a screen reader announces the text when it appears. */}
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <div
        role="region"
        aria-label={t('board.label')}
        // A board is wider than a phone: the columns scroll sideways and snap one by one. Not while
        // a card is dragged: snapping stops the browser from scrolling to the column off screen.
        className={cn('flex gap-4 overflow-x-auto pb-2', !isDragging && 'snap-x snap-mandatory')}
        tabIndex={0}
        // Before snapping is off and before anything has scrolled.
        onDragStart={(event) => {
          pickupScrollRef.current = event.currentTarget.scrollLeft;
        }}
      >
        {board.columns.map((column) => (
          <KanbanColumn
            key={column.id}
            column={column}
            workspaceSlug={workspaceSlug}
            projectKey={projectKey}
            boardId={boardId}
            pendingTaskKey={pendingTaskKey}
            canDrag={() => !isBusy()}
            onDropTask={(drag, element) => {
              showColumn(element, pickupScrollRef.current);
              move(board, drag, column.id);
            }}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * After a drag that scrolled the board, scrolls it sideways to the column the card was dropped on:
 * snapping comes back right after the drop and would otherwise jump to the column nearest to where
 * the drag had scrolled, maybe another one. A board the drag did not scroll stays where it is.
 * Only the board moves, not the page, and at once, so there is no motion to reduce.
 */
function showColumn(column: Element, scrolledAtPickup: number) {
  const scroller = column.parentElement;
  if (!scroller || scroller.scrollLeft === scrolledAtPickup) return;
  scroller.scrollLeft +=
    column.getBoundingClientRect().left - scroller.getBoundingClientRect().left;
}

interface KanbanColumnProps {
  column: BoardColumnWithTasks;
  workspaceSlug: string;
  projectKey: string;
  boardId: string;
  pendingTaskKey: string | undefined;
  canDrag: () => boolean;
  onDropTask: ComponentProps<typeof TaskDropColumn>['onDropTask'];
}

function KanbanColumn({
  column,
  workspaceSlug,
  projectKey,
  boardId,
  pendingTaskKey,
  canDrag,
  onDropTask,
}: KanbanColumnProps) {
  const t = useTranslations('task');
  const headingId = useId();
  const name = columnLabel(column, (key) => t(`status.${key}`));
  return (
    <TaskDropColumn
      boardId={boardId}
      onDropTask={onDropTask}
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
              <DraggableTask
                boardId={boardId}
                columnId={column.id}
                pending={task.key === pendingTaskKey}
                canDrag={canDrag}
                task={task}
                columnCategory={column.category}
                workspaceSlug={workspaceSlug}
                projectKey={projectKey}
              />
            </li>
          ))}
        </ol>
      )}
    </TaskDropColumn>
  );
}
