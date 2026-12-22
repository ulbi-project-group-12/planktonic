'use client';

import {
  draggable,
  dropTargetForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import { preventUnhandled } from '@atlaskit/pragmatic-drag-and-drop/utils/prevent-unhandled';
import { type ComponentProps, useEffect, useRef, useState } from 'react';
import { TaskBoardCard } from '@/entities/task';
import { cn } from '@/shared/lib';
import {
  type DropNextTo,
  readDragData,
  readDropPlace,
  type TaskDragData,
  toDragData,
  toDropPlace,
} from '../model/drag-data';

/** The space between two cards of a column (`gap-2` of the list). */
const CARD_GAP = 8;

type DraggableTaskProps = Omit<ComponentProps<typeof TaskBoardCard>, 'ref' | 'aria-busy'> &
  Pick<TaskDragData, 'boardId'> & {
    columnId: string;
    pending: boolean;
    /** Asked when a drag starts; `false` refuses it. */
    canDrag: () => boolean;
  };

/**
 * A board card that can be picked up with the mouse and dropped next to (UL-297). It stays a link.
 * The line that shows the place is positioned against the parent, which has to be `relative`.
 */
export function DraggableTask({
  boardId,
  columnId,
  pending,
  canDrag,
  ...card
}: DraggableTaskProps) {
  const ref = useRef<HTMLAnchorElement>(null);
  const canDragRef = useRef(canDrag);
  useEffect(() => {
    canDragRef.current = canDrag;
  });
  const { id: taskId, key: taskKey } = card.task;
  /** The side of the card a dragged one would land on, while it is over it. */
  const [edge, setEdge] = useState<DropNextTo['edge'] | null>(null);
  // An api from before UL-296 (a rollback) answers cards without the version a move needs.
  const movable = typeof card.task.version === 'number';

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const show = ({
      source,
      self,
    }: {
      source: { data: Record<string | symbol, unknown> };
      self: { data: Record<string | symbol, unknown> };
    }) => {
      // No line on the card in the hand: dropping it there changes nothing.
      if (readDragData(source.data)?.taskId === taskId) return;
      setEdge(readDropPlace(self.data)?.edge ?? null);
    };
    const hide = () => {
      setEdge(null);
    };
    const target = dropTargetForElements({
      element,
      canDrop: ({ source }) => readDragData(source.data)?.boardId === boardId,
      getData: ({ input }) => {
        const { top, height } = element.getBoundingClientRect();
        return toDropPlace({ taskId, edge: input.clientY < top + height / 2 ? 'top' : 'bottom' });
      },
      // The gap between two cards keeps the last one; further away the column takes over (the end).
      getIsSticky: ({ input }) => {
        const { top, bottom } = element.getBoundingClientRect();
        return input.clientY >= top - CARD_GAP && input.clientY <= bottom + CARD_GAP;
      },
      onDragEnter: show,
      onDrag: show,
      onDragLeave: hide,
      onDrop: hide,
    });
    // An api from before UL-296: the card cannot be picked up, but others still land beside it.
    if (!movable) return target;
    let pickedUp: TaskDragData | undefined;
    const unregister = draggable({
      element,
      canDrag: () => canDragRef.current(),
      getInitialData: () => {
        pickedUp = { boardId, taskId, taskKey, leftColumn: false };
        return toDragData(pickedUp);
      },
      // A link dropped outside the columns must change nothing: without this the browser may
      // open it.
      onDragStart: () => {
        preventUnhandled.start();
      },
    });
    return combine(target, unregister, () => {
      // A card that changes columns is another element: this one goes away.
      if (pickedUp) pickedUp.leftColumn = true;
    });
  }, [boardId, columnId, taskId, taskKey, movable]);

  return (
    <>
      <TaskBoardCard {...card} ref={ref} aria-busy={pending || undefined} />
      {/* Outside the link: not part of its name or of the drag picture, and it moves nothing. */}
      {edge ? (
        <span
          aria-hidden
          data-drop-edge={edge}
          className={cn(
            'pointer-events-none absolute inset-x-0 h-0.5 bg-brand',
            edge === 'top' ? '-top-[5px]' : '-bottom-[5px]',
          )}
        />
      ) : null}
    </>
  );
}
