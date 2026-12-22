'use client';

import { dropTargetForElements } from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { type ComponentProps, useEffect, useRef, useState } from 'react';
import { cn } from '@/shared/lib';
import { readDragData, type TaskDragData } from '../model/drag-data';

type TaskDropColumnProps = Omit<ComponentProps<'section'>, 'ref'> & {
  boardId: string;
  onDropTask: (drag: TaskDragData, column: Element) => void;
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
      onDrop: ({ source, self }) => {
        left();
        const drag = readDragData(source.data);
        if (drag) onDropRef.current(drag, self.element);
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
