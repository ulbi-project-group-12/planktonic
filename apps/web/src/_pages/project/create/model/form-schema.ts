import {
  PROJECT_DESCRIPTION_MAX_LENGTH,
  PROJECT_KEY_PATTERN,
  PROJECT_NAME_MAX_LENGTH,
} from '@app/contracts';
import { z } from 'zod';

/**
 * Create-project form values. Limits and the key pattern come straight from
 * `CreateProjectRequestSchema` in the contract (UL-146) — the client and the api cannot
 * disagree. The contract's `ProjectKey` is not used directly because its built-in message
 * is English and the form is localised.
 */
export const projectFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { error: 'Введите название проекта' })
    .max(PROJECT_NAME_MAX_LENGTH, {
      error: `Название — не длиннее ${String(PROJECT_NAME_MAX_LENGTH)} символов`,
    }),
  key: z.string().trim().regex(PROJECT_KEY_PATTERN, {
    error: 'Заглавная латиница и цифры, 2–10 символов, начинается с буквы',
  }),
  description: z
    .string()
    .trim()
    .max(PROJECT_DESCRIPTION_MAX_LENGTH, {
      error: `Описание — не длиннее ${String(PROJECT_DESCRIPTION_MAX_LENGTH)} символов`,
    })
    .optional(),
});

export type ProjectFormValues = z.infer<typeof projectFormSchema>;
