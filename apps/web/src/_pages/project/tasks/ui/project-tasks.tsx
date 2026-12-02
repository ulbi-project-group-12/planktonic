'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useTasks, type TaskSummary } from '../model/tasks';
import { hasApiStatus, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Skeleton, Table, Typography } from '@/shared/ui';
import { CreateTaskDialog } from './create-task-dialog';

interface ProjectTasksProps {
  workspaceSlug: string;
  projectKey: string;
}

const columnClass = 'mx-auto flex w-full max-w-5xl flex-col gap-6 p-8';

/** Project task list (UL-275): the flat project-local list; board grouping is a later slice. */
export function ProjectTasks({ workspaceSlug, projectKey }: ProjectTasksProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const tasks = useTasks(workspaceSlug, projectKey);
  const [createOpen, setCreateOpen] = useState(false);

  if (tasks.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('list.loading')}>
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-64 w-full" />
      </main>
    );
  }

  if (tasks.isError) {
    const notFound = hasApiStatus(tasks.error, 404);
    const forbidden = hasApiStatus(tasks.error, 403);
    return (
      <main className={columnClass}>
        <Typography as="h1" size="h3">
          {notFound ? t('list.notFound') : forbidden ? t('list.forbidden') : t('list.loadFailed')}
        </Typography>
        <Typography color="text-secondary">
          {notFound
            ? t('list.notFoundHint')
            : forbidden
              ? errorText({ code: 'task.read_forbidden' })
              : errorText({ code: 'server.internal' })}
        </Typography>
        {notFound || forbidden ? (
          <Link
            href={routes.project(workspaceSlug, projectKey)}
            className="w-fit text-brand-text hover:underline"
          >
            {t('list.backToProject')}
          </Link>
        ) : (
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            loading={tasks.isFetching}
            onClick={() => {
              void tasks.refetch();
            }}
          >
            {tCommon('actions.retry')}
          </Button>
        )}
      </main>
    );
  }

  const statusText = (status: TaskSummary['status']) => {
    switch (status) {
      case 'IN_PROGRESS':
        return t('status.inProgress');
      case 'REVIEW':
        return t('status.review');
      case 'DONE':
        return t('status.done');
      default:
        return t('status.todo');
    }
  };

  return (
    <main className={columnClass}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <Typography as="h1" size="h3">
            {t('list.title')}
          </Typography>
          <Typography size="caption" color="text-secondary">
            {t('list.subtitle', { project: projectKey })}
          </Typography>
        </div>
        <Button
          type="button"
          onClick={() => {
            setCreateOpen(true);
          }}
        >
          {t('create.open')}
        </Button>
      </div>

      <Table
        data={tasks.data}
        rowKey={(task) => task.id}
        caption={t('list.tableCaption')}
        empty={
          <div className="px-3 py-8 text-center text-body-s text-fg-muted">{t('list.empty')}</div>
        }
        columns={[
          { id: 'key', header: t('columns.key'), accessor: (task) => task.key, width: 110 },
          {
            id: 'title',
            header: t('columns.title'),
            accessor: (task) => task.title,
            cell: (task) => <span className="wrap-anywhere">{task.title}</span>,
          },
          {
            id: 'status',
            header: t('columns.status'),
            accessor: (task) => task.status,
            cell: (task) => statusText(task.status),
            width: 150,
          },
          {
            id: 'author',
            header: t('columns.author'),
            accessor: (task) => task.author.name,
            width: 180,
          },
        ]}
      />
      <CreateTaskDialog
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        isShown={createOpen}
        onClose={() => {
          setCreateOpen(false);
        }}
      />
    </main>
  );
}
