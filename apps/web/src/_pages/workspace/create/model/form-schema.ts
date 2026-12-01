import {
  RESERVED_WORKSPACE_SLUGS,
  WORKSPACE_NAME_MAX_LENGTH,
  WORKSPACE_SLUG_PATTERN,
} from '@app/contracts';
import { z } from 'zod';

/** A key of `workspace.create.validation`: the schema carries keys, the form translates them. */
export type WorkspaceValidationKey =
  'nameRequired' | 'nameTooLong' | 'slugInvalid' | 'slugReserved';

/** Form values of the create-workspace step: name length and slug rules come from the shared contract. */
export const workspaceFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { error: 'nameRequired' satisfies WorkspaceValidationKey })
    .max(WORKSPACE_NAME_MAX_LENGTH, { error: 'nameTooLong' satisfies WorkspaceValidationKey }),
  slug: z
    .string()
    .regex(WORKSPACE_SLUG_PATTERN, { error: 'slugInvalid' satisfies WorkspaceValidationKey })
    .refine((slug) => !(RESERVED_WORKSPACE_SLUGS as readonly string[]).includes(slug), {
      error: 'slugReserved' satisfies WorkspaceValidationKey,
    }),
});

export type WorkspaceFormValues = z.infer<typeof workspaceFormSchema>;
