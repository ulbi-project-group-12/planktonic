'use client';

import { useRef, useState } from 'react';
import { MoreVertical } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { BoardResponse, BoardTask } from '@app/contracts';
import { columnLabel } from '@/entities/task';
import {
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownSub,
  DropdownSubContent,
  DropdownSubTrigger,
  DropdownTrigger,
} from '@/shared/ui/dropdown';
import { type DropPlace, moveTarget, placeAtTop } from '../lib/move-target';
import type { TaskDragData } from '../model/drag-data';

interface MoveTaskMenuProps {
  /** The board on the screen, waiting moves included. */
  board: BoardResponse;
  /** The card of this menu, as drawn. */
  task: BoardTask;
  onMove: (drag: Omit<TaskDragData, 'boardId'>, place: DropPlace) => void;
}

/** Every column of the board must be reachable on a low screen too. */
const scrollClass = 'max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto';

/**
 * Moving a card without dragging it (UL-203): pick a column, then its top or bottom. The same
 * move as a drop, for a mouse, a keyboard and a touch screen. Put it beside the card, in the
 * `menu` of `DraggableTask`.
 */
export function MoveTaskMenu({ board, task, onMove }: MoveTaskMenuProps) {
  const t = useTranslations('task.board.move');
  const [isOpen, setIsOpen] = useState(false);
  /**
   * Set while a finger or a pen presses the button: the menu opens or closes on the tap, not when
   * it lands. What the menu was then: a press outside an open menu closes it too.
   */
  const tapRef = useRef<{ wasOpen: boolean } | null>(null);
  const { id: taskId, key: taskKey, position, version } = task;
  // An api from before UL-296 (a rollback) answers cards without the version a move needs.
  if (typeof version !== 'number') return null;

  const choose = (place: DropPlace) => {
    onMove({ taskId, taskKey, position, version, leftColumn: false }, place);
  };

  return (
    <Dropdown open={isOpen} onOpenChange={setIsOpen}>
      <DropdownTrigger>
        <button
          type="button"
          data-move-menu
          // A finger that lands here may be starting a swipe of the board: Radix would open the
          // menu at once. The mouse and the keyboard are left to it.
          onPointerDown={(event) => {
            tapRef.current = event.pointerType === 'mouse' ? null : { wasOpen: isOpen };
            if (tapRef.current) event.preventDefault();
          }}
          onClick={() => {
            const tap = tapRef.current;
            if (!tap) return;
            tapRef.current = null;
            setIsOpen(!tap.wasOpen);
          }}
          aria-label={t('menuLabel', { key: taskKey })}
          // Laid over the corner of the card: it takes no room. Hidden only by opacity, and only
          // where a pointer can hover and none is a finger: it stays in the tab order.
          className="absolute top-1.5 right-1.5 flex size-7 cursor-pointer items-center justify-center rounded-md bg-surface text-fg-muted outline-none group-focus-within/card:opacity-100 group-hover/card:opacity-100 hover:bg-sunken hover:text-fg-primary focus-visible:ring-3 focus-visible:ring-brand-ring data-[state=open]:opacity-100 desktop-s:[@media(hover:hover)_and_(not_(any-pointer:coarse))]:opacity-0"
        >
          <MoreVertical aria-hidden className="size-4" />
        </button>
      </DropdownTrigger>
      {/* `data-task-menu`: the menu is drawn outside the card, and its focus is the card's. */}
      <DropdownContent
        align="end"
        collisionPadding={8}
        // Narrow on a phone, or a long column name leaves no room for the submenu beside it.
        className={`${scrollClass} max-w-44 desktop-s:max-w-56`}
        data-task-menu={taskId}
      >
        <MenuPlaces board={board} taskId={taskId} onChoose={choose} />
      </DropdownContent>
    </Dropdown>
  );
}

interface MenuPlacesProps {
  board: BoardResponse;
  taskId: string;
  onChoose: (place: DropPlace) => void;
}

/**
 * The columns and their places. A component of its own, so nothing is worked out for a closed menu:
 * every card has one, and each place is looked up on the whole board.
 */
function MenuPlaces({ board, taskId, onChoose }: MenuPlacesProps) {
  const t = useTranslations('task.board.move');
  const tStatus = useTranslations('task.status');
  const item = (label: string, place: DropPlace) => (
    <DropdownItem
      // Where the card stands already, or nowhere: nothing would be sent.
      disabled={'skip' in moveTarget(board, taskId, place)}
      onSelect={() => {
        onChoose(place);
      }}
    >
      {label}
    </DropdownItem>
  );
  return (
    <>
      <DropdownLabel>{t('menuTitle')}</DropdownLabel>
      {board.columns.map((column) => (
        <DropdownSub key={column.id}>
          <DropdownSubTrigger>
            <span className="truncate">{columnLabel(column, (status) => tStatus(status))}</span>
          </DropdownSubTrigger>
          {/* Narrow: on a phone it has to fit beside the menu. */}
          <DropdownSubContent
            collisionPadding={8}
            className={`${scrollClass} min-w-0`}
            data-task-menu={taskId}
          >
            {item(t('toTop'), placeAtTop(board, column.id, taskId))}
            {item(t('toBottom'), { columnId: column.id })}
          </DropdownSubContent>
        </DropdownSub>
      ))}
    </>
  );
}
