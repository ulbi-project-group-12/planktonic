import { TASK_DESCRIPTION_MAX_LENGTH, TASK_TITLE_MAX_LENGTH } from '@app/contracts';
import { z } from 'zod';

/** A key of `task.form.validation`: the schema carries keys, the form translates them. */
export type TaskValidationKey = 'titleRequired' | 'titleTooLong' | 'descriptionTooLong';

/** Create-task form values. Limits come straight from the contract. */
export const taskFormSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, { message: 'titleRequired' satisfies TaskValidationKey })
    .max(TASK_TITLE_MAX_LENGTH, { message: 'titleTooLong' satisfies TaskValidationKey }),
  description: z
    .string()
    .trim()
    .max(TASK_DESCRIPTION_MAX_LENGTH, {
      message: 'descriptionTooLong' satisfies TaskValidationKey,
    })
    .optional(),
});

export type TaskFormValues = z.infer<typeof taskFormSchema>;
