'use client';

import { useQueryClient } from '@tanstack/react-query';
import { Users } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useRef } from 'react';
import { useProject, useProjectMembers } from '@/entities/project';
import { useWorkspace } from '@/entities/workspace';
import {
  getProjectGetByKeyQueryKey,
  getProjectListMembersQueryKey,
  getProjectNotificationLevelGetQueryKey,
  hasApiStatus,
  rereadUnconfirmed,
  useApiErrorText,
  useUnconfirmed,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import { Badge, Button, Conceal, Skeleton, Typography, UnconfirmedNotice } from '@/shared/ui';
import { buttonClassName } from '@/shared/ui/button';
import { useIsChangingProjectLevel } from '../model/notification-level';
import { ProjectNotificationLevel } from './project-notification-level';

interface ProjectOverviewProps {
  workspaceSlug: string;
  projectKey: string;
}

const columnClass = 'mx-auto flex min-h-full w-full max-w-2xl flex-col justify-center gap-4 p-8';

/**
 * Project page (UL-219): name, key and description inside the workspace shell, plus the
 * navigation links (Tasks gated by `canReadTasks`, Members with its member count from UL-573).
 * A 404 gets a way back to the workspace; other failures offer a retry. Since a reconnect that no
 * read of the project has followed the page keeps its place and is not in view (UL-1127).
 */
export function ProjectOverview({ workspaceSlug, projectKey }: ProjectOverviewProps) {
  const t = useTranslations('project.overview');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const project = useProject(workspaceSlug, projectKey);
  const workspace = useWorkspace(workspaceSlug);
  const members = useProjectMembers(workspaceSlug, projectKey);
  const queryClient = useQueryClient();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const projectQueryKey = getProjectGetByKeyQueryKey(workspaceSlug, projectKey);
  const membersQueryKey = getProjectListMembersQueryKey(workspaceSlug, projectKey);
  const unconfirmed = useUnconfirmed([projectQueryKey]);
  const isCountHidden = useUnconfirmed([membersQueryKey]).isHidden;
  const { isHidden } = unconfirmed;
  const { isAwaited } = useIsChangingProjectLevel(workspaceSlug, projectKey);
  /** One press for the whole page: its other parts have most often failed with the project. */
  const retry = () => {
    rereadUnconfirmed(queryClient, [
      projectQueryKey,
      membersQueryKey,
      ...(isAwaited() ? [] : [getProjectNotificationLevelGetQueryKey(workspaceSlug, projectKey)]),
    ]);
  };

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
      {/* Always there: a live region that appears already filled is not reliably announced. */}
      <p role="status" className="sr-only">
        {isHidden
          ? t(unconfirmed.isFailed && !unconfirmed.isReading ? 'loadFailed' : 'loading')
          : null}
      </p>
      <Conceal isConcealed={isHidden} className="relative flex flex-col gap-4">
        {isHidden ? (
          // Over what is hidden, so nothing moves, and in view however far the page is scrolled.
          <div className="pointer-events-none absolute inset-0 z-10">
            <div className="pointer-events-auto sticky top-2 flex max-h-[50dvh] flex-col rounded-xl border border-line bg-surface p-2">
              <UnconfirmedNotice
                unconfirmed={{ ...unconfirmed, retry }}
                loading={t('loading')}
                failed={t('loadFailed')}
                className="min-h-0"
                onFocusLost={() => {
                  titleRef.current?.focus({ preventScroll: true });
                }}
              />
            </div>
          </div>
        ) : null}
        <div className="flex flex-col gap-2">
          {/* Name and description are free text: a long word must wrap, not widen the page. */}
          <Typography
            as="h1"
            size="h3"
            ref={titleRef}
            tabIndex={-1}
            className="wrap-anywhere outline-none"
          >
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
          {project.data.canReadTasks && (
            <Link
              href={routes.projectTasks(workspaceSlug, projectKey)}
              className={buttonClassName({ variant: 'solid', className: 'w-fit' })}
            >
              {t('tasks')}
            </Link>
          )}
          {/* Badge stays mounted while loading or after a failed count so the next links never shift. */}
          <Link
            href={routes.projectMembers(workspaceSlug, projectKey)}
            className={buttonClassName({ variant: 'secondary', className: 'w-fit gap-2' })}
          >
            <Users className="size-4" aria-hidden />
            {t('members')}
            {/* Fixed width fits the 99+ cap so 0 -> 10 or 99 -> 99+ never shifts the links. */}
            <Badge
              count={members.data?.length ?? 0}
              variant="muted"
              className={cn('w-10 shrink-0', (!members.isSuccess || isCountHidden) && 'invisible')}
            />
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
      </Conceal>
    </main>
  );
}
