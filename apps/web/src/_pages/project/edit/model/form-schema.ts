import { PROJECT_DESCRIPTION_MAX_LENGTH, PROJECT_NAME_MAX_LENGTH } from '@app/contracts';
import { z } from 'zod';

/**
 * Edit-project form values. Limits come from `UpdateProjectRequestSchema` in the contract;
 * the contract schema itself is not used as the resolver because its messages are English
 * and the form is localised (same reason as the create form).
 */
export const projectEditFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { error: 'Введите название проекта' })
    .max(PROJECT_NAME_MAX_LENGTH, {
      error: `Название — не длиннее ${String(PROJECT_NAME_MAX_LENGTH)} символов`,
    }),
  description: z
    .string()
    .trim()
    .max(PROJECT_DESCRIPTION_MAX_LENGTH, {
      error: `Описание — не длиннее ${String(PROJECT_DESCRIPTION_MAX_LENGTH)} символов`,
    }),
});

export type ProjectEditFormValues = z.infer<typeof projectEditFormSchema>;
