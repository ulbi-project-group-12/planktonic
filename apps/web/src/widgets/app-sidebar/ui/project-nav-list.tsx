'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { FolderKanban, KanbanSquare, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useProjects } from '@/entities/project';
import { useWorkspace } from '@/entities/workspace';
import { hasApiStatus } from '@/shared/api';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import { Button, Skeleton, Tooltip } from '@/shared/ui';
import { NavItem } from './nav-item';
import { ProjectChannels } from './project-channels';

const sectionCaptionClass = cn(
  'flex items-center justify-between px-3 pb-1 pt-2',
  'text-caption font-bold uppercase tracking-wider text-fg-muted',
);

const createLinkClass = cn(
  'flex size-8 shrink-0 items-center justify-center rounded-button text-fg-muted outline-none',
  'hover:bg-sunken hover:text-fg-primary',
  'focus-visible:ring-3 focus-visible:ring-brand-ring',
);

interface ProjectNavListProps {
  workspaceSlug: string;
}

/**
 * The «PROJECTS» section of the app sidebar (mockup screen.shell): a caption header, one nav
 * item per project of the current workspace, and a quiet "+" in the header when the api says
 * the caller may create one — `canCreateProject` comes from the workspace details, the
 * ADR-0002 matrix stays on the backend. Each project's channels nest under it (UL-178),
 * with a "+" for creating a channel when `canCreateChannel` says the caller may. Above the
 * channels sits the link to the project board (UL-293).
 */
export function ProjectNavList({ workspaceSlug }: ProjectNavListProps) {
  const t = useTranslations('layout.projects');
  const tCommon = useTranslations('common.actions');
  const pathname = usePathname();
  const projects = useProjects(workspaceSlug);
  const workspace = useWorkspace(workspaceSlug);
  const items = projects.data ?? [];
  const canCreate = workspace.data?.canCreateProject === true;
  // A caller who may not create projects sees only the ones they were added to: for them an
  // empty list means "not added yet", not "the workspace has none". Which of the two it is
  // comes with the workspace details; until they arrive no caption is shown, so the text
  // does not change under the reader's eyes.
  const emptyCaption =
    workspace.data?.canCreateProject === false
      ? t('notAdded')
      : workspace.isPending
        ? undefined
        : t('empty');

  // No such workspace, or it is closed to the caller: the page itself shows the 404. The same
  // stub as without a workspace — "could not load, retry" would offer a retry that cannot work.
  if (hasApiStatus(projects.error, 404)) {
    return (
      <NavItem disabled>
        <FolderKanban className="size-4" />
        {t('title')}
      </NavItem>
    );
  }

  return (
    <section aria-label={t('section')} className="flex flex-col gap-1">
      <div className={sectionCaptionClass}>
        <h2 className="text-inherit">{t('title')}</h2>
        {canCreate ? (
          <Tooltip content={t('create')} side="right">
            <Link
              href={routes.projectCreate(workspaceSlug)}
              aria-label={t('create')}
              className={createLinkClass}
            >
              <Plus className="size-4" />
            </Link>
          </Tooltip>
        ) : null}
      </div>

      {projects.isPending ? (
        <div className="flex flex-col gap-1 px-1" role="status" aria-label={t('loading')}>
          <Skeleton className="h-9 rounded-button" />
          <Skeleton className="h-9 rounded-button" />
        </div>
      ) : projects.isError ? (
        <div className="px-3 py-1">
          <p role="alert" className="text-caption text-fg-muted">
            {t('loadFailed')}
          </p>
          <Button
            type="button"
            variant="subtle"
            size="s"
            className="mt-1"
            onClick={() => void projects.refetch()}
          >
            {tCommon('retry')}
          </Button>
        </div>
      ) : (
        <nav aria-label={t('nav')} className="flex flex-col gap-1">
          {items.map((project) => {
            const href = routes.project(workspaceSlug, project.key);
            const boardHref = routes.projectBoard(workspaceSlug, project.key);
            return (
              <div key={project.id} className="flex flex-col gap-1">
                <div className="flex items-center gap-1 pr-3">
                  <div className="min-w-0 flex-1">
                    <NavItem href={href} active={pathname === href}>
                      {/* A name can be 80 characters without a space: one line, the rest in the title. */}
                      <span className="truncate" title={project.name}>
                        {project.name}
                      </span>
                    </NavItem>
                  </div>
                  {project.canCreateChannel ? (
                    <Tooltip content={t('createChannel')} side="right">
                      <Link
                        href={routes.channelCreate(workspaceSlug, project.key)}
                        aria-label={t('createChannelIn', { project: project.name })}
                        className={createLinkClass}
                      >
                        <Plus className="size-4" />
                      </Link>
                    </Tooltip>
                  ) : null}
                </div>
                <div className="pl-4">
                  <NavItem href={boardHref} active={pathname === boardHref}>
                    <KanbanSquare className="size-4 shrink-0" aria-hidden />
                    {/* Every project has a «Board» link: the hidden text names whose it is. */}
                    <span aria-hidden>{t('board')}</span>
                    <span className="sr-only">{t('boardOf', { project: project.name })}</span>
                  </NavItem>
                </div>
                <ProjectChannels workspaceSlug={workspaceSlug} projectKey={project.key} />
              </div>
            );
          })}
          {items.length === 0 && emptyCaption ? (
            <p className="px-3 py-1 text-caption text-fg-muted">{emptyCaption}</p>
          ) : null}
        </nav>
      )}
    </section>
  );
}
