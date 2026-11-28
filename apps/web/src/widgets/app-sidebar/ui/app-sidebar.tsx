'use client';

import { useParams, usePathname } from 'next/navigation';
import { FolderKanban, Inbox, Layers, Mail, MessageSquare } from 'lucide-react';
import { WorkspaceSlug } from '@app/contracts';
import { NavItem } from './nav-item';
import { ProjectNavList } from './project-nav-list';
import { WorkspaceSwitcher } from './workspace-switcher';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import { Separator } from '@/shared/ui';

const MIN_WIDTH = 200;
const MAX_WIDTH = 400;

function isWorkspaceSlug(value: unknown): value is string {
  return typeof value === 'string' && WorkspaceSlug.safeParse(value).success;
}

interface AppSidebarProps {
  width?: number;
  onWidthChange?: (width: number) => void;
  className?: string;
  onWorkspaceSelect?: () => void;
}

export function AppSidebar({
  width = 264,
  onWidthChange,
  className,
  onWorkspaceSelect,
}: AppSidebarProps) {
  const pathname = usePathname();
  const params = useParams();
  const workspaceSlug = isWorkspaceSlug(params.workspaceSlug) ? params.workspaceSlug : undefined;

  function handleResizeKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!onWidthChange) return;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onWidthChange(Math.max(MIN_WIDTH, width - 16));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      onWidthChange(Math.min(MAX_WIDTH, width + 16));
    }
  }

  function handleResizeStart(event: React.PointerEvent<HTMLDivElement>) {
    const changeWidth = onWidthChange;
    if (!changeWidth) return;

    const target = event.currentTarget;
    if (typeof target.setPointerCapture === 'function') {
      target.setPointerCapture(event.pointerId);
    }
    const startX = event.clientX;
    const startWidth = width;

    function handlePointerMove(moveEvent: PointerEvent) {
      const nextWidth = Math.min(
        MAX_WIDTH,
        Math.max(MIN_WIDTH, startWidth + moveEvent.clientX - startX),
      );
      if (changeWidth) changeWidth(nextWidth);
    }

    function handlePointerUp() {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    }

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    // A cancelled gesture (touch scroll, lost capture) never sends pointerup.
    window.addEventListener('pointercancel', handlePointerUp);
  }

  return (
    <aside
      aria-label="Боковая панель"
      className={cn('relative flex shrink-0 flex-col border-r border-line p-3', className)}
      style={{ width }}
    >
      <div className="mb-3">
        <WorkspaceSwitcher onWorkspaceSelect={onWorkspaceSelect} />
      </div>

      {/* The sidebar has the height of the screen: a long project list scrolls inside it instead
          of running past its edge. The padding keeps the focus rings from being clipped; nothing
          shrinks to make room (the 1px separator would vanish first). */}
      <nav
        aria-label="Навигация по пространству"
        className="-m-1 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-1 *:shrink-0"
      >
        <NavItem href={routes.workspaces()} active={pathname === routes.workspaces()}>
          <Layers className="size-4" />
          Все пространства
        </NavItem>

        {workspaceSlug ? (
          <>
            <NavItem disabled>
              <Inbox className="size-4" />
              Непрочитанное
            </NavItem>
            <NavItem disabled>
              <FolderKanban className="size-4" />
              Моя работа
            </NavItem>

            <Separator className="my-2" />

            <ProjectNavList workspaceSlug={workspaceSlug} />
            <NavItem disabled>
              <MessageSquare className="size-4" />
              Каналы
            </NavItem>
            <NavItem disabled>
              <Mail className="size-4" />
              Личные сообщения
            </NavItem>
          </>
        ) : (
          <>
            <Separator className="my-2" />
            <NavItem disabled>
              <FolderKanban className="size-4" />
              Проекты
            </NavItem>
            <NavItem disabled>
              <MessageSquare className="size-4" />
              Каналы
            </NavItem>
            <NavItem disabled>
              <Mail className="size-4" />
              Личные сообщения
            </NavItem>
            <p className="mt-2 text-caption text-fg-muted">
              Разделы появятся после выбора пространства
            </p>
          </>
        )}
      </nav>

      <div
        role="separator"
        aria-label="Ширина боковой панели"
        aria-orientation="vertical"
        aria-valuenow={width}
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={MAX_WIDTH}
        onPointerDown={handleResizeStart}
        onKeyDown={handleResizeKeyDown}
        className={cn(
          'absolute top-0 right-[-2px] hidden h-full w-1 cursor-col-resize desktop-s:flex',
          'hover:bg-brand-primary/10',
          'focus-visible:ring-3 focus-visible:ring-brand-primary/40',
        )}
        tabIndex={0}
      />
    </aside>
  );
}
