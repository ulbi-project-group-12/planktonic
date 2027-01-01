'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import type { MyTask } from '@app/contracts';
import { TaskDueDate, TaskPriorityChip, TaskStatusChip, useMyTasks } from '@/entities/task';
import { hasApiStatus, isAccessRefusal } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, KeepHeight, Skeleton, Table, Typography } from '@/shared/ui';

interface MyTasksSectionProps {
  workspaceSlug: string;
}

/** Rows of one project in the server's order (project key, then number): the flat list split. */
function groupByProject(tasks: MyTask[]): { project: MyTask['project']; tasks: MyTask[] }[] {
  const groups: { project: MyTask['project']; tasks: MyTask[] }[] = [];
  for (const task of tasks) {
    const last = groups.at(-1);
    if (last?.project.key === task.project.key) {
      last.tasks.push(task);
    } else {
      groups.push({ project: task.project, tasks: [task] });
    }
  }
  return groups;
}

/**
 * The "Tasks" section of "My work" (UL-310): the caller's open assigned tasks of every project
 * of the workspace, grouped by project. The server already hides the tasks of projects the user
 * is not a member of and everything in a `DONE` column; this only renders the groups. A row's
 * key links into the task card.
 */
export function MyTasksSection({ workspaceSlug }: MyTasksSectionProps) {
  const list = useMyTasks(workspaceSlug);
  return (
    // Not for the next workspace: it has not been on the screen yet.
    <KeepHeight key={workspaceSlug} isOut={list.data === undefined && !isAccessRefusal(list.error)}>
      <MyTasksSectionBody workspaceSlug={workspaceSlug} />
    </KeepHeight>
  );
}

function MyTasksSectionBody({ workspaceSlug }: MyTasksSectionProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const myTasks = useMyTasks(workspaceSlug);
  const groups = useMemo(() => groupByProject(myTasks.data ?? []), [myTasks.data]);

  if (myTasks.isPending) {
    return (
      <section role="status" aria-label={t('myWork.loading')} className="flex flex-col gap-4">
        <Skeleton className="h-6 w-32" />
        <Skeleton className="h-48 w-full" />
      </section>
    );
  }

  // The workspace is gone or closed to the user: the loaded tasks go too, and a retry cannot help.
  if (hasApiStatus(myTasks.error, 404) || hasApiStatus(myTasks.error, 403)) {
    return (
      <section className="flex flex-col items-start gap-3">
        <Typography as="h2" size="h5">
          {t('myWork.notFound')}
        </Typography>
        <Typography color="text-secondary">{t('myWork.notFoundHint')}</Typography>
        <Link href={routes.workspaces()} className="text-brand-text hover:underline">
          {t('myWork.backToWorkspaces')}
        </Link>
      </section>
    );
  }

  if (myTasks.isError && myTasks.data === undefined) {
    return (
      <section className="flex flex-col items-start gap-3">
        <Typography as="h2" size="h5">
          {t('myWork.tasksSection')}
        </Typography>
        <Alert palette="warning" title={t('myWork.loadFailed')} />
        <Button
          type="button"
          variant="secondary"
          loading={myTasks.isFetching}
          onClick={() => {
            void myTasks.refetch();
          }}
        >
          {tCommon('actions.retry')}
        </Button>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-4">
      <Typography as="h2" size="h5">
        {t('myWork.tasksSection')}
      </Typography>
      {myTasks.isError ? (
        <Alert
          palette="warning"
          title={t('myWork.refreshFailed')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void myTasks.refetch();
            },
          }}
        />
      ) : null}
      {groups.length === 0 ? (
        <Typography as="p" size="body-s" color="text-secondary">
          {t('myWork.empty')}
        </Typography>
      ) : (
        groups.map((group) => (
          <div key={group.project.key} className="flex flex-col gap-2">
            <Typography as="h3" size="h6" color="text-secondary">
              {group.project.name}
            </Typography>
            <Table
              data={group.tasks}
              rowKey={(task) => task.id}
              caption={t('myWork.tableCaption', { project: group.project.name })}
              columns={[
                {
                  id: 'key',
                  header: t('columns.key'),
                  accessor: (task) => task.key,
                  cell: (task) => (
                    <Link
                      href={routes.task(workspaceSlug, task.project.key, task.key)}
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
                  accessor: (task) => task.column.name,
                  cell: (task) => <TaskStatusChip status={task.status} />,
                  width: 140,
                  align: 'center',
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
              ]}
            />
          </div>
        ))
      )}
    </section>
  );
}
