'use client';

import { useId, useMemo } from 'react';
import { useTranslations } from 'next-intl';
import type { TaskPerson, TaskResponse } from '@app/contracts';
import { hasApiStatus, useApiErrorText, useTaskListAssignees } from '@/shared/api';
import { Avatar, Button, Select, Typography } from '@/shared/ui';
import { useAssignTask } from '../model/use-assign-task';

interface TaskAssigneeFieldProps {
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
}

/** The option value of «nobody»: the Select works with strings, a uuid is never empty. */
const NOBODY = '';

/**
 * The assignee of the card (UL-278): the person with an avatar and a picker of the project's
 * active members, with «Unassigned» to clear it. A refused change rolls back and offers a retry
 * against the task as the server now has it; a person who has left the project stays shown until
 * someone picks another one, but is no longer offered.
 */
export function TaskAssigneeField({ task, workspaceSlug, projectKey }: TaskAssigneeFieldProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const labelId = useId();
  const members = useTaskListAssignees(workspaceSlug, projectKey);
  const assign = useAssignTask(workspaceSlug, projectKey, task.key);

  const people = useMemo<TaskPerson[]>(() => members.data ?? [], [members.data]);
  const current = task.assignee;
  const options = useMemo(() => {
    // A person who has left the project is no longer offered, yet stays assigned: keep them in
    // the list as the selected value so the field names them instead of a placeholder.
    const listed =
      current === null || people.some((person) => person.id === current.id)
        ? people
        : [...people, current];
    return [
      { value: NOBODY, label: t('assignee.none') },
      ...listed.map((person) => ({ value: person.id, label: person.name })),
    ];
  }, [current, people, t]);

  const choose = (assigneeId: string) => {
    if (assigneeId === (task.assignee?.id ?? NOBODY)) return;
    const assignee =
      assigneeId === NOBODY ? null : (people.find((person) => person.id === assigneeId) ?? null);
    if (assigneeId !== NOBODY && assignee === null) return;
    assign.mutate({ assignee, version: task.version });
  };

  const failed = assign.isError ? assign.error : undefined;
  const lastTry = assign.variables;

  return (
    <div className="flex flex-col gap-2">
      <Typography id={labelId} size="caption" color="text-secondary">
        {t('view.assignee')}
      </Typography>
      <div className="flex items-center gap-2">
        {/* No name renders the avatar's «nobody» silhouette. */}
        <Avatar name={task.assignee?.name ?? ''} size="m" />
        <Select
          aria-labelledby={labelId}
          options={options}
          value={[task.assignee?.id ?? NOBODY]}
          onValueChange={([value]) => {
            choose(value ?? NOBODY);
          }}
          searchable={people.length > 7}
          disabled={assign.isPending || members.isPending || members.isError}
          placeholder={t('assignee.choose')}
          className="w-64 max-w-full"
        />
      </div>
      {members.isError ? (
        <Typography size="caption" color="text-secondary" role="status">
          {t('assignee.membersFailed')}
        </Typography>
      ) : null}
      {failed !== undefined && lastTry !== undefined ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <Typography size="caption" color="danger">
            {hasApiStatus(failed, 409) ? t('assignee.conflict') : errorText(failed)}
          </Typography>
          <Button
            type="button"
            variant="secondary"
            size="s"
            onClick={() => {
              assign.mutate({ assignee: lastTry.assignee, version: task.version });
            }}
          >
            {tCommon('actions.retry')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
