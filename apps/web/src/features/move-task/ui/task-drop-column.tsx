'use client';

import { dropTargetForElements } from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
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
  const onDropRef = useRef(onDropTask);
  useEffect(() => {
    onDropRef.current = onDropTask;
  });

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const over = () => {
      setIsOver(true);
    };
    const left = () => {
      setIsOver(false);
    };
    return dropTargetForElements({
      element,
      canDrop: ({ source }) => readDragData(source.data)?.boardId === boardId,
      // The column the drag starts in is under the card from the start and gets no «enter».
      onDragStart: over,
      onDragEnter: over,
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
      className={cn(className, isOver && 'bg-brand-subtle ring-2 ring-brand-ring ring-inset')}
    />
  );
}
