'use client';

import Link from 'next/link';
import { useProject } from '@/entities/project';
import { useWorkspace } from '@/entities/workspace';
import { hasApiStatus } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { buttonClassName } from '@/shared/ui/button';

interface ProjectOverviewProps {
  workspaceSlug: string;
  projectKey: string;
}

const columnClass =
  'mx-auto flex min-h-[calc(100svh-4rem)] w-full max-w-2xl flex-col justify-center gap-4 p-8';

/**
 * Project page (UL-219): name, key and description inside the workspace shell — the
 * «Участники»/«Создать канал» actions stay with their own tickets. A 404 gets a way
 * back to the workspace; other failures offer a retry.
 */
export function ProjectOverview({ workspaceSlug, projectKey }: ProjectOverviewProps) {
  const project = useProject(workspaceSlug, projectKey);
  const workspace = useWorkspace(workspaceSlug);

  if (project.isPending) {
    return (
      <main className={columnClass} role="status" aria-label="Загружаем проект">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-20 w-full" />
      </main>
    );
  }

  if (project.isError) {
    const notFound = hasApiStatus(project.error, 404);
    return (
      <main className={columnClass}>
        <Typography as="h1" size="h3">
          {notFound ? 'Проект не найден' : 'Не удалось загрузить проект'}
        </Typography>
        <Typography color="text-secondary">
          {notFound
            ? 'Проект был удалён или ключ в адресе неверный.'
            : 'Сервер ответил ошибкой. Попробуйте ещё раз чуть позже.'}
        </Typography>
        {notFound ? (
          <Link
            href={routes.workspace(workspaceSlug)}
            className="w-fit text-brand-text hover:underline"
          >
            К пространству
          </Link>
        ) : (
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            loading={project.isFetching}
            onClick={() => void project.refetch()}
          >
            Повторить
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
          В пространстве {workspace.data?.name ?? workspaceSlug} · Ключ {project.data.key}
        </Typography>
      </div>
      <Typography
        as="p"
        color={project.data.description ? undefined : 'text-secondary'}
        className="wrap-anywhere whitespace-pre-wrap"
      >
        {project.data.description || 'Описания нет'}
      </Typography>
      {project.data.canEditProject && (
        <Link
          href={routes.projectEdit(workspaceSlug, projectKey)}
          className={buttonClassName({ variant: 'secondary', className: 'w-fit' })}
        >
          Редактировать
        </Link>
      )}
    </main>
  );
}
