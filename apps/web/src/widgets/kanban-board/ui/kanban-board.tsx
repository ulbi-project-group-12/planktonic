'use client';

import { type ComponentProps, useId, useLayoutEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import type { BoardColumnWithTasks, BoardResponse, BoardTask } from '@app/contracts';
import { columnLabel } from '@/entities/task';
import {
  DraggableTask,
  type LostFocus,
  type MoveFailure,
  MoveTaskMenu,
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
  /**
   * Which cards to draw (the page's filters, UL-302); without it, all. Only the drawing: a move is
   * always worked out on the whole board, so a drop above a card names its real neighbour, also a
   * hidden one, and «the bottom» is the end of the whole column.
   */
  isShown?: (task: BoardTask, column: BoardColumnWithTasks) => boolean;
}

/**
 * The kanban board of a project (UL-293): the columns side by side, each with its task cards.
 * The api answers both in board order (`position`), so nothing is sorted here. A card is a link to
 * the task, and can be dragged to any place of any column (UL-296, UL-297), or moved there from its
 * menu (UL-203). It stands there at once and goes back when the server does not take the move
 * (UL-298).
 */
export function KanbanBoard({
  board: readBoard,
  workspaceSlug,
  projectKey,
  isShown,
}: KanbanBoardProps) {
  const t = useTranslations('task');
  const { board, move, pendingTaskKeys, landed, failures, retry, dismiss } = useMoveTask(
    workspaceSlug,
    projectKey,
    readBoard,
  );
  const boardId = `${workspaceSlug}/${projectKey}`;
  const isDragging = useIsDraggingTask(boardId);
  /** Where the board stood when the drag started. */
  const pickupScrollRef = useRef(0);
  const lostFocusRef = useRef<LostFocus | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  /** The card the person has just sent from its menu, to be shown where it goes. */
  const revealRef = useRef<{ taskId: string; shown?: boolean } | null>(null);
  /** The cards whose last move came from their menu: a Retry of it shows the card again. */
  const menuMovedRef = useRef(new Set<string>());
  // The card with the focus may have gone to a column off the screen (UL-203), and back again when
  // the move is refused. Only for one's own choice: the page never follows a card that somebody
  // else moves. At once, so there is no motion to reduce.
  useLayoutEffect(() => {
    const sent = revealRef.current;
    if (!sent) return;
    const failed = failures.find(({ taskId }) => taskId === sent.taskId);
    const isRefused = failed !== undefined && !pendingTaskKeys.includes(failed.taskKey);
    // The waiting move is drawn in the very first render after the choice, and after Retry.
    if (!isRefused && sent.shown) return;
    const card = boardRef.current?.querySelector(`[data-task-id="${sent.taskId}"]`);
    if (isRefused) {
      revealRef.current = null;
      // The person has gone on to something else, or holds a card over a column (the drop would land
      // in another one): leave the page where it is.
      if (isDragging || !card?.contains(document.activeElement)) return;
    } else {
      sent.shown = true;
    }
    card?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  // After the cards' own effects: a focused card that is gone leaves the focus to the board.
  useLayoutEffect(() => {
    if (lostFocusRef.current && document.activeElement === document.body) {
      boardRef.current?.focus({ preventScroll: true });
    }
    lostFocusRef.current = null;
  });
  const retriedRef = useRef<string[]>([]);
  // The message goes with its button: a focus that was there goes to the cards it was about, not to
  // <body>. In this very change the card still stands where it was, and it takes the focus along.
  useLayoutEffect(() => {
    const retried = retriedRef.current;
    retriedRef.current = [];
    if (retried.length === 0 || document.activeElement !== document.body) return;
    const cards = [...(boardRef.current?.querySelectorAll<HTMLElement>('[data-task-id]') ?? [])];
    const card = retried
      .map((taskId) => cards.find(({ dataset }) => dataset.taskId === taskId))
      .find((found) => found !== undefined);
    (card?.querySelector('a') ?? boardRef.current)?.focus({ preventScroll: true });
  });
  const lastPendingKey = pendingTaskKeys.at(-1);
  let announcement = '';
  if (landed?.place) {
    const { column, place, count } = landed.place;
    announcement = t('board.move.movedTo', {
      key: landed.taskKey,
      column: columnLabel(column, (status) => t(`status.${status}`)),
      place,
      count,
    });
  } else if (landed) {
    announcement = t('board.move.moved', { key: landed.taskKey });
  } else if (lastPendingKey) {
    announcement = t('board.move.moving', { key: lastPendingKey });
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Each has its own edge of the screen: one that comes or goes does not move the other. */}
      <MoveFailures
        className="top-4"
        failures={failures.filter(({ retryable }) => !retryable)}
        isDragging={isDragging}
        onClose={() => {
          dismiss(false);
        }}
      />
      <MoveFailures
        className="bottom-4"
        failures={failures.filter(({ retryable }) => retryable)}
        isDragging={isDragging}
        onRetry={
          retry &&
          (() => {
            // Also a click with the mouse, which most browsers give the focus to.
            const retried = failures.filter(({ retryable }) => retryable);
            retriedRef.current = retried.map(({ taskId }) => taskId);
            // The focus goes to the first of them.
            const [first] = retried;
            if (first && menuMovedRef.current.has(first.taskId)) {
              revealRef.current = { taskId: first.taskId };
            }
            retry();
          })
        }
        onClose={() => {
          dismiss(true);
        }}
      />
      {/* Mounted all the time, so a screen reader announces the text when it appears. */}
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <div
        ref={boardRef}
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
            tasks={isShown ? column.tasks.filter((task) => isShown(task, column)) : column.tasks}
            workspaceSlug={workspaceSlug}
            projectKey={projectKey}
            boardId={boardId}
            board={board}
            onMove={(drag, place) => {
              menuMovedRef.current.add(drag.taskId);
              revealRef.current = { taskId: drag.taskId };
              move(drag, place);
            }}
            pendingTaskKeys={pendingTaskKeys}
            lostFocus={lostFocusRef}
            onDropTask={(drag, element, nextTo) => {
              showColumn(element, pickupScrollRef.current);
              // The page stays where the drag has left it, also when this move is refused.
              menuMovedRef.current.delete(drag.taskId);
              revealRef.current = null;
              move(drag, { columnId: column.id, nextTo });
            }}
          />
        ))}
      </div>
    </div>
  );
}

interface MoveFailuresProps {
  failures: MoveFailure[];
  isDragging: boolean;
  onRetry?: () => void;
  onClose: () => void;
  className: string;
}

/**
 * The cards that went back, and why. Laid over the page: it is seen however far the board is
 * scrolled, and moves no card.
 */
function MoveFailures({ failures, isDragging, onRetry, onClose, className }: MoveFailuresProps) {
  const t = useTranslations('task.board.move');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  if (failures.length === 0) return null;
  const reasons = failures.map(({ changed, source }) => {
    if (changed) return t(changed === 'card' ? 'cardChanged' : 'conflict');
    return source ? errorText(source) : t('noAnswer');
  });
  return (
    // While a card is dragged the drop goes through it, to the column under it.
    <div
      className={cn(
        'fixed inset-x-4 z-40 mx-auto max-w-lg rounded-xl bg-surface shadow-elevation-5',
        isDragging && 'pointer-events-none',
        className,
      )}
    >
      <Alert
        palette="danger"
        title={t('failed', { key: failures.map(({ taskKey }) => taskKey).join(', ') })}
        description={[...new Set(reasons)].join(' ')}
        action={onRetry && { label: tCommon('actions.retry'), onClick: onRetry }}
        closable
        onClose={onClose}
      />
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
  /** The cards of the column that are drawn. */
  tasks: BoardTask[];
  workspaceSlug: string;
  projectKey: string;
  boardId: string;
  board: BoardResponse;
  onMove: ComponentProps<typeof MoveTaskMenu>['onMove'];
  pendingTaskKeys: string[];
  lostFocus: ComponentProps<typeof DraggableTask>['lostFocus'];
  onDropTask: ComponentProps<typeof TaskDropColumn>['onDropTask'];
}

function KanbanColumn({
  column,
  tasks,
  workspaceSlug,
  projectKey,
  boardId,
  board,
  onMove,
  pendingTaskKeys,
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
          {t('board.taskCount', { count: tasks.length })}
        </Typography>
      </header>
      {tasks.length === 0 ? (
        <Typography size="caption" color="text-secondary" className="px-1 py-4 text-center">
          {column.tasks.length === 0 ? t('board.emptyColumn') : t('board.filters.noneInColumn')}
        </Typography>
      ) : (
        // The items touch and reach into the column's padding (`DraggableTask`).
        <ol className="-my-1 flex flex-col">
          {tasks.map((task) => (
            <DraggableTask
              key={task.id}
              // The pseudo element: the line of a drop beside no card, under the last one.
              className="after:absolute after:inset-x-3 after:-bottom-px after:hidden after:h-0.5 after:bg-brand-primary last:group-data-drop-end/column:after:block"
              boardId={boardId}
              columnId={column.id}
              pending={pendingTaskKeys.includes(task.key)}
              lostFocus={lostFocus}
              task={task}
              columnCategory={column.category}
              workspaceSlug={workspaceSlug}
              projectKey={projectKey}
              menu={<MoveTaskMenu board={board} task={task} onMove={onMove} />}
            />
          ))}
        </ol>
      )}
    </TaskDropColumn>
  );
}
