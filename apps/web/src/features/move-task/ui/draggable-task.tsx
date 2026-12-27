'use client';

import {
  draggable,
  dropTargetForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import { preventUnhandled } from '@atlaskit/pragmatic-drag-and-drop/utils/prevent-unhandled';
import {
  type ComponentProps,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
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

type DraggableTaskProps = Omit<ComponentProps<typeof TaskBoardCard>, 'ref' | 'aria-busy'> &
  Pick<TaskDragData, 'boardId'> & {
    columnId: string;
    pending: boolean;
    /** Asked when a drag starts; `false` refuses it. */
    canDrag: () => boolean;
    /** The card that had the focus when its element was taken away, for the one that replaces it. */
    lostFocus: RefObject<string | null>;
    /** Of the list item. */
    className?: string;
  };

/**
 * A board card that can be picked up with the mouse and dropped next to (UL-297). It stays a link.
 * The list item around it is the drop target: it covers half of the space to each neighbour and
 * the side padding of the column, so a drop beside a card lands there, not at the end.
 */
export function DraggableTask({
  boardId,
  columnId,
  pending,
  canDrag,
  lostFocus,
  className,
  ...card
}: DraggableTaskProps) {
  const ref = useRef<HTMLAnchorElement>(null);
  const itemRef = useRef<HTMLLIElement>(null);
  const canDragRef = useRef(canDrag);
  const positionRef = useRef(card.task.position);
  useEffect(() => {
    canDragRef.current = canDrag;
    positionRef.current = card.task.position;
  });
  const { id: taskId, key: taskKey } = card.task;
  /** The side of the card a dragged one would land on, while it is over it. */
  const [edge, setEdge] = useState<DropNextTo['edge'] | null>(null);
  // An api from before UL-296 (a rollback) answers cards without the version a move needs.
  const movable = typeof card.task.version === 'number';

  // A card that changes columns is another element: the focus stays on the card, not on <body>.
  // Layout effects: the old element is still in the page when its cleanup asks about the focus.
  useLayoutEffect(() => {
    const element = ref.current;
    if (lostFocus.current === taskId && document.activeElement === document.body) {
      element?.focus({ preventScroll: true });
    }
    return () => {
      if (document.activeElement === element) lostFocus.current = taskId;
    };
  }, [lostFocus, taskId]);

  useEffect(() => {
    const element = ref.current;
    const item = itemRef.current;
    if (!element || !item) return;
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
      element: item,
      canDrop: ({ source }) => readDragData(source.data)?.boardId === boardId,
      getData: ({ input }) => {
        // By the middle of the card: the list item of the first one reaches further up.
        const { top, height } = element.getBoundingClientRect();
        return toDropPlace({ taskId, edge: input.clientY < top + height / 2 ? 'top' : 'bottom' });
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
        const position = positionRef.current;
        pickedUp = { boardId, taskId, taskKey, position, leftColumn: false };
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
    // The first item also covers the space under the column header: a drop there is the start.
    <li
      ref={itemRef}
      className={cn('group/card relative -mx-3 px-3 py-1 first:-mt-2 first:pt-3', className)}
    >
      <TaskBoardCard {...card} ref={ref} aria-busy={pending || undefined} />
      {/* Outside the link: not part of its name or of the drag picture, and it moves nothing. */}
      {edge ? (
        <span
          aria-hidden
          data-drop-edge={edge}
          className={cn(
            'pointer-events-none absolute inset-x-3 h-0.5 bg-brand-primary',
            edge === 'top' ? '-top-px group-first/card:top-[7px]' : '-bottom-px',
          )}
        />
      ) : null}
    </li>
  );
}
