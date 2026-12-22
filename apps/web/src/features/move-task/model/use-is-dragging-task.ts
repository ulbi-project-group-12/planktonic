import { monitorForElements } from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { useEffect, useState } from 'react';
import { readDragData } from './drag-data';

/** Whether a card of this board is being dragged. */
export function useIsDraggingTask(boardId: string): boolean {
  const [isDragging, setIsDragging] = useState(false);

  useEffect(
    () =>
      monitorForElements({
        canMonitor: ({ source }) => readDragData(source.data)?.boardId === boardId,
        onDragStart: () => {
          setIsDragging(true);
        },
        // Every end of a drag: a drop on a column or outside, Escape, a lost source element.
        onDrop: () => {
          setIsDragging(false);
        },
      }),
    [boardId],
  );

  return isDragging;
}
