import { z } from 'zod';
import { taskFormSchema } from '@/entities/task';

/** A key of `task.fromMessage` validation errors: the schema carries keys, the form translates. */
export type TaskFromMessageValidationKey = 'projectRequired';

/**
 * The create-task-from-message form values: the shared task fields plus the target project,
 * which the user picks in the dialog (UL-283) — prefilled from the channel's project when the
 * discussion already lives in one, chosen by hand in a DM or a group.
 */
export const taskFromMessageFormSchema = taskFormSchema.extend({
  projectKey: z
    .string()
    .min(1, { message: 'projectRequired' satisfies TaskFromMessageValidationKey }),
});

export type TaskFromMessageFormValues = z.infer<typeof taskFromMessageFormSchema>;
