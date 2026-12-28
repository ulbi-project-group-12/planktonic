import { z } from 'zod';
import { taskFormSchema } from '@/entities/task';

/** One row of the drafts form: the fields of any other new task, plus whether to create it. */
export const draftTaskSchema = taskFormSchema.extend({
  description: taskFormSchema.shape.description.unwrap(),
  create: z.boolean(),
  assigneeId: z.uuid().nullable(),
});

export type DraftTask = z.infer<typeof draftTaskSchema>;

/** The form of the AI drafts (UL-410). Only the errors of the rows being sent are shown. */
export const taskDraftsFormSchema = z.object({ tasks: z.array(draftTaskSchema) });

export type TaskDraftsFormValues = z.infer<typeof taskDraftsFormSchema>;

/** The form path of one field of a row. */
export function draftField<Field extends keyof DraftTask>(index: number, field: Field) {
  return `tasks.${String(index)}.${field}` as `tasks.${number}.${Field}`;
}
