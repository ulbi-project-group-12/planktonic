'use client';

import { useFormatter, useTranslations } from 'next-intl';
import type { TaskResponse } from '@app/contracts';
import {
  dueAtTimeZone,
  priorityTranslationKey,
  TaskFieldSaveStatus,
  taskDueAtField,
  taskPriorityField,
  useTaskFieldMutation,
} from '@/entities/task';
import { TaskDueField } from './task-due-field';
import { TaskPriorityField } from './task-priority-field';

interface TaskPlanningFieldsProps {
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
}

/**
 * Priority and deadline of the task card (UL-279), edited in place through the shared field
 * mutation (UL-277): optimistic, merged or reported on a 409, kept with Retry on failure.
 * A priority is saved on a single gesture, so its base is the card's state at that moment; the
 * deadline is typed, and its base is from the start of that.
 */
export function TaskPlanningFields({ task, workspaceSlug, projectKey }: TaskPlanningFieldsProps) {
  const t = useTranslations('task');
  const format = useFormatter();
  const target = { workspaceSlug, projectKey, taskKey: task.key };
  const priority = useTaskFieldMutation({ ...target, field: taskPriorityField });
  const dueAt = useTaskFieldMutation({ ...target, field: taskDueAtField });

  return (
    <>
      <div className="flex max-w-full min-w-0 flex-col items-center gap-1">
        <TaskPriorityField
          priority={task.priority}
          disabled={priority.state.status === 'saving'}
          onChange={(value) => {
            priority.save(value, priority.baseOf(task));
          }}
        />
        <TaskFieldSaveStatus
          fieldName={t('edit.fieldNames.priority')}
          state={priority.state}
          format={(value) => t(`priority.${priorityTranslationKey[value]}`)}
          onRetry={() => {
            priority.retry(task);
          }}
          onDismiss={priority.dismiss}
        />
      </div>
      <div className="flex max-w-full min-w-0 flex-col items-center gap-1">
        <TaskDueField
          task={task}
          disabled={dueAt.state.status === 'saving'}
          baseOf={() => dueAt.baseOf(task)}
          onChange={dueAt.save}
        />
        <TaskFieldSaveStatus
          fieldName={t('edit.fieldNames.dueAt')}
          state={dueAt.state}
          format={(value) =>
            value === null
              ? t('due.none')
              : format.dateTime(new Date(value), 'dateTime', { timeZone: dueAtTimeZone() })
          }
          onRetry={() => {
            dueAt.retry(task);
          }}
          onDismiss={dueAt.dismiss}
        />
      </div>
    </>
  );
}
