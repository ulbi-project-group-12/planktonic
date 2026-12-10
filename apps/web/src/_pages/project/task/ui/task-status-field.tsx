'use client';

import { useId } from 'react';
import { useTranslations } from 'next-intl';
import type { TaskResponse } from '@app/contracts';
import { columnLabel, useBoardColumns, useChangeTaskStatus } from '@/entities/task';
import { useApiErrorText } from '@/shared/api';
import { Button, Select, Typography } from '@/shared/ui';

type StatusKey = Parameters<Parameters<typeof columnLabel>[1]>[0];

interface TaskStatusFieldProps {
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
}

/**
 * The status of the task card (UL-280): a choice among the board columns of the task's own
 * project. The card shows the chosen column at once; a refused change rolls back and offers a
 * retry, which goes out with the version the card shows now — after a 409 that is the task the
 * api sent back, so the retry re-applies the reader's choice on top of the other edit.
 */
export function TaskStatusField({ task, workspaceSlug, projectKey }: TaskStatusFieldProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const labelId = useId();
  const columns = useBoardColumns(workspaceSlug, projectKey);
  const change = useChangeTaskStatus(workspaceSlug, projectKey, task.key);
  const translate = (key: StatusKey) => t(`status.${key}`);

  // Until the columns arrive the field still names the current status, so the card never
  // shows an empty status.
  const options = (columns.data ?? [task.column]).map((column) => ({
    value: column.id,
    label: columnLabel(column, translate),
  }));

  const choose = (columnId: string | undefined) => {
    const column = columns.data?.find((item) => item.id === columnId);
    if (!column || column.id === task.column.id) return;
    change.mutate({ column, version: task.version });
  };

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
        disabled={columns.data === undefined || change.isPending}
        onValueChange={([columnId]) => {
          choose(columnId);
        }}
      />
      {change.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <Typography size="caption" color="danger">
            {t('view.statusFailed')}: {errorText(change.error)}
          </Typography>
          <Button
            type="button"
            variant="secondary"
            size="s"
            onClick={() => {
              change.mutate({ column: change.variables.column, version: task.version });
            }}
          >
            {tCommon('actions.retry')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
