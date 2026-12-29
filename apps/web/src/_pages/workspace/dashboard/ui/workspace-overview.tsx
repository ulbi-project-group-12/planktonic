'use client';

import { useQueryClient } from '@tanstack/react-query';
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { useProjects } from '@/entities/project';
import { useWorkspace } from '@/entities/workspace';
import {
  getWorkspaceGetBySlugQueryKey,
  hasApiStatus,
  isApiError,
  keepRefusedDataOut,
  type RefusalRule,
  useApiErrorText,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Avatar, Skeleton, Typography } from '@/shared/ui';
import { buttonClassName } from '@/shared/ui/button';
import { WorkspaceInviteAction } from './workspace-invite-action';

const PROJECT_LIST_KEY = /^\/api\/workspaces\/[^/]+\/projects$/;

const isRefusal = (error: unknown) => hasApiStatus(error, 403) || hasApiStatus(error, 404);

/** A refused list stays away through a later failed read, until one succeeds. */
const listRefusals: RefusalRule = {
  covers: ({ queryKey: [first] }) => typeof first === 'string' && PROJECT_LIST_KEY.test(first),
  refuses: isRefusal,
};

const rowClass =
  'flex min-w-0 items-center gap-3 rounded-button border border-line bg-surface p-3 outline-none transition-colors hover:bg-sunken focus-visible:ring-3 focus-visible:ring-brand-ring';

/** The start page of a workspace (UL-753): its name, the projects the reader sees, the invites. */
export function WorkspaceOverview({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('workspace.dashboard');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const workspace = useWorkspace(workspaceSlug);
  const projects = useProjects(workspaceSlug);

  // Never taken out: the refusal outlives this page.
  useEffect(() => {
    keepRefusedDataOut(queryClient, listRefusals);
  }, [queryClient]);

  // A refused list may mean the whole workspace is gone: asked again, once for every refusal,
  // `WorkspaceAccess` answers with its own "not found".
  const listError = projects.error;
  useEffect(() => {
    if (!isRefusal(listError)) return;
    void queryClient.invalidateQueries({
      queryKey: getWorkspaceGetBySlugQueryKey(workspaceSlug),
    });
  }, [queryClient, listError, workspaceSlug]);

  // A failed refresh keeps the loaded list; a refusal takes it out of the cache (above).
  const items = projects.data;
  const canCreate = workspace.data?.canCreateProject;
  // A retry of a first load has no error and no data, so the failure is remembered: the alert,
  // and the focus on its button, stay until the list is in.
  const [failure, setFailure] = useState<typeof projects.error>(null);
  if (items !== undefined) {
    if (failure) setFailure(null);
  } else if (projects.error && projects.error !== failure) {
    setFailure(projects.error);
  }
  const hasFailed = items === undefined && (projects.isError || failure !== null);
  // Which of the two empty states it is comes with the workspace: neither is shown before.
  const isLoading =
    !hasFailed && (projects.isPending || (items?.length === 0 && canCreate === undefined));
  const createHref = routes.projectCreate(workspaceSlug);

  return (
    <main className="mx-auto flex w-full max-w-2xl min-w-0 flex-col gap-6 p-6 desktop-s:p-8">
      {/* The role comes with the name, so the header has its height at once (UL-836). */}
      <header className="flex flex-col gap-3 mobile-xl:flex-row mobile-xl:items-start mobile-xl:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          {workspace.data ? (
            <Typography as="h1" size="h3" className="wrap-anywhere">
              {workspace.data.name}
            </Typography>
          ) : (
            <Skeleton className="h-8 w-56" />
          )}
          <Typography as="p" color="text-secondary" className="wrap-anywhere">
            {t('address', { slug: workspaceSlug })}
          </Typography>
        </div>
        <WorkspaceInviteAction workspaceSlug={workspaceSlug} />
      </header>

      <section aria-labelledby="workspace-projects" className="flex flex-col gap-3">
        {/* The height of the button is kept: the right to create may arrive later (UL-836). */}
        <div className="flex min-h-10 flex-wrap items-center justify-between gap-3">
          <Typography as="h2" size="h5" id="workspace-projects">
            {t('projects')}
          </Typography>
          {canCreate === true ? (
            <NextLink href={createHref} className={buttonClassName({})}>
              {t('createProject')}
            </NextLink>
          ) : null}
        </div>

        {isLoading ? (
          <div role="status" aria-label={t('loading')} className="flex flex-col gap-2">
            <Skeleton className="h-16.5" />
            <Skeleton className="h-16.5" />
            <Skeleton className="h-16.5" />
          </div>
        ) : items === undefined ? (
          <Alert
            palette="danger"
            title={t('loadFailed')}
            description={isApiError(failure) ? errorText(failure) : tCommon('errors.connection')}
            action={{
              label: tCommon('actions.retry'),
              busy: projects.isFetching,
              onClick: () => void projects.refetch(),
            }}
          />
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center gap-3 rounded-button border border-line bg-surface p-6 text-center">
            <Typography as="p" size="body" weight="700">
              {t(canCreate ? 'emptyTitle' : 'notAddedTitle')}
            </Typography>
            <Typography as="p" size="body-s" color="text-secondary">
              {t(canCreate ? 'emptyHint' : 'notAddedHint')}
            </Typography>
            {canCreate ? (
              <NextLink href={createHref} className={buttonClassName({ variant: 'subtle' })}>
                {t('createFirst')}
              </NextLink>
            ) : null}
          </div>
        ) : (
          <ul className="flex flex-col gap-2">
            {items.map((project) => (
              <li key={project.id}>
                <NextLink href={routes.project(workspaceSlug, project.key)} className={rowClass}>
                  <Avatar name={project.name} size="l" />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate font-bold text-fg-primary" title={project.name}>
                      {project.name}
                    </span>
                    <span className="truncate text-caption text-fg-secondary">{project.key}</span>
                  </span>
                </NextLink>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
