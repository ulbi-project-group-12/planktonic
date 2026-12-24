'use client';

import { type ComponentProps, useId, useLayoutEffect, useRef } from 'react';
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
 * the task, and can be dragged to any place of any column (UL-296, UL-297).
 */
export function KanbanBoard({ board, workspaceSlug, projectKey }: KanbanBoardProps) {
  const t = useTranslations('task');
  const errorText = useApiErrorText();
  const { move, isBusy, pendingTaskKey, moved, error, dismiss } = useMoveTask(
    workspaceSlug,
    projectKey,
  );
  const boardId = `${workspaceSlug}/${projectKey}`;
  const isDragging = useIsDraggingTask(boardId);
  /** Where the board stood when the drag started. */
  const pickupScrollRef = useRef(0);
  const lostFocusRef = useRef<string | null>(null);
  // After the cards' own effects: a focus not taken over in the same change is forgotten.
  useLayoutEffect(() => {
    lostFocusRef.current = null;
  });
  let announcement = '';
  if (pendingTaskKey) {
    announcement = t('board.move.moving', { key: pendingTaskKey });
  } else if (moved?.landed) {
    const { column, place, count } = moved.landed;
    announcement = t('board.move.movedTo', {
      key: moved.taskKey,
      column: columnLabel(column, (status) => t(`status.${status}`)),
      place,
      count,
    });
  } else if (moved) {
    announcement = t('board.move.moved', { key: moved.taskKey });
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Laid over the page: it is seen however far the board is scrolled, and moves no card. */}
      {error ? (
        // While a card is dragged the drop goes through it, to the column under it.
        <div
          className={cn(
            'fixed inset-x-4 bottom-4 z-40 mx-auto max-w-lg rounded-xl bg-surface shadow-elevation-5',
            isDragging && 'pointer-events-none',
          )}
        >
          <Alert
            palette="danger"
            title={t('board.move.failed', { key: error.taskKey })}
            description={error.source ? errorText(error.source) : t('board.move.noAnswer')}
            closable
            onClose={dismiss}
          />
        </div>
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
        // No scroll anchoring inside: when somebody else moves a card the browser must not scroll
        // the page after it, above all after the focused or dragged one.
        className={cn(
          'flex gap-4 overflow-x-auto pb-2 [overflow-anchor:none]',
          !isDragging && 'snap-x snap-mandatory',
        )}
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
            lostFocus={lostFocusRef}
            canDrag={() => !isBusy()}
            onDropTask={(drag, element, nextTo) => {
              showColumn(element, pickupScrollRef.current);
              move(board, drag, { columnId: column.id, nextTo });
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
  lostFocus: ComponentProps<typeof DraggableTask>['lostFocus'];
  onDropTask: ComponentProps<typeof TaskDropColumn>['onDropTask'];
}

function KanbanColumn({
  column,
  workspaceSlug,
  projectKey,
  boardId,
  pendingTaskKey,
  canDrag,
  lostFocus,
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
      className="group/column flex w-72 shrink-0 snap-start flex-col gap-3 rounded-xl bg-sunken p-3"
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
        // The items touch and reach into the column's padding (`DraggableTask`).
        <ol className="-my-1 flex flex-col">
          {column.tasks.map((task) => (
            <DraggableTask
              key={task.id}
              // The pseudo element: the line of a drop beside no card, under the last one.
              className="after:absolute after:inset-x-3 after:-bottom-px after:hidden after:h-0.5 after:bg-brand-primary last:group-data-drop-end/column:after:block"
              boardId={boardId}
              columnId={column.id}
              pending={task.key === pendingTaskKey}
              canDrag={canDrag}
              lostFocus={lostFocus}
              task={task}
              columnCategory={column.category}
              workspaceSlug={workspaceSlug}
              projectKey={projectKey}
            />
          ))}
        </ol>
      )}
    </TaskDropColumn>
  );
}
