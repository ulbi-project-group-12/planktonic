'use client';

import { dropTargetForElements } from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import type { DragLocationHistory } from '@atlaskit/pragmatic-drag-and-drop/types';
import { type ComponentProps, useEffect, useRef, useState } from 'react';
import { cn } from '@/shared/lib';
import {
  type DropNextTo,
  readDragData,
  readDropPlace,
  type TaskDragData,
} from '../model/drag-data';

type TaskDropColumnProps = Omit<ComponentProps<'section'>, 'ref'> & {
  boardId: string;
  /** `nextTo` is the card the drop was on or beside; without it the place is the end. */
  onDropTask: (drag: TaskDragData, column: Element, nextTo?: DropNextTo) => void;
};

/** A board column that takes a dragged card, highlighted while the card is over it. */
export function TaskDropColumn({ boardId, onDropTask, className, ...props }: TaskDropColumnProps) {
  const ref = useRef<HTMLElement>(null);
  const [isOver, setIsOver] = useState(false);
  /** Over the column but beside no card: the drop would go to the end. */
  const [atEnd, setAtEnd] = useState(false);
  const onDropRef = useRef(onDropTask);
  useEffect(() => {
    onDropRef.current = onDropTask;
  });

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const over = ({ location }: { location: DragLocationHistory }) => {
      setIsOver(true);
      setAtEnd(!location.current.dropTargets.some(({ data }) => readDropPlace(data)));
    };
    const left = () => {
      setIsOver(false);
      setAtEnd(false);
    };
    return dropTargetForElements({
      element,
      canDrop: ({ source }) => readDragData(source.data)?.boardId === boardId,
      // The column the drag starts in is under the card from the start and gets no «enter».
      onDragStart: over,
      onDragEnter: over,
      onDrag: over,
      onDragLeave: left,
      // The cards are targets too, but only say where: the column alone handles the drop.
      onDrop: ({ source, self, location }) => {
        left();
        const drag = readDragData(source.data);
        if (!drag) return;
        const nextTo = location.current.dropTargets
          .map(({ data }) => readDropPlace(data))
          .find((place) => place !== undefined);
        onDropRef.current(drag, self.element, nextTo);
      },
    });
  }, [boardId]);

  return (
    <section
      {...props}
      ref={ref}
      data-drag-over={isOver || undefined}
      data-drop-end={atEnd || undefined}
      className={cn(className, isOver && 'bg-brand-subtle ring-2 ring-brand-ring ring-inset')}
    />
  );
}
