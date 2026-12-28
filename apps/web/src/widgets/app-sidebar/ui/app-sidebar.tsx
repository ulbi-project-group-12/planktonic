'use client';

import { useParams, usePathname } from 'next/navigation';
import { Bookmark, FolderKanban, Inbox, Layers, Mail, MessageSquare, Settings } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { WorkspaceSlug } from '@app/contracts';
import { useWorkspace } from '@/entities/workspace';
import { NavItem } from './nav-item';
import { DirectMessages } from './direct-messages';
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
  const t = useTranslations('layout.sidebar');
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
      aria-label={t('label')}
      className={cn('relative flex shrink-0 flex-col border-r border-line p-3', className)}
      style={{ width }}
    >
      <div className="mb-3">
        <WorkspaceSwitcher onWorkspaceSelect={onWorkspaceSelect} />
      </div>

      {/* The sidebar has the height of the screen: a long project list scrolls inside it instead
          of running past its edge. The padding keeps the focus rings from being clipped; nothing
          shrinks to make room (the 1px separator would vanish first). `relative`: the `sr-only` texts
          of the entries are absolute, and would stretch the page from outside this scroll box. */}
      <nav
        aria-label={t('nav')}
        className="relative -m-1 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-1 *:shrink-0"
      >
        <NavItem href={routes.workspaces()} active={pathname === routes.workspaces()}>
          <Layers className="size-4" />
          {t('allWorkspaces')}
        </NavItem>

        {workspaceSlug ? (
          <>
            <NavItem disabled>
              <Inbox className="size-4" />
              {t('unread')}
            </NavItem>
            <NavItem
              href={routes.myWork(workspaceSlug)}
              active={pathname === routes.myWork(workspaceSlug)}
            >
              <FolderKanban className="size-4" />
              {t('myWork')}
            </NavItem>
            <NavItem
              href={routes.savedMessages(workspaceSlug)}
              active={pathname === routes.savedMessages(workspaceSlug)}
            >
              <Bookmark className="size-4" />
              {t('saved')}
            </NavItem>

            <Separator className="my-2" />

            <ProjectNavList workspaceSlug={workspaceSlug} />
            <NavItem disabled>
              <MessageSquare className="size-4" />
              {t('channels')}
            </NavItem>
            <DirectMessages workspaceSlug={workspaceSlug} />
          </>
        ) : (
          <>
            <Separator className="my-2" />
            <NavItem disabled>
              <FolderKanban className="size-4" />
              {t('projects')}
            </NavItem>
            <NavItem disabled>
              <MessageSquare className="size-4" />
              {t('channels')}
            </NavItem>
            <NavItem disabled>
              <Mail className="size-4" />
              {t('directMessages')}
            </NavItem>
            <p className="mt-2 text-caption text-fg-muted">{t('noWorkspaceHint')}</p>
          </>
        )}
      </nav>

      {workspaceSlug ? <WorkspaceSettingsNavItem workspaceSlug={workspaceSlug} /> : null}

      <div
        role="separator"
        aria-label={t('resize')}
        aria-orientation="vertical"
        aria-valuenow={width}
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={MAX_WIDTH}
        onPointerDown={handleResizeStart}
        onKeyDown={handleResizeKeyDown}
        className={cn(
          'absolute top-0 right-[-2px] hidden h-full w-1 cursor-col-resize desktop-s:flex',
          'hover:bg-brand-primary/10',
          'focus-visible:ring-3 focus-visible:ring-brand-ring',
        )}
        tabIndex={0}
      />
    </aside>
  );
}

/**
 * The settings link, shown only to OWNER and ADMIN (UL-747): members never see it, and the api
 * still checks `workspace.update` on its own. A footer outside the scrolling nav: the lists that
 * load there do not move it, and it moves none of them when the role arrives (UL-836).
 */
function WorkspaceSettingsNavItem({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('layout.sidebar');
  const pathname = usePathname();
  const workspace = useWorkspace(workspaceSlug);
  const role = workspace.data?.role;
  if (role !== 'OWNER' && role !== 'ADMIN') return null;
  const href = routes.workspaceSettings(workspaceSlug);
  return (
    <div className="shrink-0">
      <Separator className="my-2" />
      <NavItem href={href} active={pathname === href}>
        <Settings className="size-4" />
        {t('workspaceSettings')}
      </NavItem>
    </div>
  );
}
