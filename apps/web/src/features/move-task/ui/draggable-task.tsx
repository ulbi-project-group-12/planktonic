'use client';

import { draggable } from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { preventUnhandled } from '@atlaskit/pragmatic-drag-and-drop/utils/prevent-unhandled';
import { type ComponentProps, useEffect, useRef } from 'react';
import { TaskBoardCard } from '@/entities/task';
import { type TaskDragData, toDragData } from '../model/drag-data';

type DraggableTaskProps = Omit<ComponentProps<typeof TaskBoardCard>, 'ref' | 'aria-busy'> &
  Pick<TaskDragData, 'boardId'> & {
    columnId: string;
    pending: boolean;
    /** Asked when a drag starts; `false` refuses it. */
    canDrag: () => boolean;
  };

/** A board card that can be picked up with the mouse. It stays a link. */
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
  // An api from before UL-296 (a rollback) answers cards without the version a move needs.
  const movable = typeof card.task.version === 'number';

  useEffect(() => {
    const element = ref.current;
    if (!element || !movable) return;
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
    return () => {
      unregister();
      // A card that changes columns is another element: this one goes away.
      if (pickedUp) pickedUp.leftColumn = true;
    };
  }, [boardId, columnId, taskId, taskKey, movable]);

  return <TaskBoardCard {...card} ref={ref} aria-busy={pending || undefined} />;
}
