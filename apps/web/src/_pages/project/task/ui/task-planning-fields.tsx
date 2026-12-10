'use client';

import type { TaskResponse } from '@app/contracts';
import { useTaskFieldPatch } from '../model/use-task-field-patch';
import { TaskDueField } from './task-due-field';
import { TaskPriorityField } from './task-priority-field';

interface TaskPlanningFieldsProps {
  task: TaskResponse;
  workspaceSlug: string;
}

/** Priority and deadline of the task card (UL-279), edited in place. */
export function TaskPlanningFields({ task, workspaceSlug }: TaskPlanningFieldsProps) {
  // The task key carries its project key (`WEB-12`, ADR-0003).
  const projectKey = task.key.slice(0, task.key.lastIndexOf('-'));
  const { patch } = useTaskFieldPatch(workspaceSlug, projectKey, task.key);

  return (
    <>
      <TaskPriorityField
        priority={task.priority}
        onChange={(priority) => {
          patch({ priority });
        }}
      />
      <TaskDueField
        task={task}
        onChange={(dueAt) => {
          patch({ dueAt });
        }}
      />
    </>
  );
}
