'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import {
  TaskAssignee,
  TaskDueDate,
  TaskPriorityChip,
  TaskStatusChip,
  useTasks,
} from '@/entities/task';
import { hasApiStatus, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Skeleton, Table, Typography } from '@/shared/ui';
import { CreateTaskDialog } from './create-task-dialog';

interface ProjectTasksProps {
  workspaceSlug: string;
  projectKey: string;
}

const columnClass = 'mx-auto flex w-full max-w-5xl flex-col gap-6 p-8';

/**
 * Project task list (UL-275): the flat project-local list; board grouping is a later slice. The
 * create window lives here and not in the list: that gives way to a loading or an error state
 * (UL-1115), and the typed text must not go with it.
 */
export function ProjectTasks({ workspaceSlug, projectKey }: ProjectTasksProps) {
  const [createOpen, setCreateOpen] = useState(false);
  return (
    <>
      <TaskList
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        onCreate={() => {
          setCreateOpen(true);
        }}
      />
      <CreateTaskDialog
        // The text typed for one project is not for another.
        key={`${workspaceSlug}/${projectKey}`}
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        isShown={createOpen}
        onClose={() => {
          setCreateOpen(false);
        }}
      />
    </>
  );
}

function TaskList({
  workspaceSlug,
  projectKey,
  onCreate,
}: ProjectTasksProps & { onCreate: () => void }) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const tasks = useTasks(workspaceSlug, projectKey);

  if (tasks.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('list.loading')}>
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-64 w-full" />
      </main>
    );
  }

  const notFound = tasks.isError && hasApiStatus(tasks.error, 404);
  const forbidden = tasks.isError && hasApiStatus(tasks.error, 403);
  // The full-page error is for a list that never loaded, or for a project the user lost. A failed
  // background refetch (focus, staleTime) keeps the loaded list.
  if (tasks.isError && (tasks.data === undefined || notFound || forbidden)) {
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
        <Button type="button" onClick={onCreate}>
          {t('create.open')}
        </Button>
      </div>

      {tasks.isError ? (
        <Alert
          palette="warning"
          title={t('list.refreshFailed')}
          description={t('list.refreshFailedHint')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void tasks.refetch();
            },
          }}
        />
      ) : null}
      <Table
        data={tasks.data}
        rowKey={(task) => task.id}
        caption={t('list.tableCaption')}
        empty={
          <div className="px-3 py-8 text-center text-body-s text-fg-muted">{t('list.empty')}</div>
        }
        columns={[
          {
            id: 'key',
            header: t('columns.key'),
            accessor: (task) => task.key,
            cell: (task) => (
              <Link
                href={routes.task(workspaceSlug, projectKey, task.key)}
                className="font-mono text-brand-text hover:underline"
              >
                {task.key}
              </Link>
            ),
            width: 100,
          },
          {
            id: 'title',
            header: t('columns.title'),
            accessor: (task) => task.title,
            cell: (task) => <span className="line-clamp-2 wrap-anywhere">{task.title}</span>,
            wrap: true,
            width: 'minmax(280px, 1fr)',
          },
          {
            id: 'status',
            header: t('columns.status'),
            accessor: (task) => task.status,
            cell: (task) => <TaskStatusChip status={task.status} />,
            width: 140,
            align: 'center',
          },
          {
            id: 'assignee',
            header: t('columns.assignee'),
            accessor: (task) => task.assignee?.name ?? '',
            cell: (task) => <TaskAssignee assignee={task.assignee} />,
            width: 180,
          },
          {
            id: 'priority',
            header: t('columns.priority'),
            accessor: (task) => task.priority,
            cell: (task) => <TaskPriorityChip priority={task.priority} />,
            width: 120,
            align: 'center',
          },
          {
            id: 'due',
            header: t('columns.due'),
            accessor: (task) => task.dueAt ?? '',
            cell: (task) => <TaskDueDate task={task} className="text-caption" />,
            wrap: true,
            width: 180,
          },
          {
            id: 'author',
            header: t('columns.author'),
            accessor: (task) => task.author.name,
            width: 150,
          },
        ]}
      />
    </main>
  );
}
