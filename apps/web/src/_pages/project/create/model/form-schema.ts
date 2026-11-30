import {
  PROJECT_DESCRIPTION_MAX_LENGTH,
  PROJECT_KEY_PATTERN,
  PROJECT_NAME_MAX_LENGTH,
} from '@app/contracts';
import { z } from 'zod';

/** A key of `project.form.validation`: the schemas carry keys, the forms translate them. */
export type ProjectValidationKey =
  'nameRequired' | 'nameTooLong' | 'keyInvalid' | 'descriptionTooLong';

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
    .min(1, { error: 'nameRequired' satisfies ProjectValidationKey })
    .max(PROJECT_NAME_MAX_LENGTH, { error: 'nameTooLong' satisfies ProjectValidationKey }),
  key: z
    .string()
    .trim()
    .regex(PROJECT_KEY_PATTERN, { error: 'keyInvalid' satisfies ProjectValidationKey }),
  description: z
    .string()
    .trim()
    .max(PROJECT_DESCRIPTION_MAX_LENGTH, {
      error: 'descriptionTooLong' satisfies ProjectValidationKey,
    })
    .optional(),
});

export type ProjectFormValues = z.infer<typeof projectFormSchema>;
