'use client';

import { useEffect, useId, useMemo } from 'react';
import { useTranslations } from 'next-intl';
import type { BoardColumn, TaskResponse } from '@app/contracts';
import {
  columnLabel,
  TaskFieldSaveStatus,
  taskStatusField,
  useBoardColumns,
  useTaskFieldMutation,
} from '@/entities/task';
import { getApiErrorCode } from '@/shared/api';
import { Button, Select, Typography } from '@/shared/ui';

type StatusKey = Parameters<Parameters<typeof columnLabel>[1]>[0];

interface TaskStatusFieldProps {
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
}

/**
 * The status of the task card (UL-280): a choice among the board columns of the task's own
 * project, saved through the shared field mutation of UL-277 (optimistic card, field-level merge
 * of a 409, rollback and Retry). A select has no «editing started» moment, so the base of
 * the change is the task as the card shows it when the reader picks a column.
 */
export function TaskStatusField({ task, workspaceSlug, projectKey }: TaskStatusFieldProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const labelId = useId();
  const columns = useBoardColumns(workspaceSlug, projectKey);
  const current = task.column;
  // The cached list can miss the task's column (created after the list was read, UL-306): the
  // column the task is in is always an option, so the field never shows a bare id.
  const known: readonly BoardColumn[] = useMemo(() => {
    const data = columns.data;
    if (!data) return [current];
    return data.some((column) => column.id === current.id) ? data : [...data, current];
  }, [columns.data, current]);
  const field = useMemo(() => taskStatusField(known), [known]);
  const mutation = useTaskFieldMutation({
    workspaceSlug,
    projectKey,
    taskKey: task.key,
    field,
  });
  // A refused column means the cached list is stale (the column is gone): read it again.
  const state = mutation.state;
  const staleColumns =
    state.status === 'error' && getApiErrorCode(state.error)?.code === 'task.column_not_in_project';
  const { refetch } = columns;
  useEffect(() => {
    if (staleColumns) void refetch();
  }, [staleColumns, refetch]);
  const translate = (key: StatusKey) => t(`status.${key}`);
  const label = (columnId: string) => {
    const column = [...known, mutation.withKeptValue(task).column].find(
      (item) => item.id === columnId,
    );
    return column ? columnLabel(column, translate) : columnId;
  };

  // Until the columns arrive the field still names the current status, so the card never
  // shows an empty status.
  const options = known.map((column) => ({
    value: column.id,
    label: columnLabel(column, translate),
  }));

  return (
    <div className="flex flex-col gap-1">
      <Typography id={labelId} size="caption" color="text-secondary">
        {t('view.status')}
      </Typography>
      <Select
        className="min-w-44"
        aria-labelledby={labelId}
        options={options}
        value={[task.column.id]}
        disabled={columns.data === undefined || mutation.state.status === 'saving'}
        onValueChange={([columnId]) => {
          if (columnId === undefined || columnId === task.column.id) return;
          mutation.save(columnId, { version: task.version, value: task.column.id });
        }}
      />
      {columns.isError && columns.data === undefined ? (
        <div className="flex flex-wrap items-center gap-2">
          <Typography size="caption" color="danger">
            {t('view.statusesFailed')}
          </Typography>
          <Button
            type="button"
            variant="secondary"
            size="s"
            loading={columns.isFetching}
            onClick={() => {
              void refetch();
            }}
          >
            {tCommon('actions.retry')}
          </Button>
        </div>
      ) : null}
      <TaskFieldSaveStatus
        fieldName={t('edit.fieldNames.status')}
        state={mutation.state}
        format={label}
        onRetry={() => {
          mutation.retry(task);
        }}
        onDismiss={mutation.dismiss}
      />
    </div>
  );
}
