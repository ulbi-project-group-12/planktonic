import { PROJECT_DESCRIPTION_MAX_LENGTH, PROJECT_NAME_MAX_LENGTH } from '@app/contracts';
import { z } from 'zod';

/** A key of `project.form.validation`, translated when shown (same keys as the create form). */
type ValidationKey = 'nameRequired' | 'nameTooLong' | 'descriptionTooLong';

/**
 * Edit-project form values. Limits come from `UpdateProjectRequestSchema` in the contract;
 * the contract schema itself is not used as the resolver because its messages are English
 * and the form is localised (same reason as the create form).
 */
export const projectEditFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { error: 'nameRequired' satisfies ValidationKey })
    .max(PROJECT_NAME_MAX_LENGTH, { error: 'nameTooLong' satisfies ValidationKey }),
  description: z
    .string()
    .trim()
    .max(PROJECT_DESCRIPTION_MAX_LENGTH, { error: 'descriptionTooLong' satisfies ValidationKey }),
});

export type ProjectEditFormValues = z.infer<typeof projectEditFormSchema>;
