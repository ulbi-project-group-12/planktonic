'use client';

import { useId, useMemo } from 'react';
import { useTranslations } from 'next-intl';
import type { TaskPerson, TaskResponse } from '@app/contracts';
import { TaskFieldSaveStatus, taskAssigneeField, useTaskFieldMutation } from '@/entities/task';
import { useTaskListAssignees } from '@/shared/api';
import { Avatar, Select, Typography } from '@/shared/ui';

interface TaskAssigneeFieldProps {
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
}

/** The option value of «nobody»: the Select works with strings, and a uuid is never empty. */
const NOBODY = '';

/**
 * The assignee of the card (UL-278): the avatar and a picker of the project's active members,
 * with "Unassigned" to clear it. Saving goes through the shared field mutation (UL-277): the card
 * shows the new person at once, a refused change rolls back, and a conflict keeps the choice for
 * "Retry". A person who has left the project stays shown until someone picks another one, but
 * is no longer offered.
 */
export function TaskAssigneeField({ task, workspaceSlug, projectKey }: TaskAssigneeFieldProps) {
  const t = useTranslations('task');
  const labelId = useId();
  const members = useTaskListAssignees(workspaceSlug, projectKey);

  const current = task.assignee;
  const people = useMemo<TaskPerson[]>(() => {
    const offered = members.data ?? [];
    // Keep a former member who is still assigned in the list, so the field names them instead of
    // a placeholder and a rollback can restore them.
    return current === null || offered.some(({ id }) => id === current.id)
      ? offered
      : [...offered, current];
  }, [current, members.data]);
  const field = useMemo(() => taskAssigneeField(people), [people]);
  const mutation = useTaskFieldMutation({ workspaceSlug, projectKey, taskKey: task.key, field });
  const { state } = mutation;

  const options = useMemo(
    () => [
      { value: NOBODY, label: t('assignee.none') },
      ...people.map((person) => ({ value: person.id, label: person.name })),
    ],
    [people, t],
  );
  const nameOf = (assigneeId: string | null) =>
    assigneeId === null
      ? t('assignee.none')
      : (people.find(({ id }) => id === assigneeId)?.name ??
        mutation.withKeptValue(task).assignee?.name ??
        assigneeId);

  const choose = (value: string) => {
    const assigneeId = value === NOBODY ? null : value;
    const base = { version: task.version, value: field.read(task) };
    if (assigneeId === base.value) return;
    mutation.dismiss();
    mutation.save(assigneeId, base);
  };

  return (
    <div className="flex flex-col gap-2">
      <Typography id={labelId} size="caption" color="text-secondary">
        {t('view.assignee')}
      </Typography>
      <div className="flex items-center gap-2">
        {/* No name renders the avatar's «nobody» silhouette. */}
        <Avatar name={current?.name ?? ''} size="m" />
        <Select
          aria-labelledby={labelId}
          options={options}
          value={[current?.id ?? NOBODY]}
          onValueChange={([value]) => {
            choose(value ?? NOBODY);
          }}
          searchable={people.length > 7}
          disabled={state.status === 'saving' || members.isPending || members.isError}
          placeholder={t('assignee.choose')}
          className="w-64 max-w-full"
        />
      </div>
      {members.isError ? (
        <Typography size="caption" color="text-secondary" role="status">
          {t('assignee.membersFailed')}
        </Typography>
      ) : null}
      <TaskFieldSaveStatus
        fieldName={t('edit.fieldNames.assigneeId')}
        state={state}
        format={nameOf}
        onRetry={() => {
          mutation.retry(task);
        }}
        onDismiss={mutation.dismiss}
      />
    </div>
  );
}
