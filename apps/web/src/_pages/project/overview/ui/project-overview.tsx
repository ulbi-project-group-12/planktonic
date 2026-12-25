'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useProject } from '@/entities/project';
import { useWorkspace } from '@/entities/workspace';
import { hasApiStatus, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { buttonClassName } from '@/shared/ui/button';
import { ProjectNotificationLevel } from './project-notification-level';

interface ProjectOverviewProps {
  workspaceSlug: string;
  projectKey: string;
}

const columnClass = 'mx-auto flex min-h-full w-full max-w-2xl flex-col justify-center gap-4 p-8';

/**
 * Project page (UL-219): name, key and description inside the workspace shell — the
 * "Members"/"Create channel" actions stay with their own tickets. A 404 gets a way
 * back to the workspace; other failures offer a retry.
 */
export function ProjectOverview({ workspaceSlug, projectKey }: ProjectOverviewProps) {
  const t = useTranslations('project.overview');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const project = useProject(workspaceSlug, projectKey);
  const workspace = useWorkspace(workspaceSlug);

  if (project.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('loading')}>
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-20 w-full" />
      </main>
    );
  }

  // A failed read in the background keeps the page and its open menu; a refusal closes it.
  if (
    project.isError &&
    (project.data === undefined ||
      hasApiStatus(project.error, 403) ||
      hasApiStatus(project.error, 404))
  ) {
    const notFound = hasApiStatus(project.error, 404);
    return (
      <main className={columnClass}>
        <Typography as="h1" size="h3">
          {notFound ? t('notFound') : t('loadFailed')}
        </Typography>
        <Typography color="text-secondary">
          {notFound ? t('notFoundHint') : errorText({ code: 'server.internal' })}
        </Typography>
        {notFound ? (
          <Link
            href={routes.workspace(workspaceSlug)}
            className="w-fit text-brand-text hover:underline"
          >
            {t('backToWorkspace')}
          </Link>
        ) : (
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            loading={project.isFetching}
            onClick={() => void project.refetch()}
          >
            {tCommon('actions.retry')}
          </Button>
        )}
      </main>
    );
  }

  return (
    <main className={columnClass}>
      <div className="flex flex-col gap-2">
        {/* Name and description are free text: a long word must wrap, not widen the page. */}
        <Typography as="h1" size="h3" className="wrap-anywhere">
          {project.data.name}
        </Typography>
        <Typography size="caption" color="text-secondary">
          {t('meta', { workspace: workspace.data?.name ?? workspaceSlug, key: project.data.key })}
        </Typography>
      </div>
      <Typography
        as="p"
        color={project.data.description ? undefined : 'text-secondary'}
        className="wrap-anywhere whitespace-pre-wrap"
      >
        {project.data.description || t('noDescription')}
      </Typography>
      <div className="flex flex-wrap gap-3">
        <Link
          href={routes.projectTasks(workspaceSlug, projectKey)}
          className={buttonClassName({ variant: 'solid', className: 'w-fit' })}
        >
          {t('tasks')}
        </Link>
        <Link
          href={routes.projectStandups(workspaceSlug, projectKey)}
          className={buttonClassName({ variant: 'secondary', className: 'w-fit' })}
        >
          {t('standups')}
        </Link>
        <Link
          href={routes.projectDecisions(workspaceSlug, projectKey)}
          className={buttonClassName({ variant: 'secondary', className: 'w-fit' })}
        >
          {t('decisions')}
        </Link>
        {project.data.canEditProject && (
          <Link
            href={routes.projectEdit(workspaceSlug, projectKey)}
            className={buttonClassName({ variant: 'secondary', className: 'w-fit' })}
          >
            {t('edit')}
          </Link>
        )}
      </div>
      <ProjectNotificationLevel
        key={`${workspaceSlug}/${projectKey}`}
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        projectName={project.data.name}
      />
    </main>
  );
}
