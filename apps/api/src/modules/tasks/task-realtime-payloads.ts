// What the socket events of a task carry (UL-285, UL-299). In a file of its own: the worker sends
// them too, for the automatic moves (UL-326), and must not load `TasksService`.
import {
  type MessageTask,
  ProjectKey,
  type TaskMovedEvent,
  type TaskStatus,
  type TaskUpdatedEvent,
  type WorkspaceSlug,
} from '@app/contracts';
import type { TaskRow } from './tasks.repository.js';

/** What a message plaque shows of a task (UL-284): the payload of the task events (UL-285). */
export function toPlaque(task: {
  projectKey: string;
  number: number;
  title: string;
  column: { category: TaskStatus };
}): MessageTask {
  return {
    key: `${task.projectKey}-${String(task.number)}`,
    projectKey: task.projectKey,
    title: task.title,
    status: task.column.category,
  };
}

export type TaskEventSubject = Pick<
  TaskRow,
  'id' | 'number' | 'title' | 'version' | 'position' | 'project' | 'column'
>;

export function taskMovedPayload(
  workspaceSlug: WorkspaceSlug,
  task: TaskEventSubject,
): TaskMovedEvent {
  return {
    workspaceSlug,
    projectKey: ProjectKey.parse(task.project.key),
    taskId: task.id,
    taskKey: `${task.project.key}-${String(task.number)}`,
    columnId: task.column.id,
    position: task.position,
    version: task.version,
  };
}

export function taskUpdatedPayload(
  workspaceSlug: WorkspaceSlug,
  task: TaskEventSubject,
): TaskUpdatedEvent {
  const { number, title, column } = task;
  return {
    workspaceSlug,
    task: toPlaque({ projectKey: task.project.key, number, title, column }),
    version: task.version,
  };
}
