import type { TaskPerson } from '@app/contracts';
import type { TaskFieldConfig } from './task-fields';

/**
 * The assignee as a card field (UL-278): `assigneeId` in the `PATCH` body, `assignee: { id, name }`
 * in the response. `people` are the ones the picker offers: the optimistic card state takes the
 * name from them, so the avatar and the name change at once; an id outside them (never sent by
 * the picker) keeps the person the card already shows until the server answers.
 */
export function taskAssigneeField(people: readonly TaskPerson[]): TaskFieldConfig<'assigneeId'> {
  return {
    key: 'assigneeId',
    read: (task) => task.assignee?.id ?? null,
    apply: (task, assigneeId) => {
      if (assigneeId === null) return { ...task, assignee: null };
      if (task.assignee?.id === assigneeId) return task;
      const person = people.find(({ id }) => id === assigneeId);
      return person ? { ...task, assignee: { id: person.id, name: person.name } } : task;
    },
    restore: (task, { assignee }) => ({ ...task, assignee }),
  };
}
